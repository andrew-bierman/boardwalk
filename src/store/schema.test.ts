import { describe, expect, test } from "bun:test";
import { ShimStorage } from "../storage/shim.ts";
import { initSchema, SCHEMA_VERSION } from "./schema.ts";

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

      expect(SCHEMA_VERSION).toBe(2);
      expect(schemaVersion(storage)).toBe("2");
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

      expect(schemaVersion(storage)).toBe("2");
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

      expect(schemaVersion(storage)).toBe("2");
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
      expect(schemaVersion(storage)).toBe("2");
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
