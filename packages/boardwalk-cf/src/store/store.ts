import { asc, desc, eq, gt, lte, sql } from "drizzle-orm";
import type {
  Attachment,
  ChannelView,
  LinkView,
  MessageView,
  TaskClaim,
  TaskView,
} from "@vercel/board";
import {
  decodeMessageCursor,
  decodeThreadBoundary,
  encodeMessageCursor,
  encodeThreadBoundary,
  type ThreadBoundary,
} from "../model/cursors.ts";
import {
  matchesLabelsWithRoot,
  type LabelCondition,
} from "../model/filters.ts";
import { LABELS_MAX, createLabels } from "../model/labels.ts";
import {
  extractMentionedActors,
  isOrUnder,
  wroteAsActor,
} from "../model/profiles.ts";
import { claimToken, newClaimToken } from "../tasks/leases.ts";
import {
  REACTION_EMOJI_MAX,
  guardJsonBytes,
  messageRef,
  orderReplies,
  parseMessageRef,
  rowToMessage,
} from "../model/messages.ts";
import type {
  AuthorBlob,
  BoardAuthor,
  BoardLabels,
  JournalEntry,
  JsonValue,
  NotFound,
  ReadResult,
  StoreRefusal,
  StoreResult,
  TaskRecord,
  TaskStateName,
} from "../model/types.ts";
import {
  commit,
  fenceless,
  type CommitInput,
  type CommitOutcome,
  type Tx,
} from "./commit.ts";
import { initSchema } from "./schema.ts";
import {
  channels as channelsTable,
  journal as journalTable,
  mentionedActors as mentionedActorsTable,
  messages as messagesTable,
  taskBatches as taskBatchesTable,
} from "./drizzle-schema.ts";
import { createBoardDb, type BoardDrizzleDb } from "../storage/drizzle.ts";
import type { SqlRow, SqlValue, Storage } from "../storage/interface.ts";

const TASK_LABEL = "board.task";

const NOT_FOUND: StoreRefusal = { ok: false, code: "not_found" };

const labelApi = createLabels();

/** One read's SQL: rows out of the storage, nothing more. */
type ReadSql = (query: string, ...bindings: SqlValue[]) => SqlRow[];

export interface BoardStoreOptions {
  /** The clock every stored timestamp wears. Defaults to the real one. */
  now?: () => string;
}

/**
 * One post-commit wake: the journal sequences a successful write appended.
 * Listeners run synchronously after the transaction boundary, never inside
 * it and never awaited — they carry a nudge, not data: the journal rows on
 * disk stay the only truth a listener can read them from.
 */
export type CommitListener = (journal: readonly number[]) => void;

export interface PostInput {
  channel: string;
  text: string;
  labels?: BoardLabels;
  author: AuthorBlob;
  clientId?: string | null;
  fromKey?: string | null;
  origin?: JsonValue;
  noSync?: boolean;
  attachments?: readonly Attachment[];
  links?: readonly LinkView[];
}

export interface ReplyInput extends Omit<PostInput, "labels"> {
  /** The thread's root. */
  thread: string;
  /** The message this reply follows in the thread's order; null opens the thread. */
  after: string | null;
  /** The message this reply answers; null when it answers the thread root. */
  replyTo: string | null;
  labels?: BoardLabels;
}

export interface CreateTaskInput extends PostInput {
  /** The principal the task belongs to. */
  owner: string;
  /** The task roots this one waits for. */
  needs?: readonly string[];
  /** The one actor that may claim it, or null for anyone who may. */
  for?: string | null;
  /** Claims it as it's made; takes `token` and `leaseSeconds` with it. */
  claim?: boolean;
  token?: string;
  leaseSeconds?: number;
}

export interface CreateTasksItemInput {
  text: string;
  labels?: BoardLabels;
  noSync?: boolean;
  attachments?: readonly Attachment[];
  needs?: readonly (
    { kind: "id"; ref: string } | { kind: "key"; index: number }
  )[];
  for?: string | null;
}

export interface CreateTasksInput {
  channel: string;
  author: AuthorBlob;
  owner: string;
  clientId?: string | null;
  request?: string | null;
  tasks: readonly CreateTasksItemInput[];
}

export interface BatchRecord {
  principal: string;
  actor: string;
  request: string | null;
  tasks: MessageView[];
}

export interface ClaimTaskInput {
  token: string;
  actor: string;
  leaseSeconds: number;
  /** Who claims it, as the event's payload names them. */
  by?: AuthorBlob["by"];
}

export interface FencedTaskInput {
  epoch: number;
  token: string;
  /** Who writes with the claim, as the event's payload names them. */
  by?: AuthorBlob["by"];
}

export interface RenewTaskInput extends FencedTaskInput {
  leaseSeconds: number;
  /** The claim holder, as journal rows carry who did it. */
  actor?: string;
}

export interface CompleteTaskInput extends FencedTaskInput {
  result?: string;
}

export interface BlockTaskInput {
  epoch?: number;
  token?: string;
  kind?: string | null;
  reason: string;
  /** The holder, when a claim's write blocks it. */
  actor?: string;
  /** Who blocks it, as the event's payload names them. */
  by?: AuthorBlob["by"];
}

export interface ThreadSummary {
  message: MessageView;
  replies: number;
  last: MessageView | null;
}

/** Escapes a lowercased substring as an FTS5 trigram literal phrase query. */
function ftsTrigramQuery(needle: string): string {
  return `"${needle.replaceAll('"', '""')}"`;
}

/** Whether a string contains at least three Unicode codepoints (FTS5 trigram minimum). */
function hasMinTrigramLength(value: string): boolean {
  let count = 0;
  for (const _ of value) {
    count += 1;
    if (count >= 3) return true;
  }
  return false;
}

export interface ThreadsPageOptions {
  channel?: string;
  /** When true, `channel` matches `channel` itself and every channel under `${channel}/`. */
  channelSubtree?: boolean;
  /** Readable-channel predicate; omitted allows every channel. */
  readable?: (channel: string) => boolean;
  /** The boundary the page reads back before, as a page's `older` carries it. */
  boundary?: string;
  /** The boundary or message id the page reads on from. */
  after?: string;
  /** One thread's root or one reply id: root scopes to its thread, reply scopes to that reply. */
  re?: string;
  /** One thread's root, for a read held to a single thread. */
  thread?: string;
  /** Case-insensitive substring text search (accelerated via `messages_fts` when >= 3 chars). */
  text?: string;
  /** Message author filter predicate, evaluated per live message. */
  by?: (author: AuthorBlob) => boolean;
  /** Message mention filter predicate, evaluated per live message text. */
  mentions?: (text: string) => boolean;
  /** Message source filter: `"board"` (from_key IS NULL) or exact sync key. */
  from?: string;
  /** Label conditions one of the thread's live messages (or its live root) must meet; null requires presence. */
  labels?: ReadonlyArray<LabelCondition>;
  limit?: number;
}

export interface ThreadsPage {
  threads: ThreadSummary[];
  /** Where the next page reads on from, as `boundary`. */
  cursor: string | null;
  /** The boundary for the threads last active before this page's, null when none follow. */
  older: string | null;
}

export interface ChannelsPageResult {
  channels: ChannelView[];
  /** The path the next page reads on from, as `after`; null when none follow. */
  next: string | null;
}

/**
 * A write refused at a per-message count cap. Only a write that asks to be
 * capped answers one, so every other caller keeps the plain store refusals.
 */
export type LimitRefusal =
  | { code: "too_many_labels"; count: number; limit: number }
  | { code: "too_many_reactions"; count: number; limit: number };

/** What a capped write answers: the store's refusals, or the cap's own. */
export type CappedStoreResult<T> =
  { ok: true; value: T } | { ok: false; refusal: StoreRefusal | LimitRefusal };

export interface ReactInput {
  emoji: string;
  remove?: boolean;
  actor: string;
  by?: BoardAuthor;
  from?: string | null;
}

export interface LabelWriteInput {
  set?: BoardLabels;
  unset?: readonly string[];
  if?: Record<string, string | null>;
  actor: string;
  by?: BoardAuthor;
}

function refused<T>(refusal: StoreRefusal): StoreResult<T> {
  return { ok: false, refusal };
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isSafeInteger(limit) || limit <= 0)
    return 50;
  return Math.min(limit, 500);
}

