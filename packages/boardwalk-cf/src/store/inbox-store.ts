import type {
  InboxChange,
  InboxReason,
  InboxTaskNews,
  MessageView,
} from "@vercel/board";
import type { Access } from "@vercel/board/access";
import { extractMentionedActors } from "../model/profiles.ts";
import type { JournalEntry, JsonValue } from "../model/types.ts";
import type { SqlRow, Storage } from "../storage/interface.ts";

const INBOX_TABLES: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS inbox_state (
    reader TEXT PRIMARY KEY,
    taken_seq INTEGER NOT NULL DEFAULT 0,
    event_seq INTEGER NOT NULL DEFAULT 0,
    follow_seq INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS inbox_follows (
    reader TEXT NOT NULL,
    target_kind TEXT NOT NULL,
    target TEXT NOT NULL,
    by_kind TEXT NOT NULL,
    posted_msg_id INTEGER,
    at_ms INTEGER NOT NULL,
    order_seq INTEGER NOT NULL,
    PRIMARY KEY (reader, target_kind, target)
  )`,
  `CREATE TABLE IF NOT EXISTS inbox_items (
    reader TEXT NOT NULL,
    item_key TEXT NOT NULL,
    thread_id INTEGER NOT NULL,
    message_id INTEGER,
    channel TEXT NOT NULL,
    reasons TEXT NOT NULL,
    read_msg_id INTEGER NOT NULL,
    read_seq INTEGER NOT NULL,
    unread_ids TEXT NOT NULL,
    unread_task TEXT,
    unread_task_seq INTEGER,
    snoozed_until INTEGER,
    at_ms INTEGER NOT NULL,
    order_seq INTEGER NOT NULL,
    version INTEGER NOT NULL,
    last_change TEXT NOT NULL,
    came_version INTEGER,
    came_change TEXT,
    PRIMARY KEY (reader, item_key)
  )`,
  `CREATE INDEX IF NOT EXISTS inbox_items_reader_order ON inbox_items (reader, order_seq DESC)`,
  `CREATE TABLE IF NOT EXISTS inbox_item_events (
    reader TEXT NOT NULL,
    seq INTEGER NOT NULL,
    item_key TEXT NOT NULL,
    event_type TEXT NOT NULL,
    change_kind TEXT NOT NULL,
    thread_id INTEGER NOT NULL,
    message_id INTEGER,
    channel TEXT NOT NULL,
    PRIMARY KEY (reader, seq)
  )`,
];

const REASONS_ORDER: readonly InboxReason[] = [
  "mention",
  "task",
  "thread",
  "channel",
  "added",
];

const UNREAD_CAP = 1000;
/** The most channels (or subtrees) one reader follows at a time. */
export const CHANNEL_FOLLOWS_MAX = 200;
const JOURNAL_PAGE = 500;

export interface InboxReads {
  eventsAfter(after: number, limit: number): JournalEntry[];
  journalHead(): number;
  latestMessageId(): number;
  message(id: number): MessageView | null;
}

export interface InboxStoreOptions {
  reads: InboxReads;
  now?: () => number;
}

export interface StoredInboxItem {
  reader: string;
  itemKey: string;
  threadId: number;
  messageId: number | null;
  channel: string;
  reasons: InboxReason[];
  readMsgId: number;
  readSeq: number;
  unreadIds: number[];
  unreadTask: InboxTaskNews | null;
  unreadTaskSeq: number | null;
  snoozedUntil: number | null;
  atMs: number;
  orderSeq: number;
  version: number;
  lastChange: InboxChange;
  cameVersion: number | null;
  cameChange: "arrived" | "woke" | null;
}

export interface StoredInboxEvent {
  seq: number;
  itemKey: string;
  eventType: "item" | "removed";
  changeKind: InboxChange | "removed";
  threadId: number;
  messageId: number | null;
  channel: string;
}

export interface StoredChannelFollow {
  channel: string;
  by: "asked";
  atMs: number;
  orderSeq: number;
}

export interface StoredThreadFollow {
  threadId: number;
  by: "asked" | "posted" | "mentioned";
  atMs: number;
  orderSeq: number;
}

export function itemKeyOf(threadId: number, messageId: number | null): string {
  return messageId === null ? `t${threadId}` : `m${messageId}`;
}

export function isItemUnread(item: StoredInboxItem): boolean {
  return item.unreadIds.length > 0 || item.unreadTask !== null;
}

/** Whether a followed channel (or `www/` subtree) covers `channel`. */
export function channelCovers(followed: string, channel: string): boolean {
  return followed.endsWith("/")
    ? channel === followed.slice(0, -1) || channel.startsWith(followed)
    : channel === followed;
}

function mergeReasons(
  current: readonly InboxReason[],
  more: readonly InboxReason[],
): InboxReason[] {
  return REASONS_ORDER.filter(
    (reason) => current.includes(reason) || more.includes(reason),
  );
}

function isRecord(
  value: JsonValue | undefined,
): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function rowToItem(row: SqlRow): StoredInboxItem {
  const unreadTaskRaw = row.unread_task;
  const unreadTask: InboxTaskNews | null =
    unreadTaskRaw === "assigned" || unreadTaskRaw === "ready"
      ? unreadTaskRaw
      : null;
  const cameChangeRaw = row.came_change;
  const cameChange: "arrived" | "woke" | null =
    cameChangeRaw === "arrived" || cameChangeRaw === "woke"
      ? cameChangeRaw
      : null;
  return {
    reader: String(row.reader),
    itemKey: String(row.item_key),
    threadId: Number(row.thread_id),
    messageId:
      row.message_id === null || row.message_id === undefined
        ? null
        : Number(row.message_id),
    channel: String(row.channel),
    reasons: parseJsonArray<InboxReason>(row.reasons),
    readMsgId: Number(row.read_msg_id),
    readSeq: Number(row.read_seq),
    unreadIds: parseJsonArray<number>(row.unread_ids),
    unreadTask,
    unreadTaskSeq:
      row.unread_task_seq === null || row.unread_task_seq === undefined
        ? null
        : Number(row.unread_task_seq),
    snoozedUntil:
      row.snoozed_until === null || row.snoozed_until === undefined
        ? null
        : Number(row.snoozed_until),
    atMs: Number(row.at_ms),
    orderSeq: Number(row.order_seq),
    version: Number(row.version),
    lastChange: String(row.last_change) as InboxChange,
    cameVersion:
      row.came_version === null || row.came_version === undefined
        ? null
        : Number(row.came_version),
    cameChange,
  };
}

function rowToEvent(row: SqlRow): StoredInboxEvent {
  return {
    seq: Number(row.seq),
    itemKey: String(row.item_key),
    eventType: String(row.event_type) === "removed" ? "removed" : "item",
    changeKind: String(row.change_kind) as InboxChange | "removed",
    threadId: Number(row.thread_id),
    messageId:
      row.message_id === null || row.message_id === undefined
        ? null
        : Number(row.message_id),
    channel: String(row.channel),
  };
}

/**
 * Per-actor user inbox store over the single Storage seam.
 *
 * Materializes journal events incrementally per reader (`takeIn`), persists
 * follows/leaves, items, and per-reader change history in SQLite, and notifies
 * in-process change listeners for long-polling `inboxEvents`.
 */
export class InboxStore {
  private readonly storage: Storage;
  private readonly reads: InboxReads;
  private readonly now: () => number;
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(storage: Storage, options: InboxStoreOptions) {
    this.storage = storage;
    this.reads = options.reads;
    this.now = options.now ?? Date.now;
    this.storage.transactionSync(() => {
      for (const ddl of INBOX_TABLES) {
        this.storage.sql.exec(ddl);
      }
    });
  }

  /** Subscribes to direct inbox writes for `reader`; returns an unsubscribe fn. */
  onChange(reader: string, listener: () => void): () => void {
    let set = this.listeners.get(reader);
    if (!set) {
      set = new Set();
      this.listeners.set(reader, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(reader);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(reader);
    };
  }

  private notify(reader: string): void {
    const set = this.listeners.get(reader);
    if (!set) return;
    for (const listener of [...set]) {
      listener();
    }
  }

  private ensureState(reader: string): {
    takenSeq: number;
    eventSeq: number;
    followSeq: number;
  } {
    this.storage.sql.exec(
      "INSERT OR IGNORE INTO inbox_state (reader, taken_seq, event_seq, follow_seq) VALUES (?, 0, 0, 0)",
      reader,
    );
    const row = this.storage.sql
      .exec(
        "SELECT taken_seq, event_seq, follow_seq FROM inbox_state WHERE reader = ?",
        reader,
      )
      .toArray()[0];
    return {
      takenSeq: row ? Number(row.taken_seq) : 0,
      eventSeq: row ? Number(row.event_seq) : 0,
      followSeq: row ? Number(row.follow_seq) : 0,
    };
  }

  private bumpEventSeq(reader: string): number {
    this.storage.sql.exec(
      "INSERT OR IGNORE INTO inbox_state (reader, taken_seq, event_seq, follow_seq) VALUES (?, 0, 0, 0)",
      reader,
    );
    this.storage.sql.exec(
      "UPDATE inbox_state SET event_seq = event_seq + 1 WHERE reader = ?",
      reader,
    );
    const row = this.storage.sql
      .exec("SELECT event_seq FROM inbox_state WHERE reader = ?", reader)
      .toArray()[0];
    return row ? Number(row.event_seq) : 1;
  }

  private bumpFollowSeq(reader: string): number {
    this.storage.sql.exec(
      "INSERT OR IGNORE INTO inbox_state (reader, taken_seq, event_seq, follow_seq) VALUES (?, 0, 0, 0)",
      reader,
    );
    this.storage.sql.exec(
      "UPDATE inbox_state SET follow_seq = follow_seq + 1 WHERE reader = ?",
      reader,
    );
    const row = this.storage.sql
      .exec("SELECT follow_seq FROM inbox_state WHERE reader = ?", reader)
      .toArray()[0];
    return row ? Number(row.follow_seq) : 1;
  }

  private getItemRaw(reader: string, itemKey: string): StoredInboxItem | null {
    const row = this.storage.sql
      .exec(
        "SELECT * FROM inbox_items WHERE reader = ? AND item_key = ?",
        reader,
        itemKey,
      )
      .toArray()[0];
    return row ? rowToItem(row) : null;
  }

  private recordItemEvent(
    reader: string,
    seq: number,
    itemKey: string,
    eventType: "item" | "removed",
    changeKind: InboxChange | "removed",
    threadId: number,
    messageId: number | null,
    channel: string,
  ): void {
    this.storage.sql.exec(
      `INSERT INTO inbox_item_events
        (reader, seq, item_key, event_type, change_kind, thread_id, message_id, channel)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      reader,
      seq,
      itemKey,
      eventType,
      changeKind,
      threadId,
      messageId,
      channel,
    );
  }

  private followsThreadRaw(reader: string, threadId: number): boolean {
    return (
      this.storage.sql
        .exec(
          "SELECT 1 FROM inbox_follows WHERE reader = ? AND target_kind = 'thread' AND target = ?",
          reader,
          String(threadId),
        )
        .toArray().length > 0
    );
  }

  private leftThreadRaw(reader: string, threadId: number): boolean {
    return (
      this.storage.sql
        .exec(
          "SELECT 1 FROM inbox_follows WHERE reader = ? AND target_kind = 'left' AND target = ?",
          reader,
          String(threadId),
        )
        .toArray().length > 0
    );
  }

  private channelBringsRaw(
    reader: string,
    threadId: number,
    channel: string,
  ): boolean {
    if (
      !this.followsThreadRaw(reader, threadId) &&
      this.leftThreadRaw(reader, threadId)
    ) {
      return false;
    }
    const rows = this.storage.sql
      .exec(
        "SELECT target FROM inbox_follows WHERE reader = ? AND target_kind = 'channel'",
        reader,
      )
      .toArray();
    return rows.some((row) => channelCovers(String(row.target), channel));
  }

  private upsertThreadFollowRaw(
    reader: string,
    threadId: number,
    byKind: "asked" | "posted" | "mentioned",
    postedMsgId: number | null,
    atMs: number,
  ): void {
    const key = String(threadId);
    this.storage.sql.exec(
      "DELETE FROM inbox_follows WHERE reader = ? AND target_kind = 'left' AND target = ?",
      reader,
      key,
    );
    const orderSeq = this.bumpFollowSeq(reader);
    this.storage.sql.exec(
      `INSERT INTO inbox_follows (reader, target_kind, target, by_kind, posted_msg_id, at_ms, order_seq)
       VALUES (?, 'thread', ?, ?, ?, ?, ?)
       ON CONFLICT (reader, target_kind, target) DO UPDATE SET
         by_kind = excluded.by_kind,
         posted_msg_id = excluded.posted_msg_id,
         at_ms = excluded.at_ms,
         order_seq = excluded.order_seq`,
      reader,
      key,
      byKind,
      postedMsgId,
      atMs,
      orderSeq,
    );
  }

  private arriveRaw(params: {
    reader: string;
    threadId: number;
    msgId: number | null;
    seq: number;
    channel: string;
    reasons: readonly InboxReason[];
    atMs: number;
    task: InboxTaskNews | null;
  }): void {
    const { reader, threadId, msgId, seq, channel, reasons, atMs, task } =
      params;
    const key = itemKeyOf(threadId, null);
    const existing = this.getItemRaw(reader, key);
    const evSeq = this.bumpEventSeq(reader);

    if (existing === null) {
      const readMsgId = task === null && msgId !== null ? msgId - 1 : 0;
      const readSeq = seq - 1;
      const unreadIds = task === null && msgId !== null ? [msgId] : [];
      const unreadTask = task;
      const unreadTaskSeq = task !== null ? seq : null;
      const mergedReasons = mergeReasons([], reasons);

      this.storage.sql.exec(
        `INSERT INTO inbox_items
          (reader, item_key, thread_id, message_id, channel, reasons, read_msg_id, read_seq,
           unread_ids, unread_task, unread_task_seq, snoozed_until, at_ms, order_seq, version,
           last_change, came_version, came_change)
         VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'arrived', ?, 'arrived')`,
        reader,
        key,
        threadId,
        channel,
        JSON.stringify(mergedReasons),
        readMsgId,
        readSeq,
        JSON.stringify(unreadIds),
        unreadTask,
        unreadTaskSeq,
        atMs,
        evSeq,
        evSeq,
        evSeq,
      );
    } else {
      let unreadIds = existing.unreadIds;
      let unreadTask = existing.unreadTask;
      let unreadTaskSeq = existing.unreadTaskSeq;

      if (task !== null) {
        if (seq > existing.readSeq) {
          unreadTask = task;
          unreadTaskSeq = seq;
        }
      } else if (
        msgId !== null &&
        msgId > existing.readMsgId &&
        !unreadIds.includes(msgId)
      ) {
        unreadIds = [...unreadIds, msgId].slice(-UNREAD_CAP);
      }

      const mergedReasons = mergeReasons(existing.reasons, reasons);
      this.storage.sql.exec(
        `UPDATE inbox_items SET
           channel = ?,
           reasons = ?,
           unread_ids = ?,
           unread_task = ?,
           unread_task_seq = ?,
           snoozed_until = NULL,
           at_ms = ?,
           order_seq = ?,
           version = ?,
           last_change = 'arrived',
           came_version = ?,
           came_change = 'arrived'
         WHERE reader = ? AND item_key = ?`,
        channel,
        JSON.stringify(mergedReasons),
        JSON.stringify(unreadIds),
        unreadTask,
        unreadTaskSeq,
        atMs,
        evSeq,
        evSeq,
        evSeq,
        reader,
        key,
      );
    }

    this.recordItemEvent(
      reader,
      evSeq,
      key,
      "item",
      "arrived",
      threadId,
      null,
      channel,
    );
  }

  private readThroughRaw(
    reader: string,
    threadId: number,
    throughMsgId: number,
    throughSeq: number,
  ): void {
    const key = itemKeyOf(threadId, null);
    const existing = this.getItemRaw(reader, key);
    if (existing === null) return;
    if (throughMsgId <= existing.readMsgId && throughSeq <= existing.readSeq) {
      return;
    }
    const nextReadMsgId = Math.max(existing.readMsgId, throughMsgId);
    const nextReadSeq = Math.max(existing.readSeq, throughSeq);
    const nextUnreadIds = existing.unreadIds.filter((id) => id > nextReadMsgId);
    const clearTask =
      existing.unreadTask !== null &&
      existing.unreadTaskSeq !== null &&
      existing.unreadTaskSeq <= nextReadSeq;
    const nextUnreadTask = clearTask ? null : existing.unreadTask;
    const nextUnreadTaskSeq = clearTask ? null : existing.unreadTaskSeq;
    const evSeq = this.bumpEventSeq(reader);

    this.storage.sql.exec(
      `UPDATE inbox_items SET
         read_msg_id = ?,
         read_seq = ?,
         unread_ids = ?,
         unread_task = ?,
         unread_task_seq = ?,
         version = ?,
         last_change = 'read'
       WHERE reader = ? AND item_key = ?`,
      nextReadMsgId,
      nextReadSeq,
      JSON.stringify(nextUnreadIds),
      nextUnreadTask,
      nextUnreadTaskSeq,
      evSeq,
      reader,
      key,
    );

    this.recordItemEvent(
      reader,
      evSeq,
      key,
      "item",
      "read",
      threadId,
      null,
      existing.channel,
    );
  }

  /**
   * Advances `reader`'s inbox through the board journal up to its current head.
   *
   * When `narrowed` is false, events in channels `!access.readable(channel)` are
   * permanently skipped without persisting items, follows, or cursor bumps.
   * When `narrowed` is true (e.g. `x-board-can`), processing stops before any
   * unreadable candidate event so the actor's un-narrowed cursor is not corrupted.
   */
  takeIn(reader: string, access: Access, narrowed: boolean): void {
    const head = this.reads.journalHead();
    let prevEntry: JournalEntry | null = null;

    const checkReadable = (channel: string): "allow" | "skip" | "defer" => {
      if (access.readable(channel)) return "allow";
      return narrowed ? "defer" : "skip";
    };

    for (;;) {
      const state = this.storage.transactionSync(() =>
        this.ensureState(reader),
      );
      if (state.takenSeq >= head) return;

      const entries = this.reads.eventsAfter(state.takenSeq, JOURNAL_PAGE);
      if (entries.length === 0) return;

      // If starting mid-stream, inspect the entry immediately before entries[0]
      // so `task.ready` knows whether `reader` readied the task in the same write.
      if (prevEntry === null && state.takenSeq > 0) {
        const before = this.reads.eventsAfter(state.takenSeq - 1, 1)[0];
        if (before !== undefined && before.seq === state.takenSeq) {
          prevEntry = before;
        }
      }

      const deferred = this.storage.transactionSync(() => {
        const fresh = this.ensureState(reader);
        let cursor = fresh.takenSeq;
        let stoppedByNarrowing = false;

        for (const entry of entries) {
          if (entry.seq <= cursor) {
            prevEntry = entry;
            continue;
          }
          const whenParsed = Date.parse(entry.createdAt);
          const whenMs = Number.isFinite(whenParsed) ? whenParsed : this.now();
          const payload = isRecord(entry.payload) ? entry.payload : null;

          if (entry.type === "channel.renamed" && payload !== null) {
            const from = typeof payload.from === "string" ? payload.from : null;
            const to = typeof payload.to === "string" ? payload.to : null;
            if (from !== null && to !== null) {
              if (
                narrowed &&
                (!access.readable(from) || !access.readable(to))
              ) {
                stoppedByNarrowing = true;
                break;
              }
              this.storage.sql.exec(
                "UPDATE inbox_items SET channel = ? WHERE reader = ? AND channel = ?",
                to,
                reader,
                from,
              );
              this.storage.sql.exec(
                "UPDATE inbox_item_events SET channel = ? WHERE reader = ? AND channel = ?",
                to,
                reader,
                from,
              );
              // A follow names its channel by path. Left on the old path it
              // would watch nothing, then follow whatever channel is made
              // there next. Only the exact follow moves: a subtree follow
              // (`from/`) still covers the channels under the old path. A
              // reader who already follows the new path keeps that row.
              this.storage.sql.exec(
                "UPDATE OR IGNORE inbox_follows SET target = ? WHERE reader = ? AND target_kind = 'channel' AND target = ?",
                to,
                reader,
                from,
              );
              this.storage.sql.exec(
                "DELETE FROM inbox_follows WHERE reader = ? AND target_kind = 'channel' AND target = ?",
                reader,
                from,
              );
            }
          } else if (entry.type === "task.created" && payload !== null) {
            const id = typeof payload.id === "number" ? payload.id : null;
            if (id !== null) {
              const assignee =
                typeof payload.for === "string" ? payload.for : null;
              const byActor = entry.actor;
              const createdChannel =
                typeof payload.channel === "string" ? payload.channel : null;
              const msg = this.reads.message(id);
              const channel = msg?.channel ?? createdChannel;
              // Who it named as it was written; rows from before that was
              // kept have only what the text says now.
              const mentioned = Array.isArray(payload.mentions)
                ? payload.mentions
                : extractMentionedActors(msg?.text ?? "");

              if (byActor === reader) {
                if (createdChannel !== null) {
                  if (
                    narrowed &&
                    channel !== null &&
                    !access.readable(channel)
                  ) {
                    stoppedByNarrowing = true;
                    break;
                  }
                  this.upsertThreadFollowRaw(reader, id, "posted", id, whenMs);
                  this.readThroughRaw(reader, id, id, entry.seq);
                }
              } else {
                // When a task was created directly (not adopted) and not deleted, check mentions/channel as the root was written.
                const msgReasons =
                  createdChannel !== null && msg !== null && !msg.deleted
                    ? mergeReasons(
                        [],
                        [
                          ...(mentioned.includes(reader)
                            ? (["mention"] as const)
                            : []),
                          ...(this.followsThreadRaw(reader, id)
                            ? (["thread"] as const)
                            : []),
                          ...(this.channelBringsRaw(reader, id, createdChannel)
                            ? (["channel"] as const)
                            : []),
                        ],
                      )
                    : [];
                const hasTaskAssign = assignee === reader && channel !== null;
                if (
                  (msgReasons.length > 0 || hasTaskAssign) &&
                  channel !== null
                ) {
                  const verdict = checkReadable(channel);
                  if (verdict === "defer") {
                    stoppedByNarrowing = true;
                    break;
                  }
                  if (verdict === "allow") {
                    if (msgReasons.length > 0 && msg !== null) {
                      this.arriveRaw({
                        reader,
                        threadId: id,
                        msgId: id,
                        seq: entry.seq,
                        channel: msg.channel,
                        reasons: msgReasons,
                        atMs: whenMs,
                        task: null,
                      });
                      if (
                        msgReasons.includes("mention") &&
                        !this.followsThreadRaw(reader, id)
                      ) {
                        this.upsertThreadFollowRaw(
                          reader,
                          id,
                          "mentioned",
                          null,
                          whenMs,
                        );
                      }
                    }
                    if (hasTaskAssign) {
                      this.arriveRaw({
                        reader,
                        threadId: id,
                        msgId: null,
                        seq: entry.seq,
                        channel,
                        reasons: ["task"],
                        atMs: whenMs,
                        task: "assigned",
                      });
                    }
                  }
                }
              }
            }
          } else if (entry.type === "task.assigned" && payload !== null) {
            const id = typeof payload.id === "number" ? payload.id : null;
            const assignee =
              typeof payload.for === "string" ? payload.for : null;
            if (id !== null && assignee === reader && entry.actor !== reader) {
              const msg = this.reads.message(id);
              if (msg !== null) {
                const verdict = checkReadable(msg.channel);
                if (verdict === "defer") {
                  stoppedByNarrowing = true;
                  break;
                }
                if (verdict === "allow") {
                  this.arriveRaw({
                    reader,
                    threadId: id,
                    msgId: null,
                    seq: entry.seq,
                    channel: msg.channel,
                    reasons: ["task"],
                    atMs: whenMs,
                    task: "assigned",
                  });
                }
              }
            }
          } else if (entry.type === "task.ready" && payload !== null) {
            const id = typeof payload.id === "number" ? payload.id : null;
            const assignee =
              typeof payload.for === "string" ? payload.for : null;
            if (id !== null) {
              const msg = this.reads.message(id);
              const readiedSelf =
                prevEntry !== null &&
                (prevEntry.type === "task.created" ||
                  prevEntry.type === "task.needs_changed" ||
                  prevEntry.type === "task.unblocked") &&
                isRecord(prevEntry.payload) &&
                prevEntry.payload.id === id &&
                prevEntry.actor === reader;

              if (msg !== null && !readiedSelf) {
                const reasons = mergeReasons(
                  [],
                  [
                    ...(assignee === reader ? (["task"] as const) : []),
                    ...(this.followsThreadRaw(reader, id)
                      ? (["thread"] as const)
                      : []),
                    ...(this.channelBringsRaw(reader, id, msg.channel)
                      ? (["channel"] as const)
                      : []),
                  ],
                );
                if (reasons.length > 0) {
                  const verdict = checkReadable(msg.channel);
                  if (verdict === "defer") {
                    stoppedByNarrowing = true;
                    break;
                  }
                  if (verdict === "allow") {
                    this.arriveRaw({
                      reader,
                      threadId: id,
                      msgId: null,
                      seq: entry.seq,
                      channel: msg.channel,
                      reasons,
                      atMs: whenMs,
                      task: "ready",
                    });
                  }
                }
              }
            }
          } else if (entry.type === "message.posted" && payload !== null) {
            const msgId = typeof payload.id === "number" ? payload.id : null;
            if (msgId !== null) {
              const root =
                typeof payload.thread === "number"
                  ? payload.thread
                  : typeof payload.re === "number"
                    ? payload.re
                    : msgId;
              const liveMsg = this.reads.message(msgId);
              const postedChannel =
                typeof payload.channel === "string"
                  ? payload.channel
                  : (liveMsg?.channel ?? "");
              const liveChannel = liveMsg?.channel ?? postedChannel;
              const byRecord = isRecord(payload.by) ? payload.by : null;
              const byActor =
                entry.actor ??
                (byRecord !== null && typeof byRecord.actor === "string"
                  ? byRecord.actor
                  : null);
              const text = typeof payload.text === "string" ? payload.text : "";

              if (byActor === reader) {
                if (narrowed && !access.readable(liveChannel)) {
                  stoppedByNarrowing = true;
                  break;
                }
                this.upsertThreadFollowRaw(
                  reader,
                  root,
                  "posted",
                  msgId,
                  whenMs,
                );
                this.readThroughRaw(reader, root, msgId, entry.seq);
              } else {
                const reasons = mergeReasons(
                  [],
                  [
                    ...(extractMentionedActors(text).includes(reader)
                      ? (["mention"] as const)
                      : []),
                    ...(this.followsThreadRaw(reader, root)
                      ? (["thread"] as const)
                      : []),
                    ...(this.channelBringsRaw(reader, root, postedChannel)
                      ? (["channel"] as const)
                      : []),
                  ],
                );
                if (reasons.length > 0) {
                  const verdict = checkReadable(liveChannel);
                  if (verdict === "defer") {
                    stoppedByNarrowing = true;
                    break;
                  }
                  if (verdict === "allow") {
                    this.arriveRaw({
                      reader,
                      threadId: root,
                      msgId,
                      seq: entry.seq,
                      channel: postedChannel,
                      reasons,
                      atMs: whenMs,
                      task: null,
                    });
                    if (
                      reasons.includes("mention") &&
                      !this.followsThreadRaw(reader, root)
                    ) {
                      this.upsertThreadFollowRaw(
                        reader,
                        root,
                        "mentioned",
                        null,
                        whenMs,
                      );
                    }
                  }
                }
              }
            }
          }

          cursor = entry.seq;
          prevEntry = entry;
        }

        if (cursor > fresh.takenSeq) {
          this.storage.sql.exec(
            "UPDATE inbox_state SET taken_seq = ? WHERE reader = ?",
            cursor,
            reader,
          );
        }
        return stoppedByNarrowing;
      });

      if (deferred || entries.length < JOURNAL_PAGE) return;
    }
  }

  /** Wakes every snoozed item of `reader` whose snooze deadline has passed. */
  wake(reader: string, nowMs: number = this.now()): number {
    const woke = this.storage.transactionSync(() => {
      const due = this.storage.sql
        .exec(
          `SELECT * FROM inbox_items
           WHERE reader = ? AND snoozed_until IS NOT NULL AND snoozed_until <= ?
           ORDER BY snoozed_until ASC, order_seq ASC`,
          reader,
          nowMs,
        )
        .toArray()
        .map(rowToItem);

      for (const item of due) {
        const evSeq = this.bumpEventSeq(reader);
        this.storage.sql.exec(
          `UPDATE inbox_items SET
             snoozed_until = NULL,
             at_ms = ?,
             order_seq = ?,
             version = ?,
             last_change = 'woke',
             came_version = ?,
             came_change = 'woke'
           WHERE reader = ? AND item_key = ?`,
          nowMs,
          evSeq,
          evSeq,
          evSeq,
          reader,
          item.itemKey,
        );
        this.recordItemEvent(
          reader,
          evSeq,
          item.itemKey,
          "item",
          "woke",
          item.threadId,
          item.messageId,
          item.channel,
        );
      }
      return due.length;
    });
    if (woke > 0) this.notify(reader);
    return woke;
  }

  /** All stored items for `reader`, ordered newest (`order_seq DESC`) first, plus current event cursor. */
  snapshot(reader: string): { items: StoredInboxItem[]; eventSeq: number } {
    return this.storage.transactionSync(() => {
      const state = this.ensureState(reader);
      const items = this.storage.sql
        .exec(
          "SELECT * FROM inbox_items WHERE reader = ? ORDER BY order_seq DESC",
          reader,
        )
        .toArray()
        .map(rowToItem);
      return { items, eventSeq: state.eventSeq };
    });
  }

  /** Current per-reader event sequence (0 when no inbox event has occurred yet). */
  eventHead(reader: string): number {
    const row = this.storage.sql
      .exec("SELECT event_seq FROM inbox_state WHERE reader = ?", reader)
      .toArray()[0];
    return row ? Number(row.event_seq) : 0;
  }

  /** Looks up the item a message names: its own standalone item first, then its thread's. */
  findItemForMessage(
    reader: string,
    threadId: number,
    messageId: number,
  ): StoredInboxItem | null {
    return (
      this.getItemRaw(reader, itemKeyOf(threadId, messageId)) ??
      this.getItemRaw(reader, itemKeyOf(threadId, null))
    );
  }

  /** Gets one item by key. */
  getItem(reader: string, itemKey: string): StoredInboxItem | null {
    return this.getItemRaw(reader, itemKey);
  }

  /** Reads up to `limit` per-reader inbox events with `seq > afterSeq`. */
  eventsAfter(
    reader: string,
    afterSeq: number,
    limit: number = 200,
  ): { events: StoredInboxEvent[]; cursor: number; full: boolean } {
    const rows = this.storage.sql
      .exec(
        `SELECT * FROM inbox_item_events
         WHERE reader = ? AND seq > ?
         ORDER BY seq ASC
         LIMIT ?`,
        reader,
        afterSeq,
        limit,
      )
      .toArray()
      .map(rowToEvent);
    const last = rows[rows.length - 1];
    return {
      events: rows,
      cursor: last ? last.seq : afterSeq,
      full: rows.length === limit,
    };
  }

  /** Adds a thread (`messageId = null`) or standalone reply (`messageId != null`) to `reader`'s inbox. */
  addItem(params: {
    reader: string;
    threadId: number;
    messageId: number | null;
    channel: string;
    lastMsgId: number;
  }): StoredInboxItem {
    const { reader, threadId, messageId, channel, lastMsgId } = params;
    const key = itemKeyOf(threadId, messageId);
    const nowMs = this.now();
    const journalHead = this.reads.journalHead();

    const item = this.storage.transactionSync(() => {
      const existing = this.getItemRaw(reader, key);
      const evSeq = this.bumpEventSeq(reader);

      if (existing !== null) {
        const mergedReasons = mergeReasons(existing.reasons, ["added"]);
        this.storage.sql.exec(
          `UPDATE inbox_items SET
             reasons = ?,
             version = ?,
             last_change = 'added'
           WHERE reader = ? AND item_key = ?`,
          JSON.stringify(mergedReasons),
          evSeq,
          reader,
          key,
        );
      } else {
        this.storage.sql.exec(
          `INSERT INTO inbox_items
            (reader, item_key, thread_id, message_id, channel, reasons, read_msg_id, read_seq,
             unread_ids, unread_task, unread_task_seq, snoozed_until, at_ms, order_seq, version,
             last_change, came_version, came_change)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, 'added', NULL, NULL)`,
          reader,
          key,
          threadId,
          messageId,
          channel,
          JSON.stringify(["added"]),
          lastMsgId - 1,
          journalHead,
          JSON.stringify([lastMsgId]),
          nowMs,
          evSeq,
          evSeq,
        );
      }

      this.recordItemEvent(
        reader,
        evSeq,
        key,
        "item",
        "added",
        threadId,
        messageId,
        channel,
      );
      return this.getItemRaw(reader, key)!;
    });

    this.notify(reader);
    return item;
  }

  /** Removes the item named by `itemKey`. Returns true if an item was removed. */
  removeItem(reader: string, itemKey: string): boolean {
    const removed = this.storage.transactionSync(() => {
      const existing = this.getItemRaw(reader, itemKey);
      if (existing === null) return false;
      this.storage.sql.exec(
        "DELETE FROM inbox_items WHERE reader = ? AND item_key = ?",
        reader,
        itemKey,
      );
      const evSeq = this.bumpEventSeq(reader);
      this.recordItemEvent(
        reader,
        evSeq,
        itemKey,
        "removed",
        "removed",
        existing.threadId,
        existing.messageId,
        existing.channel,
      );
      return true;
    });
    if (removed) this.notify(reader);
    return removed;
  }

  /** Marks an item read up to `throughMsgId` / `throughSeq`. */
  markRead(
    reader: string,
    itemKey: string,
    throughMsgId: number,
    throughSeq: number,
    clearTask: boolean,
  ): StoredInboxItem | null {
    let changed = false;
    const item = this.storage.transactionSync(() => {
      const existing = this.getItemRaw(reader, itemKey);
      if (existing === null) return null;

      const needsChange =
        throughMsgId > existing.readMsgId ||
        throughSeq > existing.readSeq ||
        existing.unreadIds.some((id) => id <= throughMsgId) ||
        (clearTask && existing.unreadTask !== null);

      if (!needsChange) return existing;

      const nextReadMsgId = Math.max(existing.readMsgId, throughMsgId);
      const nextReadSeq = Math.max(existing.readSeq, throughSeq);
      const nextUnreadIds = existing.unreadIds.filter(
        (id) => id > nextReadMsgId,
      );
      const shouldClearTask =
        clearTask ||
        (existing.unreadTask !== null &&
          existing.unreadTaskSeq !== null &&
          existing.unreadTaskSeq <= nextReadSeq);
      const nextUnreadTask = shouldClearTask ? null : existing.unreadTask;
      const nextUnreadTaskSeq = shouldClearTask ? null : existing.unreadTaskSeq;
      const evSeq = this.bumpEventSeq(reader);

      this.storage.sql.exec(
        `UPDATE inbox_items SET
           read_msg_id = ?,
           read_seq = ?,
           unread_ids = ?,
           unread_task = ?,
           unread_task_seq = ?,
           version = ?,
           last_change = 'read'
         WHERE reader = ? AND item_key = ?`,
        nextReadMsgId,
        nextReadSeq,
        JSON.stringify(nextUnreadIds),
        nextUnreadTask,
        nextUnreadTaskSeq,
        evSeq,
        reader,
        itemKey,
      );
      this.recordItemEvent(
        reader,
        evSeq,
        itemKey,
        "item",
        "read",
        existing.threadId,
        existing.messageId,
        existing.channel,
      );
      changed = true;
      return this.getItemRaw(reader, itemKey);
    });
    if (changed) this.notify(reader);
    return item;
  }

  /** Marks an item unread from `fromMsgId` onward with explicit `unreadIds`. */
  markUnread(
    reader: string,
    itemKey: string,
    fromMsgId: number,
    unreadIds: readonly number[],
  ): StoredInboxItem | null {
    let changed = false;
    const item = this.storage.transactionSync(() => {
      const existing = this.getItemRaw(reader, itemKey);
      if (existing === null) return null;
      const evSeq = this.bumpEventSeq(reader);
      this.storage.sql.exec(
        `UPDATE inbox_items SET
           read_msg_id = ?,
           unread_ids = ?,
           version = ?,
           last_change = 'unread'
         WHERE reader = ? AND item_key = ?`,
        fromMsgId - 1,
        JSON.stringify(unreadIds.slice(-UNREAD_CAP)),
        evSeq,
        reader,
        itemKey,
      );
      this.recordItemEvent(
        reader,
        evSeq,
        itemKey,
        "item",
        "unread",
        existing.threadId,
        existing.messageId,
        existing.channel,
      );
      changed = true;
      return this.getItemRaw(reader, itemKey);
    });
    if (changed) this.notify(reader);
    return item;
  }

  /** Snoozes an item until `untilMs`, or ends the snooze when `untilMs === null`. */
  snoozeItem(
    reader: string,
    itemKey: string,
    untilMs: number | null,
  ): StoredInboxItem | null {
    let changed = false;
    const item = this.storage.transactionSync(() => {
      const existing = this.getItemRaw(reader, itemKey);
      if (existing === null) return null;
      const evSeq = this.bumpEventSeq(reader);
      const change: InboxChange = untilMs === null ? "woke" : "snoozed";
      this.storage.sql.exec(
        `UPDATE inbox_items SET
           snoozed_until = ?,
           version = ?,
           last_change = ?
         WHERE reader = ? AND item_key = ?`,
        untilMs,
        evSeq,
        change,
        reader,
        itemKey,
      );
      this.recordItemEvent(
        reader,
        evSeq,
        itemKey,
        "item",
        change,
        existing.threadId,
        existing.messageId,
        existing.channel,
      );
      changed = true;
      return this.getItemRaw(reader, itemKey);
    });
    if (changed) this.notify(reader);
    return item;
  }

  /**
   * Follows a channel (or `www/` subtree). Idempotent: returns existing follow
   * as-is. Null when the reader already follows as many channels as it may.
   */
  followChannel(reader: string, channel: string): StoredChannelFollow | null {
    const nowMs = this.now();
    return this.storage.transactionSync(() => {
      const existing = this.storage.sql
        .exec(
          "SELECT at_ms, order_seq FROM inbox_follows WHERE reader = ? AND target_kind = 'channel' AND target = ?",
          reader,
          channel,
        )
        .toArray()[0];
      if (existing !== undefined) {
        return {
          channel,
          by: "asked" as const,
          atMs: Number(existing.at_ms),
          orderSeq: Number(existing.order_seq),
        };
      }
      const held = this.storage.sql
        .exec(
          "SELECT COUNT(*) AS n FROM inbox_follows WHERE reader = ? AND target_kind = 'channel'",
          reader,
        )
        .toArray()[0];
      if (Number(held?.n ?? 0) >= CHANNEL_FOLLOWS_MAX) return null;
      const orderSeq = this.bumpFollowSeq(reader);
      this.storage.sql.exec(
        `INSERT INTO inbox_follows (reader, target_kind, target, by_kind, posted_msg_id, at_ms, order_seq)
         VALUES (?, 'channel', ?, 'asked', NULL, ?, ?)`,
        reader,
        channel,
        nowMs,
        orderSeq,
      );
      return { channel, by: "asked" as const, atMs: nowMs, orderSeq };
    });
  }

  /** Unfollows a channel. Returns false when it was not followed. */
  unfollowChannel(reader: string, channel: string): boolean {
    return this.storage.transactionSync(() => {
      const existing = this.storage.sql
        .exec(
          "SELECT 1 FROM inbox_follows WHERE reader = ? AND target_kind = 'channel' AND target = ?",
          reader,
          channel,
        )
        .toArray()[0];
      if (existing === undefined) return false;
      this.storage.sql.exec(
        "DELETE FROM inbox_follows WHERE reader = ? AND target_kind = 'channel' AND target = ?",
        reader,
        channel,
      );
      return true;
    });
  }

  /** Follows a thread. Idempotent: returns existing follow (preserving its `by`) as-is. */
  followThread(reader: string, threadId: number): StoredThreadFollow {
    const nowMs = this.now();
    const key = String(threadId);
    return this.storage.transactionSync(() => {
      const existing = this.storage.sql
        .exec(
          "SELECT by_kind, at_ms, order_seq FROM inbox_follows WHERE reader = ? AND target_kind = 'thread' AND target = ?",
          reader,
          key,
        )
        .toArray()[0];
      if (existing !== undefined) {
        return {
          threadId,
          by: String(existing.by_kind) as "asked" | "posted" | "mentioned",
          atMs: Number(existing.at_ms),
          orderSeq: Number(existing.order_seq),
        };
      }
      this.storage.sql.exec(
        "DELETE FROM inbox_follows WHERE reader = ? AND target_kind = 'left' AND target = ?",
        reader,
        key,
      );
      const orderSeq = this.bumpFollowSeq(reader);
      this.storage.sql.exec(
        `INSERT INTO inbox_follows (reader, target_kind, target, by_kind, posted_msg_id, at_ms, order_seq)
         VALUES (?, 'thread', ?, 'asked', NULL, ?, ?)`,
        reader,
        key,
        nowMs,
        orderSeq,
      );
      return { threadId, by: "asked" as const, atMs: nowMs, orderSeq };
    });
  }

  /** Leaves a thread (whether explicitly followed or not). Returns false only if already left. */
  unfollowThread(reader: string, threadId: number): boolean {
    const nowMs = this.now();
    const key = String(threadId);
    return this.storage.transactionSync(() => {
      if (this.leftThreadRaw(reader, threadId)) return false;
      this.storage.sql.exec(
        "DELETE FROM inbox_follows WHERE reader = ? AND target_kind = 'thread' AND target = ?",
        reader,
        key,
      );
      const orderSeq = this.bumpFollowSeq(reader);
      this.storage.sql.exec(
        `INSERT INTO inbox_follows (reader, target_kind, target, by_kind, posted_msg_id, at_ms, order_seq)
         VALUES (?, 'left', ?, 'left', NULL, ?, ?)`,
        reader,
        key,
        nowMs,
        orderSeq,
      );
      return true;
    });
  }

  /** Lists all channel and thread follows for `reader`. */
  listFollows(reader: string): {
    channels: StoredChannelFollow[];
    threads: StoredThreadFollow[];
  } {
    const channelRows = this.storage.sql
      .exec(
        `SELECT target, at_ms, order_seq FROM inbox_follows
         WHERE reader = ? AND target_kind = 'channel'
         ORDER BY target ASC`,
        reader,
      )
      .toArray();
    const threadRows = this.storage.sql
      .exec(
        `SELECT target, by_kind, at_ms, order_seq FROM inbox_follows
         WHERE reader = ? AND target_kind = 'thread'
         ORDER BY order_seq DESC`,
        reader,
      )
      .toArray();
    return {
      channels: channelRows.map((row) => ({
        channel: String(row.target),
        by: "asked" as const,
        atMs: Number(row.at_ms),
        orderSeq: Number(row.order_seq),
      })),
      threads: threadRows.map((row) => ({
        threadId: Number(row.target),
        by: String(row.by_kind) as "asked" | "posted" | "mentioned",
        atMs: Number(row.at_ms),
        orderSeq: Number(row.order_seq),
      })),
    };
  }
}
