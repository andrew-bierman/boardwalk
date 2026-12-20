/**
 * The events route: the long-poll the board serves its SSE feed from.
 *
 * Contract:
 *  - `after` is a journal seq as a decimal string. Omitted `after` reads from
 *    the head — from now. The store answers an empty first page of messages
 *    with cursor "" ("no position yet"); the feed reads that as its start. A
 *    cursor past the head clamps to it, so a future cursor can never skip
 *    the journal's unwritten middle. Anything else is 400 `invalid_cursor`.
 *  - The page answers at once when matching records exist past `after`;
 *    otherwise it holds up to `wait` seconds (capped at the protocol's 300)
 *    and answers an empty page, releasing early when a commit wakes it, on
 *    the cadence re-check, or when the signal aborts.
 *  - The page's `cursor` is the last journal seq examined, matched or not,
 *    so reading on from it never repeats and never rescans. Each event's
 *    own `cursor` is the seq it sits at.
 *  - `last` is refused as 501 `not_supported`: this feed reads forward only.
 *
 * Filters (`channel`, `re`, `by`, `mentions`, `label`, `from`, `text`) run
 * against the message as it stands when the row is read, the protocol's
 * "matched before the event or after it" arm.
 *
 * The caller of `createEventsRoutes` wires the store's post-commit wake into
 * `waiters.wake` — `store.onCommit((seqs) => waiters.wake(seqs))` — so held
 * polls release on write.
 */
import {
  HttpError,
  type Backend,
  type BoardEventView,
  type Caller,
  type EventsPage,
  type MessageView,
} from "@vercel/board";
import { FULL_ACCESS, InvalidCan, parseCan } from "@vercel/board/access";
import type { Access } from "@vercel/board/access";
import { decodeEventCursor } from "../model/cursors.ts";
import { createLabels } from "../model/labels.ts";
import { messageRef } from "../model/messages.ts";
import type {
  BoardLabels,
  JournalEntry,
  JsonValue,
  TaskStateName,
} from "../model/types.ts";
import type { BoardStore } from "../store/store.ts";
import type { WaiterRefusal, Waiters } from "../events/waiters.ts";

/** The protocol's long-poll ceiling, in seconds. */
const WAIT_CAP_SECONDS = 300;
/** How far one read reaches into the journal, upstream's page at a time. */
const DEFAULT_PAGE = 200;
/** The largest page the storage core answers in one read. */
const MAX_PAGE = 500;

const labelApi = createLabels();

/** The parsed events query board() hands the backend, exactly as served. */
export type EventsInput = Parameters<Backend["events"]>[1];

/** The backend's `events` method, signature exactly as the Backend carries it. */
export type EventsMethod = (
  caller: Caller,
  input: EventsInput,
  signal: AbortSignal,
) => Promise<EventsPage>;

export interface EventsRoutesOptions {
  /** Journal rows one read examines. Defaults to upstream's page size. */
  pageSize?: number;
}

export interface EventsRoutes {
  events: EventsMethod;
}

function invalidAfter(raw: string): HttpError {
  return new HttpError(
    400,
    "invalid_cursor",
    `after: ${JSON.stringify(raw)} is not an events cursor`,
    {
      hint: "pass a cursor a previous events page answered, or re-baseline: read the feed without `after` and continue from the cursor it answers",
    },
  );
}

function saturated(refusal: WaiterRefusal): HttpError {
  return new HttpError(
    503,
    refusal.code,
    "this board is holding as many held event waits as it will",
    {
      hint: "retry after the pause the answer names; the feed reads on from the same cursor",
      retryAfter: refusal.retryAfter,
    },
  );
}

/** The `wait` the caller asked for, in milliseconds, inside the protocol cap. */
function waitMilliseconds(requested: unknown): number {
  const seconds =
    typeof requested === "number" && Number.isFinite(requested) ? requested : 0;
  return Math.min(Math.max(seconds, 0), WAIT_CAP_SECONDS) * 1000;
}

function channelMatches(channel: string, filter: string): boolean {
  if (filter.endsWith("/")) {
    // A subtree filter covers the channel itself and everything under it.
    return channel === filter.slice(0, -1) || channel.startsWith(filter);
  }
  return channel === filter;
}

function isRecord(value: unknown): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What channels this caller may read, normalized across both caller shapes. */
function accessOf(caller: Caller): Access {
  if ("identity" in caller) return caller.identity.principal.access;
  if (caller.can === undefined) return FULL_ACCESS;
  try {
    return FULL_ACCESS.narrow(parseCan(caller.can));
  } catch (error) {
    if (error instanceof InvalidCan) {
      throw new HttpError(400, "invalid_scope", error.message);
    }
    throw error;
  }
}

/** Whether the caller may read a journal row: its message's channel, or readsAll for non-message rows. */
function isReadable(access: Access, message: MessageView | null): boolean {
  return message === null ? access.readsAll : access.readable(message.channel);
}