function decodeStoredJson(value: SqlValue): unknown | undefined {
  if (typeof value !== "string") return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Rewrites one stored journal payload that targets a deleted message so no
 * deleted body text, labels, reactions, or task result survives in the log.
 * Answers null when the payload targets another message or is already clean.
 * The delete's own row keeps `from`: it is a sync key, not body, and what
 * stops the platform the delete came from being sent it back.
 */
function scrubJournalPayloadForMessage(
  type: string,
  rawPayload: string,
  numericId: number,
): string | null {
  const parsed = decodeStoredJson(rawPayload);
  if (!isRecord(parsed)) return null;
  const targetsMessage =
    parsed.id === numericId ||
    parsed.id === String(numericId) ||
    parsed.message_id === numericId ||
    parsed.message_id === String(numericId);
  if (!targetsMessage) return null;
  const scrubbed: Record<string, unknown> = { ...parsed };
  let changed = false;
  for (const key of ["text", "emoji", "actor"] as const) {
    if (Object.hasOwn(scrubbed, key) && scrubbed[key] !== "") {
      scrubbed[key] = "";
      changed = true;
    }
  }
  if (Object.hasOwn(scrubbed, "by")) {
    const by = scrubbed.by;
    if (
      !isRecord(by) ||
      by.actor !== "" ||
      by.principal !== "" ||
      by.profile !== null
    ) {
      scrubbed.by = { actor: "", principal: "", profile: null };
      changed = true;
    }
  }
  if (
    type !== "message.deleted" &&
    Object.hasOwn(scrubbed, "from") &&
    scrubbed.from !== null
  ) {
    scrubbed.from = null;
    changed = true;
  }
  for (const key of ["labels", "set", "was"] as const) {
    if (Object.hasOwn(scrubbed, key)) {
      const labels = scrubbed[key];
      if (!isRecord(labels) || Object.keys(labels).length > 0) {
        scrubbed[key] = {};
        changed = true;
      }
    }
  }
  if (Array.isArray(scrubbed.mentions) && scrubbed.mentions.length > 0) {
    scrubbed.mentions = [];
    changed = true;
  }
  if (Array.isArray(scrubbed.unset) && scrubbed.unset.length > 0) {
    scrubbed.unset = [];
    changed = true;
  }
  for (const key of ["result", "reason", "kind", "origin"] as const) {
    if (Object.hasOwn(scrubbed, key) && scrubbed[key] !== null) {
      scrubbed[key] = null;
      changed = true;
    }
  }
  for (const key of ["attachments", "links"] as const) {
    if (Object.hasOwn(scrubbed, key)) {
      const list = scrubbed[key];
      if (!Array.isArray(list) || list.length > 0) {
        scrubbed[key] = [];
        changed = true;
      }
    }
  }
  return changed ? JSON.stringify(scrubbed) : null;
}

/** The payload's `by`, for a write whose caller says who did it. */
function byOfWrite(
  by: AuthorBlob["by"] | undefined,
): Record<string, JsonValue> {
  return by === undefined ? {} : { by };
}

/** The author a label or reaction write carries: the caller's identity when given. */
function authorOfWrite(
  actor: string,
  by: BoardAuthor | undefined,
): BoardAuthor {
  return by ?? { actor, principal: actor, profile: null };
}

/** Decodes a stored author blob; null when it isn't one. */
function decodeStoredAuthor(value: SqlValue): AuthorBlob | null {
  const parsed = decodeStoredJson(value);
  if (!isRecord(parsed)) return null;
  const by = parsed.by;
  const view = parsed.view;
  if (!isRecord(by)) return null;
  const actor = by.actor;
  const principal = by.principal;
  const profile = by.profile;
  if (typeof actor !== "string" || typeof principal !== "string") return null;
  if (profile !== null && typeof profile !== "string") return null;
  if (view !== null && !isRecord(view)) return null;
  return {
    by: { actor, principal, profile },
    view: (view ?? null) as AuthorBlob["view"],
  };
}

/**
 * The board's storage core. Every byte of board state lives in the SQLite
 * storage it was built over — messages and their threads, tasks and their
 * waits, the journal that is the only event truth, channels, watchers, sync
 * records, and the inbox. All writes go through the claim-then-write commit,
 * so the transaction is the only arbiter anything needs. A lease whose end has
 * passed reads as no claim at all: expiry is derived, never written on a read.
 */
export class BoardStore {
  private readonly now: () => string;
  private readonly db: BoardDrizzleDb;
  private readonly commitListeners = new Set<CommitListener>();
  /** Journal rows whose wakes wait for the writes grouped around them to land. */
  private heldWakes: number[] | null = null;

  constructor(
    private readonly storage: Storage,
    options: BoardStoreOptions = {},
  ) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.db = createBoardDb(storage);
    initSchema(storage);
  }

  /** Closes the underlying database when it can be closed (the shim can). */
  close(): void {
    const closable = this.storage as Partial<{ close(): void }>;
    closable.close?.();
  }

  // ── messages ────────────────────────────────────────────────────────────

  post(input: PostInput): StoreResult<MessageView> {
    const guarded = labelApi.guardCallerLabels(input.labels ?? {});
    if (!guarded.ok) return refused(guarded.error);
    const tooLarge = this.guardPayload(input.text, input.labels, input.origin);
    if (tooLarge) return refused(tooLarge);
    return this.map(
      this.run({
        claim: fenceless,
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          const id = tx.nextId("message");
          this.insertMessage(tx, id, id, null, null, null, input, 1, 1);
          tx.run(
            "INSERT INTO channels (path) VALUES (?) ON CONFLICT(path) DO NOTHING",
            input.channel,
          );
          tx.run(
            "UPDATE channels SET messages = messages + 1, threads = threads + 1, last_index = ? WHERE path = ?",
            id,
            input.channel,
          );
          tx.journal("message.posted", input.author.by.actor, {
            id,
            channel: input.channel,
            text: input.text,
            re: null,
            replyTo: null,
            thread: id,
            labels: labelApi.toStoredLabels(input.labels ?? {}),
            noSync: input.noSync ?? false,
            by: input.author.by,
            origin: input.origin ?? null,
            from: input.fromKey ?? null,
          });
          return this.readIn(tx, id);
        },
      }),
    );
  }

  reply(input: ReplyInput): StoreResult<MessageView> {
    const guarded = labelApi.guardCallerLabels(input.labels ?? {});
    if (!guarded.ok) return refused(guarded.error);
    const threadId = parseMessageRef(input.thread);
    if (threadId === null) return refused(NOT_FOUND);
    const afterId = input.after === null ? null : parseMessageRef(input.after);
    if (input.after !== null && afterId === null) return refused(NOT_FOUND);
    const replyToParsed =
      input.replyTo === null ? null : parseMessageRef(input.replyTo);
    if (input.replyTo !== null && replyToParsed === null)
      return refused(NOT_FOUND);
    const replyToId = replyToParsed === threadId ? null : replyToParsed;
    const tooLarge = this.guardPayload(input.text, input.labels, input.origin);
    if (tooLarge) return refused(tooLarge);
    return this.map(
      this.run({
        claim: {
          query: "SELECT id FROM messages WHERE id = ?",
          args: [threadId],
        },
        conflict: () => NOT_FOUND,
        // A deleted root keeps its thread: what was said there stays, and more can be.
        apply: (tx) => {
          const holder = tx
            .rows(
              "SELECT id FROM messages WHERE thread = ? AND after IS ? AND id != thread LIMIT 1",
              threadId,
              afterId,
            )
            .map((row) => Number(row.id))[0];
          if (holder !== undefined)
            return {
              ok: false,
              conflict: { code: "newer_message", newer: messageRef(holder) },
            };
          const id = tx.nextId("message");
          this.insertMessage(
            tx,
            id,
            threadId,
            afterId ?? threadId,
            afterId,
            replyToId,
            input,
            1,
            1,
          );
          tx.run(
            "UPDATE channels SET messages = messages + 1, last_index = ? WHERE path = ?",
            id,
            input.channel,
          );
          tx.journal("message.posted", input.author.by.actor, {
            id,
            channel: input.channel,
            text: input.text,
            re: threadId,
            replyTo: replyToId,
            thread: threadId,
            labels: labelApi.toStoredLabels(input.labels ?? {}),
            noSync: input.noSync ?? false,
            by: input.author.by,
            origin: input.origin ?? null,
            from: input.fromKey ?? null,
          });
          return this.readIn(tx, id);
        },
      }),
    );
  }

  edit(
    id: string,
    input: {
      text: string;
      revision?: number;
      actor: string;
      principal?: string;
      /** Who edits it, as the event's payload names them. */
      by?: AuthorBlob["by"];
      /** The sync key the edit came from, or null for one made on the board. */
      from?: string | null;
    },
  ): StoreResult<MessageView> {
    const numeric = parseMessageRef(id);
    if (numeric === null) return refused(NOT_FOUND);
    const tooLarge = guardJsonBytes({ text: input.text });
    if (tooLarge) return refused(tooLarge);
    return this.map(
      this.run({
        claim:
          input.revision === undefined
            ? { query: "SELECT id FROM messages WHERE id = ?", args: [numeric] }
            : {
                query: "SELECT id FROM messages WHERE id = ? AND revision = ?",
                args: [numeric, input.revision],
              },
        conflict: (tx) => this.revisionConflict(tx.rows, numeric),
        apply: (tx) => {
          if (this.isDeleted(tx.rows, numeric))
            return { ok: false, conflict: NOT_FOUND };
          tx.run(
            "UPDATE messages SET text = ?, version = version + 1, revision = revision + 1, edited_at = ? WHERE id = ?",
            input.text,
            this.now(),
            numeric,
          );
          tx.run("DELETE FROM messages_fts WHERE rowid = ?", numeric);
          tx.run(
            "INSERT INTO messages_fts (rowid, text) VALUES (?, ?)",
            numeric,
            input.text.toLowerCase(),
          );
          tx.journal("message.edited", input.actor, {
            id: numeric,
            text: input.text,
            ...byOfWrite(input.by),
            from: input.from ?? null,
          });
          const taskRow = this.taskRow(tx.rows, numeric);
          if (taskRow) {
            const state = String(taskRow.state);
            const finished =
              state === "completed" ||
              state === "failed" ||
              state === "canceled";
            const record = this.taskRecordOf(taskRow);
            const isOwner =
              input.principal !== undefined &&
              input.actor === input.principal &&
              input.principal === record.owner;
            const isCreatorProfile = isOrUnder(input.actor, record.by);
            // One that is held already keeps the hold it has, and its reason.
            if (
              !finished &&
              state !== "blocked" &&
              !isOwner &&
              !isCreatorProfile
            ) {
              const reason = "root message edited";
              tx.run(
                "UPDATE task_state SET state = 'blocked', epoch = epoch + 1, claim_token = NULL, claim_until = NULL, claim_holder = NULL, data = ? WHERE message_id = ?",
                JSON.stringify({
                  ...record,
                  blocked: { kind: "edited", reason },
                }),
                numeric,
              );
              this.bumpTaskLabel(tx, numeric, "blocked");
              tx.journal("task.blocked", input.actor, {
                id: numeric,
                kind: "edited",
                reason,
                state: "blocked",
                ...byOfWrite(input.by),
              });
            }
          }
          return this.readIn(tx, numeric);
        },
      }),
    );
  }

  deleteMessage(
    id: string,
    input: {
      revision?: number;
      actor: string;
      /** The sync key a platform's own delete came in from. */
      from?: string | null;
    },
  ): StoreResult<MessageView> {
    const numeric = parseMessageRef(id);
    if (numeric === null) return refused(NOT_FOUND);
    return this.map(
      this.run({
        claim:
          input.revision === undefined
            ? { query: "SELECT id FROM messages WHERE id = ?", args: [numeric] }
            : {
                query: "SELECT id FROM messages WHERE id = ? AND revision = ?",
                args: [numeric, input.revision],
              },
        conflict: (tx) => this.revisionConflict(tx.rows, numeric),
        apply: (tx) => {
          const row = tx.rows(
            "SELECT deleted, thread FROM messages WHERE id = ?",
            numeric,
          )[0];
          if (!row || row.deleted === 1)
            return { ok: false, conflict: NOT_FOUND };
          tx.run(
            "UPDATE messages SET text = '', labels = '{}', reactions = '{}', deleted = 1, version = version + 1, revision = revision + 1 WHERE id = ?",
            numeric,
          );
          this.scrubDeletedMessageArtifacts(tx, numeric);
          // A deleted root takes its open task with it: nothing can claim or
          // wait on work whose instructions are gone. The label is not bumped,
          // because the delete just cleared the message's labels. A finished
          // task keeps its state, but any result or reason it had stored is
          // deleted body too, so it is dropped from the task row as well.
          const task = this.taskRow(tx.rows, numeric);
          if (task) {
            const state = String(task.state);
            if (state !== "completed" && state !== "canceled") {
              tx.run(
                "UPDATE task_state SET state = 'canceled', claim_token = NULL, claim_until = NULL, claim_holder = NULL, data = ? WHERE message_id = ?",
                JSON.stringify({
                  ...this.taskRecordOf(task),
                  blocked: null,
                  result: null,
                  reason: "deleted",
                }),
                numeric,
              );
              tx.journal("task.canceled", input.actor, {
                id: numeric,
                reason: "deleted",
                state: "canceled",
              });
            } else {
              tx.run(
                "UPDATE task_state SET data = ? WHERE message_id = ?",
                JSON.stringify({
                  ...this.taskRecordOf(task),
                  blocked: null,
                  result: null,
                  reason: null,
                }),
                numeric,
              );
            }
          }
          tx.journal("message.deleted", input.actor, {
            id: numeric,
            thread: Number(row.thread),
            from: input.from ?? null,
          });
          return this.readIn(tx, numeric);
        },
      }),
    );
  }

  /**
   * Re-scrubs an already-deleted tombstone written before delete-time
   * scrubbing existed: blanks the stored body and rewrites its journal
   * payloads. A no-op for a clean tombstone, and never changes version,
   * revision, or journal rows.
   */
  scrubDeletedMessage(id: string): StoreResult<MessageView> {
    const numeric = parseMessageRef(id);
    if (numeric === null) return refused(NOT_FOUND);
    return this.map(
      this.run({
        claim: {
          query: "SELECT id FROM messages WHERE id = ? AND deleted = 1",
          args: [numeric],
        },
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          tx.run(
            "UPDATE messages SET text = '', labels = '{}', reactions = '{}' WHERE id = ?",
            numeric,
          );
          this.scrubDeletedMessageArtifacts(tx, numeric);
          const task = this.taskRow(tx.rows, numeric);
          if (task) {
            const state = String(task.state);
            const record = this.taskRecordOf(task);
            tx.run(
              "UPDATE task_state SET data = ? WHERE message_id = ?",
              JSON.stringify({
                ...record,
                blocked: null,
                result: null,
                reason:
                  state === "canceled" && record.reason === "deleted"
                    ? "deleted"
                    : null,
              }),
              numeric,
            );
          }
          return this.readIn(tx, numeric);
        },
      }),
    );
  }

  /** Drops a deleted message's search, attachment, and journal body traces. */
  private scrubDeletedMessageArtifacts(tx: Tx, numeric: number): void {
    tx.run("DELETE FROM messages_fts WHERE rowid = ?", numeric);
    tx.run("DELETE FROM message_attachments WHERE message_id = ?", numeric);
    tx.run("DELETE FROM message_links WHERE message_id = ?", numeric);
    tx.run(
      "DELETE FROM message_link_attachments WHERE message_id = ?",
      numeric,
    );
    const journalRows = tx.rows(
      "SELECT seq, type, payload FROM journal WHERE payload LIKE ?",
      `%${numeric}%`,
    );
    for (const journalRow of journalRows) {
      if (typeof journalRow.payload !== "string") continue;
      const scrubbed = scrubJournalPayloadForMessage(
        String(journalRow.type),
        journalRow.payload,
        numeric,
      );
      if (scrubbed === null) continue;
      tx.run(
        "UPDATE journal SET payload = ? WHERE seq = ?",
        scrubbed,
        Number(journalRow.seq),
      );
    }
  }

  /** Replaces a non-deleted message's external link snapshots and linked file refs. */
  setMessageLinks(
    id: string,
    links: readonly LinkView[],
  ): StoreResult<MessageView> {
    const numeric = parseMessageRef(id);
    if (numeric === null) return refused(NOT_FOUND);
    const tooLarge = guardJsonBytes(links);
    if (tooLarge) return refused(tooLarge);
    return this.map(
      this.run({
        claim: {
          query: "SELECT id FROM messages WHERE id = ?",
          args: [numeric],
        },
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          if (this.isDeleted(tx.rows, numeric)) {
            return { ok: false, conflict: NOT_FOUND };
          }
          this.writeLinksInTx(tx, numeric, links);
          return this.readIn(tx, numeric);
        },
      }),
    );
  }

  /**
   * Adds or removes one actor's reaction. A capped write refuses an emoji the
   * message doesn't carry yet once it holds `REACTION_EMOJI_MAX` distinct
   * ones; joining an emoji already there, and removing, always go through.
   */
  react(
    id: string,
    input: ReactInput & { capped: true },
  ): CappedStoreResult<MessageView>;
  react(id: string, input: ReactInput): StoreResult<MessageView>;
  react(
    id: string,
    input: ReactInput & { capped?: boolean },
  ): CappedStoreResult<MessageView> {
    const numeric = parseMessageRef(id);
    if (numeric === null) return refused(NOT_FOUND);
    return this.mapCapped(
      this.run<StoreRefusal | LimitRefusal, MessageView>({
        claim: {
          query: "SELECT id FROM messages WHERE id = ?",
          args: [numeric],
        },
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          if (this.isDeleted(tx.rows, numeric))
            return { ok: false, conflict: NOT_FOUND };
          const thread = this.threadOf(tx.rows, numeric);
          const reactions = this.storedReactions(tx.rows, numeric);
          const held = Object.hasOwn(reactions, input.emoji);
          const distinct = Object.keys(reactions).length;
          if (
            input.capped === true &&
            !input.remove &&
            !held &&
            distinct >= REACTION_EMOJI_MAX
          ) {
            return {
              ok: false,
              conflict: {
                code: "too_many_reactions",
                count: distinct,
                limit: REACTION_EMOJI_MAX,
              },
            };
          }
          const actors = held ? (reactions[input.emoji] ?? []) : [];
          const next = input.remove
            ? actors.filter((actor) => actor !== input.actor)
            : actors.includes(input.actor)
              ? actors
              : [...actors, input.actor];
          const updated = { ...reactions, [input.emoji]: next };
          if (next.length === 0) delete updated[input.emoji];
          tx.run(
            "UPDATE messages SET reactions = ?, version = version + 1 WHERE id = ?",
            JSON.stringify(updated),
            numeric,
          );
          tx.journal(
            input.remove ? "reaction.removed" : "reaction.added",
            input.actor,
            {
              id: numeric,
              thread: messageRef(thread),
              emoji: input.emoji,
              by: authorOfWrite(input.actor, input.by),
              from: input.from ?? null,
            },
          );
          return this.readIn(tx, numeric);
        },
      }),
    );
  }

  /**
   * Sets and unsets labels on one message. The merged map is always held
   * under the payload size guard. A capped write also refuses one that would
   * leave more than `LABELS_MAX` caller-writable labels, unless it adds none:
   * a message already over the cap can still shed labels.
   */
  setLabels(
    id: string,
    input: LabelWriteInput & { capped: true },
  ): CappedStoreResult<MessageView>;
  setLabels(id: string, input: LabelWriteInput): StoreResult<MessageView>;
  setLabels(
    id: string,
    input: LabelWriteInput & { capped?: boolean },
  ): CappedStoreResult<MessageView> {
    const numeric = parseMessageRef(id);
    if (numeric === null) return refused(NOT_FOUND);
    const guarded = labelApi.guardCallerLabels(input.set ?? {});
    if (!guarded.ok) return refused(guarded.error);
    for (const name of input.unset ?? []) {
      const labelRefusal = labelApi.guardCallerLabel(name);
      if (labelRefusal) return refused(labelRefusal);
    }
    return this.mapCapped(
      this.run<StoreRefusal | LimitRefusal, MessageView>({
        claim: {
          query: "SELECT id FROM messages WHERE id = ?",
          args: [numeric],
        },
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          if (this.isDeleted(tx.rows, numeric))
            return { ok: false, conflict: NOT_FOUND };
          const stored = this.storedLabelsMap(tx.rows, numeric);
          for (const [name, expected] of Object.entries(input.if ?? {})) {
            const actual = Object.hasOwn(stored, name)
              ? (stored[name] ?? "")
              : null;
            if (actual !== expected)
              return {
                ok: false,
                conflict: { code: "label_conflict", label: name },
              };
          }
          const merged = this.mergeTaskLabel(
            stored,
            input.set ?? {},
            input.unset ?? [],
            this.taskStateName(tx.rows, numeric),
          );
          const tooLarge = guardJsonBytes(merged);
          if (tooLarge) return { ok: false, conflict: tooLarge };
          if (input.capped === true) {
            const count = labelApi.countCallerLabels(merged);
            if (
              count > LABELS_MAX &&
              count > labelApi.countCallerLabels(stored)
            ) {
              return {
                ok: false,
                conflict: {
                  code: "too_many_labels",
                  count,
                  limit: LABELS_MAX,
                },
              };
            }
          }
          tx.run(
            "UPDATE messages SET labels = ?, version = version + 1 WHERE id = ?",
            JSON.stringify(merged),
            numeric,
          );
          tx.journal("labels.changed", input.actor, {
            id: numeric,
            thread: messageRef(this.threadOf(tx.rows, numeric)),
            set: { ...(input.set ?? {}) },
            unset: [...(input.unset ?? [])],
            // What the touched labels were, so a filter that matched before
            // the change still hears of it. No view shows it.
            was: Object.fromEntries(
              [
                ...new Set([
                  ...Object.keys(input.set ?? {}),
                  ...(input.unset ?? []),
                ]),
              ]
                .filter((name) => Object.hasOwn(stored, name))
                .map((name) => [name, stored[name] ?? ""]),
            ),
            by: authorOfWrite(input.actor, input.by),
          });
          return this.readIn(tx, numeric);
        },
      }),
    );
  }

  // ── tasks ───────────────────────────────────────────────────────────────

  createTask(
    input: CreateTaskInput,
  ): StoreResult<{ message: MessageView; claim: TaskClaim | null }> {
    const guarded = labelApi.guardCallerLabels(input.labels ?? {});
    if (!guarded.ok) return refused(guarded.error);
    const tooLarge = this.guardPayload(input.text, input.labels, input.origin);
    if (tooLarge) return refused(tooLarge);
    const needs = this.parseNeeds(input.needs, null);
    if (needs === null) return refused({ code: "invalid_needs" });
    const claim = input.claim === true;
    const rawToken = claim ? newClaimToken(input.token) : null;
    const tokenHash = rawToken === null ? null : claimToken(rawToken);
    const until = claim ? this.leaseUntil(input.leaseSeconds ?? 0) : null;

    return this.map(
      this.run({
        claim: fenceless,
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          if (input.clientId !== undefined && input.clientId !== null) {
            const batch = tx.rows(
              "SELECT id FROM task_batches WHERE id = ?",
              input.clientId,
            )[0];
            if (batch !== undefined) {
              return { ok: false, conflict: { code: "duplicate_id" } };
            }
          }
          // The whole task is one write: its root, its state, its waits, and
          // its event land together or not at all.
          const checkedNeeds = this.evaluateNeeds(tx.rows, needs);
          if (!checkedNeeds.valid) {
            return { ok: false, conflict: { code: "invalid_needs" } };
          }
          const id = tx.nextId("message");
          const epoch = claim ? 1 : 0;
          const needsMet = checkedNeeds.met;
          // A task with needs starts waiting, then transitions to ready if its
          // needs are already met.
          const initialState: TaskStateName =
            needs.length > 0 ? "waiting" : claim ? "claimed" : "ready";
          const state: TaskStateName =
            needs.length > 0 && needsMet
              ? claim
                ? "claimed"
                : "ready"
              : initialState;
          this.insertMessage(
            tx,
            id,
            id,
            null,
            null,
            null,
            {
              ...input,
              labels: this.mergeTaskLabel(
                labelApi.toStoredLabels(input.labels ?? {}),
                {},
                [],
                state,
              ),
            },
            1,
            1,
          );
          tx.run(
            "INSERT INTO channels (path) VALUES (?) ON CONFLICT(path) DO NOTHING",
            input.channel,
          );
          tx.run(
            "UPDATE channels SET messages = messages + 1, threads = threads + 1, last_index = ? WHERE path = ?",
            id,
            input.channel,
          );
          tx.run(
            "INSERT INTO task_state (message_id, state, epoch, claim_token, claim_until, claim_holder, assignee, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            id,
            state,
            epoch,
            tokenHash,
            until,
            claim ? input.author.by.actor : null,
            input.for ?? null,
            JSON.stringify(
              this.taskRecord(
                input.owner,
                input.author.by.actor,
                input.author.by,
                needs.length > 0 ? input.author.by : null,
              ),
            ),
          );
          for (const need of needs) {
            tx.run(
              "INSERT INTO task_needs (message_id, needs_id) VALUES (?, ?)",
              id,
              need,
            );
          }
          tx.journal("task.created", input.author.by.actor, {
            id,
            channel: input.channel,
            thread: id,
            mentions: extractMentionedActors(input.text),
            state: initialState,
            needs,
            for: input.for ?? null,
            by: input.author.by,
            ...(claim ? { epoch, until } : {}),
          });
          if (needs.length > 0 && needsMet)
            tx.journal("task.ready", null, {
              id,
              state: "ready",
              for: input.for ?? null,
            });
          const message = this.readIn(tx, id);
          if (!message.ok) return message;
          return {
            ok: true,
            value: {
              message: message.value,
              claim:
                claim && rawToken !== null && until !== null
                  ? { epoch, token: rawToken, until }
                  : null,
            },
          };
        },
      }),
    );
  }

  /** Creates a batch of tasks atomically in one transaction. */
  createTasks(
    input: CreateTasksInput,
  ): StoreResult<{ reused: boolean; tasks: MessageView[] }> {
    const parsedNeeds: (
      { kind: "id"; ref: number } | { kind: "key"; index: number }
    )[][] = [];
    const externalNeeds: number[] = [];
    for (const item of input.tasks) {
      const guarded = labelApi.guardCallerLabels(item.labels ?? {});
      if (!guarded.ok) return refused(guarded.error);
      const tooLarge = this.guardPayload(item.text, item.labels);
      if (tooLarge) return refused(tooLarge);
      const itemNeeds: (
        { kind: "id"; ref: number } | { kind: "key"; index: number }
      )[] = [];
      for (const need of item.needs ?? []) {
        if (need.kind === "id") {
          const numeric = parseMessageRef(need.ref);
          if (numeric === null) return refused({ code: "invalid_needs" });
          itemNeeds.push({ kind: "id", ref: numeric });
          if (!externalNeeds.includes(numeric)) externalNeeds.push(numeric);
        } else {
          if (need.index < 0 || need.index >= input.tasks.length) {
            return refused({ code: "invalid_needs" });
          }
          itemNeeds.push({ kind: "key", index: need.index });
        }
      }
      parsedNeeds.push(itemNeeds);
    }

    return this.map(
      this.run({
        claim: fenceless,
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          const clientId = input.clientId ?? null;
          if (clientId !== null) {
            const existingBatch = tx.rows(
              "SELECT principal, actor, request, task_ids FROM task_batches WHERE id = ?",
              clientId,
            )[0];
            if (existingBatch !== undefined) {
              const maker = {
                actor: String(existingBatch.actor ?? existingBatch.principal),
                principal: String(existingBatch.principal),
              };
              if (
                !wroteAsActor(
                  { actorId: input.author.by.actor, principalId: input.owner },
                  maker,
                )
              ) {
                return { ok: false, conflict: { code: "duplicate_id" } };
              }
              if (
                input.request !== undefined &&
                input.request !== null &&
                existingBatch.request !== input.request
              ) {
                return { ok: false, conflict: { code: "duplicate_id" } };
              }
              const taskIds = JSON.parse(
                String(existingBatch.task_ids),
              ) as number[];
              const tasks = this.readBatchIn(tx, taskIds);
              if (!tasks.ok) return tasks;
              return {
                ok: true,
                value: { reused: true as boolean, tasks: tasks.value },
              };
            }
            const existingClient = tx.rows(
              "SELECT id FROM messages WHERE client = ? LIMIT 1",
              clientId,
            )[0];
            if (existingClient !== undefined) {
              return { ok: false, conflict: { code: "duplicate_id" } };
            }
          }

          const checkedExternal = this.evaluateNeeds(tx.rows, externalNeeds);
          if (!checkedExternal.valid) {
            return { ok: false, conflict: { code: "invalid_needs" } };
          }
          const stateById = checkedExternal.states;

          const ids = input.tasks.map(() => tx.nextId("message"));
          const lastId = ids[ids.length - 1];
          if (lastId !== undefined) {
            tx.run(
              "INSERT INTO channels (path) VALUES (?) ON CONFLICT(path) DO NOTHING",
              input.channel,
            );
            tx.run(
              "UPDATE channels SET messages = messages + ?, threads = threads + ?, last_index = ? WHERE path = ?",
              ids.length,
              ids.length,
              lastId,
              input.channel,
            );
          }

          for (let at = 0; at < input.tasks.length; at++) {
            const item = input.tasks[at]!;
            const id = ids[at]!;
            const needs: number[] = [];
            for (const entry of parsedNeeds[at] ?? []) {
              const resolved =
                entry.kind === "id" ? entry.ref : ids[entry.index]!;
              if (resolved === id) {
                return { ok: false, conflict: { code: "invalid_needs" } };
              }
              if (!needs.includes(resolved)) needs.push(resolved);
            }
            const needsMet = needs.every(
              (need) => stateById.get(need) === "completed",
            );
            const initialState: TaskStateName =
              needs.length > 0 ? "waiting" : "ready";
            const finalState: TaskStateName =
              needs.length > 0 && needsMet ? "ready" : initialState;
            stateById.set(id, finalState);

            this.insertMessage(
              tx,
              id,
              id,
              null,
              null,
              null,
              {
                channel: input.channel,
                text: item.text,
                author: input.author,
                clientId: null,
                noSync: item.noSync ?? false,
                attachments: item.attachments,
                labels: this.mergeTaskLabel(
                  labelApi.toStoredLabels(item.labels ?? {}),
                  {},
                  [],
                  finalState,
                ),
              },
              1,
              1,
            );
            tx.run(
              "INSERT INTO task_state (message_id, state, epoch, claim_token, claim_until, claim_holder, assignee, data) VALUES (?, ?, 0, NULL, NULL, NULL, ?, ?)",
              id,
              finalState,
              item.for ?? null,
              JSON.stringify(
                this.taskRecord(
                  input.owner,
                  input.author.by.actor,
                  input.author.by,
                  needs.length > 0 ? input.author.by : null,
                ),
              ),
            );
            for (const need of needs) {
              tx.run(
                "INSERT INTO task_needs (message_id, needs_id) VALUES (?, ?)",
                id,
                need,
              );
            }
            tx.journal("task.created", input.author.by.actor, {
              id,
              channel: input.channel,
              thread: id,
              mentions: extractMentionedActors(item.text),
              state: initialState,
              needs,
              for: item.for ?? null,
              by: input.author.by,
            });
            if (needs.length > 0 && needsMet) {
              tx.journal("task.ready", null, {
                id,
                state: "ready",
                for: item.for ?? null,
              });
            }
          }

          if (clientId !== null) {
            tx.run(
              "INSERT INTO task_batches (id, actor, principal, request, task_ids, created_at) VALUES (?, ?, ?, ?, ?, ?)",
              clientId,
              input.author.by.actor,
              input.owner,
              input.request ?? null,
              JSON.stringify(ids),
              this.now(),
            );
          }

          const tasks = this.readBatchIn(tx, ids);
          if (!tasks.ok) return tasks;
          return {
            ok: true,
            value: { reused: false, tasks: tasks.value },
          };
        },
      }),
    );
  }

  /** Makes a task of a message that is already there (its thread adopts the task surface). */
  adoptTask(
    id: string,
    input: {
      owner: string;
      actor: string;
      by?: AuthorBlob["by"];
      needs?: readonly string[];
      for?: string | null;
    },
  ): StoreResult<MessageView> {
    const numeric = parseMessageRef(id);
    if (numeric === null) return refused(NOT_FOUND);
    const needs = this.parseNeeds(input.needs, numeric);
    if (needs === null) return refused({ code: "invalid_needs" });
    return this.map(
      this.run({
        claim: fenceless,
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          const message = this.readIn(tx, numeric);
          if (!message.ok) return message;
          if (message.value.task !== undefined) {
            return { ok: false, conflict: { code: "already_a_task" } };
          }
          const checkedNeeds = this.evaluateNeeds(tx.rows, needs);
          if (!checkedNeeds.valid || this.wouldCycle(tx.rows, numeric, needs)) {
            return { ok: false, conflict: { code: "invalid_needs" } };
          }
          const needsMet = checkedNeeds.met;
          const initialState: TaskStateName =
            needs.length > 0 ? "waiting" : "ready";
          const finalState: TaskStateName =
            needs.length > 0 && needsMet ? "ready" : initialState;
          const forWho = input.for ?? null;
          const adoptBy: AuthorBlob["by"] = input.by ?? {
            actor: input.actor,
            principal: input.owner,
            profile: null,
          };
          tx.run(
            "INSERT INTO task_state (message_id, state, epoch, claim_token, claim_until, claim_holder, assignee, data) VALUES (?, ?, 0, NULL, NULL, NULL, ?, ?)",
            numeric,
            finalState,
            forWho,
            JSON.stringify(
              this.taskRecord(
                input.owner,
                input.actor,
                adoptBy,
                needs.length > 0 ? adoptBy : null,
              ),
            ),
          );
          for (const need of needs) {
            tx.run(
              "INSERT INTO task_needs (message_id, needs_id) VALUES (?, ?)",
              numeric,
              need,
            );
          }
          this.bumpTaskLabel(tx, numeric, finalState);
          tx.journal("task.created", input.actor, {
            id: numeric,
            thread: numeric,
            state: initialState,
            needs,
            for: forWho,
            by: adoptBy,
          });
          if (needs.length > 0 && needsMet) {
            tx.journal("task.ready", null, {
              id: numeric,
              state: "ready",
              for: forWho,
            });
          }
          return this.readIn(tx, numeric);
        },
      }),
    );
  }

  claimTask(
    id: string,
    input: ClaimTaskInput,
  ): StoreResult<{ message: MessageView; claim: TaskClaim }> {
    const numeric = parseMessageRef(id);
    if (numeric === null) return refused(NOT_FOUND);
    return this.map(
      this.run({
        claim: {
          query: "SELECT message_id FROM task_state WHERE message_id = ?",
          args: [numeric],
        },
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          const row = this.taskRow(tx.rows, numeric);
          if (!row) return { ok: false, conflict: NOT_FOUND };
          if (!this.claimable(row)) {
            // A retry carrying the live claim's own token is idempotent: answer
            // the claim that is already held, without bumping its epoch.
            if (this.holdsLiveToken(row, input.token)) {
              const message = this.readIn(tx, numeric);
              if (!message.ok) return message;
              return {
                ok: true,
                value: {
                  message: message.value,
                  claim: {
                    epoch: Number(row.epoch),
                    token: input.token,
                    until: String(row.claim_until),
                  },
                },
              };
            }
            return {
              ok: false,
              conflict: {
                code: "task_claimed",
                holder:
                  row.claim_holder === null ? null : String(row.claim_holder),
                until:
                  row.claim_until === null ? null : String(row.claim_until),
              },
            };
          }
          // Taking over a claim whose lease lapsed: followers learn the previous
          // holder's claim expired before they see the new one.
          if (String(row.state) === "claimed") {
            tx.journal("task.expired", null, {
              id: numeric,
              epoch: Number(row.epoch),
            });
          }
          const epoch = Number(row.epoch) + 1;
          const until = this.leaseUntil(input.leaseSeconds);
          tx.run(
            "UPDATE task_state SET state = 'claimed', epoch = ?, claim_token = ?, claim_until = ?, claim_holder = ? WHERE message_id = ?",
            epoch,
            claimToken(input.token),
            until,
            input.actor,
            numeric,
          );
          this.bumpTaskLabel(tx, numeric, "claimed");
          tx.journal("task.claimed", input.actor, {
            id: numeric,
            epoch,
            until,
            state: "claimed",
            ...byOfWrite(input.by),
          });
          const message = this.readIn(tx, numeric);
          if (!message.ok) return message;
          return {
            ok: true,
            value: {
              message: message.value,
              claim: { epoch, token: input.token, until },
            },
          };
        },
      }),
    );
  }

  /** The task's live claim, when `token` is the one that holds it. */
  liveClaim(id: string, token: string): TaskClaim | null {
    const numeric = parseMessageRef(id);
    if (numeric === null) return null;
    const row = this.taskRow(this.reader(), numeric);
    if (!row || !this.holdsLiveToken(row, token)) return null;
    return { epoch: Number(row.epoch), token, until: String(row.claim_until) };
  }

  renewTask(
    id: string,
    input: RenewTaskInput,
  ): StoreResult<{ message: MessageView; until: string }> {
    const numeric = parseMessageRef(id);
    if (numeric === null) return refused(NOT_FOUND);
    return this.map(
      this.run({
        claim: {
          query: "SELECT message_id FROM task_state WHERE message_id = ?",
          args: [numeric],
        },
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          const row = this.taskRow(tx.rows, numeric);
          if (!row || !this.holdsClaim(row, input.epoch, input.token))
            return { ok: false, conflict: { code: "claim_lost" } };
          const until = this.leaseUntil(input.leaseSeconds);
          tx.run(
            "UPDATE task_state SET claim_until = ? WHERE message_id = ?",
            until,
            numeric,
          );
          tx.journal("task.renewed", input.actor ?? null, {
            id: numeric,
            epoch: input.epoch,
            until,
            state: "claimed",
            ...byOfWrite(input.by),
          });
          const message = this.readIn(tx, numeric);
          if (!message.ok) return message;
          return { ok: true, value: { message: message.value, until } };
        },
      }),
    );
  }

  releaseTask(id: string, input: FencedTaskInput): StoreResult<MessageView> {
    const numeric = parseMessageRef(id);
    if (numeric === null) return refused(NOT_FOUND);
    return this.map(
      this.run({
        claim: {
          query: "SELECT message_id FROM task_state WHERE message_id = ?",
          args: [numeric],
        },
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          const row = this.taskRow(tx.rows, numeric);
          if (!row || !this.holdsClaim(row, input.epoch, input.token))
            return { ok: false, conflict: { code: "claim_lost" } };
          const state: TaskStateName = this.needsMet(tx.rows, numeric)
            ? "ready"
            : "waiting";
          tx.run(
            "UPDATE task_state SET state = ?, claim_token = NULL, claim_until = NULL, claim_holder = NULL WHERE message_id = ?",
            state,
            numeric,
          );
          this.bumpTaskLabel(tx, numeric, state);
          tx.journal("task.released", this.holderOf(row), {
            id: numeric,
            epoch: input.epoch,
            state,
            ...byOfWrite(input.by),
          });
          return this.readIn(tx, numeric);
        },
      }),
    );
  }

  completeTask(id: string, input: CompleteTaskInput): StoreResult<MessageView> {
    const numeric = parseMessageRef(id);
    if (numeric === null) return refused(NOT_FOUND);
    return this.map(
      this.run({
        claim: {
          query: "SELECT message_id FROM task_state WHERE message_id = ?",
          args: [numeric],
        },
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          const row = this.taskRow(tx.rows, numeric);
          if (!row || !this.holdsClaim(row, input.epoch, input.token))
            return { ok: false, conflict: { code: "claim_lost" } };
          tx.run(
            "UPDATE task_state SET state = 'completed', claim_token = NULL, claim_until = NULL, claim_holder = NULL, data = ? WHERE message_id = ?",
            JSON.stringify({
              ...this.taskRecordOf(row),
              result: input.result ?? null,
            }),
            numeric,
          );
          this.bumpTaskLabel(tx, numeric, "completed");
          tx.journal("task.completed", this.holderOf(row), {
            id: numeric,
            epoch: input.epoch,
            result: input.result ?? null,
            state: "completed",
            ...byOfWrite(input.by),
          });
          this.readyWaiters(tx, numeric);
          return this.readIn(tx, numeric);
        },
      }),
    );
  }

  failTask(
    id: string,
    input: FencedTaskInput & { reason: string },
  ): StoreResult<MessageView> {
    const numeric = parseMessageRef(id);
    if (numeric === null) return refused(NOT_FOUND);
    return this.map(
      this.run({
        claim: {
          query: "SELECT message_id FROM task_state WHERE message_id = ?",
          args: [numeric],
        },
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          const row = this.taskRow(tx.rows, numeric);
          if (!row || !this.holdsClaim(row, input.epoch, input.token))
            return { ok: false, conflict: { code: "claim_lost" } };
          tx.run(
            "UPDATE task_state SET state = 'failed', claim_token = NULL, claim_until = NULL, claim_holder = NULL, data = ? WHERE message_id = ?",
            JSON.stringify({ ...this.taskRecordOf(row), reason: input.reason }),
            numeric,
          );
          this.bumpTaskLabel(tx, numeric, "failed");
          tx.journal("task.failed", this.holderOf(row), {
            id: numeric,
            epoch: input.epoch,
            reason: input.reason,
            state: "failed",
            ...byOfWrite(input.by),
          });
          return this.readIn(tx, numeric);
        },
      }),
    );
  }

  blockTask(id: string, input: BlockTaskInput): StoreResult<MessageView> {
    const numeric = parseMessageRef(id);
    if (numeric === null) return refused(NOT_FOUND);
    const fenced = input.epoch !== undefined && input.token !== undefined;
    return this.map(
      this.run({
        claim: {
          query: "SELECT message_id FROM task_state WHERE message_id = ?",
          args: [numeric],
        },
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          const row = this.taskRow(tx.rows, numeric);
          if (!row) return { ok: false, conflict: NOT_FOUND };
          if (fenced && !this.holdsClaim(row, input.epoch!, input.token!))
            return { ok: false, conflict: { code: "claim_lost" } };
          tx.run(
            "UPDATE task_state SET state = 'blocked', epoch = epoch + 1, claim_token = NULL, claim_until = NULL, claim_holder = NULL, data = ? WHERE message_id = ?",
            JSON.stringify({
              ...this.taskRecordOf(row),
              blocked: { kind: input.kind ?? null, reason: input.reason },
            }),
            numeric,
          );
          this.bumpTaskLabel(tx, numeric, "blocked");
          tx.journal("task.blocked", input.actor ?? this.holderOf(row), {
            id: numeric,
            kind: input.kind ?? null,
            reason: input.reason,
            state: "blocked",
            ...byOfWrite(input.by),
          });
          return this.readIn(tx, numeric);
        },
      }),
    );
  }

  unblockTask(
    id: string,
    input?: { actor?: string | null; by?: AuthorBlob["by"] },
  ): StoreResult<MessageView> {
    const numeric = parseMessageRef(id);
    if (numeric === null) return refused(NOT_FOUND);
    return this.map(
      this.run({
        claim: {
          query: "SELECT message_id FROM task_state WHERE message_id = ?",
          args: [numeric],
        },
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          const row = this.taskRow(tx.rows, numeric);
          if (!row) return { ok: false, conflict: NOT_FOUND };
          if (String(row.state) !== "blocked") return this.readIn(tx, numeric);
          const hasNeeds =
            tx.rows(
              "SELECT 1 FROM task_needs WHERE message_id = ? LIMIT 1",
              numeric,
            ).length > 0;
          const state: TaskStateName = this.claimLive(row)
            ? "claimed"
            : this.needsMet(tx.rows, numeric)
              ? "ready"
              : "waiting";
          tx.run(
            "UPDATE task_state SET state = ?, data = ? WHERE message_id = ?",
            state,
            JSON.stringify({ ...this.taskRecordOf(row), blocked: null }),
            numeric,
          );
          this.bumpTaskLabel(tx, numeric, state);
          tx.journal("task.unblocked", input?.actor ?? null, {
            id: numeric,
            state: hasNeeds && state === "ready" ? "waiting" : state,
            ...byOfWrite(input?.by),
          });
          if (hasNeeds && state === "ready")
            tx.journal("task.ready", null, {
              id: numeric,
              state: "ready",
              for: row.assignee === null ? null : String(row.assignee),
            });
          return this.readIn(tx, numeric);
        },
      }),
    );
  }

  reopenTask(
    id: string,
    input?: { by?: AuthorBlob["by"] },
  ): StoreResult<MessageView> {
    const numeric = parseMessageRef(id);
    if (numeric === null) return refused(NOT_FOUND);
    return this.map(
      this.run({
        claim: {
          query: "SELECT message_id FROM task_state WHERE message_id = ?",
          args: [numeric],
        },
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          const row = this.taskRow(tx.rows, numeric);
          if (!row) return { ok: false, conflict: NOT_FOUND };
          if (String(row.state) !== "failed") return this.readIn(tx, numeric);
          const state: TaskStateName = this.needsMet(tx.rows, numeric)
            ? "ready"
            : "waiting";
          tx.run(
            "UPDATE task_state SET state = ?, data = ? WHERE message_id = ?",
            state,
            JSON.stringify({ ...this.taskRecordOf(row), reason: null }),
            numeric,
          );
          this.bumpTaskLabel(tx, numeric, state);
          tx.journal("task.reopened", input?.by?.actor ?? null, {
            id: numeric,
            state,
            ...byOfWrite(input?.by),
          });
          return this.readIn(tx, numeric);
        },
      }),
    );
  }

  assignTask(
    id: string,
    input: { for: string | null; by?: AuthorBlob["by"] },
  ): StoreResult<MessageView> {
    const numeric = parseMessageRef(id);
    if (numeric === null) return refused(NOT_FOUND);
    return this.map(
      this.run({
        claim: {
          query: "SELECT message_id FROM task_state WHERE message_id = ?",
          args: [numeric],
        },
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          const row = this.taskRow(tx.rows, numeric);
          if (!row) return { ok: false, conflict: NOT_FOUND };
          const currentFor =
            row.assignee === null || row.assignee === undefined
              ? null
              : String(row.assignee);
          if (currentFor === input.for) {
            return this.readIn(tx, numeric);
          }
          const nextRecord: TaskRecord = {
            ...this.taskRecordOf(row),
            ...(input.by !== undefined ? { assignedBy: input.by } : {}),
          };
          tx.run(
            "UPDATE task_state SET assignee = ?, data = ? WHERE message_id = ?",
            input.for,
            JSON.stringify(nextRecord),
            numeric,
          );
          tx.journal("task.assigned", input.by?.actor ?? null, {
            id: numeric,
            for: input.for,
            ...(input.by !== undefined ? { by: input.by } : {}),
          });
          return this.readIn(tx, numeric);
        },
      }),
    );
  }

  setTaskNeeds(
    id: string,
    input: { needs: readonly string[]; by?: AuthorBlob["by"] },
  ): StoreResult<MessageView> {
    const numeric = parseMessageRef(id);
    if (numeric === null) return refused(NOT_FOUND);
    const needs = this.parseNeeds(input.needs, numeric);
    if (needs === null) return refused({ code: "invalid_needs" });
    return this.map(
      this.run({
        claim: {
          query: "SELECT message_id FROM task_state WHERE message_id = ?",
          args: [numeric],
        },
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          const row = this.taskRow(tx.rows, numeric);
          if (!row) return { ok: false, conflict: NOT_FOUND };
          const stateBefore = String(row.state) as TaskStateName;
          if (
            stateBefore === "completed" ||
            stateBefore === "failed" ||
            stateBefore === "canceled"
          ) {
            return { ok: false, conflict: { code: "task_finished" } };
          }
          const checkedNeeds = this.evaluateNeeds(tx.rows, needs);
          if (!checkedNeeds.valid || this.wouldCycle(tx.rows, numeric, needs)) {
            return { ok: false, conflict: { code: "invalid_needs" } };
          }
          const existingNeeds = tx
            .rows(
              "SELECT needs_id FROM task_needs WHERE message_id = ? ORDER BY needs_id",
              numeric,
            )
            .map((r) => Number(r.needs_id));
          const sortedNew = [...needs].sort((a, b) => a - b);
          if (
            existingNeeds.length === sortedNew.length &&
            existingNeeds.every((v, i) => v === sortedNew[i])
          ) {
            return this.readIn(tx, numeric);
          }
          tx.run("DELETE FROM task_needs WHERE message_id = ?", numeric);
          for (const need of needs) {
            tx.run(
              "INSERT INTO task_needs (message_id, needs_id) VALUES (?, ?)",
              numeric,
              need,
            );
          }
          const nextNeedsRecord: TaskRecord = {
            ...this.taskRecordOf(row),
            needsBy: needs.length > 0 ? (input.by ?? null) : null,
          };
          tx.run(
            "UPDATE task_state SET data = ? WHERE message_id = ?",
            JSON.stringify(nextNeedsRecord),
            numeric,
          );
          let current = this.taskStateName(tx.rows, numeric);
          if (current === "claimed" && !this.claimLive(row)) {
            // The lease ran out: the claim is over, so the new needs decide.
            tx.run(
              "UPDATE task_state SET state = 'ready', claim_token = NULL, claim_until = NULL, claim_holder = NULL WHERE message_id = ?",
              numeric,
            );
            this.bumpTaskLabel(tx, numeric, "ready");
            tx.journal("task.expired", null, {
              id: numeric,
              epoch: Number(row.epoch),
            });
            current = "ready";
          }
          const met = checkedNeeds.met;
          const byActor = input.by?.actor ?? null;
          const byField: Record<string, JsonValue> =
            input.by !== undefined ? { by: input.by } : {};
          if (current === "waiting" || current === "ready") {
            const state: TaskStateName = met ? "ready" : "waiting";
            if (state !== current) {
              tx.run(
                "UPDATE task_state SET state = ? WHERE message_id = ?",
                state,
                numeric,
              );
              this.bumpTaskLabel(tx, numeric, state);
            }
            if (needs.length > 0 && met) {
              tx.journal("task.needs_changed", byActor, {
                id: numeric,
                needs,
                state: "waiting",
                ...byField,
              });
              tx.journal("task.ready", null, {
                id: numeric,
                state: "ready",
                for: row.assignee === null ? null : String(row.assignee),
              });
            } else {
              tx.journal("task.needs_changed", byActor, {
                id: numeric,
                needs,
                state,
                ...byField,
              });
            }
          } else {
            tx.journal("task.needs_changed", byActor, {
              id: numeric,
              needs,
              state: current ?? "blocked",
              ...byField,
            });
          }
          return this.readIn(tx, numeric);
        },
      }),
    );
  }

  cancelTask(
    id: string,
    input: { reason: string; by?: AuthorBlob["by"] },
  ): StoreResult<MessageView> {
    const numeric = parseMessageRef(id);
    if (numeric === null) return refused(NOT_FOUND);
    return this.map(
      this.run({
        claim: {
          query: "SELECT message_id FROM task_state WHERE message_id = ?",
          args: [numeric],
        },
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          const row = this.taskRow(tx.rows, numeric);
          if (!row) return { ok: false, conflict: NOT_FOUND };
          const state = String(row.state);
          if (state === "completed" || state === "canceled") {
            return this.readIn(tx, numeric);
          }
          tx.run(
            "UPDATE task_state SET state = 'canceled', claim_token = NULL, claim_until = NULL, claim_holder = NULL, data = ? WHERE message_id = ?",
            JSON.stringify({
              ...this.taskRecordOf(row),
              blocked: null,
              reason: input.reason,
            }),
            numeric,
          );
          this.bumpTaskLabel(tx, numeric, "canceled");
          tx.journal("task.canceled", input.by?.actor ?? null, {
            id: numeric,
            reason: input.reason,
            state: "canceled",
            ...byOfWrite(input.by),
          });
          return this.readIn(tx, numeric);
        },
      }),
    );
  }

  // ── channels ────────────────────────────────────────────────────────────

  createChannel(path: string): {
    path: string;
    created: boolean;
    channel: ChannelView;
  } {
    const outcome = this.run<StoreRefusal, { path: string; created: boolean }>({
      claim: fenceless,
      conflict: () => NOT_FOUND,
      apply: (tx) => {
        const existing = tx.rows(
          "SELECT path FROM channels WHERE path = ?",
          path,
        )[0];
        if (existing) return { ok: true, value: { path, created: false } };
        tx.run("INSERT INTO channels (path) VALUES (?)", path);
        tx.journal("channel.created", null, { channel: path });
        return { ok: true, value: { path, created: true } };
      },
    });
    const view = this.channelView(path);
    return {
      path,
      created: outcome.ok && outcome.value.created,
      channel: view ?? { path, messages: 0, threads: 0, lastIndex: 0 },
    };
  }

  renameChannel(
    from: string,
    to: string,
    by: AuthorBlob["by"],
    options: {
      onBeforeCommit?: (tx: Tx) => void;
    } = {},
  ): StoreResult<ChannelView> {
    return this.map(
      this.run<StoreRefusal, ChannelView>({
        claim: fenceless,
        conflict: () => NOT_FOUND,
        apply: (tx) => {
          const existing = tx.rows(
            "SELECT path, messages, threads, last_index FROM channels WHERE path = ?",
            from,
          )[0];
          if (!existing) {
            return {
              ok: false,
              conflict: { code: "channel_not_found", path: from },
            };
          }
          const collision = tx.rows(
            "SELECT path FROM channels WHERE path = ?",
            to,
          )[0];
          if (collision) {
            return {
              ok: false,
              conflict: { code: "channel_exists", path: to },
            };
          }
          // Run transactional grant validation & rewrites against pre-rename channels before mutating.
          options.onBeforeCommit?.(tx);
          tx.run(
            "INSERT INTO channels (path, messages, threads, last_index) VALUES (?, ?, ?, ?)",
            to,
            Number(existing.messages),
            Number(existing.threads),
            Number(existing.last_index),
          );
          tx.run("UPDATE messages SET channel = ? WHERE channel = ?", to, from);
          tx.run(
            "UPDATE mentioned_actors SET channel = ? WHERE channel = ?",
            to,
            from,
          );
          tx.run(
            "UPDATE managed_syncs SET channel = ? WHERE channel = ?",
            to,
            from,
          );
          const hasSyncThreads =
            tx.rows(
              "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_threads'",
            ).length > 0;
          if (hasSyncThreads) {
            tx.run(
              "UPDATE sync_threads SET data = json_set(data, '$.channel', ?) WHERE thread IN (SELECT id FROM messages WHERE channel = ? AND id = thread)",
              to,
              to,
            );
          }
          // A schedule carries its channel by name: one left on the old path
          // would bring that channel back the next time it fires. Every row
          // moves, finished ones too, so a schedule's history stays with the
          // channel its messages now live in.
          const hasSchedules =
            tx.rows(
              "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schedules'",
            ).length > 0;
          if (hasSchedules) {
            tx.run(
              "UPDATE schedules SET channel = ? WHERE channel = ?",
              to,
              from,
            );
          }
          tx.run("DELETE FROM channels WHERE path = ?", from);
          tx.journal("channel.renamed", by.actor, { from, to, by });
          return {
            ok: true,
            value: {
              path: to,
              messages: Number(existing.messages),
              threads: Number(existing.threads),
              lastIndex: Number(existing.last_index),
            },
          };
        },
      }),
    );
  }

  /** Lists every known channel path (used when evaluating grant rewrites on channel rename). */
  listChannelPaths(): string[] {
    return this.storage.sql
      .exec("SELECT path FROM channels ORDER BY path ASC")
      .toArray()
      .map((row) => String(row.path));
  }

  channelView(path: string): ChannelView | null {
    const row = this.db
      .select({
        path: channelsTable.path,
        messages: channelsTable.messages,
        threads: channelsTable.threads,
        lastIndex: channelsTable.lastIndex,
      })
      .from(channelsTable)
      .where(eq(channelsTable.path, path))
      .get();
    if (!row) return null;
    return {
      path: row.path,
      messages: row.messages,
      threads: row.threads,
      lastIndex: row.lastIndex,
    };
  }

  channelsPage(
    options: { prefix?: string; after?: string; limit?: number } = {},
  ): StoreResult<ChannelsPageResult> {
    const limit = clampLimit(options.limit);
    const where: string[] = [];
    const args: SqlValue[] = [];
    if (options.prefix !== undefined) {
      where.push("substr(path, 1, ?) = ?");
      args.push(options.prefix.length, options.prefix);
    }
    if (options.after !== undefined) {
      where.push("path > ?");
      args.push(options.after);
    }
    const clause = where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "";
    const rows = this.storage.sql
      .exec(
        `SELECT path, messages, threads, last_index FROM channels${clause} ORDER BY path LIMIT ?`,
        ...args,
        limit + 1,
      )
      .toArray();
    const page = rows.slice(0, limit).map((row) => ({
      path: String(row.path),
      messages: Number(row.messages),
      threads: Number(row.threads),
      lastIndex: Number(row.last_index),
    }));
    const last = page[page.length - 1];
    return {
      ok: true,
      value: {
        channels: page,
        next: rows.length > limit && last ? last.path : null,
      },
    };
  }

  // ── reads ───────────────────────────────────────────────────────────────

  getMessage(id: string): ReadResult<MessageView> {
    const numeric = parseMessageRef(id);
    if (numeric === null) return { ok: false, code: "not_found" };
    return this.readMessage(this.reader(), numeric);
  }

  findByClient(clientId: string): ReadResult<MessageView> {
    const row = this.db
      .select({ id: messagesTable.id })
      .from(messagesTable)
      .where(eq(messagesTable.client, clientId))
      .orderBy(asc(messagesTable.id))
      .limit(1)
      .get();
    if (!row) return { ok: false, code: "not_found" };
    return this.readMessage(this.reader(), row.id);
  }

  findBatch(id: string): ReadResult<BatchRecord> {
    const row = this.db
      .select({
        principal: taskBatchesTable.principal,
        actor: taskBatchesTable.actor,
        request: taskBatchesTable.request,
        taskIds: taskBatchesTable.taskIds,
      })
      .from(taskBatchesTable)
      .where(eq(taskBatchesTable.id, id))
      .get();
    if (!row) return { ok: false, code: "not_found" };
    const taskIds = JSON.parse(row.taskIds) as number[];
    const tasks: MessageView[] = [];
    for (const result of this.readMessages(this.reader(), taskIds)) {
      if (!result.ok) return { ok: false, code: "not_found" };
      tasks.push(result.value);
    }
    return {
      ok: true,
      value: {
        principal: row.principal,
        actor: row.actor,
        request: row.request,
        tasks,
      },
    };
  }

  getReplies(
    threadId: string,
    options: { after?: string; limit?: number | "all" } = {},
  ): MessageView[] {
    const thread = parseMessageRef(threadId);
    if (thread === null) return [];
    const rows = this.storage.sql
      .exec(
        "SELECT id, after FROM messages WHERE thread = ? AND id != thread ORDER BY id",
        thread,
      )
      .toArray();
    const ordered = orderReplies(
      rows.map((row) => ({
        id: Number(row.id),
        after: row.after === null ? null : Number(row.after),
      })),
    );
    const limit =
      options.limit === "all" ? ordered.length : clampLimit(options.limit);
    if (options.after !== undefined) {
      const index = ordered.findIndex(
        (reply) => String(reply.id) === options.after,
      );
      const start = index === -1 ? 0 : index + 1;
      return this.readReplies(ordered.slice(start, start + limit));
    }
    // Without an `after`, the read answers the thread's newest replies.
    return this.readReplies(ordered.slice(Math.max(0, ordered.length - limit)));
  }

  /** Reads one page of replies in order, skipping rows that don't decode. */
  private readReplies(page: { id: number }[]): MessageView[] {
    return this.readMessages(
      this.reader(),
      page.map((reply) => reply.id),
    )
      .filter((entry): entry is { ok: true; value: MessageView } => entry.ok)
      .map((entry) => entry.value);
  }

  channelMessages(
    channel: string,
    options: { after?: string; limit?: number } = {},
  ): StoreResult<{ messages: MessageView[]; cursor: string }> {
    let after: number | null = null;
    if (options.after !== undefined) {
      const decoded = decodeMessageCursor(options.after);
      if (!decoded.ok) return refused({ code: "invalid_cursor" });
      after = Number(decoded.value);
    }
    const limit = clampLimit(options.limit);
    const rows =
      after === null
        ? this.storage.sql
            .exec(
              "SELECT id FROM messages WHERE channel = ? ORDER BY id LIMIT ?",
              channel,
              limit + 1,
            )
            .toArray()
        : this.storage.sql
            .exec(
              "SELECT id FROM messages WHERE channel = ? AND id > ? ORDER BY id LIMIT ?",
              channel,
              after,
              limit + 1,
            )
            .toArray();
    const ids = rows.slice(0, limit).map((row) => Number(row.id));
    const messages = this.readMessages(this.reader(), ids)
      .filter((entry): entry is { ok: true; value: MessageView } => entry.ok)
      .map((entry) => entry.value);
    const last = ids[ids.length - 1];
    return {
      ok: true,
      value: {
        messages,
        cursor:
          last === undefined
            ? (options.after ?? "")
            : encodeMessageCursor(messageRef(last)),
      },
    };
  }

  /**
   * One channel's feed, as the protocol's channel-messages read answers it:
   * those after one of the channel's cursors, or — with no cursor — the newest
   * `limit` of them, oldest first either way. The cursor is the message the
   * page stops at; a channel with nothing in it yet starts at `"0"`.
   */
  channelFeed(
    channel: string,
    options: { after?: string; limit?: number } = {},
  ): StoreResult<{ messages: MessageView[]; cursor: string }> {
    let after: number | null = null;
    if (options.after !== undefined) {
      const decoded = decodeMessageCursor(options.after);
      if (!decoded.ok) return refused({ code: "invalid_cursor" });
      after = Number(decoded.value);
    }
    const limit = clampLimit(options.limit);
    const rows =
      after === null
        ? this.storage.sql
            .exec(
              "SELECT id FROM messages WHERE channel = ? ORDER BY id DESC LIMIT ?",
              channel,
              limit,
            )
            .toArray()
            .reverse()
        : this.storage.sql
            .exec(
              "SELECT id FROM messages WHERE channel = ? AND id > ? ORDER BY id LIMIT ?",
              channel,
              after,
              limit,
            )
            .toArray();
    const ids = rows.map((row) => Number(row.id));
    const messages = this.readMessages(this.reader(), ids)
      .filter((entry): entry is { ok: true; value: MessageView } => entry.ok)
      .map((entry) => entry.value);
    const last = ids[ids.length - 1];
    const stopped =
      last === undefined
        ? after === null
          ? "0"
          : (options.after ?? "0")
        : encodeMessageCursor(messageRef(last));
    return { ok: true, value: { messages, cursor: stopped } };
  }

  /** Records platform users mentioned in an import so actors() knows them. */
  recordMentionedActors(channel: string, authors: readonly AuthorBlob[]): void {
    for (const author of authors) {
      const encoded = JSON.stringify(author);
      this.db
        .insert(mentionedActorsTable)
        .values({
          actorId: author.by.actor,
          channel,
          author: encoded,
        })
        .onConflictDoUpdate({
          target: [mentionedActorsTable.actorId, mentionedActorsTable.channel],
          set: { author: encoded },
        })
        .run();
    }
  }

  /** Updates stored author cards for `author.by.actor` so latest actor metadata (e.g. `person`) reflects immediately. */
  refreshActor(author: AuthorBlob): void {
    const serialized = JSON.stringify(author);
    this.storage.transactionSync(() => {
      this.storage.sql.exec(
        "UPDATE messages SET author = ? WHERE json_extract(author, '$.by.actor') = ? AND author != ?",
        serialized,
        author.by.actor,
        serialized,
      );
      this.storage.sql.exec(
        "UPDATE mentioned_actors SET author = ? WHERE actor_id = ? AND author != ?",
        serialized,
        author.by.actor,
        serialized,
      );
    });
  }

  /** Batch-reads `{ channel, deleted }` for a list of message refs (used by typing snapshots). */
  getThreadStates(
    ids: readonly string[],
  ): Map<string, { channel: string; deleted: boolean }> {
    const numeric: number[] = [];
    for (const raw of ids) {
      const parsed = parseMessageRef(raw);
      if (parsed !== null) numeric.push(parsed);
    }
    const out = new Map<string, { channel: string; deleted: boolean }>();
    if (numeric.length === 0) return out;
    // One bound parameter however many ids: a Durable Object statement binds
    // 100 at most, and a typing snapshot can name more threads than that.
    const rows = this.storage.sql
      .exec(
        "SELECT id, channel, deleted FROM messages WHERE id IN (SELECT value FROM json_each(?))",
        JSON.stringify(numeric),
      )
      .toArray();
    for (const row of rows) {
      out.set(messageRef(Number(row.id)), {
        channel: String(row.channel),
        deleted: Number(row.deleted) !== 0,
      });
    }
    return out;
  }

  /** Every author the board has seen, ordered oldest-to-newest so latest card (e.g. `person`) wins. */
  seenActors(): Array<{ author: AuthorBlob; channel: string }> {
    const rows = this.storage.sql
      .exec(
        "SELECT author, channel, id AS ord FROM messages UNION ALL SELECT author, channel, 0 AS ord FROM mentioned_actors ORDER BY ord ASC",
      )
      .toArray();
    const seen: Array<{ author: AuthorBlob; channel: string }> = [];
    for (const row of rows) {
      const author = decodeStoredAuthor(row.author ?? null);
      if (author === null) continue;
      seen.push({ author, channel: String(row.channel) });
    }
    return seen;
  }

  threadsPage(options: ThreadsPageOptions = {}): StoreResult<ThreadsPage> {
    const read = this.reader();
    let backward: ThreadBoundary | null = null;
    let forward: ThreadBoundary | null = null;
    if (options.boundary !== undefined) {
      const decoded = decodeThreadBoundary(options.boundary);
      if (!decoded.ok) return refused({ code: "invalid_cursor" });
      backward = decoded.value;
    }
    if (options.after !== undefined) {
      const decodedBoundary = decodeThreadBoundary(options.after);
      if (decodedBoundary.ok) {
        forward = decodedBoundary.value;
      } else {
        const decodedMsg = decodeMessageCursor(options.after);
        if (!decodedMsg.ok) return refused({ code: "invalid_cursor" });
        const msgNum = Number(decodedMsg.value);
        if (msgNum === 0) {
          forward = { updated_at: "1970-01-01T00:00:00.000Z", id: "0" };
        } else {
          const anchorRow = read(
            "SELECT id, created_at FROM messages WHERE id = ?",
            msgNum,
          )[0];
          if (anchorRow !== undefined) {
            forward = {
              updated_at: String(anchorRow.created_at),
              id: String(anchorRow.id),
            };
          } else {
            const maxRow = read("SELECT MAX(id) AS max_id FROM messages")[0];
            const maxId =
              maxRow?.max_id === null || maxRow?.max_id === undefined
                ? 0
                : Number(maxRow.max_id);
            if (msgNum >= maxId) {
              return {
                ok: true,
                value: {
                  threads: [],
                  cursor: options.after,
                  older: null,
                },
              };
            }
            const priorRow = read(
              "SELECT created_at FROM messages WHERE id <= ? ORDER BY id DESC LIMIT 1",
              msgNum,
            )[0];
            forward = {
              updated_at:
                priorRow !== undefined
                  ? String(priorRow.created_at)
                  : "1970-01-01T00:00:00.000Z",
              id: String(msgNum),
            };
          }
        }
      }
    }

    const limit = clampLimit(options.limit);
    const ascending = forward !== null;
    const dir = ascending ? "ASC" : "DESC";
    const where: string[] = ["m.id = m.thread"];
    const args: SqlValue[] = [];

    if (options.channel !== undefined) {
      if (options.channelSubtree === true) {
        const prefix = `${options.channel}/`;
        where.push("(m.channel = ? OR substr(m.channel, 1, ?) = ?)");
        args.push(options.channel, prefix.length, prefix);
      } else {
        where.push("m.channel = ?");
        args.push(options.channel);
      }
    }

    let reId: number | null = null;
    if (options.re !== undefined) {
      const parsed = parseMessageRef(options.re);
      if (parsed === null) {
        return {
          ok: true,
          value: {
            threads: [],
            cursor: forward ? encodeThreadBoundary(forward) : null,
            older: null,
          },
        };
      }
      const targetRow = read(
        "SELECT thread FROM messages WHERE id = ?",
        parsed,
      )[0];
      if (targetRow === undefined) {
        return {
          ok: true,
          value: {
            threads: [],
            cursor: forward ? encodeThreadBoundary(forward) : null,
            older: null,
          },
        };
      }
      reId = parsed;
      where.push("m.id = ?");
      args.push(Number(targetRow.thread));
    } else if (options.thread !== undefined) {
      const root = parseMessageRef(options.thread);
      if (root === null) {
        return {
          ok: true,
          value: {
            threads: [],
            cursor: forward ? encodeThreadBoundary(forward) : null,
            older: null,
          },
        };
      }
      where.push("m.id = ?");
      args.push(root);
    }

    const needle =
      options.text !== undefined && options.text.length > 0
        ? options.text.toLowerCase()
        : null;
    const hasFtsFilter =
      needle !== null && hasMinTrigramLength(needle) && !needle.includes("\0");
    if (hasFtsFilter) {
      where.push(
        "m.id IN (SELECT msg.thread FROM messages_fts f JOIN messages msg ON msg.id = f.rowid WHERE messages_fts MATCH ? AND msg.deleted = 0)",
      );
      args.push(ftsTrigramQuery(needle));
    }

    // Root predicates narrow which threads exist; the activity aggregate only
    // needs to scan messages belonging to those candidate threads.
    const scopeWhere = [...where];
    const scopeArgs = [...args];
    const hasScopeFilter =
      options.channel !== undefined ||
      options.thread !== undefined ||
      reId !== null ||
      hasFtsFilter;
    const activityJoin = hasScopeFilter
      ? `JOIN (SELECT scoped.thread AS thread, MAX(COALESCE(scoped.edited_at, scoped.created_at)) AS activity, MAX(scoped.id) AS last_id
           FROM messages scoped
           WHERE scoped.thread IN (SELECT m.id FROM messages m WHERE ${scopeWhere.join(" AND ")})
           GROUP BY scoped.thread) a ON a.thread = m.thread`
      : `JOIN (SELECT thread, MAX(COALESCE(edited_at, created_at)) AS activity, MAX(id) AS last_id FROM messages GROUP BY thread) a
             ON a.thread = m.thread`;
    if (backward) {
      where.push("(a.activity < ? OR (a.activity = ? AND a.last_id < ?))");
      args.push(backward.updated_at, backward.updated_at, Number(backward.id));
    }
    if (forward) {
      where.push("(a.activity > ? OR (a.activity = ? AND a.last_id > ?))");
      args.push(forward.updated_at, forward.updated_at, Number(forward.id));
    }
    const queryArgs = hasScopeFilter ? [...scopeArgs, ...args] : args;

    const wantedLabels = options.labels ?? [];
    const hasMessageFilters =
      needle !== null ||
      options.by !== undefined ||
      options.mentions !== undefined ||
      options.from !== undefined ||
      wantedLabels.length > 0 ||
      reId !== null;
    const needsJsFilter = hasMessageFilters || options.readable !== undefined;

    let selected: SqlRow[];
    if (!needsJsFilter) {
      selected = this.storage.sql
        .exec(
          `SELECT m.id, m.channel, a.activity, a.last_id FROM messages m
           ${activityJoin}
           WHERE ${where.join(" AND ")}
           ORDER BY a.activity ${dir}, a.last_id ${dir}
           LIMIT ?`,
          ...queryArgs,
          limit + 1,
        )
        .toArray();
    } else {
      const batchSize = Math.max(limit * 4, 200);
      selected = [];
      let cursorActivity: string | null = null;
      let cursorLastId: number | null = null;
      for (;;) {
        const batchWhere = [...where];
        const batchArgs: SqlValue[] = [...queryArgs];
        if (cursorActivity !== null && cursorLastId !== null) {
          const cmp = ascending ? ">" : "<";
          batchWhere.push(
            `(a.activity ${cmp} ? OR (a.activity = ? AND a.last_id ${cmp} ?))`,
          );
          batchArgs.push(cursorActivity, cursorActivity, cursorLastId);
        }
        const candidates = this.storage.sql
          .exec(
            `SELECT m.id, m.channel, a.activity, a.last_id FROM messages m
             ${activityJoin}
             WHERE ${batchWhere.join(" AND ")}
             ORDER BY a.activity ${dir}, a.last_id ${dir}
             LIMIT ?`,
            ...batchArgs,
            batchSize,
          )
          .toArray();
        if (candidates.length === 0) break;
        for (const row of candidates) {
          if (options.readable !== undefined) {
            if (!options.readable(String(row.channel))) continue;
          }
          if (
            hasMessageFilters &&
            !this.threadMatches(read, Number(row.id), {
              reId,
              needle,
              by: options.by,
              mentions: options.mentions,
              from: options.from,
              labels: wantedLabels,
            })
          ) {
            continue;
          }
          selected.push(row);
          if (selected.length > limit) break;
        }
        if (selected.length > limit || candidates.length < batchSize) break;
        const tail = candidates[candidates.length - 1]!;
        cursorActivity = String(tail.activity);
        cursorLastId = Number(tail.last_id);
      }
    }

    const more = selected.length > limit;
    const rows = selected.slice(0, limit);
    const boundaryRow = ascending ? rows[rows.length - 1] : rows[0];
    const olderRow = rows[rows.length - 1];
    const orderedRows = ascending ? rows : [...rows].reverse();
    const rootIds = rows.map((row) => Number(row.id));
    const countsByThread = new Map<
      number,
      { replies: number; lastId: number | null }
    >();
    if (rootIds.length > 0) {
      const countRows = read(
        `SELECT thread, COUNT(CASE WHEN deleted = 0 THEN 1 END) AS replies, MAX(CASE WHEN deleted = 0 THEN id END) AS last_id
         FROM messages
         WHERE thread IN (SELECT value FROM json_each(?)) AND id != thread
         GROUP BY thread`,
        JSON.stringify(rootIds),
      );
      for (const countRow of countRows) {
        countsByThread.set(Number(countRow.thread), {
          replies: Number(countRow.replies ?? 0),
          lastId:
            countRow.last_id === null || countRow.last_id === undefined
              ? null
              : Number(countRow.last_id),
        });
      }
    }
    const lastIds: number[] = [];
    for (const id of rootIds) {
      const lastId = countsByThread.get(id)?.lastId;
      if (lastId !== null && lastId !== undefined) lastIds.push(lastId);
    }
    const hydrationIds = [...rootIds, ...lastIds];
    const hydrated = this.readMessages(read, hydrationIds);
    const viewById = new Map<number, MessageView>();
    for (let i = 0; i < hydrationIds.length; i++) {
      const entry = hydrated[i];
      if (entry?.ok) viewById.set(hydrationIds[i]!, entry.value);
    }
    const threads: ThreadSummary[] = [];
    for (const row of orderedRows) {
      const id = Number(row.id);
      const root = viewById.get(id);
      if (root === undefined) continue;
      const counts = countsByThread.get(id);
      const lastId = counts?.lastId ?? null;
      threads.push({
        message: root,
        replies: counts?.replies ?? 0,
        last: lastId === null ? null : (viewById.get(lastId) ?? null),
      });
    }

    const cursorBoundary: ThreadBoundary | null =
      boundaryRow !== undefined
        ? {
            updated_at: String(boundaryRow.activity),
            id: String(boundaryRow.last_id),
          }
        : forward;
    const olderBoundary: ThreadBoundary | null =
      more && olderRow !== undefined
        ? {
            updated_at: String(olderRow.activity),
            id: String(olderRow.last_id),
          }
        : null;
    return {
      ok: true,
      value: {
        threads,
        cursor: cursorBoundary ? encodeThreadBoundary(cursorBoundary) : null,
        older: olderBoundary ? encodeThreadBoundary(olderBoundary) : null,
      },
    };
  }

  /** Whether one of a thread's live messages satisfies every active filter (with per-label root fallback). */
  private threadMatches(
    read: ReadSql,
    thread: number,
    filters: {
      reId: number | null;
      needle: string | null;
      by: ((author: AuthorBlob) => boolean) | undefined;
      mentions: ((text: string) => boolean) | undefined;
      from: string | undefined;
      labels: ReadonlyArray<LabelCondition>;
    },
  ): boolean {
    const scopeToSingleReply = filters.reId !== null && filters.reId !== thread;

    let rootVisibleLabels: BoardLabels | null = null;
    if (filters.labels.length > 0) {
      const rootRow = read(
        "SELECT deleted, labels FROM messages WHERE id = ?",
        thread,
      )[0];
      if (rootRow !== undefined && rootRow.deleted !== 1) {
        const parsed = decodeStoredJson(rootRow.labels ?? null);
        if (isRecord(parsed)) {
          rootVisibleLabels = labelApi.fromStoredLabels(parsed as BoardLabels);
        }
      }
    }

    const rows = scopeToSingleReply
      ? read(
          "SELECT id, deleted, text, author, from_key, labels FROM messages WHERE id = ? AND deleted = 0",
          filters.reId,
        )
      : read(
          "SELECT id, deleted, text, author, from_key, labels FROM messages WHERE thread = ? AND deleted = 0",
          thread,
        );

    for (const row of rows) {
      if (row.deleted === 1) continue;
      if (filters.from !== undefined) {
        const fromKey =
          row.from_key === null || row.from_key === undefined
            ? null
            : String(row.from_key);
        const matched =
          filters.from === "board"
            ? fromKey === null
            : fromKey === filters.from;
        if (!matched) continue;
      }
      const text = String(row.text);
      if (filters.needle !== null) {
        if (!text.toLowerCase().includes(filters.needle)) continue;
      }
      if (filters.by !== undefined) {
        const author = decodeStoredAuthor(row.author ?? null);
        if (author === null || !filters.by(author)) continue;
      }
      if (filters.mentions !== undefined) {
        if (!filters.mentions(text)) continue;
      }
      if (filters.labels.length > 0) {
        const parsed = decodeStoredJson(row.labels ?? null);
        const ownVisible = isRecord(parsed)
          ? labelApi.fromStoredLabels(parsed as BoardLabels)
          : {};
        if (
          !matchesLabelsWithRoot(ownVisible, rootVisibleLabels, filters.labels)
        ) {
          continue;
        }
      }
      return true;
    }
    return false;
  }

  /** Task roots, optionally by (lease-adjusted) state, oldest first. */
  tasksByState(state?: TaskStateName): MessageView[] {
    const now = this.now();
    const rows =
      state === undefined || state === "ready"
        ? this.storage.sql
            .exec(
              `SELECT t.message_id FROM task_state t JOIN messages m ON m.id = t.message_id
               WHERE m.deleted = 0 AND (? IS NULL OR t.state = ? OR (t.state = 'claimed' AND t.claim_until IS NOT NULL AND t.claim_until <= ?))
               ORDER BY t.message_id`,
              state ?? null,
              state ?? "",
              now,
            )
            .toArray()
        : this.storage.sql
            .exec(
              `SELECT t.message_id FROM task_state t JOIN messages m ON m.id = t.message_id
               WHERE m.deleted = 0 AND t.state = ?
               ORDER BY t.message_id`,
              state,
            )
            .toArray();
    return this.readMessages(
      this.reader(),
      rows.map((row) => Number(row.message_id)),
    )
      .filter((entry): entry is { ok: true; value: MessageView } => entry.ok)
      .map((entry) => entry.value);
  }

  // ── journal ─────────────────────────────────────────────────────────────

  eventsAfter(after: number, limit?: number): JournalEntry[] {
    const rows = this.db
      .select({
        seq: journalTable.seq,
        type: journalTable.type,
        actor: journalTable.actor,
        payload: journalTable.payload,
        createdAt: journalTable.createdAt,
      })
      .from(journalTable)
      .where(gt(journalTable.seq, after))
      .orderBy(asc(journalTable.seq))
      .limit(clampLimit(limit))
      .all();
    return rows.map((row) => {
      const payload = decodeStoredJson(row.payload);
      return {
        seq: row.seq,
        type: row.type,
        actor: row.actor,
        payload: (payload ?? null) as JsonValue,
        createdAt: row.createdAt,
      };
    });
  }

  /** Journal rows with `seq <= through`, newest first, up to `limit`. */
  eventsThrough(through: number, limit?: number): JournalEntry[] {
    if (through <= 0) return [];
    const rows = this.db
      .select({
        seq: journalTable.seq,
        type: journalTable.type,
        actor: journalTable.actor,
        payload: journalTable.payload,
        createdAt: journalTable.createdAt,
      })
      .from(journalTable)
      .where(lte(journalTable.seq, through))
      .orderBy(desc(journalTable.seq))
      .limit(clampLimit(limit))
      .all();
    return rows.map((row) => {
      const payload = decodeStoredJson(row.payload);
      return {
        seq: row.seq,
        type: row.type,
        actor: row.actor,
        payload: (payload ?? null) as JsonValue,
        createdAt: row.createdAt,
      };
    });
  }

  journalHead(): number {
    const row = this.db
      .select({ head: sql<number | null>`MAX(${journalTable.seq})` })
      .from(journalTable)
      .get();
    return row?.head === null || row?.head === undefined ? 0 : Number(row.head);
  }

  /** Highest message id currently stored; 0 before the first post. */
  latestMessageId(): number {
    const row = this.storage.sql
      .exec("SELECT COALESCE(MAX(id), 0) AS head FROM messages")
      .toArray()[0];
    return row ? Number(row.head) : 0;
  }

  /** Journal sequence at which `messageId` was posted or created as a task, or 0 if absent. */
  messagePostedSeq(messageId: number): number {
    const row = this.storage.sql
      .exec(
        `SELECT seq FROM journal
         WHERE type IN ('message.posted', 'task.created')
           AND json_extract(payload, '$.id') = ?
         ORDER BY seq ASC
         LIMIT 1`,
        messageId,
      )
      .toArray()[0];
    return row ? Number(row.seq) : 0;
  }

  // ── internals ───────────────────────────────────────────────────────────

  private reader(): ReadSql {
    return (query, ...bindings) =>
      this.storage.sql.exec(query, ...bindings).toArray();
  }

  private run<C, T>(input: CommitInput<C, T>): CommitOutcome<C, T> {
    const outcome = commit(this.storage, input, {
      now: this.now,
      db: this.db,
    });
    if (outcome.ok && outcome.journal.length > 0) {
      if (this.heldWakes !== null) this.heldWakes.push(...outcome.journal);
      else this.wakeListeners(outcome.journal);
    }
    return outcome;
  }

  /**
   * Several writes as one: all of them land, or a throw from `writes` undoes
   * every one. Their wakes fire once they have all committed.
   */
  together<T>(writes: () => T): T {
    if (this.heldWakes !== null) return writes();
    const held: number[] = [];
    this.heldWakes = held;
    let value: T;
    try {
      value = this.storage.transactionSync(writes);
    } finally {
      this.heldWakes = null;
    }
    if (held.length > 0) this.wakeListeners(held);
    return value;
  }

  /**
   * Registers a post-commit wake listener and answers its unsubscribe.
   * Listeners fire after a write commits, with the journal rows it appended;
   * one that throws is dropped — a wake never fails the write that fired it.
   */
  onCommit(listener: CommitListener): () => void {
    this.commitListeners.add(listener);
    return () => {
      this.commitListeners.delete(listener);
    };
  }

  /** Fires the wakes after the transaction boundary, never inside it. */
  private wakeListeners(journal: readonly number[]): void {
    for (const listener of [...this.commitListeners]) {
      try {
        listener(journal);
      } catch {
        // A wake is a nudge, not a write participant.
      }
    }
  }

  private guardPayload(
    text: string,
    labels?: BoardLabels,
    origin?: JsonValue,
  ): ReturnType<typeof guardJsonBytes> {
    return guardJsonBytes({
      text,
      labels: labels ?? {},
      origin: origin ?? null,
    });
  }

  private leaseUntil(leaseSeconds: number): string {
    return new Date(Date.parse(this.now()) + leaseSeconds * 1000).toISOString();
  }

  private map<T>(outcome: CommitOutcome<StoreRefusal, T>): StoreResult<T> {
    if (outcome.ok) return { ok: true, value: outcome.value };
    return refused(outcome.conflict);
  }

  private mapCapped<T>(
    outcome: CommitOutcome<StoreRefusal | LimitRefusal, T>,
  ): CappedStoreResult<T> {
    if (outcome.ok) return { ok: true, value: outcome.value };
    return { ok: false, refusal: outcome.conflict };
  }

  private revisionConflict(read: ReadSql, id: number): StoreRefusal {
    const row = read("SELECT revision FROM messages WHERE id = ?", id)[0];
    if (!row) return { ok: false, code: "not_found" };
    return { code: "revision_conflict", revision: Number(row.revision) };
  }

  private isDeleted(read: ReadSql, id: number): boolean {
    return (
      read("SELECT deleted FROM messages WHERE id = ?", id)[0]?.deleted === 1
    );
  }

  private threadOf(read: ReadSql, id: number): number {
    return Number(
      read("SELECT thread FROM messages WHERE id = ?", id)[0]?.thread ?? 0,
    );
  }

  private storedLabelsMap(read: ReadSql, id: number): BoardLabels {
    const raw = read("SELECT labels FROM messages WHERE id = ?", id)[0]?.labels;
    const parsed = decodeStoredJson(raw ?? null);
    return isRecord(parsed) ? (parsed as BoardLabels) : {};
  }

  private storedReactions(read: ReadSql, id: number): Record<string, string[]> {
    const raw = read("SELECT reactions FROM messages WHERE id = ?", id)[0]
      ?.reactions;
    const parsed = decodeStoredJson(raw ?? null);
    return isRecord(parsed) ? (parsed as Record<string, string[]>) : {};
  }

  private taskStateName(read: ReadSql, id: number): TaskStateName | null {
    const row = read(
      "SELECT state FROM task_state WHERE message_id = ?",
      id,
    )[0];
    return row ? (String(row.state) as TaskStateName) : null;
  }

  /** A stored label map with the task's state label folded in, keys sorted. */
  private mergeTaskLabel(
    stored: BoardLabels,
    set: BoardLabels,
    unset: readonly string[],
    taskState: TaskStateName | null,
  ): BoardLabels {
    const merged: BoardLabels = { ...stored };
    for (const name of unset) delete merged[name];
    for (const [name, value] of Object.entries(labelApi.toStoredLabels(set))) {
      merged[name] = value;
    }
    if (taskState !== null) merged[TASK_LABEL] = taskState;
    const sorted: BoardLabels = {};
    for (const name of Object.keys(merged).sort()) sorted[name] = merged[name]!;
    return sorted;
  }

  private insertMessage(
    tx: Tx,
    id: number,
    thread: number,
    parent: number | null,
    after: number | null,
    replyTo: number | null,
    input: PostInput,
    version: number,
    revision: number,
  ): void {
    tx.run(
      `INSERT INTO messages
        (id, channel, thread, parent, after, reply_to, client, author, text, labels, reactions, origin, from_key, no_sync, version, revision, deleted, edited_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)`,
      id,
      input.channel,
      thread,
      parent,
      after,
      replyTo,
      input.clientId ?? null,
      JSON.stringify(input.author),
      input.text,
      JSON.stringify(labelApi.toStoredLabels(input.labels ?? {})),
      "{}",
      input.origin === undefined ? null : JSON.stringify(input.origin),
      input.fromKey ?? null,
      input.noSync ? 1 : 0,
      version,
      revision,
      this.now(),
    );
    tx.run(
      "INSERT INTO messages_fts (rowid, text) VALUES (?, ?)",
      id,
      input.text.toLowerCase(),
    );
    if (input.attachments !== undefined && input.attachments.length > 0) {
      input.attachments.forEach((attachment, position) => {
        tx.run(
          "INSERT OR REPLACE INTO message_attachments (message_id, position, attachment_id, data) VALUES (?, ?, ?, ?)",
          id,
          position,
          attachment.id,
          JSON.stringify(attachment),
        );
      });
    }
    if (input.links !== undefined && input.links.length > 0) {
      this.writeLinksInTx(tx, id, input.links);
    }
  }

  private writeLinksInTx(
    tx: Tx,
    messageId: number,
    links: readonly LinkView[],
  ): void {
    tx.run(
      "DELETE FROM message_link_attachments WHERE message_id = ?",
      messageId,
    );
    if (links.length === 0) {
      tx.run("DELETE FROM message_links WHERE message_id = ?", messageId);
      return;
    }
    tx.run(
      "INSERT INTO message_links (message_id, links) VALUES (?, ?) ON CONFLICT(message_id) DO UPDATE SET links = excluded.links",
      messageId,
      JSON.stringify(links),
    );
    const seen = new Set<string>();
    for (const link of links) {
      for (const file of link.snapshot?.files ?? []) {
        const attachmentId = file.attachment?.id;
        if (attachmentId !== undefined && !seen.has(attachmentId)) {
          seen.add(attachmentId);
          tx.run(
            "INSERT OR IGNORE INTO message_link_attachments (message_id, attachment_id) VALUES (?, ?)",
            messageId,
            attachmentId,
          );
        }
      }
    }
  }

  private readMessage(
    read: ReadSql,
    id: number,
  ): { ok: true; value: MessageView } | NotFound {
    return this.readMessages(read, [id])[0] ?? { ok: false, code: "not_found" };
  }

  /**
   * Hydrates messages and their attachments, links, and task surface in a fixed
   * number of batched reads, so a page of N messages costs the same statement
   * count as one.
   */
  private readMessages(
    read: ReadSql,
    ids: readonly number[],
  ): Array<{ ok: true; value: MessageView } | NotFound> {
    if (ids.length === 0) return [];
    const uniqueIds = [...new Set(ids)];
    const idParam = JSON.stringify(uniqueIds);
    const rows = read(
      "SELECT * FROM messages WHERE id IN (SELECT value FROM json_each(?))",
      idParam,
    );
    const rowsById = new Map<number, SqlRow>();
    for (const row of rows) rowsById.set(Number(row.id), row);

    const views = new Map<number, MessageView>();
    const liveIds: number[] = [];
    for (const id of uniqueIds) {
      const row = rowsById.get(id);
      if (!row) continue;
      const view = rowToMessage(row);
      if (!view.ok) continue;
      views.set(id, view.value);
      if (!view.value.deleted) liveIds.push(id);
    }

    if (liveIds.length > 0) {
      const liveParam = JSON.stringify(liveIds);
      const attachmentRows = read(
        "SELECT message_id, data FROM message_attachments WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY message_id ASC, position ASC",
        liveParam,
      );
      const attachmentsById = new Map<number, Attachment[]>();
      for (const attRow of attachmentRows) {
        const id = Number(attRow.message_id);
        let attachments = attachmentsById.get(id);
        if (attachments === undefined) {
          attachments = [];
          attachmentsById.set(id, attachments);
        }
        try {
          attachments.push(JSON.parse(String(attRow.data)) as Attachment);
        } catch {
          // Skip corrupted attachment metadata rather than poisoning message reads.
        }
      }
      for (const [id, attachments] of attachmentsById) {
        const message = views.get(id);
        if (message !== undefined && attachments.length > 0) {
          views.set(id, { ...message, attachments });
        }
      }

      const linkRows = read(
        "SELECT message_id, links FROM message_links WHERE message_id IN (SELECT value FROM json_each(?))",
        liveParam,
      );
      for (const linkRow of linkRows) {
        if (typeof linkRow.links !== "string") continue;
        try {
          const parsedLinks = JSON.parse(linkRow.links) as LinkView[];
          const message = views.get(Number(linkRow.message_id));
          if (Array.isArray(parsedLinks) && message !== undefined) {
            views.set(Number(linkRow.message_id), {
              ...message,
              links: parsedLinks,
            });
          }
        } catch {
          // Skip corrupted link JSON rather than poisoning message reads.
        }
      }

      const taskRows = read(
        "SELECT * FROM task_state WHERE message_id IN (SELECT value FROM json_each(?))",
        liveParam,
      );
      const taskRowsById = new Map<number, SqlRow>();
      for (const taskRow of taskRows) {
        taskRowsById.set(Number(taskRow.message_id), taskRow);
      }
      const needsById = new Map<number, number[]>();
      if (taskRowsById.size > 0) {
        const taskParam = JSON.stringify([...taskRowsById.keys()]);
        const needsRows = read(
          "SELECT message_id, needs_id FROM task_needs WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY message_id ASC, needs_id ASC",
          taskParam,
        );
        for (const edge of needsRows) {
          const id = Number(edge.message_id);
          const needs = needsById.get(id) ?? [];
          needs.push(Number(edge.needs_id));
          needsById.set(id, needs);
        }
      }
      for (const [id, taskRow] of taskRowsById) {
        const message = views.get(id);
        if (message === undefined) continue;
        const task = this.taskViewOf(taskRow, needsById.get(id) ?? []);
        views.set(id, {
          ...message,
          task,
          // The task's state is its root's `board.task` label too: views keep
          // the two in agreement even while a claim's expiry is only derived.
          labels: { ...message.labels, [TASK_LABEL]: task.state },
        });
      }
    }

    return ids.map((id) => {
      const value = views.get(id);
      return value === undefined
        ? { ok: false, code: "not_found" }
        : { ok: true, value };
    });
  }

  /** A batch message read for use inside a commit: any miss is the typed refusal. */
  private readBatchIn(
    tx: Tx,
    ids: readonly number[],
  ):
    { ok: true; value: MessageView[] } | { ok: false; conflict: StoreRefusal } {
    const values: MessageView[] = [];
    for (const entry of this.readMessages(tx.rows, ids)) {
      if (!entry.ok) return { ok: false, conflict: entry };
      values.push(entry.value);
    }
    return { ok: true, value: values };
  }

  /** A message read for use inside a commit: a miss is the typed refusal. */
  private readIn(
    tx: Tx,
    id: number,
  ): { ok: true; value: MessageView } | { ok: false; conflict: StoreRefusal } {
    const message = this.readMessage(tx.rows, id);
    return message.ok ? message : { ok: false, conflict: message };
  }

  private readTask(read: ReadSql, id: number): TaskView | null {
    const row = read("SELECT * FROM task_state WHERE message_id = ?", id)[0];
    if (!row) return null;
    const needs = read(
      "SELECT needs_id FROM task_needs WHERE message_id = ? ORDER BY needs_id",
      id,
    ).map((edge) => Number(edge.needs_id));
    return this.taskViewOf(row, needs);
  }

  private taskViewOf(row: SqlRow, needs: number[]): TaskView {
    const record = this.taskRecordOf(row);
    const live = this.claimLive(row);
    const state = String(row.state);
    return {
      state: !live && state === "claimed" ? "ready" : (state as TaskStateName),
      owner: record.owner,
      by: record.by,
      for:
        row.assignee === null || row.assignee === undefined
          ? null
          : String(row.assignee),
      assignedBy: record.assignedBy ?? null,
      needs: needs.map(messageRef),
      needsBy: needs.length === 0 ? null : (record.needsBy ?? null),
      epoch: Number(row.epoch),
      claim:
        live && row.claim_holder !== null && row.claim_until !== null
          ? { actor: String(row.claim_holder), until: String(row.claim_until) }
          : null,
      blocked: record.blocked,
      result: record.result,
      reason: record.reason,
    };
  }

  private taskRow(read: ReadSql, id: number): SqlRow | null {
    return (
      read(
        "SELECT t.*, m.deleted FROM task_state t JOIN messages m ON m.id = t.message_id WHERE t.message_id = ?",
        id,
      )[0] ?? null
    );
  }

  private holderOf(row: SqlRow): string | null {
    return row.claim_holder === null || row.claim_holder === undefined
      ? null
      : String(row.claim_holder);
  }

  private claimLive(row: SqlRow): boolean {
    return (
      row.claim_until !== null &&
      row.claim_until !== undefined &&
      Date.parse(String(row.claim_until)) > Date.parse(this.now())
    );
  }

  private claimable(row: SqlRow): boolean {
    const state = String(row.state);
    if (state === "ready") return true;
    return state === "claimed" && !this.claimLive(row);
  }

  private holdsLiveToken(row: SqlRow, token: string): boolean {
    return (
      String(row.state) === "claimed" &&
      typeof row.claim_token === "string" &&
      row.claim_token === claimToken(token) &&
      this.claimLive(row)
    );
  }

  private holdsClaim(row: SqlRow, epoch: number, token: string): boolean {
    return (
      String(row.state) === "claimed" &&
      Number(row.epoch) === epoch &&
      typeof row.claim_token === "string" &&
      row.claim_token === claimToken(token) &&
      this.claimLive(row)
    );
  }

  private isTask(read: ReadSql, id: number): boolean {
    return (
      read("SELECT message_id FROM task_state WHERE message_id = ?", id)
        .length > 0
    );
  }

  private needsMet(read: ReadSql, id: number): boolean {
    const edges = read(
      `SELECT t.state FROM task_needs n
       LEFT JOIN task_state t ON t.message_id = n.needs_id
       WHERE n.message_id = ?`,
      id,
    );
    for (const edge of edges) {
      if (
        edge.state === null ||
        edge.state === undefined ||
        String(edge.state) !== "completed"
      ) {
        return false;
      }
    }
    return true;
  }

  /** States of a batch of prerequisites in one bounded query. */
  private needStates(
    read: ReadSql,
    needs: readonly number[],
  ): Map<number, string> {
    const states = new Map<number, string>();
    if (needs.length === 0) return states;
    const rows = read(
      `SELECT t.message_id, t.state FROM task_state t
       JOIN messages m ON m.id = t.message_id
       WHERE t.message_id IN (SELECT value FROM json_each(?))`,
      JSON.stringify([...new Set(needs)]),
    );
    for (const row of rows) {
      states.set(Number(row.message_id), String(row.state));
    }
    return states;
  }

  /** Checks validity and completion of needs without duplicate state reads. */
  private evaluateNeeds(
    read: ReadSql,
    needs: readonly number[],
  ): { valid: boolean; met: boolean; states: Map<number, string> } {
    const states = this.needStates(read, needs);
    let valid = true;
    let met = true;
    for (const need of needs) {
      const state = states.get(need);
      if (state === undefined || state === "canceled") {
        valid = false;
        break;
      }
      if (state !== "completed") met = false;
    }
    return { valid, met, states };
  }

  private parseNeeds(
    refs: readonly string[] | undefined,
    self: number | null,
  ): number[] | null {
    const needs: number[] = [];
    for (const ref of refs ?? []) {
      const parsed = parseMessageRef(ref);
      if (parsed === null || parsed === self) return null;
      if (!needs.includes(parsed)) needs.push(parsed);
    }
    return needs;
  }

  private wouldCycle(
    read: ReadSql,
    self: number,
    needs: readonly number[],
  ): boolean {
    const seen = new Set<number>();
    let frontier = new Set<number>(needs);
    while (frontier.size > 0) {
      if (frontier.has(self)) return true;
      const batch = [...frontier].filter((id) => !seen.has(id));
      if (batch.length === 0) return false;
      for (const id of batch) seen.add(id);
      const edges = read(
        `SELECT needs_id FROM task_needs
         WHERE message_id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(batch),
      );
      const next = new Set<number>();
      for (const edge of edges) {
        const id = Number(edge.needs_id);
        if (id === self) return true;
        if (!seen.has(id)) next.add(id);
      }
      frontier = next;
    }
    return false;
  }

  /** Completing a prerequisite readies every waiter whose needs are now met. */
  private readyWaiters(tx: Tx, completed: number): void {
    const waiterIds = tx
      .rows("SELECT message_id FROM task_needs WHERE needs_id = ?", completed)
      .map((waiter) => Number(waiter.message_id));
    if (waiterIds.length === 0) return;
    const waiterParam = JSON.stringify([...new Set(waiterIds)]);
    const rows = tx.rows(
      `SELECT t.*, m.deleted FROM task_state t
       JOIN messages m ON m.id = t.message_id
       WHERE t.message_id IN (SELECT value FROM json_each(?))
         AND t.state = 'waiting'`,
      waiterParam,
    );
    if (rows.length === 0) return;
    const rowById = new Map<number, SqlRow>();
    for (const row of rows) rowById.set(Number(row.message_id), row);
    const readyIds = [...new Set(waiterIds)].filter((id) => rowById.has(id));
    if (readyIds.length === 0) return;
    const unmet = tx.rows(
      `SELECT n.message_id FROM task_needs n
       LEFT JOIN task_state t ON t.message_id = n.needs_id
       WHERE n.message_id IN (SELECT value FROM json_each(?))
         AND (t.message_id IS NULL OR t.state != 'completed')`,
      JSON.stringify([...new Set(readyIds)]),
    );
    const unmetIds = new Set(unmet.map((row) => Number(row.message_id)));
    for (const id of readyIds) {
      if (unmetIds.has(id)) continue;
      const row = rowById.get(id)!;
      tx.run("UPDATE task_state SET state = 'ready' WHERE message_id = ?", id);
      this.bumpTaskLabel(tx, id, "ready");
      tx.journal("task.ready", null, {
        id,
        state: "ready",
        for: row.assignee === null ? null : String(row.assignee),
      });
    }
  }

  /** Bumps the root's version and keeps its `board.task` label in agreement. */
  private bumpTaskLabel(tx: Tx, id: number, state: TaskStateName): void {
    tx.run(
      "UPDATE messages SET labels = ?, version = version + 1 WHERE id = ?",
      JSON.stringify(
        this.mergeTaskLabel(this.storedLabelsMap(tx.rows, id), {}, [], state),
      ),
      id,
    );
  }

  private taskRecord(
    owner: string,
    by: string,
    assignedBy: AuthorBlob["by"] | null = null,
    needsBy: AuthorBlob["by"] | null = null,
  ): TaskRecord {
    return {
      owner,
      by,
      for: null,
      assignedBy,
      needsBy,
      blocked: null,
      result: null,
      reason: null,
    };
  }

  private taskRecordOf(row: SqlRow): TaskRecord {
    const fallback: TaskRecord = {
      owner: "",
      by: "",
      for: null,
      blocked: null,
      result: null,
      reason: null,
    };
    const parsed = decodeStoredJson(row.data ?? null);
    if (!isRecord(parsed)) return fallback;
    const record = parsed as Partial<TaskRecord>;
    const isAuthor = (value: unknown): value is AuthorBlob["by"] =>
      isRecord(value) &&
      typeof value.actor === "string" &&
      typeof value.principal === "string" &&
      (typeof value.profile === "string" || value.profile === null);
    return {
      owner: typeof record.owner === "string" ? record.owner : "",
      by: typeof record.by === "string" ? record.by : "",
      for: null,
      assignedBy: isAuthor(record.assignedBy) ? record.assignedBy : null,
      needsBy: isAuthor(record.needsBy) ? record.needsBy : null,
      blocked:
        record.blocked !== null &&
        record.blocked !== undefined &&
        isRecord(record.blocked)
          ? ({
              kind: record.blocked.kind ?? null,
              reason: record.blocked.reason ?? "",
            } as TaskRecord["blocked"])
          : null,
      result: typeof record.result === "string" ? record.result : null,
      reason: typeof record.reason === "string" ? record.reason : null,
    };
  }
}
