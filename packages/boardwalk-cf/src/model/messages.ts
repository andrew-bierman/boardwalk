import type { BlockView, Caller, MessageView } from "@vercel/board";
import { findBlocks } from "@vercel/board/schemas";
import type {
  BoardLabels,
  AuthorBlob,
  MessageOrigin,
  ReadResult,
  TooLarge,
} from "./types.ts";
import { createLabels } from "./labels.ts";
import type { SqlRow, SqlValue } from "../storage/interface.ts";

/**
 * The per-value ceiling SQLite (and the Durable Object's storage) enforces on
 * one value: 8 MB. The guard keeps stored JSON comfortably under it, so an
 * oversized payload is refused as a typed result long before the engine could
 * fail the write underneath us.
 */
export const PAYLOAD_LIMIT_BYTES = 8 * 1024 * 1024 - 128 * 1024;

const encoder = new TextEncoder();
const labelApi = createLabels();

/** The serialized size of one JSON payload, in UTF-8 bytes. */
export function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length;
}

/**
 * The size guard: bounds message and sync-raw JSON payloads under the engine's
 * per-value cap with headroom. Oversized answers the typed refusal — it never
 * throws, and never reaches a write.
 */
export function guardJsonBytes(
  value: unknown,
  limit: number = PAYLOAD_LIMIT_BYTES,
): TooLarge | null {
  const bytes = jsonBytes(value);
  return bytes > limit ? { code: "too_large", bytes, limit } : null;
}

/** A message id as callers see it: the decimal string of the stored number. */
export function messageRef(id: number): string {
  return String(id);
}

/** The most distinct emoji one message's reactions carry. */
export const REACTION_EMOJI_MAX = 50;

const MESSAGE_REF = /^(0|[1-9][0-9]*)$/;

/**
 * Parses a caller-supplied message ref; null when it names no stored id shape.
 * Only the canonical decimal form parses — no leading zeros, nothing past the
 * safe-integer range — so a ref and the id it resolves to always compare equal.
 */