function isLabelMap(value: JsonValue): value is BoardLabels {
  if (!isRecord(value)) return false;
  for (const carried of Object.values(value)) {
    if (typeof carried !== "string") return false;
  }
  return true;
}

/** The thread an event's payload names, as a ref. */
function threadRefOf(payload: JsonValue): string | null {
  if (!isRecord(payload)) return null;
  const thread = payload.thread;
  return typeof thread === "number" ? messageRef(thread) : null;
}

/** The writer an event's payload carries, or null for the types without one. */
function writerOf(
  payload: JsonValue,
): { actor: string; principal: string } | null {
  if (!isRecord(payload) || !isRecord(payload.by)) return null;
  const actor = payload.by.actor;
  const principal = payload.by.principal;
  if (typeof actor !== "string" || typeof principal !== "string") return null;
  return { actor, principal };
}

function matchesFilters(
  row: JournalEntry,
  message: MessageView | null,
  input: EventsInput,
): boolean {
  const payload = row.payload;
  if (input.channel !== undefined) {
    if (message === null) return false;
    if (!channelMatches(message.channel, input.channel)) return false;
  }
  if (input.re !== undefined) {
    const thread = threadRefOf(payload) ?? message?.thread;
    if (thread !== input.re) return false;
  }
  if (input.by !== undefined) {
    const by = writerOf(payload);
    const matched =
      (by !== null && (by.actor === input.by || by.principal === input.by)) ||
      message?.author?.handle === input.by;
    if (!matched) return false;
  }
  if (input.mentions !== undefined && input.mentions !== "") {
    if (message === null) return false;
    const needle = `@${input.mentions.replace(/^@/, "").toLowerCase()}`;
    if (!message.text.toLowerCase().includes(needle)) return false;
  }
  if (input.from !== undefined) {
    if (message === null) return false;
    const matched =
      input.from === "board"
        ? message.from === null
        : message.from === input.from;
    if (!matched) return false;
  }
  if (input.text !== undefined && input.text !== "") {
    if (message === null) return false;
    if (!message.text.toLowerCase().includes(input.text.toLowerCase())) {
      return false;
    }
  }
  if (input.label !== undefined) {
    if (message === null) return false;
    for (const [name, values] of input.label) {
      if (
        !message.deleted &&
        name === "board.task" &&
        values !== null &&
        values.includes("ready") &&
        (row.type === "task.ready" || row.type === "task.claimed")
      ) {
        continue;
      }
      const carried = Object.hasOwn(message.labels, name)
        ? message.labels[name]
        : undefined;
      if (values === null) {
        if (carried === undefined) return false;
      } else if (!values.some((value) => carried === value)) {
        return false;
      }
    }
  }
  return true;
}

/** Task state at the moment a task.* journal entry was recorded, or null if unchanged/unknown. */
function taskStateForEvent(
  type: string,
  payload: Record<string, JsonValue>,
): TaskStateName | null {
  switch (type) {
    case "task.created":
    case "task.unblocked":
    case "task.reopened":
    case "task.needs_changed":
      return typeof payload.state === "string"
        ? (payload.state as TaskStateName)
        : null;
    case "task.ready":
      return "ready";
    case "task.claimed":
    case "task.renewed":
      return "claimed";
    case "task.released":
      return typeof payload.state === "string"
        ? (payload.state as TaskStateName)
        : "ready";
    case "task.completed":
      return "completed";
    case "task.failed":
      return "failed";
    case "task.blocked":
      return "blocked";
    case "task.canceled":
      return "canceled";
    default:
      return null;
  }
}

/** A tombstone reads as it was left: no text, no labels, no reactions. */
function viewOf(message: MessageView): MessageView {
  return message.deleted
    ? { ...message, text: "", labels: {}, reactions: {} }
    : message;
}

/** Projects the message snapshot at the time of a task lifecycle event. */
function messageForEvent(
  row: JournalEntry,
  message: MessageView | null,
): MessageView | null {
  if (message === null || message.deleted || message.task === undefined)
    return message;
  if (!row.type.startsWith("task.")) return message;
  const payload = toViewPayload(row.payload);
  const eventState = taskStateForEvent(row.type, payload);
  if (eventState === null) return message;
  const needs =
    row.type === "task.needs_changed" && Array.isArray(payload.needs)
      ? payload.needs.filter((one): one is string => typeof one === "string")
      : message.task.needs;
  return {
    ...message,
    labels: { ...message.labels, "board.task": eventState },
    task: {
      ...message.task,
      state: eventState,
      needs,
      ...(eventState !== "claimed" ? { claim: null } : {}),
      ...(eventState !== "blocked" ? { blocked: null } : {}),
    },
  };
}

/**
 * One journal row → one Board event view: the seq is the cursor, the row's
 * type and time carry over, and the payload reads as clients see it — ids as
 * refs, a claim's token left out, the board's own label namespace folded away.
 */
