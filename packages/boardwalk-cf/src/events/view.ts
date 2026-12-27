import type { ActorView, BoardEventView, MessageView } from "@vercel/board";
import { createLabels } from "../model/labels.ts";
import { messageRef } from "../model/messages.ts";
import type { BoardAuthor, BoardLabels, JsonValue } from "../model/types.ts";

const labelApi = createLabels();

function isRecord(value: unknown): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const EVENT_REQUIRED_KEYS: Record<BoardEventView["type"], readonly string[]> = {
  "message.posted": [],
  "channel.created": [],
  "channel.renamed": [],
  "message.linked": [],
  "message.edited": [],
  "message.deleted": [],
  "reaction.added": ["id", "thread", "emoji", "by", "from"],
  "reaction.removed": ["id", "thread", "emoji", "by", "from"],
  "labels.changed": ["id", "thread", "set", "unset", "by"],
  "thread.synced": [],
  "message.synced": [],
  "message.files_synced": [],
  "message.sync_failed": [],
  "task.created": [],
  "task.assigned": [],
  "task.needs_changed": [],
  "task.ready": [],
  "task.claimed": [],
  "task.renewed": [],
  "task.released": [],
  "task.expired": [],
  "task.completed": [],
  "task.failed": [],
  "task.blocked": [],
  "task.unblocked": [],
  "task.canceled": [],
  "task.reopened": [],
  "actor.seen": [],
};

function isEventType(value: string): value is BoardEventView["type"] {
  return Object.hasOwn(EVENT_REQUIRED_KEYS, value);
}

function isBoardEventView(value: unknown): value is BoardEventView {
  if (!isRecord(value)) return false;
  const { cursor, type, createdAt, payload, message, actor } = value;
  if (
    typeof cursor !== "string" ||
    typeof type !== "string" ||
    typeof createdAt !== "string" ||
    !isEventType(type)
  ) {
    return false;
  }
  if (!isRecord(payload)) return false;
  for (const key of EVENT_REQUIRED_KEYS[type]) {
    if (!Object.hasOwn(payload, key)) return false;
  }
  if (message !== undefined && !isRecord(message)) return false;
  if (
    actor !== undefined &&
    (!isRecord(actor) || typeof actor.id !== "string")
  ) {
    return false;
  }
  return true;
}

/** Narrows an event to the protocol view, refusing a journal row that is not one. */
export function boardEventView(value: unknown): BoardEventView {
  if (!isBoardEventView(value)) {
    throw new Error("journal event is not a protocol board event");
  }
  return value;
}

function isLabelMap(value: unknown): value is BoardLabels {
  if (!isRecord(value)) return false;
  for (const carried of Object.values(value)) {
    if (typeof carried !== "string") return false;
  }
  return true;
}

/** What a journal row carries besides its payload, for normalizing legacy rows. */
export interface EventPayloadContext {
  /** The row's actor column, the writer for rows stored before payloads carried `by`. */
  actor: string | null;
  /** The message's thread ref, for rows whose payload doesn't carry `thread`. */
  thread: string | null;
  /** Known authors by actor id, so a legacy row recovers its principal and profile. */
  authors?: ReadonlyMap<string, BoardAuthor>;
}

function resolveAuthor(
  actorId: string,
  authors?: ReadonlyMap<string, BoardAuthor>,
): BoardAuthor {
  const known = authors?.get(actorId);
  return known
    ? { actor: known.actor, principal: known.principal, profile: known.profile }
    : { actor: actorId, principal: actorId, profile: null };
}

function protocolAuthor(value: JsonValue | undefined): BoardAuthor | null {
  if (!isRecord(value)) return null;
  if (typeof value.actor !== "string" || typeof value.principal !== "string") {
    return null;
  }
  if (value.profile !== null && typeof value.profile !== "string") return null;
  return {
    actor: value.actor,
    principal: value.principal,
    profile: value.profile,
  };
}

/** The task events the board itself writes, which name no one. */
const UNSIGNED_TASK_EVENTS: ReadonlySet<string> = new Set([
  "task.ready",
  "task.expired",
]);

/**
 * Task and edit rows, with the thread each is in and, for those stored before
 * payloads carried it, who did it. A row whose writer was never kept stays
 * without one: no name is better than a made-up one.
 */
function normalizeSignedPayload(
  type: string,
  payload: Record<string, JsonValue>,
  context: EventPayloadContext,
): JsonValue {
  const normalized = { ...payload };
  if (!Object.hasOwn(normalized, "thread") && context.thread !== null) {
    normalized.thread = context.thread;
  }
  if (
    !UNSIGNED_TASK_EVENTS.has(type) &&
    !Object.hasOwn(normalized, "by") &&
    context.actor !== null
  ) {
    const by = resolveAuthor(context.actor, context.authors);
    normalized.by = {
      actor: by.actor,
      principal: by.principal,
      profile: by.profile,
    };
  }
  if (type === "message.edited" && !Object.hasOwn(normalized, "from")) {
    normalized.from = null;
  }
  return normalized;
}

