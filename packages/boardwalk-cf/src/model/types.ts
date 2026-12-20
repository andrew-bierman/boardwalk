import type { MessageView } from "@vercel/board";

/** Any JSON value — the only shape a stored payload may take. */
export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** Board labels exactly as the protocol carries them: name → value (`""` for a bare label). */
export type BoardLabels = Record<string, string>;

/** The display card a message's author carries in views. */
export type MessageAuthorCard = NonNullable<MessageView["author"]>;

/** The message's writing identity, as views carry it (`by`). */
export type BoardAuthor = MessageView["by"];

/** Where a message came from on a platform, as views carry it. */
export type MessageOrigin = MessageView["origin"];

/** The states a task wears, as its root's `board.task` label carries too. */
export type TaskStateName =
  | "blocked"
  | "canceled"
  | "claimed"
  | "completed"
  | "failed"
  | "ready"
  | "waiting";

/**
 * The task record beside its scalars: whose it is, what holds it apart from a
 * claim, and how it ended. The claim and the needs travel in their own columns.
 */
export interface TaskRecord {
  /** The principal that made the thread a task. */
  owner: string;
  /** The actor it did that as. */
  by: string;
  /** The one actor that claims it, or null when anyone who may does. */
  for: string | null;
  /** Who last set `for` (null when unassigned). */
  assignedBy?: BoardAuthor | null;
  /** Who last set `needs` (null when unset). */
  needsBy?: BoardAuthor | null;
  /** The hold a person or a root edit puts on it, null when none. */
  blocked: { kind: string | null; reason: string } | null;
  /** What it came to, once completed. */
  result: string | null;
  /** Why it failed or was canceled. */
  reason: string | null;
}

/** An author as one stored blob: the writing identity beside its display card. */
export interface AuthorBlob {
  by: BoardAuthor;
  view: MessageAuthorCard | null;
}

/** A read that can miss: the row behind an id isn't there, or isn't a readable one. */
export type NotFound = { ok: false; code: "not_found" };

export type ReadResult<T> = { ok: true; value: T } | NotFound;

/** A payload the size guard refused before a write was attempted. */
export type TooLarge = { code: "too_large"; bytes: number; limit: number };

export type PayloadResult<T> = { ok: true; value: T } | TooLarge;

/** The only failure a cursor decode ever reports. */
export type InvalidCursor = { ok: false; code: "invalid_cursor" };

export type CursorResult<T> = { ok: true; value: T } | InvalidCursor;

/** A caller label the backend refuses: Board's reserved prefix, ours, or unencodable. */
export type LabelRefusal =
  | { code: "reserved_label"; label: string }
  | { code: "invalid_label"; label: string };

export type LabelGuardResult =
  { ok: true } | { ok: false; error: LabelRefusal };

/**
 * A fenced write that lost its race, or a claim that is over. Each code is the
 * protocol 409 the route answers with.
 * - `newer_message`: another reply already took the `after` slot this reply wanted.
 * - `label_conflict`: a label write's conditions no longer match the message.
 * - `revision_conflict`: an edit or delete at a revision something came after.
 * - `task_claimed`: a claim that races one already held, or a state that isn't claimable.
 * - `claim_lost`: a claim's write carrying an epoch and token that are over.
 */
export type Conflict =
  | { code: "newer_message"; newer: string }
  | { code: "label_conflict"; label: string }
  | { code: "revision_conflict"; revision: number }
  | { code: "task_claimed"; holder: string | null; until: string | null }
  | { code: "claim_lost" }
  | { code: "task_finished" }
  | { code: "duplicate_id" };

/** Every way a store operation can come back refused, each one typed. */
export type StoreRefusal =
  | NotFound
  | TooLarge
  | LabelRefusal
  | Conflict
  | { code: "invalid_needs" }
  | { code: "invalid_cursor" }
  | { code: "already_a_task" }
  | { code: "channel_not_found"; path: string }
  | { code: "channel_exists"; path: string };

export type StoreResult<T> =
  { ok: true; value: T } | { ok: false; refusal: StoreRefusal };

/** One journal row: the event log's unit, as stored. */
export interface JournalEntry {
  seq: number;
  type: string;
  actor: string | null;
  payload: JsonValue;
  createdAt: string;
}
