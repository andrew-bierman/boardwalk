import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { storageFromContext } from "../do/core.ts";
import { channels, meta } from "../store/drizzle-schema.ts";
import { initSchema, SCHEMA_VERSION } from "../store/schema.ts";
import { createBoardDb } from "./drizzle.ts";
import { ShimStorage } from "./shim.ts";

describe("drizzle-orm/durable-sqlite over Storage seam", () => {
  test("initializes schema and runs typed CRUD and transactions over ShimStorage", () => {
    const shim = new ShimStorage(":memory:");
    try {
      initSchema(shim);
      const db = createBoardDb(shim);

      const versionRow = db
        .select({ value: meta.value })
        .from(meta)
        .where(eq(meta.key, "schema_version"))
        .get();
      expect(versionRow?.value).toBe(String(SCHEMA_VERSION));

      db.insert(channels)
        .values({ path: "eng", messages: 2, threads: 1, lastIndex: 5 })
        .run();

      const row = db
        .select()
        .from(channels)
        .where(eq(channels.path, "eng"))
        .get();
      expect(row).toEqual({
        path: "eng",
        messages: 2,
        threads: 1,
        lastIndex: 5,
      });

      expect(() =>
        db.transaction((tx) => {
          tx.insert(channels)
            .values({
              path: "rolled-back",
              messages: 1,
              threads: 1,
              lastIndex: 6,
            })
            .run();
          throw new Error("abort transaction");
        }),
      ).toThrow("abort transaction");

      const rolledBack = db
        .select()
        .from(channels)
        .where(eq(channels.path, "rolled-back"))
        .get();
      expect(rolledBack).toBeUndefined();
    } finally {
      shim.close();
    }
  });

  test("executes Drizzle queries identically through storageFromContext", () => {
    const shim = new ShimStorage(":memory:");
    try {
      const adapted = storageFromContext({ storage: shim });
      initSchema(adapted);
      const db = createBoardDb(adapted);

      db.insert(channels)
        .values({ path: "ops", messages: 4, threads: 2, lastIndex: 9 })
        .run();

      const rows = db.select().from(channels).all();
      expect(rows).toEqual([
        { path: "ops", messages: 4, threads: 2, lastIndex: 9 },
      ]);
    } finally {
      shim.close();
    }
  });
});