/** Rewrites stored rows into the protocol's payload shapes. */
function normalizeEventPayload(
  type: string,
  payload: JsonValue,
  context: EventPayloadContext,
): JsonValue {
  if (
    isRecord(payload) &&
    (type === "message.edited" || type.startsWith("task."))
  ) {
    return normalizeSignedPayload(type, payload, context);
  }
  if (
    type !== "labels.changed" &&
    type !== "reaction.added" &&
    type !== "reaction.removed"
  ) {
    return payload;
  }
  const normalized: Record<string, JsonValue> = isRecord(payload)
    ? { ...payload }
    : {};
  const legacyActor =
    typeof normalized.actor === "string"
      ? normalized.actor
      : (context.actor ?? "");
  const by =
    protocolAuthor(normalized.by) ??
    resolveAuthor(legacyActor, context.authors);
  delete normalized.actor;
  normalized.by = {
    actor: by.actor,
    principal: by.principal,
    profile: by.profile,
  };
  if (
    typeof normalized.thread !== "number" &&
    typeof normalized.thread !== "string" &&
    context.thread !== null
  ) {
    normalized.thread = context.thread;
  }
  if (type === "labels.changed") {
    if (isLabelMap(normalized.set)) {
      // already the protocol's delta shape
    } else if (isLabelMap(normalized.labels)) {
      normalized.set = normalized.labels;
      delete normalized.labels;
    }
    if (!Array.isArray(normalized.unset)) normalized.unset = [];
  } else {
    if (typeof normalized.from !== "string" && normalized.from !== null) {
      normalized.from = null;
    }
  }
  return normalized;
}

/** Known authors on the board, for normalizing legacy rows and attaching actors. */
export interface EventActors {
  byActor: Map<string, BoardAuthor>;
  views: Map<string, NonNullable<MessageView["author"]>>;
}

/** Who did it, the actor the event's payload names, when the board knows them. */
export function eventActor(
  payload: Record<string, JsonValue>,
  message: MessageView | null,
  actors: EventActors,
): (ActorView & { id: string }) | undefined {
  const by = payload.by;
  if (!isRecord(by) || typeof by.actor !== "string" || by.actor === "") {
    return undefined;
  }
  const id = by.actor;
  const view =
    actors.views.get(id) ??
    (message !== null && message.by.actor === id ? message.author : null);
  if (view === null) return undefined;
  return { id, ...view };
}

/**
 * A stored journal row's payload as a protocol event carries it, normalizing
 * rows written before payloads carried `by` and `thread`.
 */
export function toEventPayload(
  type: string,
  payload: JsonValue,
  context: EventPayloadContext,
  redacted = false,
): Record<string, JsonValue> {
  const view = toViewPayload(
    normalizeEventPayload(type, payload, context),
    redacted,
  );
  // A delete's event is always redacted, yet a sync still needs to know the
  // platform it came from, so as not to send the delete back there.
  if (type === "message.deleted") {
    view.from =
      isRecord(payload) && typeof payload.from === "string"
        ? payload.from
        : null;
  }
  return view;
}

/**
 * A stored journal payload as clients see it, keyed as the protocol carries it:
 * ids as refs, claim tokens stripped, backend label namespaces folded away, and
 * deleted-message fields redacted when `redacted` is true.
 */
export function toViewPayload(
  payload: JsonValue,
  redacted = false,
): Record<string, JsonValue> {
  if (!isRecord(payload)) return {};
  const view: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(payload)) {
    // A claim's token never reaches a view, nor what the board notes for
    // itself: a label change's old values, and who a task's text named.
    if (key === "token" || key === "was" || key === "mentions") continue;
    if (redacted) {
      if (key === "text" || key === "emoji" || key === "actor") {
        view[key] = "";
        continue;
      }
      if (key === "labels" || key === "set") {
        view[key] = {};
        continue;
      }
      if (key === "unset") {
        view[key] = [];
        continue;
      }
      if (key === "by") {
        view[key] = { actor: "", principal: "", profile: null };
        continue;
      }
      if (key === "from") {
        view[key] = null;
        continue;
      }
      // A task canceled by its root's delete keeps that one fixed reason:
      // it is the board's own word, not anything a caller wrote.
      if (key === "reason" && value === "deleted") {
        view[key] = value;
        continue;
      }
      if (
        key === "result" ||
        key === "reason" ||
        key === "kind" ||
        key === "origin"
      ) {
        view[key] = null;
        continue;
      }
      // Rows journaled before deletes scrubbed them still carry these.
      if (key === "attachments" || key === "links") {
        view[key] = [];
        continue;
      }
    }
    if (key === "id" || key === "re" || key === "replyTo") {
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
