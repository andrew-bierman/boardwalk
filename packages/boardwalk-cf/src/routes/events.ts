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
 *  - `last` reads the newest `last` (1..100) matching readable events in
 *    chronological order, walking backward through the journal with `cursor`
 *    anchored at the journal head so polling onward with `after` repeats nothing.
 *    `last` answers immediately and rejects `after` or `wait`. Each of its
 *    events carries its message as it is now, and what the message no longer
 *    carries is left out.
 *
 * Filters (`channel`, `re`, `by`, `mentions`, `label`, `from`, `text`) run
 * against the message as it stands when the row is read, the protocol's
 * "matched before the event or after it" arm. Label conditions match a
 * message's own labels or its thread root's, through the shared matchers in
 * `model/filters.ts`; mention filters match both `@handle` text and resolved
 * `@[actor-id]` mentions. A label change also matches on the labels it
 * replaced, so a message is seen to leave a view. Bookkeeping entries (`actor.seen`, delivery
 * receipts, claim renewals) stay out of the feed unless `all` asks for them.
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
import { messageRef, redactTombstone } from "../model/messages.ts";
import {
  isEventVisible,
  labelsBefore,
  matchesLabelsWithRoot,
  matchesMention,
  type LabelCondition,
} from "../model/filters.ts";
import { matchesActorFilter } from "../model/profiles.ts";
import type {
  BoardAuthor,
  BoardLabels,
  JournalEntry,
  JsonValue,
  TaskStateName,
} from "../model/types.ts";
import type { BoardStore } from "../store/store.ts";
import {
  boardEventView,
  eventActor,
  toEventPayload,
  toViewPayload,
  type EventActors,
} from "../events/view.ts";
import { sleepUnheld, type Waiters } from "../events/waiters.ts";

/** The protocol's long-poll ceiling, in seconds. */
const WAIT_CAP_SECONDS = 300;
/** How far one read reaches into the journal, upstream's page at a time. */
const DEFAULT_PAGE = 200;
/** The largest page the storage core answers in one read. */
const MAX_PAGE = 500;
/** The most newest events one `last` read answers. */
const EVENTS_LAST_MAX = 100;
/** Maximum backward journal pages examined for a `last` read. */
const LAST_PAGES = 10;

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