export function parseMessageRef(raw: string): number | null {
  if (!MESSAGE_REF.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

function parseJson(
  value: SqlValue | undefined,
): { ok: true; value: unknown } | null {
  if (typeof value !== "string") return null;
  try {
    return { ok: true, value: JSON.parse(value) as unknown };
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Decodes the stored author blob; null when it isn't one (the row reads as not-found). */
function decodeAuthor(raw: SqlValue | undefined): AuthorBlob | null {
  const parsed = parseJson(raw);
  if (!parsed || !isRecord(parsed.value)) return null;
  const byRecord = parsed.value.by;
  const viewRecord = parsed.value.view;
  if (!isRecord(byRecord)) return null;
  const actor = byRecord.actor;
  const principal = byRecord.principal;
  const profile = byRecord.profile;
  if (typeof actor !== "string" || typeof principal !== "string") return null;
  if (profile !== null && typeof profile !== "string") return null;
  if (viewRecord !== null && !isRecord(viewRecord)) return null;
  return {
    by: { actor, principal, profile },
    view: (viewRecord ?? null) as AuthorBlob["view"],
  };
}

function decodeLabels(raw: SqlValue | undefined): BoardLabels | null {
  const parsed = parseJson(raw);
  if (!parsed || !isRecord(parsed.value)) return null;
  for (const value of Object.values(parsed.value))
    if (typeof value !== "string") return null;
  return parsed.value as BoardLabels;
}

function decodeReactions(
  raw: SqlValue | undefined,
): Record<string, string[]> | null {
  const parsed = parseJson(raw);
  if (!parsed || !isRecord(parsed.value)) return null;
  for (const actors of Object.values(parsed.value)) {
    if (!Array.isArray(actors)) return null;
    for (const actor of actors) if (typeof actor !== "string") return null;
  }
  return parsed.value as Record<string, string[]>;
}

function decodeOrigin(raw: SqlValue | undefined): MessageOrigin | null {
  if (raw === null || raw === undefined) return null;
  const parsed = parseJson(raw);
  return parsed ? (parsed.value as MessageOrigin) : null;
}

function blocksFromText(text: string): BlockView[] {
  if (!text.includes("json#")) return [];
  const out: BlockView[] = [];
  for (const found of findBlocks(text)) {
    if (
      found.name !== undefined &&
      found.version !== undefined &&
      found.data !== undefined
    ) {
      out.push({
        schema: found.name,
        version: found.version,
        data: found.data,
      });
    }
  }
  return out;
}

/**
 * One message row → one Board message view. A row whose JSON columns don't
 * decode answers not-found: it is not a readable message, and none of that
 * throws, so one bad row never poisons its neighbors.
 */
export function rowToMessage(row: SqlRow): ReadResult<MessageView> {
  const author = decodeAuthor(row.author);
  const deleted = row.deleted === 1;
  // A tombstone's removed columns are never read: a legacy row's malformed
  // labels or reactions can't hide the tombstone or resurrect its body.
  const decodedLabels = deleted ? {} : decodeLabels(row.labels);
  const reactions = deleted ? {} : decodeReactions(row.reactions);
  if (author === null || decodedLabels === null || reactions === null) {
    return { ok: false, code: "not_found" };
  }
  const id = Number(row.id);
  const thread = Number(row.thread);
  const replyTo =
    row.reply_to === null || row.reply_to === undefined
      ? null
      : Number(row.reply_to);
  const visible = deleted ? {} : labelApi.fromStoredLabels(decodedLabels);
  const text = deleted ? "" : String(row.text);
  const from =
    row.from_key === null || row.from_key === undefined
      ? null
      : String(row.from_key);
  return {
    ok: true,
    value: {
      id: messageRef(id),
      channel: String(row.channel),
      text,
      re: id === thread ? null : messageRef(thread),
      replyTo:
        replyTo === null || replyTo === thread ? null : messageRef(replyTo),
      thread: messageRef(thread),
      labels: visible,
      reactions: deleted ? {} : reactions,
      by: author.by,
      noSync: row.no_sync === 1,
      // Origin stays readable on a tombstone: sync uses it to route the
      // delete back to the platform copy. Events and watcher views redact it.
      origin: decodeOrigin(row.origin),
      from,
      createdAt: String(row.created_at),
      editedAt:
        row.edited_at === null || row.edited_at === undefined
          ? null
          : String(row.edited_at),
      deleted,
      undelivered: {},
      attachments: [],
      links: [],
      blocks: from === null && !deleted ? blocksFromText(text) : [],
      version: Number(row.version),
      revision: Number(row.revision),
      author: author.view,
    },
  };
}

/**
 * A thread's reply order: replies record the message each follows (`after`),
 * so the order is a walk from the null slot. Replies whose predecessor is
 * missing from the set (a race the fence prevented) answer in id order at the
 * end, so nothing silently disappears.
 */
export function orderReplies(
  replies: readonly { id: number; after: number | null }[],
): { id: number; after: number | null }[] {
  const byAfter = new Map<string, { id: number; after: number | null }>();
  for (const reply of replies)
    byAfter.set(reply.after === null ? "" : String(reply.after), reply);
  const ordered: { id: number; after: number | null }[] = [];
  const seen = new Set<number>();
  let cursor: string | null = null;
  for (;;) {
    const key = cursor === null ? "" : cursor;
    const next = byAfter.get(key);
    if (!next || seen.has(next.id)) break;
    seen.add(next.id);
    ordered.push(next);
    cursor = String(next.id);
  }
  const rest = replies
    .filter((reply) => !seen.has(reply.id))
    .sort((a, b) => a.id - b.id);
  return [...ordered, ...rest];
}

/**
 * Merges a label write into a message's labels: `set` names take their values,
 * `unset` names leave, and the result keeps keys sorted so stored maps stay
 * comparable across writers.
 */
export function mergeLabels(
  current: BoardLabels,
  change: { set?: BoardLabels | null; unset?: readonly string[] | null },
): BoardLabels {
  const merged: BoardLabels = { ...current };
  for (const name of change.unset ?? []) delete merged[name];
  for (const [name, value] of Object.entries(change.set ?? {}))
    merged[name] = value;
  const sorted: BoardLabels = {};
  for (const name of Object.keys(merged).sort()) sorted[name] = merged[name]!;
  return sorted;
}

/** A tombstone reads as it was left: no text, no labels, no reactions, no blocks, no files. */
export function redactTombstone(message: MessageView): MessageView {
  return message.deleted
    ? {
        ...message,
        text: "",
        labels: {},
        reactions: {},
        blocks: [],
        attachments: [],
        links: [],
        origin: null,
      }
    : message;
}

const DERIVED_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Whether `id` is `key:<principal>:<32 hex>`. An exact prefix + 32-hex check
 * prevents a principal ID that prefixes another from matching.
 */
function isKeyIdOf(id: string, principalId: string): boolean {
  const prefix = `key:${principalId}:`;
  return (
    id.startsWith(prefix) && /^[0-9a-f]{32}$/.test(id.slice(prefix.length))
  );
}

/**
 * A request to the board as verified from an external API caller, as opposed
 * to a write the board's own code makes in-process (SelfCaller, schedule,
 * watcher, or sync engine).
 */
function fromRequest(caller: Caller): boolean {
  return "identity" in caller && (caller.origin.via?.kind ?? "api") === "api";
}

/**
 * Refusal message when a caller-supplied client id is reserved for the board's
 * own writes, another client's key, or sync imports; null when allowed.
 */
export function clientIdRefusal(
  caller: Caller,
  id: string | undefined,
  principalId: string,
): string | null {
  if (!fromRequest(caller) || id === undefined) return null;
  if (DERIVED_ID.test(id)) {
    return "id: UUIDv8s are the board's own, for the writes it makes itself";
  }
  if (id.startsWith("key:") && !isKeyIdOf(id, principalId)) {
    return `id: key:… IDs derive from a client's key, and this token's are key:${principalId}:…`;
  }
  if (id.startsWith("sync:")) {
    return "id: sync:… IDs are what sync imports, under the principal that imports them";
  }
  return null;
}
