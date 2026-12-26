import { describe, expect, test } from "bun:test";
import { ShimStorage } from "../storage/shim.ts";
import { initSchema, SCHEMA_VERSION } from "./schema.ts";
import { SyncStore } from "./sync-store.ts";

function indexColumns(storage: ShimStorage, indexName: string): string[] {
  return storage.sql
    .exec(`PRAGMA index_info(${indexName})`)
    .toArray()
    .map((row) => String(row.name));
}

function tableColumns(storage: ShimStorage, tableName: string): string[] {
  return storage.sql
    .exec(`PRAGMA table_info(${tableName})`)
    .toArray()
    .map((row) => String(row.name));
}

function schemaVersion(storage: ShimStorage): string | null {
  const row = storage.sql
    .exec("SELECT value FROM meta WHERE key = 'schema_version'")
    .toArray()[0];
  return row === undefined ? null : String(row.value);
}

describe("schema initialization and migrations", () => {
  test("fresh database initializes at current schema version with owner-scoped inbox_events", () => {
    const storage = new ShimStorage(":memory:");
    try {
      initSchema(storage);

      expect(SCHEMA_VERSION).toBe(6);
      expect(schemaVersion(storage)).toBe("6");
      expect(tableColumns(storage, "inbox_events")).toContain("owner");
      expect(indexColumns(storage, "inbox_events_dedupe")).toEqual([
        "owner",
        "key",
        "dedupe",
      ]);
      expect(indexColumns(storage, "inbox_events_delivery")).toEqual([
        "owner",
        "key",
        "arrival",
      ]);
    } finally {
      storage.close();
    }
  });

  test("re-running initSchema on a v2 database is a safe no-op", () => {
    const storage = new ShimStorage(":memory:");
    try {
      initSchema(storage);
      storage.sql.exec(
        `INSERT INTO inbox_events
           (id, owner, key, dedupe, thread, arrival, event, raw, lease_until, acked, attempt, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, ?)`,
        "prj_a\u001fslack\u001fevt-1",
        "prj_a",
        "slack",
        "evt-1",
        "slack:chan:1",
        1,
        "{}",
        null,
        "2026-01-01T00:00:00.000Z",
      );

      initSchema(storage);

      expect(schemaVersion(storage)).toBe("6");
      const rows = storage.sql
        .exec("SELECT id, owner, key, dedupe FROM inbox_events")
        .toArray();
      expect(rows).toEqual([
        {
          id: "prj_a\u001fslack\u001fevt-1",
          owner: "prj_a",
          key: "slack",
          dedupe: "evt-1",
        },
      ]);
    } finally {
      storage.close();
    }
  });

  test("migrates an existing v1 database to v2 while preserving existing rows and rebuilding indexes", () => {
    const storage = new ShimStorage(":memory:");
    try {
      storage.sql.exec(
        "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
      );
      storage.sql.exec(
        "INSERT INTO meta (key, value) VALUES ('schema_version', '1')",
      );
      storage.sql.exec(`
        CREATE TABLE inbox_events (
          id TEXT PRIMARY KEY,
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
        )
      `);
      storage.sql.exec(
        "CREATE UNIQUE INDEX inbox_events_dedupe ON inbox_events (key, dedupe)",
      );
      storage.sql.exec(
        "CREATE INDEX inbox_events_delivery ON inbox_events (key, arrival)",
      );
      storage.sql.exec(
        `INSERT INTO inbox_events
           (id, key, dedupe, thread, arrival, event, raw, lease_until, acked, attempt, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, ?)`,
        "slack\u001fevt-legacy",
        "slack",
        "evt-legacy",
        "slack:chan:1",
        1,
        '{"kind":"message"}',
        '{"legacy":true}',
        "2026-01-01T00:00:00.000Z",
      );

      initSchema(storage);

      expect(schemaVersion(storage)).toBe("6");
      expect(tableColumns(storage, "inbox_events")).toContain("owner");
      expect(indexColumns(storage, "inbox_events_dedupe")).toEqual([
        "owner",
        "key",
        "dedupe",
      ]);
      expect(indexColumns(storage, "inbox_events_delivery")).toEqual([
        "owner",
        "key",
        "arrival",
      ]);

      const preserved = storage.sql
        .exec(
          "SELECT id, owner, key, dedupe, thread, arrival, event, raw FROM inbox_events",
        )
        .toArray();
      expect(preserved).toEqual([
        {
          id: "slack\u001fevt-legacy",
          owner: "",
          key: "slack",
          dedupe: "evt-legacy",
          thread: "slack:chan:1",
          arrival: 1,
          event: '{"kind":"message"}',
          raw: '{"legacy":true}',
        },
      ]);

      // Two different principals can now store the same (key, dedupe) pair.
      storage.sql.exec(
        `INSERT INTO inbox_events
           (id, owner, key, dedupe, thread, arrival, event, raw, lease_until, acked, attempt, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, 0, ?)`,
        "prj_a\u001fslack\u001fevt-legacy",
        "prj_a",
        "slack",
        "evt-legacy",
        "slack:chan:1",
        2,
        "{}",
        "2026-01-01T00:00:01.000Z",
      );
      storage.sql.exec(
        `INSERT INTO inbox_events
           (id, owner, key, dedupe, thread, arrival, event, raw, lease_until, acked, attempt, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, 0, ?)`,
        "prj_b\u001fslack\u001fevt-legacy",
        "prj_b",
        "slack",
        "evt-legacy",
        "slack:chan:1",
        3,
        "{}",
        "2026-01-01T00:00:02.000Z",
      );

      // Re-running initSchema after migration stays a safe no-op.
      initSchema(storage);
      expect(schemaVersion(storage)).toBe("6");
    } finally {
      storage.close();
    }
  });

  test("SyncStore on a migrated v1 database preserves legacy rows under empty owner and isolates new principal pushes", () => {
    const storage = new ShimStorage(":memory:");
    try {
      storage.sql.exec(
        "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
      );
      storage.sql.exec(
        "INSERT INTO meta (key, value) VALUES ('schema_version', '1')",
      );
      storage.sql.exec(`
        CREATE TABLE inbox_events (
          id TEXT PRIMARY KEY,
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
        )
      `);
      storage.sql.exec(
        "CREATE UNIQUE INDEX inbox_events_dedupe ON inbox_events (key, dedupe)",
      );
      storage.sql.exec(
        "CREATE INDEX inbox_events_delivery ON inbox_events (key, arrival)",
      );
      storage.sql.exec(
        `INSERT INTO inbox_events
           (id, key, dedupe, thread, arrival, event, raw, lease_until, acked, attempt, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, ?)`,
        "slack\u001fevt-1",
        "slack",
        "evt-1",
        "slack:C1:1",
        1,
        '{"kind":"message","channel":"slack:C1","thread":"slack:C1:1"}',
        '{"legacy":true}',
        "2026-01-01T00:00:00.000Z",
      );

      const sync = new SyncStore(storage, {
        now: () => "2026-01-02T00:00:00.000Z",
        reads: {
          eventsAfter: () => [],
          journalHead: () => 0,
          message: () => null,
        },
      });

      expect(schemaVersion(storage)).toBe("6");
      // Legacy row stays under owner = '' and is not visible to real principals.
      expect(sync.listInbox("", "slack", { limit: 10 })).toHaveLength(1);
      expect(sync.listInbox("prj_a", "slack", { limit: 10 })).toEqual([]);
      expect(sync.listInbox("prj_b", "slack", { limit: 10 })).toEqual([]);

      // New pushes with the same key and event id are isolated per principal.
      const pushA = sync.pushInbox("prj_a", "slack", [
        {
          id: "evt-1",
          event: { kind: "message", channel: "slack:C1", thread: "slack:C1:1" },
          raw: { owner: "A" },
        },
      ]);
      const pushB = sync.pushInbox("prj_b", "slack", [
        {
          id: "evt-1",
          event: { kind: "message", channel: "slack:C1", thread: "slack:C1:1" },
          raw: { owner: "B" },
        },
      ]);
      expect(pushA.ok).toBe(true);
      expect(pushB.ok).toBe(true);

      const listA = sync.listInbox("prj_a", "slack", { limit: 10 });
      const listB = sync.listInbox("prj_b", "slack", { limit: 10 });
      expect(listA).toHaveLength(1);
      expect(listA[0]!.raw).toEqual({ owner: "A" });
      expect(listB).toHaveLength(1);
      expect(listB[0]!.raw).toEqual({ owner: "B" });

      const leasedA = sync.nextInbox("prj_a", "slack", {
        visible: () => true,
        limit: 10,
        now: Date.parse("2026-01-02T00:00:00.000Z"),
      });
      expect(leasedA).toHaveLength(1);
      expect(leasedA[0]!.raw).toEqual({ owner: "A" });
      expect(
        sync.ackInbox("prj_b", "slack", leasedA[0]!.id, {
          lease: leasedA[0]!.lease,
        }),
      ).toBe("gone");
      expect(
        sync.ackInbox("prj_a", "slack", leasedA[0]!.id, {
          lease: leasedA[0]!.lease,
        }),
      ).toBe("acked");
    } finally {
      storage.close();
    }
  });

  test("migrates a v3 database by adding reply_to and seeding it from legacy parent targets", () => {
    const storage = new ShimStorage(":memory:");
    try {
      storage.sql.exec(
        "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
      );
      storage.sql.exec(
        "INSERT INTO meta (key, value) VALUES ('schema_version', '3')",
      );
      storage.sql.exec(`
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY,
          channel TEXT NOT NULL,
          thread INTEGER NOT NULL,
          parent INTEGER,
          after INTEGER,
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
        )
      `);
      const insertMessage = (
        id: number,
        parent: number | null,
        after: number | null,
        text: string,
      ) => {
        storage.sql.exec(
          `INSERT INTO messages
             (id, channel, thread, parent, after, author, text, labels, reactions, version, revision, created_at)
           VALUES (?, 'dev', 1, ?, ?, '{}', ?, '{}', '{}', 1, 1, '2026-01-01T00:00:00.000Z')`,
          id,
          parent,
          after,
          text,
        );
      };
      insertMessage(1, null, null, "root");
      insertMessage(2, 1, null, "first reply");
      insertMessage(3, 2, 2, "second reply following first");

      initSchema(storage);

      expect(schemaVersion(storage)).toBe("6");
      expect(tableColumns(storage, "messages")).toContain("reply_to");
      expect(
        storage.sql
          .exec("SELECT id, reply_to FROM messages ORDER BY id")
          .toArray(),
      ).toEqual([
        { id: 1, reply_to: null },
        { id: 2, reply_to: null },
        { id: 3, reply_to: 2 },
      ]);
    } finally {
      storage.close();
    }
  });

  test("migrates a v4 database by unsetting the null files older message receipts carried", () => {
    const storage = new ShimStorage(":memory:");
    try {
      initSchema(storage);
      storage.sql.exec(
        "UPDATE meta SET value = '4' WHERE key = 'schema_version'",
      );
      const insertReceipt = (id: number, data: string) => {
        storage.sql.exec(
          "INSERT INTO sync_receipts (message_id, target, data) VALUES (?, 'slack/a:C1', ?)",
          id,
          data,
        );
      };
      insertReceipt(1, '{"thread":"t","message":"m1","files":null}');
      insertReceipt(2, '{"thread":"t","message":"m2","files":["F1"]}');
      insertReceipt(3, '{"thread":"t","message":"m3"}');
      insertReceipt(4, "not json");

      initSchema(storage);

      expect(schemaVersion(storage)).toBe("6");
      expect(
        storage.sql
          .exec(
            "SELECT message_id, data FROM sync_receipts ORDER BY message_id",
          )
          .toArray(),
      ).toEqual([
        { message_id: 1, data: '{"thread":"t","message":"m1"}' },
        { message_id: 2, data: '{"thread":"t","message":"m2","files":["F1"]}' },
        { message_id: 3, data: '{"thread":"t","message":"m3"}' },
        { message_id: 4, data: "not json" },
      ]);
    } finally {
      storage.close();
    }
  });

  test("migrates a v5 database by counting the tries of the watcher matches it holds", () => {
    const storage = new ShimStorage(":memory:");
    try {
      initSchema(storage);
      storage.sql.exec("DROP TABLE watcher_matches");
      storage.sql.exec(`
        CREATE TABLE watcher_matches (
          watcher TEXT NOT NULL,
          seq INTEGER NOT NULL,
          lease_until TEXT,
          acked INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          PRIMARY KEY (watcher, seq)
        )
      `);
      storage.sql.exec(
        "INSERT INTO watcher_matches (watcher, seq, lease_until, acked, created_at) VALUES ('w', 7, NULL, 0, '2026-01-01T00:00:00.000Z')",
      );
      storage.sql.exec(
        "UPDATE meta SET value = '5' WHERE key = 'schema_version'",
      );

      initSchema(storage);
      initSchema(storage);

      expect(schemaVersion(storage)).toBe("6");
      expect(
        storage.sql
          .exec("SELECT watcher, seq, attempt FROM watcher_matches")
          .toArray(),
      ).toEqual([{ watcher: "w", seq: 7, attempt: 0 }]);
    } finally {
      storage.close();
    }
  });

  test("rejects corrupt, non-integer, or non-positive schema_version values", () => {
    for (const bad of [
      "",
      "abc",
      "NaN",
      "0",
      "-1",
      "1.5",
      "01",
      " 1",
      "1 ",
      "9007199254740993",
    ]) {
      const storage = new ShimStorage(":memory:");
      try {
        storage.sql.exec(
          "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
        );
        storage.sql.exec(
          "INSERT INTO meta (key, value) VALUES ('schema_version', ?)",
          bad,
        );
        expect(() => initSchema(storage)).toThrow(
          /Corrupt board schema version/,
        );
      } finally {
        storage.close();
      }
    }
  });

  test("rejects a database stamped with a newer schema_version", () => {
    const storage = new ShimStorage(":memory:");
    try {
      storage.sql.exec(
        "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
      );
      storage.sql.exec(
        "INSERT INTO meta (key, value) VALUES ('schema_version', '99')",
      );
      expect(() => initSchema(storage)).toThrow(
        `Board schema version 99 is newer than this build reads (${SCHEMA_VERSION})`,
      );
    } finally {
      storage.close();
    }
  });
});
