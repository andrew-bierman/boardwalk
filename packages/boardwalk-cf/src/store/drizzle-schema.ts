import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

/** Board-level metadata (schema_version, etc.). */
export const meta = sqliteTable("meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

/** One row per channel path, with counts a channel view carries. */
export const channels = sqliteTable("channels", {
  path: text("path").primaryKey(),
  messages: integer("messages").notNull().default(0),
  threads: integer("threads").notNull().default(0),
  lastIndex: integer("last_index").notNull().default(0),
});

/** Every message, tombstones included. */
export const messages = sqliteTable(
  "messages",
  {
    id: integer("id").primaryKey(),
    channel: text("channel").notNull(),
    thread: integer("thread").notNull(),
    parent: integer("parent"),
    after: integer("after"),
    replyTo: integer("reply_to"),
    client: text("client"),
    author: text("author").notNull(),
    text: text("text").notNull(),
    labels: text("labels").notNull(),
    reactions: text("reactions").notNull(),
    origin: text("origin"),
    fromKey: text("from_key"),
    noSync: integer("no_sync").notNull().default(0),
    version: integer("version").notNull(),
    revision: integer("revision").notNull(),
    deleted: integer("deleted").notNull().default(0),
    editedAt: text("edited_at"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("messages_channel_thread").on(table.channel, table.thread),
    index("messages_client").on(table.client),
    index("messages_thread_after").on(table.thread, table.after),
  ],
);

/** One row per task, keyed by its root message id. */
export const taskState = sqliteTable(
  "task_state",
  {
    messageId: integer("message_id").primaryKey(),
    state: text("state").notNull(),
    epoch: integer("epoch").notNull().default(0),
    claimToken: text("claim_token"),
    claimUntil: text("claim_until"),
    claimHolder: text("claim_holder"),
    assignee: text("assignee"),
    needsHuman: integer("needs_human").notNull().default(0),
    data: text("data").notNull().default("{}"),
  },
  (table) => [index("task_state_state").on(table.state)],
);

/** Dependency edges from a waiting task to its prerequisite task. */
export const taskNeeds = sqliteTable(
  "task_needs",
  {
    messageId: integer("message_id").notNull(),
    needsId: integer("needs_id").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.messageId, table.needsId] }),
    index("task_needs_reverse").on(table.needsId),
  ],
);

/** Platform users mentioned in imports, so actors() knows them as well as writers. */
export const mentionedActors = sqliteTable(
  "mentioned_actors",
  {
    actorId: text("actor_id").notNull(),
    channel: text("channel").notNull(),
    author: text("author").notNull(),
  },
  (table) => [primaryKey({ columns: [table.actorId, table.channel] })],
);

/** Atomic batch multi-create idempotency records. */
export const taskBatches = sqliteTable("task_batches", {
  id: text("id").primaryKey(),
  actor: text("actor").notNull(),
  principal: text("principal").notNull(),
  request: text("request"),
  taskIds: text("task_ids").notNull(),
  createdAt: text("created_at").notNull(),
});

/** Append-only event journal: the sole source of truth for events. */
export const journal = sqliteTable("journal", {
  seq: integer("seq").primaryKey(),
  type: text("type").notNull(),
  actor: text("actor"),
  payload: text("payload").notNull(),
  createdAt: text("created_at").notNull(),
});

/** Transactional monotonic counters for message ids, journal seqs, and inbox arrival. */
export const counters = sqliteTable("counters", {
  key: text("key").primaryKey(),
  value: integer("value").notNull(),
});

/** Registered watcher specifications per principal. */
export const watchers = sqliteTable("watchers", {
  id: text("id").primaryKey(),
  tail: text("tail").notNull(),
  actor: text("actor").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/** Pending and acked watcher tail matches with delivery leases. */
export const watcherMatches = sqliteTable(
  "watcher_matches",
  {
    watcher: text("watcher").notNull(),
    seq: integer("seq").notNull(),
    leaseUntil: text("lease_until"),
    acked: integer("acked").notNull().default(0),
    createdAt: text("created_at").notNull(),
    attempt: integer("attempt").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.watcher, table.seq] }),
    index("watcher_matches_lease").on(table.watcher, table.leaseUntil),
  ],
);

/** Thread sync state keyed by board thread id. */
export const syncThreads = sqliteTable("sync_threads", {
  thread: integer("thread").primaryKey(),
  data: text("data").notNull(),
});

/** Platform external thread key -> board thread id. */
export const syncExternalThreads = sqliteTable("sync_external_threads", {
  external: text("external").primaryKey(),
  thread: integer("thread").notNull(),
});

/** Delivery receipts per board message and target. */
export const syncReceipts = sqliteTable(
  "sync_receipts",
  {
    messageId: integer("message_id").notNull(),
    target: text("target").notNull(),
    data: text("data").notNull(),
  },
  (table) => [primaryKey({ columns: [table.messageId, table.target] })],
);

/** Platform message key -> board thread and message id. */
export const syncFind = sqliteTable("sync_find", {
  key: text("key").primaryKey(),
  thread: integer("thread").notNull(),
  messageId: integer("message_id"),
});

/** Principal-scoped sync inbox events with delivery leases. */
export const inboxEvents = sqliteTable(
  "inbox_events",
  {
    id: text("id").primaryKey(),
    owner: text("owner").notNull().default(""),
    key: text("key").notNull(),
    dedupe: text("dedupe").notNull(),
    thread: text("thread").notNull(),
    arrival: integer("arrival").notNull(),
    event: text("event").notNull(),
    raw: text("raw"),
    leaseUntil: text("lease_until"),
    acked: integer("acked").notNull().default(0),
    attempt: integer("attempt").notNull().default(0),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("inbox_events_dedupe").on(table.owner, table.key, table.dedupe),
    index("inbox_events_delivery").on(table.owner, table.key, table.arrival),
  ],
);

/** Dead-letter queue for failed sync, schedule, and watcher deliveries. */
export const deadLetters = sqliteTable(
  "dead_letters",
  {
    id: text("id").primaryKey(),
    source: text("source").notNull(),
    target: text("target").notNull(),
    payload: text("payload").notNull(),
    error: text("error").notNull(),
    attempts: integer("attempts").notNull().default(1),
    status: text("status").notNull().default("pending"),
    lastAttemptAt: text("last_attempt_at").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("dead_letters_status_created").on(table.status, table.createdAt),
  ],
);

/** Operator audit log for admin mutations (kept separate from the protocol event journal). */
export const adminAudit = sqliteTable(
  "admin_audit",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    action: text("action").notNull(),
    actor: text("actor"),
    target: text("target").notNull(),
    detail: text("detail").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("admin_audit_created").on(table.createdAt)],
);

export const boardSchema = {
  meta,
  channels,
  messages,
  taskState,
  taskNeeds,
  mentionedActors,
  taskBatches,
  journal,
  counters,
  watchers,
  watcherMatches,
  syncThreads,
  syncExternalThreads,
  syncReceipts,
  syncFind,
  inboxEvents,
  deadLetters,
  adminAudit,
};

export type BoardSchema = typeof boardSchema;