function toEventView(
  row: JournalEntry,
  message: MessageView | null,
): BoardEventView {
  const payload = toViewPayload(row.payload, message?.deleted === true);
  const event: {
    cursor: string;
    type: string;
    createdAt: string;
    payload: Record<string, JsonValue>;
    message?: MessageView;
  } = {
    cursor: String(row.seq),
    type: row.type,
    createdAt: row.createdAt,
    payload,
  };
  if (message !== null) event.message = message;
  // The journal row is the stored truth; its view shape is the protocol's.
  // The mapping is typed here once and pinned by the route's tests.
  return event as unknown as BoardEventView;
}

/** The message a row's payload names, as a ref; null when it names none. */
function messageIdOf(payload: JsonValue): string | null {
  if (!isRecord(payload)) return null;
  const id = payload.id;
  return typeof id === "number" && Number.isSafeInteger(id)
    ? messageRef(id)
    : null;
}

/** A stored payload as clients see it, keyed as the protocol carries it. */
function toViewPayload(
  payload: JsonValue,
  redacted = false,
): Record<string, JsonValue> {
  if (!isRecord(payload)) return {};
  const view: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === "token") continue; // a claim's token never reaches a view
    if (redacted && key === "text") {
      view[key] = "";
    } else if (redacted && key === "labels") {
      view[key] = {};
    } else if (key === "id" || key === "re" || key === "replyTo") {
      view[key] = typeof value === "number" ? messageRef(value) : value;
    } else if (key === "thread" && typeof value === "number") {
      view[key] = messageRef(value);
    } else if (key === "needs" && Array.isArray(value)) {
      view[key] = value.map((need) =>
        typeof need === "number" ? messageRef(need) : need,
      );
    } else if (key === "labels" && isLabelMap(value)) {
      view[key] = labelApi.fromStoredLabels(value);
    } else {
      view[key] = value;
    }
  }
  return view;
}

export function createEventsRoutes(
  store: BoardStore,
  waiters: Waiters,
  options: EventsRoutesOptions = {},
): EventsRoutes {
  const pageSize = Math.min(
    Math.max(options.pageSize ?? DEFAULT_PAGE, 1),
    MAX_PAGE,
  );

  /** Where the feed starts: omitted reads from now, "" from the very start. */
  function anchorOf(raw: string | undefined): number {
    if (raw === undefined) return store.journalHead();
    if (raw === "") return 0;
    const decoded = decodeEventCursor(raw);
    if (!decoded.ok) throw invalidAfter(raw);
    const head = store.journalHead();
    // A cursor past the head clamps to it: the journal never skips ahead.
    return decoded.value > head ? head : decoded.value;
  }

  /** One journal read, classified and filtered at the caller's cursor. */
  function readPage(
    from: number,
    input: EventsInput,
    access: Access,
  ): { events: BoardEventView[]; cursor: number; full: boolean } {
    const rows = store.eventsAfter(from, pageSize);
    const matched: BoardEventView[] = [];
    let cursor = from;
    for (const row of rows) {
      cursor = row.seq;
      const id = messageIdOf(row.payload);
      const read = id === null ? null : store.getMessage(id);
      const message = messageForEvent(
        row,
        read !== null && read.ok ? viewOf(read.value) : null,
      );
      if (isReadable(access, message) && matchesFilters(row, message, input)) {
        matched.push(toEventView(row, message));
      }
    }
    return { events: matched, cursor, full: rows.length >= pageSize };
  }

  /**
   * Holds one loop leg: until a commit wakes the cursor, the cadence re-check
   * fires, the leg's slice of the wait lapses, or the signal aborts. The hold
   * is a nudge — the loop re-reads the journal either way. Saturated, it
   * answers the typed refusal with its `Retry-After` guidance.
   */
  async function holdLeg(
    from: number,
    ms: number,
    signal: AbortSignal,
  ): Promise<void> {
    let settle!: () => void;
    const gate = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const slot = waiters.register(from, settle);
    if (!slot.ok) throw saturated(slot.refusal);
    const finish = (): void => {
      settle();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    try {
      await gate;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      slot.handle.release();
    }
  }

  const events: EventsMethod = async (caller, input, signal) => {
    const access = accessOf(caller);
    if (input.last !== undefined) {
      throw new HttpError(
        501,
        "not_supported",
        "this feed cannot be read from its end",
        { hint: "poll with `after` to follow the feed" },
      );
    }
    const waitMs = waitMilliseconds(input.wait);
    const deadline = Date.now() + waitMs;
    let cursor = anchorOf(input.after);

    for (;;) {
      if (signal.aborted) return { events: [], cursor: String(cursor) };
      const page = readPage(cursor, input, access);
      cursor = page.cursor;
      if (page.events.length > 0) {
        return { events: page.events, cursor: String(cursor) };
      }
      // A full page with no match is a page all the same: the caller reads
      // on from the cursor it answers instead of holding on a busy journal.
      if (page.full) return { events: [], cursor: String(cursor) };
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { events: [], cursor: String(cursor) };
      await holdLeg(
        cursor,
        Math.min(remaining, waiters.constants.cadenceMs),
        signal,
      );
    }
  };

  return { events };
}