/** What channels this caller may access, normalized across both caller shapes. */
export function accessOf(caller: Caller): Access {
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

/** Whether the caller may read a journal row: its message's channel, channel lifecycle payload channels, or readsAll. */
function isReadable(
  access: Access,
  row: JournalEntry,
  message: MessageView | null,
): boolean {
  if (message !== null) return access.readable(message.channel);
  if (row.type === "channel.created" && isRecord(row.payload)) {
    const channel = row.payload.channel;
    if (typeof channel === "string") return access.readable(channel);
  }
  if (row.type === "channel.renamed" && isRecord(row.payload)) {
    const from = row.payload.from;
    const to = row.payload.to;
    if (typeof from === "string" && typeof to === "string") {
      return access.readable(from) && access.readable(to);
    }
  }
  return access.readsAll;
}

/** The thread an event's payload names, as a ref. */
function threadRefOf(payload: JsonValue): string | null {
  if (!isRecord(payload)) return null;
  const thread = payload.thread;
  return typeof thread === "number" ? messageRef(thread) : null;
}

/** The actor a caller writes as: the same ids the post path records. */
export function callerActorOf(caller: Caller): { id: string; handle: string } {
  if ("identity" in caller) {
    return {
      id: caller.identity.actor.id,
      handle: caller.identity.actor.handle,
    };
  }
  const via = caller.origin.via;
  if (via?.kind === "watcher") {
    return {
      id: `board:watch:${caller.self}`,
      handle: caller.self ?? "watch",
    };
  }
  if (via?.kind === "middleware") {
    return { id: "board:middleware", handle: "middleware" };
  }
  if (via?.kind === "engine") {
    return { id: "board:sync", handle: "sync" };
  }
  if (caller.self === null) {
    return { id: "board:client", handle: "client" };
  }
  return { id: `board:client:${caller.self}`, handle: caller.self };
}

/** The actors a `by` or `mentions` filter resolves against. */
interface ActorLookups {
  knownHandles: ReadonlyMap<string, string>;
  knownActors: ReadonlyArray<{ id: string; handle: string }>;
}

/** Defers a read until something asks for it, then keeps the answer. */
function lazily<T>(read: () => T): () => T {
  let held: { value: T } | null = null;
  return () => {
    if (held === null) held = { value: read() };
    return held.value;
  };
}

function matchesFilters(
  row: JournalEntry,
  message: MessageView | null,
  input: EventsInput,
  lookups: () => ActorLookups,
  me: { id: string; handle: string },
  rootLabels: BoardLabels | null,
): boolean {
  if (!isEventVisible(row.type, input.all === true)) return false;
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
    // The message's author, whoever reacted to it or labeled it.
    if (message === null) return false;
    const id = message.by.actor;
    if (input.by === "me") {
      if (id !== me.id) return false;
    } else {
      const handle =
        message.author?.handle ?? lookups().knownHandles.get(id) ?? null;
      if (!matchesActorFilter(input.by, { id, handle })) return false;
    }
  }
  if (input.mentions !== undefined && input.mentions !== "") {
    if (message === null) return false;
    const { knownActors } = lookups();
    if (!matchesMention(message.text, input.mentions, { knownActors, me })) {
      return false;
    }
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
    const conditions = (input.label as ReadonlyArray<LabelCondition>).filter(
      ([name, values]) =>
        !(
          !message.deleted &&
          name === "board.task" &&
          values !== null &&
          values.includes("ready") &&
          (row.type === "task.ready" || row.type === "task.claimed")
        ),
    );
    if (!matchesLabelsWithRoot(message.labels, rootLabels, conditions)) {
      const before = labelsBefore(row, message);
      if (
        before === null ||
        !matchesLabelsWithRoot(before, rootLabels, conditions)
      ) {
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
 * Whether a row's point still stands on its message as it is now. The feed's
 * newest events leave out a reaction since removed, and a task's failure or
 * hold since cleared.
 */
function stillStands(row: JournalEntry, now: MessageView | null): boolean {
  if (now === null || !isRecord(row.payload)) return true;
  const { emoji, reason } = row.payload;
  switch (row.type) {
    case "reaction.added":
    case "reaction.removed":
      return (
        typeof emoji === "string" &&
        row.actor !== null &&
        Object.hasOwn(now.reactions, emoji) &&
        now.reactions[emoji]?.includes(row.actor) === true
      );
    case "task.failed":
      return now.task?.reason === reason;
    case "task.blocked":
      return now.task?.blocked?.reason === reason;
    default:
      return true;
  }
}

/**
 * One journal row → one Board event view: the seq is the cursor, the row's
 * type and time carry over, the payload reads as clients see it — ids as refs,
 * a claim's token left out, the board's own label namespace folded away — and
 * the actor who did it is attached when the board knows them.
 */
function toEventView(
  row: JournalEntry,
  message: MessageView | null,
  actors: EventActors,
  asNow = false,
): BoardEventView {
  const payload = toEventPayload(
    row.type,
    row.payload,
    {
      actor: row.actor,
      thread: message?.thread ?? message?.id ?? null,
      authors: actors.byActor,
    },
    message?.deleted === true,
  );
  if (asNow && message !== null && !message.deleted) {
    if ("text" in payload) payload.text = message.text;
    if ("labels" in payload) payload.labels = message.labels;
    if ("channel" in payload) payload.channel = message.channel;
    if (isRecord(payload.set)) {
      payload.set = Object.fromEntries(
        Object.entries(payload.set).filter(
          ([name, value]) =>
            Object.hasOwn(message.labels, name) &&
            message.labels[name] === value,
        ),
      );
    }
  }
  const event = {
    cursor: String(row.seq),
    type: row.type,
    createdAt: row.createdAt,
    payload,
    ...(message !== null ? { message } : {}),
  };
  const actor = eventActor(payload, message, actors);
  const withActor = actor !== undefined ? { ...event, actor } : event;
  return boardEventView(withActor);
}

/** The message a row's payload names, as a ref; null when it names none. */
function messageIdOf(payload: JsonValue): string | null {
  if (!isRecord(payload)) return null;
  const id = payload.id;
  return typeof id === "number" && Number.isSafeInteger(id)
    ? messageRef(id)
    : null;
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

  /** Known authors by actor id, for normalizing legacy rows and attaching actors. */
  function eventAuthors(): EventActors {
    const byActor = new Map<string, BoardAuthor>();
    const views = new Map<string, NonNullable<MessageView["author"]>>();
    for (const entry of store.seenActors()) {
      byActor.set(entry.author.by.actor, entry.author.by);
      if (entry.author.view !== null) {
        views.set(entry.author.by.actor, entry.author.view);
      }
    }
    return { byActor, views };
  }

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

  function actorLookups(
    input: EventsInput,
    access: Access,
    me: { id: string; handle: string },
  ): ActorLookups {
    const needActors =
      (input.mentions !== undefined && input.mentions !== "") ||
      input.by !== undefined;
    const knownHandles = new Map<string, string>();
    if (needActors) {
      for (const entry of store.seenActors()) {
        if (entry.author.view === null) continue;
        if (
          !access.readsAll &&
          !access.readable(entry.channel) &&
          entry.author.by.actor !== me.id
        ) {
          continue;
        }
        knownHandles.set(entry.author.by.actor, entry.author.view.handle);
      }
      if (!knownHandles.has(me.id)) {
        knownHandles.set(me.id, me.handle);
      }
    }
    const knownActors =
      input.mentions !== undefined && input.mentions !== ""
        ? [...knownHandles.entries()].map(([id, handle]) => ({ id, handle }))
        : [];
    return { knownHandles, knownActors };
  }

  /** Root labels for a reply, read through the same redaction as its own message. */
  function rootLabelsOf(
    message: MessageView | null,
    lookup: (id: string) => MessageView | null,
  ): BoardLabels | null {
    if (message === null || message.re === null) return null;
    const root = lookup(message.re);
    return root === null ? null : root.labels;
  }

  /** One journal read, classified and filtered at the caller's cursor. */
  function readPage(
    from: number,
    input: EventsInput,
    access: Access,
    me: { id: string; handle: string },
  ): { events: BoardEventView[]; cursor: number; full: boolean } {
    const rows = store.eventsAfter(from, pageSize);
    // An idle leg ends here: a held poll re-reads on every cadence tick, and
    // the actor reads below scan every message on the board.
    if (rows.length === 0) return { events: [], cursor: from, full: false };
    const lookups = lazily(() => actorLookups(input, access, me));
    const authors = lazily(eventAuthors);
    const matched: BoardEventView[] = [];
    let cursor = from;
    for (const row of rows) {
      cursor = row.seq;
      const id = messageIdOf(row.payload);
      const read = id === null ? null : store.getMessage(id);
      const message = messageForEvent(
        row,
        read !== null && read.ok ? redactTombstone(read.value) : null,
      );
      const rootLabels =
        input.label !== undefined && input.label.length > 0
          ? rootLabelsOf(message, (rootId) => {
              const rootRead = store.getMessage(rootId);
              return rootRead.ok ? redactTombstone(rootRead.value) : null;
            })
          : null;
      if (
        isReadable(access, row, message) &&
        matchesFilters(row, message, input, lookups, me, rootLabels)
      ) {
        matched.push(toEventView(row, message, authors()));
      }
    }
    return { events: matched, cursor, full: rows.length >= pageSize };
  }

  /** Reverse-tail read: newest `last` matching readable events, oldest first, cursor at head. */
  function readLast(
    last: number,
    input: EventsInput,
    access: Access,
    me: { id: string; handle: string },
  ): EventsPage {
    const head = store.journalHead();
    if (head === 0) return { events: [], cursor: "0" };
    const lookups = lazily(() => actorLookups(input, access, me));
    const authors = lazily(eventAuthors);
    const messageCache = new Map<string, MessageView | null>();
    const readCached = (id: string): MessageView | null => {
      if (messageCache.has(id)) return messageCache.get(id) ?? null;
      const read = store.getMessage(id);
      const view = read.ok ? redactTombstone(read.value) : null;
      messageCache.set(id, view);
      return view;
    };
    const collected: BoardEventView[] = [];
    let to = head;
    for (
      let page = 0;
      to >= 1 && collected.length < last && page < LAST_PAGES;
      page += 1
    ) {
      const rows = store.eventsThrough(to, pageSize);
      if (rows.length === 0) break;
      for (const row of rows) {
        const id = messageIdOf(row.payload);
        const now = id === null ? null : readCached(id);
        const message = messageForEvent(row, now);
        const rootLabels =
          input.label !== undefined && input.label.length > 0
            ? rootLabelsOf(message, readCached)
            : null;
        if (
          isReadable(access, row, message) &&
          matchesFilters(row, message, input, lookups, me, rootLabels) &&
          stillStands(row, now)
        ) {
          collected.push(toEventView(row, now, authors(), true));
          if (collected.length >= last) break;
        }
      }
      const oldest = rows[rows.length - 1];
      if (oldest === undefined || rows.length < pageSize) break;
      to = oldest.seq - 1;
    }
    collected.reverse();
    return { events: collected, cursor: String(head) };
  }

  /**
   * Holds one loop leg: until a commit wakes the cursor, the cadence re-check
   * fires, the leg's slice of the wait lapses, or the signal aborts. The hold
   * is a nudge — the loop re-reads the journal either way. Past the cap it
   * takes no slot: it sleeps a bounded while and answers false, and the read
   * returns an empty page at its cursor. A refusal here would close a
   * streaming client's feed and send it straight back to reconnect.
   */
  async function holdLeg(
    from: number,
    ms: number,
    remaining: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    let settle!: () => void;
    const gate = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const slot = waiters.register(from, settle);
    if (!slot.ok) {
      await sleepUnheld(
        Math.min(remaining, waiters.constants.saturatedHoldMs),
        signal,
      );
      return false;
    }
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
    return true;
  }

  const events: EventsMethod = async (caller, input, signal) => {
    const access = accessOf(caller);
    const me = callerActorOf(caller);
    if (input.last !== undefined) {
      if (input.after !== undefined || input.wait !== undefined) {
        throw new HttpError(
          400,
          "invalid_request",
          "last reads the feed's newest events: it takes no after or wait",
        );
      }
      if (
        !Number.isSafeInteger(input.last) ||
        input.last < 1 ||
        input.last > EVENTS_LAST_MAX
      ) {
        throw new HttpError(
          400,
          "invalid_request",
          `last must be a whole number from 1 to ${EVENTS_LAST_MAX}, got ${String(input.last)}`,
        );
      }
      if (signal.aborted) {
        return { events: [], cursor: String(store.journalHead()) };
      }
      return readLast(input.last, input, access, me);
    }
    const waitMs = waitMilliseconds(input.wait);
    const deadline = Date.now() + waitMs;
    let cursor = anchorOf(input.after);

    for (;;) {
      if (signal.aborted) return { events: [], cursor: String(cursor) };
      const page = readPage(cursor, input, access, me);
      cursor = page.cursor;
      if (page.events.length > 0) {
        return { events: page.events, cursor: String(cursor) };
      }
      // A full page with no match is a page all the same: the caller reads
      // on from the cursor it answers instead of holding on a busy journal.
      if (page.full) return { events: [], cursor: String(cursor) };
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { events: [], cursor: String(cursor) };
      const held = await holdLeg(
        cursor,
        Math.min(remaining, waiters.constants.cadenceMs),
        remaining,
        signal,
      );
      if (!held) return { events: [], cursor: String(cursor) };
    }
  };

  return { events };
}
