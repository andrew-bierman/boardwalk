import { eq, sql } from "drizzle-orm";
import { createBoardDb } from "../storage/drizzle.ts";
import type { Storage } from "../storage/interface.ts";
import { meta } from "./drizzle-schema.ts";

/**
 * The schema version this build reads and writes. A database stamped with a
 * higher version was made by a newer build: refuse it rather than misread it.
 */
export const SCHEMA_VERSION = 6;

const TABLES: readonly string[] = [
  // Board-level metadata: the schema version lives here.
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,

  // One row per channel path, with the counts a channel view carries.
  `CREATE TABLE IF NOT EXISTS channels (
    path TEXT PRIMARY KEY,
    messages INTEGER NOT NULL DEFAULT 0,
    threads INTEGER NOT NULL DEFAULT 0,
    last_index INTEGER NOT NULL DEFAULT 0
  )`,

  // Every message, tombstones included: a deleted message keeps its row readable.
  // A root carries thread = its own id; a reply carries the root's id.
  `CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY,
    channel TEXT NOT NULL,
    thread INTEGER NOT NULL,
    parent INTEGER,
    after INTEGER,
    reply_to INTEGER,
    client TEXT,
    author TEXT NOT NULL,
    text TEXT NOT NULL,
    labels TEXT NOT NULL,
    reactions TEXT NOT NULL,
    origin TEXT,
    from_key TEXT,
    no_sync INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    edited_at TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS messages_channel_thread ON messages (channel, thread)`,
  `CREATE INDEX IF NOT EXISTS messages_client ON messages (client)`,
  // The reply-order fence: which reply already holds a thread's after slot.
  `CREATE INDEX IF NOT EXISTS messages_thread_after ON messages (thread, after)`,
  // Full-text trigram index over lowercased live message text, keyed by message id (rowid).
  `CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, tokenize='trigram')`,

  // One row per task, keyed by its root message. Scalars that queries filter on
  // are columns; the rest of the task record travels as JSON beside them.
  `CREATE TABLE IF NOT EXISTS task_state (
    message_id INTEGER PRIMARY KEY,
    state TEXT NOT NULL,
    epoch INTEGER NOT NULL DEFAULT 0,
    claim_token TEXT,
    claim_until TEXT,
    claim_holder TEXT,
    assignee TEXT,
    needs_human INTEGER NOT NULL DEFAULT 0,
    data TEXT NOT NULL DEFAULT '{}'
  )`,
  `CREATE INDEX IF NOT EXISTS task_state_state ON task_state (state)`,

  // Which tasks wait for which: an edge from the waiter to its prerequisite.
  `CREATE TABLE IF NOT EXISTS task_needs (
    message_id INTEGER NOT NULL,
    needs_id INTEGER NOT NULL,
    PRIMARY KEY (message_id, needs_id)
  )`,
  `CREATE INDEX IF NOT EXISTS task_needs_reverse ON task_needs (needs_id)`,

  // Platform users mentioned in imports, so actors() knows them as well as writers.
  `CREATE TABLE IF NOT EXISTS mentioned_actors (
    actor_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    author TEXT NOT NULL,
    PRIMARY KEY (actor_id, channel)
  )`,

  // Atomic batch multi-create idempotency: client batch id → request hash and task ids.
  `CREATE TABLE IF NOT EXISTS task_batches (
    id TEXT PRIMARY KEY,
    actor TEXT NOT NULL,
    principal TEXT NOT NULL,
    request TEXT,
    task_ids TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,

  // The event log: the only event truth. Sequences are allocated inside the
  // commit transaction, so a failed write leaves no gap. Never truncated.
  `CREATE TABLE IF NOT EXISTS journal (
    seq INTEGER PRIMARY KEY,
    type TEXT NOT NULL,
    actor TEXT,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,

  // All id sequences: message ids, journal sequences, inbox arrival order.
  // Each allocation is an UPDATE inside the transaction that spends it.
  `CREATE TABLE IF NOT EXISTS counters (
    key TEXT PRIMARY KEY,
    value INTEGER NOT NULL
  )`,

  // Registered watchers: the tail expression as JSON, the actor they act as.
  `CREATE TABLE IF NOT EXISTS watchers (
    id TEXT PRIMARY KEY,
    tail TEXT NOT NULL,
    actor TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  // Journal sequences a watcher's tail matched, with the delivery lease and ack.
  `CREATE TABLE IF NOT EXISTS watcher_matches (
    watcher TEXT NOT NULL,
    seq INTEGER NOT NULL,
    lease_until TEXT,
    acked INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    attempt INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (watcher, seq)
  )`,
  `CREATE INDEX IF NOT EXISTS watcher_matches_lease ON watcher_matches (watcher, lease_until)`,

  // A thread's sync: its channel, its targets, each platform thread it is on.
  `CREATE TABLE IF NOT EXISTS sync_threads (
    thread INTEGER PRIMARY KEY,
    data TEXT NOT NULL
  )`,
  // Platform thread key → the board thread it belongs to.
  `CREATE TABLE IF NOT EXISTS sync_external_threads (
    external TEXT PRIMARY KEY,
    thread INTEGER NOT NULL
  )`,
  // Where each message's copy lives, per target: the delivery receipt.
  `CREATE TABLE IF NOT EXISTS sync_receipts (
    message_id INTEGER NOT NULL,
    target TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (message_id, target)
  )`,
  // Platform message key → the board message it is a copy of, or came in as.
  `CREATE TABLE IF NOT EXISTS sync_find (
    key TEXT PRIMARY KEY,
    thread INTEGER NOT NULL,
    message_id INTEGER
  )`,

  // Platform events waiting for their sync to deliver them: deduplicated per
  // owning principal and sync key, leased to the deliverer until it acks.
  `CREATE TABLE IF NOT EXISTS inbox_events (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL DEFAULT '',
    key TEXT NOT NULL,
    dedupe TEXT NOT NULL,
    thread TEXT NOT NULL,
    arrival INTEGER NOT NULL,
    event TEXT NOT NULL,
    raw TEXT,
    lease_until TEXT,
    acked INTEGER NOT NULL DEFAULT 0,
    attempt INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS inbox_events_dedupe ON inbox_events (owner, key, dedupe)`,
  `CREATE INDEX IF NOT EXISTS inbox_events_delivery ON inbox_events (owner, key, arrival)`,

  // Attachments carried directly by a message, in display order.
  `CREATE TABLE IF NOT EXISTS message_attachments (
    message_id INTEGER NOT NULL,
    position INTEGER NOT NULL,
    attachment_id TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (message_id, attachment_id)
  )`,
  `CREATE INDEX IF NOT EXISTS message_attachments_attachment ON message_attachments (attachment_id)`,

  // External link previews/snapshots attached to a message.
  `CREATE TABLE IF NOT EXISTS message_links (
    message_id INTEGER PRIMARY KEY,
    links TEXT NOT NULL
  )`,

  // Reverse index of attachments carried inside a message's link snapshots.
  `CREATE TABLE IF NOT EXISTS message_link_attachments (
    message_id INTEGER NOT NULL,
    attachment_id TEXT NOT NULL,
    PRIMARY KEY (message_id, attachment_id)
  )`,
  `CREATE INDEX IF NOT EXISTS message_link_attachments_attachment ON message_link_attachments (attachment_id)`,

  // Failed delivery records for sync, schedule, and watcher operations awaiting retry or GC.
  `CREATE TABLE IF NOT EXISTS dead_letters (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    target TEXT NOT NULL,
    payload TEXT NOT NULL,
    error TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'pending',
    last_attempt_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS dead_letters_status_created ON dead_letters (status, created_at)`,

  // Operator audit log for admin actions (redactions, etc.) kept separate from the protocol event journal.
  `CREATE TABLE IF NOT EXISTS admin_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    actor TEXT,
    target TEXT NOT NULL,
    detail TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS admin_audit_created ON admin_audit (created_at)`,

  // Syncs the board runs itself. A row exists only while it can receive events.
  `CREATE TABLE IF NOT EXISTS managed_syncs (
    id TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    source TEXT NOT NULL,
    state TEXT NOT NULL,
    reason TEXT,
    by_actor TEXT NOT NULL,
    created_at TEXT NOT NULL,
    slack_app TEXT,
    slack_workspace TEXT,
    slack_channel TEXT,
    slack_name TEXT,
    connector TEXT,
    service TEXT,
    raw INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS managed_syncs_channel ON managed_syncs (channel)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS managed_syncs_connector ON managed_syncs (connector) WHERE connector IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS managed_syncs_slack ON managed_syncs (slack_app, slack_workspace, slack_channel) WHERE slack_app IS NOT NULL`,
];

interface SchemaMigration {
  readonly from: number;
  readonly to: number;
  readonly apply: (storage: Storage) => void;
}

const MIGRATIONS: readonly SchemaMigration[] = [
  {
    from: 1,
    to: 2,
    apply: (storage) => {
      const columns = storage.sql
        .exec("PRAGMA table_info(inbox_events)")
        .toArray();
      if (columns.length > 0) {
        if (!columns.some((col) => col.name === "owner")) {
          storage.sql.exec(
            "ALTER TABLE inbox_events ADD COLUMN owner TEXT NOT NULL DEFAULT ''",
          );
        }
        storage.sql.exec("DROP INDEX IF EXISTS inbox_events_dedupe");
        storage.sql.exec("DROP INDEX IF EXISTS inbox_events_delivery");
        storage.sql.exec(
          "CREATE UNIQUE INDEX IF NOT EXISTS inbox_events_dedupe ON inbox_events (owner, key, dedupe)",
        );
        storage.sql.exec(
          "CREATE INDEX IF NOT EXISTS inbox_events_delivery ON inbox_events (owner, key, arrival)",
        );
      }
    },
  },
  {
    from: 2,
    to: 3,
    apply: (storage) => {
      storage.sql.exec(
        "CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, tokenize='trigram')",
      );
      backfillMessagesFts(storage);
    },
  },
  {
    from: 3,
    to: 4,
    apply: (storage) => {
      const columns = storage.sql.exec("PRAGMA table_info(messages)").toArray();
      if (columns.length === 0) return;
      if (!columns.some((col) => col.name === "reply_to")) {
        storage.sql.exec("ALTER TABLE messages ADD COLUMN reply_to INTEGER");
      }
      // Older rows exposed their reply target through `parent` whenever it
      // wasn't the root; seed `reply_to` from that so views keep their answer.
      storage.sql.exec(
        "UPDATE messages SET reply_to = parent WHERE reply_to IS NULL AND parent IS NOT NULL AND parent != thread",
      );
    },
  },
  {
    from: 4,
    to: 5,
    apply: (storage) => {
      const hasReceipts =
        storage.sql
          .exec(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_receipts'",
          )
          .toArray().length > 0;
      if (!hasReceipts) return;
      // Older builds wrote `files: null` on every message receipt and never
      // read it back. A null now means the platform refused the files, so the
      // old ones go back to unset: files still to send.
      storage.sql.exec(
        "UPDATE sync_receipts SET data = json_remove(data, '$.files') WHERE json_valid(data) AND json_type(data, '$.files') = 'null'",
      );
    },
  },
  {
    from: 5,
    to: 6,
    apply: (storage) => {
      const columns = storage.sql
        .exec("PRAGMA table_info(watcher_matches)")
        .toArray();
      if (columns.length === 0) return;
      if (columns.some((col) => col.name === "attempt")) return;
      storage.sql.exec(
        "ALTER TABLE watcher_matches ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0",
      );
    },
  },
];

function parseSchemaVersion(raw: unknown): number {
  if (typeof raw !== "string" || !/^[1-9][0-9]*$/.test(raw)) {
    throw new Error(
      `Corrupt board schema version: ${JSON.stringify(raw)} (expected a positive integer)`,
    );
  }
  const version = Number(raw);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new Error(
      `Corrupt board schema version: ${JSON.stringify(raw)} (expected a positive safe integer)`,
    );
  }
  return version;
}

/**
 * Creates every table and index that isn't there yet, runs any pending schema
 * migrations, and stamps the schema version via `drizzle-orm/durable-sqlite`.
 * Idempotent: safe to run at every bind. A corrupt or newer database version
 * is refused rather than misread.
 */
export function initSchema(storage: Storage): void {
  const db = createBoardDb(storage);
  db.transaction((tx) => {
    tx.run(sql.raw(TABLES[0]!));
    const stamped = tx
      .select({ value: meta.value })
      .from(meta)
      .where(eq(meta.key, "schema_version"))
      .get();
    if (stamped === undefined) {
      for (const ddl of TABLES.slice(1)) tx.run(sql.raw(ddl));
      tx.insert(meta)
        .values({ key: "schema_version", value: String(SCHEMA_VERSION) })
        .run();
      return;
    }
    let version = parseSchemaVersion(stamped.value);
    if (version > SCHEMA_VERSION) {
      throw new Error(
        `Board schema version ${version} is newer than this build reads (${SCHEMA_VERSION})`,
      );
    }
    while (version < SCHEMA_VERSION) {
      const migration = MIGRATIONS.find((step) => step.from === version);
      if (migration === undefined) {
        throw new Error(
          `No board schema migration path from version ${version} to ${SCHEMA_VERSION}`,
        );
      }
      migration.apply(storage);
      version = migration.to;
      tx.update(meta)
        .set({ value: String(version) })
        .where(eq(meta.key, "schema_version"))
        .run();
    }
    for (const ddl of TABLES.slice(1)) tx.run(sql.raw(ddl));
  });
}

/**
 * Idempotently syncs `messages_fts` for any pre-existing live messages missing
 * from the index and removes any stale entries for tombstoned messages.
 * Lowercasing happens in JavaScript so non-ASCII Unicode folding matches search.
 */
function backfillMessagesFts(storage: Storage): void {
  const hasMessages =
    storage.sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'",
      )
      .toArray().length > 0;
  if (!hasMessages) return;
  storage.sql.exec(
    "DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE deleted = 1)",
  );
  const missing = storage.sql
    .exec(
      `SELECT m.id, m.text FROM messages m
       WHERE m.deleted = 0
         AND NOT EXISTS (SELECT 1 FROM messages_fts f WHERE f.rowid = m.id)`,
    )
    .toArray();
  for (const row of missing) {
    storage.sql.exec(
      "INSERT INTO messages_fts (rowid, text) VALUES (?, ?)",
      Number(row.id),
      String(row.text).toLowerCase(),
    );
  }
}
