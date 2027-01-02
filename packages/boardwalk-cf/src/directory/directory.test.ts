import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { HttpError } from "@vercel/board";
import { getTableColumns } from "drizzle-orm";
import { ShimD1Database } from "../storage/d1-shim.ts";
import {
  applyDirectoryMigrations,
  createBoardDirectory,
  type ListBoardsOptions,
} from "./directory.ts";
import {
  boards,
  DIRECTORY_LIFECYCLE_MIGRATION_SQL,
  DIRECTORY_MIGRATION_SQL,
} from "./schema.ts";

describe("D1 BoardDirectory over drizzle-orm/d1", () => {
  test("creates, lists, updates, and deletes boards with unique slugs and fresh ids", async () => {
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      // Applying twice is idempotent.
      await applyDirectoryMigrations(d1);

      let tick = 0;
      const dir = createBoardDirectory(d1, {
        now: () => `2026-12-20T00:00:0${tick++}.000Z`,
        id: () => `board-uuid-${tick}`,
      });

      expect(await dir.list()).toEqual({ boards: [], next: null });

      const alpha = await dir.create({
        slug: "alpha",
        title: "Alpha Team",
        metadata: { tier: "core", seats: 5 },
      });
      expect(alpha.slug).toBe("alpha");
      expect(alpha.title).toBe("Alpha Team");
      expect(alpha.metadata).toEqual({ tier: "core", seats: 5 });
      expect(alpha.id).toBe("board-uuid-1");

      const beta = await dir.create({ slug: "beta" });
      expect(beta.title).toBe("beta");
      expect(beta.metadata).toEqual({});

      const gamma = await dir.create({ slug: "alpha-ops", title: "Alpha Ops" });
      expect(gamma.slug).toBe("alpha-ops");

      // Duplicate slug -> 409 board_exists
      try {
        await dir.create({ slug: "alpha", title: "Duplicate" });
        throw new Error("expected 409 board_exists");
      } catch (error) {
        expect(error).toBeInstanceOf(HttpError);
        expect((error as HttpError).status).toBe(409);
        expect((error as HttpError).code).toBe("board_exists");
      }

      // List ordering + pagination + prefix
      const page1 = await dir.list({ limit: 2 });
      expect(page1.boards.map((b) => b.slug)).toEqual(["alpha", "alpha-ops"]);
      expect(page1.next).not.toBeNull();

      const page2 = await dir.list({ after: page1.next!, limit: 2 });
      expect(page2.boards.map((b) => b.slug)).toEqual(["beta"]);
      expect(page2.next).toBeNull();

      const prefixed = await dir.list({ prefix: "alpha" });
      expect(prefixed.boards.map((b) => b.slug)).toEqual([
        "alpha",
        "alpha-ops",
      ]);

      // LIKE metacharacters in prefix do not act as wildcards
      expect((await dir.list({ prefix: "%" })).boards).toEqual([]);
      expect((await dir.list({ prefix: "a_pha" })).boards).toEqual([]);

      // Update title and metadata
      const updated = await dir.update("alpha", {
        title: "Alpha Core",
        metadata: { tier: "enterprise" },
      });
      expect(updated.id).toBe(alpha.id);
      expect(updated.title).toBe("Alpha Core");
      expect(updated.metadata).toEqual({ tier: "enterprise" });
      expect(updated.updatedAt).not.toBe(alpha.createdAt);

      expect(await dir.getBySlug("alpha")).toEqual(updated);
      expect(await dir.getBySlug("missing")).toBeNull();
      expect(await dir.getBySlug("../bad")).toBeNull();

      // Delete removes board; re-creating same slug allocates a new DO id
      expect(await dir.delete("beta")).toEqual({
        ok: true,
        id: beta.id,
        slug: "beta",
      });
      expect(await dir.getBySlug("beta")).toBeNull();

      const recreated = await dir.create({ slug: "beta", title: "Beta v2" });
      expect(recreated.id).not.toBe(beta.id);
    } finally {
      d1.close();
    }
  });

  /** Boards in which every timestamp is shared by several, in both states. */
  async function seedTiedBoards(d1: ShimD1Database) {
    await applyDirectoryMigrations(d1);
    const rows = Array.from({ length: 12 }, (_, i) => ({
      slug: `${i % 2 === 0 ? "a" : "b"}-${(i * 5) % 12}`,
      createdAt: `t${i % 3}`,
      updatedAt: `t${i % 4 === 0 ? 1 : 0}`,
      archivedAt: i % 5 < 2 ? "t9" : null,
    }));
    for (const row of rows) {
      await d1
        .prepare(
          "INSERT INTO boards (id, slug, title, created_at, updated_at, archived_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(
          `id-${row.slug}`,
          row.slug,
          row.slug,
          row.createdAt,
          row.updatedAt,
          row.archivedAt,
        )
        .run();
    }
    return rows;
  }

  test("paging any sort, order, status, and prefix returns each matching board once, in order, across ties", async () => {
    const d1 = new ShimD1Database(":memory:");
    try {
      const rows = await seedTiedBoards(d1);
      const dir = createBoardDirectory(d1);
      for (const sort of ["slug", "createdAt", "updatedAt"] as const) {
        for (const order of ["asc", "desc"] as const) {
          for (const status of ["active", "archived", "all"] as const) {
            for (const prefix of [undefined, "b-"]) {
              const expected = rows
                .filter(
                  (row) =>
                    (status === "all" ||
                      (row.archivedAt !== null) === (status === "archived")) &&
                    row.slug.startsWith(prefix ?? ""),
                )
                .map((row) => [row[sort], row.slug].join(" "))
                .sort();
              if (order === "desc") expected.reverse();
              expect(expected.length).toBeGreaterThan(1);
              for (const limit of [1, 2, 5, expected.length]) {
                const seen: string[] = [];
                let after: string | undefined;
                let pages = 0;
                do {
                  const page = await dir.list({
                    sort,
                    order,
                    status,
                    prefix,
                    limit,
                    after,
                  });
                  seen.push(
                    ...page.boards.map((b) => [b[sort], b.slug].join(" ")),
                  );
                  after = page.next ?? undefined;
                  pages += 1;
                } while (after !== undefined && pages <= rows.length);
                expect(seen).toEqual(expected);
                expect(pages).toBe(Math.ceil(expected.length / limit));
              }
            }
          }
        }
      }
    } finally {
      d1.close();
    }
  });

  test("refuses a malformed cursor, one from another listing, and unknown list options", async () => {
    const d1 = new ShimD1Database(":memory:");
    try {
      await seedTiedBoards(d1);
      const dir = createBoardDirectory(d1);
      const listing = {
        sort: "createdAt",
        order: "desc",
        status: "active",
        prefix: "a",
        limit: 1,
      } as const;
      const after = (await dir.list(listing)).next!;
      // Only the page size may change between pages.
      expect(
        (await dir.list({ ...listing, after, limit: 5 })).boards.length,
      ).toBeGreaterThan(1);

      const encode = (value: unknown) =>
        Buffer.from(JSON.stringify(value)).toString("base64url");
      const scope = ["createdAt", "desc", "active", "a"];
      for (const bad of [
        { ...listing, after, sort: "updatedAt" as const },
        { ...listing, after, order: "asc" as const },
        { ...listing, after, status: "all" as const },
        { ...listing, after, prefix: "a-" },
        { limit: 1, after },
        ...[
          "a-0",
          "%%%",
          after.slice(0, -4),
          encode(null),
          encode({ length: 6 }),
          encode([...scope, "t0"]),
          encode([...scope, "t0", 1]),
          encode([...scope, null, "a-0"]),
          encode([...scope, "t0", "a-0", "x"]),
        ].map((raw) => ({ ...listing, after: raw })),
      ]) {
        await expect(dir.list(bad)).rejects.toMatchObject({
          status: 400,
          code: "invalid_cursor",
        });
      }

      for (const bad of [
        { sort: "title" },
        { sort: "toString" },
        { order: "DESC" },
        { status: "" },
      ]) {
        await expect(dir.list(bad as ListBoardsOptions)).rejects.toMatchObject({
          status: 400,
          code: "invalid_request",
        });
      }
    } finally {
      d1.close();
    }
  });

  test("validates slugs, titles, metadata, and nonexistent updates/deletes", async () => {
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      const dir = createBoardDirectory(d1);

      for (const badSlug of [
        "",
        "UPPER",
        "-leading",
        "a/b",
        "has space",
        "a".repeat(64),
      ]) {
        await expect(dir.create({ slug: badSlug })).rejects.toMatchObject({
          status: 400,
          code: "invalid_board",
        });
      }

      await expect(
        dir.create({ slug: "valid", title: "   " }),
      ).rejects.toMatchObject({ status: 400, code: "invalid_board" });

      for (const badTitle of [
        "Bad\u0000Title",
        "Bad\nTitle",
        "Bad\tTitle",
        "Bad\u007fTitle",
        "Bad\u0085Title",
        "Bad\rTitle",
      ]) {
        await expect(
          dir.create({ slug: "valid", title: badTitle }),
        ).rejects.toMatchObject({ status: 400, code: "invalid_board" });
      }

      await dir.create({ slug: "valid", title: "Good Title" });
      for (const badTitle of ["Bad\u0000Title", "Bad\nTitle", "\u0007"]) {
        await expect(
          dir.update("valid", { title: badTitle }),
        ).rejects.toMatchObject({ status: 400, code: "invalid_board" });
      }
      expect((await dir.getBySlug("valid"))?.title).toBe("Good Title");

      await expect(
        dir.create({
          slug: "valid",
          metadata: ["not-an-object"] as unknown as Record<string, unknown>,
        }),
      ).rejects.toMatchObject({ status: 400, code: "invalid_board" });

      await expect(
        dir.update("nonexistent", { title: "Nope" }),
      ).rejects.toMatchObject({ status: 404, code: "board_not_found" });

      await expect(dir.delete("nonexistent")).rejects.toMatchObject({
        status: 404,
        code: "board_not_found",
      });
    } finally {
      d1.close();
    }
  });

  test("refuses metadata that is too deep or too large, or has unsafe or malformed keys, on create and update", async () => {
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      const dir = createBoardDirectory(d1);
      /** JSON text with this many levels, objects and arrays in turn. */
      const nested = (levels: number): string => {
        let json = "1";
        for (let level = levels; level > 0; level -= 1) {
          json = level % 2 === 1 ? `{"a":${json}}` : `[${json}]`;
        }
        return json;
      };
      const parse = (json: string) =>
        JSON.parse(json) as Record<string, unknown>;

      // Everything at its limit is accepted.
      const widest = parse(nested(16));
      widest["k".repeat(128)] = "constructor";
      await dir.create({ slug: "alpha", metadata: widest });
      expect((await dir.getBySlug("alpha"))?.metadata).toEqual(widest);

      for (const [json, code] of [
        [nested(17), "metadata_too_deep"],
        // Deep enough to overflow the stack, in a body the Worker accepts.
        [
          `{"a":${"[".repeat(120_000)}${"]".repeat(120_000)}}`,
          "metadata_too_deep",
        ],
        ['{"__proto__":{"admin":true}}', "unsafe_metadata_key"],
        ['{"a":[{"constructor":1}]}', "unsafe_metadata_key"],
        ['{"a":{"prototype":1}}', "unsafe_metadata_key"],
        ['{"":1}', "invalid_metadata_key"],
        ['{"a":{"b\\n":1}}', "invalid_metadata_key"],
        [`{"${"k".repeat(129)}":1}`, "invalid_metadata_key"],
        [`{"a":"${"x".repeat(64 * 1024)}"}`, "metadata_too_large"],
      ] as const) {
        const metadata = parse(json);
        const refused = { status: 400, code };
        await expect(
          dir.create({ slug: "beta", metadata }),
        ).rejects.toMatchObject(refused);
        await expect(dir.update("alpha", { metadata })).rejects.toMatchObject(
          refused,
        );
      }
      expect((await dir.list()).boards).toHaveLength(1);
      expect((await dir.getBySlug("alpha"))?.metadata).toEqual(widest);
    } finally {
      d1.close();
    }
  });

  test("updateById and deleteById touch only the row holding that id, never a board re-created under its slug", async () => {
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      let n = 0;
      const dir = createBoardDirectory(d1, { id: () => `board-${++n}` });

      const first = await dir.create({ slug: "alpha" });
      await dir.create({ slug: "beta" });
      expect(await dir.deleteById(first.id)).toEqual({
        ok: true,
        id: "board-1",
        slug: "alpha",
      });
      expect(await dir.getBySlug("alpha")).toBe(null);

      const second = await dir.create({ slug: "alpha" });
      expect(second.id).toBe("board-3");
      // The stale id no longer names a row, and the new "alpha" is left alone.
      await expect(dir.deleteById(first.id)).rejects.toMatchObject({
        status: 404,
        code: "board_not_found",
      });
      await expect(
        dir.updateById(first.id, { title: "Stale" }),
      ).rejects.toMatchObject({ status: 404, code: "board_not_found" });
      expect(await dir.getBySlug("alpha")).toEqual(second);
      expect(await dir.updateById(second.id, { title: "Fresh" })).toMatchObject(
        { id: "board-3", slug: "alpha", title: "Fresh" },
      );
      expect((await dir.list()).boards.map((b) => b.slug)).toEqual([
        "alpha",
        "beta",
      ]);
    } finally {
      d1.close();
    }
  });

  test("a merge patch follows RFC 7396, and what it makes is validated", async () => {
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      const dir = createBoardDirectory(d1);
      const parse = (json: string) =>
        JSON.parse(json) as Record<string, unknown>;
      await dir.create({ slug: "alpha" });

      // The cases of RFC 7396, appendix A, whose target and result are objects.
      for (const [target, patch, result] of [
        ['{"a":"b"}', '{"a":"c"}', '{"a":"c"}'],
        ['{"a":"b"}', '{"b":"c"}', '{"a":"b","b":"c"}'],
        ['{"a":"b"}', '{"a":null}', "{}"],
        ['{"a":"b","b":"c"}', '{"a":null}', '{"b":"c"}'],
        ['{"a":["b"]}', '{"a":"c"}', '{"a":"c"}'],
        ['{"a":"c"}', '{"a":["b"]}', '{"a":["b"]}'],
        ['{"a":{"b":"c"}}', '{"a":{"b":"d","c":null}}', '{"a":{"b":"d"}}'],
        ['{"a":[{"b":"c"}]}', '{"a":[1]}', '{"a":[1]}'],
        ['{"e":null}', '{"a":1}', '{"e":null,"a":1}'],
        ["{}", '{"a":{"bb":{"ccc":null}}}', '{"a":{"bb":{}}}'],
      ] as const) {
        await dir.update("alpha", { metadata: parse(target) });
        const merged = await dir.update("alpha", {
          metadataPatch: parse(patch),
        });
        expect(merged.metadata).toEqual(parse(result));
        expect(await dir.getBySlug("alpha")).toEqual(merged);
      }

      // Each half fits; together they do not.
      const half = "x".repeat(40 * 1024);
      const before = await dir.update("alpha", { metadata: { a: half } });
      for (const [metadataPatch, code] of [
        [{ b: half }, "metadata_too_large"],
        [parse('{"__proto__":{"admin":true}}'), "unsafe_metadata_key"],
        [parse('{"c":{"constructor":1}}'), "unsafe_metadata_key"],
        [{ "": 1 }, "invalid_metadata_key"],
        [
          parse(`${'{"a":'.repeat(20_000)}1${"}".repeat(20_000)}`),
          "metadata_too_deep",
        ],
        [[1] as unknown as Record<string, unknown>, "invalid_board"],
      ] as const) {
        await expect(
          dir.update("alpha", { metadataPatch }),
        ).rejects.toMatchObject({ status: 400, code });
      }
      await expect(
        dir.update("alpha", { metadata: {}, metadataPatch: {} }),
      ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
      await expect(
        dir.update("nope", { metadataPatch: {} }),
      ).rejects.toMatchObject({ status: 404, code: "board_not_found" });
      expect(await dir.getBySlug("alpha")).toEqual(before);

      // Metadata stored before the rules can be repaired by removing the bad key.
      await d1.exec(
        `UPDATE boards SET metadata = '{"__proto__": 1, "keep": 2}'`,
      );
      expect(
        (
          await dir.update("alpha", {
            metadataPatch: parse('{"__proto__":null}'),
          })
        ).metadata,
      ).toEqual({ keep: 2 });
    } finally {
      d1.close();
    }
  });

  test("concurrent merge patches all land", async () => {
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      const dir = createBoardDirectory(d1);
      const { id } = await dir.create({ slug: "alpha" });
      const keys = ["a", "b", "c", "d", "e"];
      await Promise.all(
        keys.map((key) => dir.updateById(id, { metadataPatch: { [key]: 1 } })),
      );
      const metadata = (await dir.getBySlug("alpha"))?.metadata ?? {};
      expect(Object.keys(metadata).sort()).toEqual(keys);
    } finally {
      d1.close();
    }
  });

  test("a rename keeps the id, frees the old slug, and refuses a taken, reserved, or malformed one", async () => {
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      const dir = createBoardDirectory(d1);
      const alpha = await dir.create({ slug: "alpha", metadata: { a: 1 } });
      await dir.create({ slug: "beta" });

      for (const [slug, status, code] of [
        ["beta", 409, "board_exists"],
        ["admin", 400, "reserved_slug"],
        ["Not A Slug", 400, "invalid_board"],
      ] as const) {
        // With a merge patch too, which writes along another path.
        for (const metadataPatch of [undefined, { a: 2 }]) {
          await expect(
            dir.update("alpha", { slug, title: "Lost", metadataPatch }),
          ).rejects.toMatchObject({ status, code });
        }
      }
      expect(await dir.getBySlug("alpha")).toEqual(alpha);

      // Its own slug is not taken.
      await dir.update("alpha", { slug: "alpha" });
      const renamed = await dir.update("alpha", {
        slug: "gamma",
        metadataPatch: { b: 2 },
      });
      expect(renamed).toMatchObject({
        id: alpha.id,
        slug: "gamma",
        title: "alpha",
        metadata: { a: 1, b: 2 },
        createdAt: alpha.createdAt,
      });
      expect(await dir.getBySlug("gamma")).toEqual(renamed);
      expect(await dir.getBySlug("alpha")).toBe(null);
      expect((await dir.create({ slug: "alpha" })).id).not.toBe(alpha.id);
    } finally {
      d1.close();
    }
  });

  test("a create repeated with its idempotency key returns the original board, and another payload is a conflict", async () => {
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      let n = 0;
      const dir = createBoardDirectory(d1, { id: () => `board-${++n}` });
      const input = {
        slug: "alpha",
        title: "Alpha",
        metadata: { tier: "core", seats: 5 },
        idempotencyKey: "key-1",
      };
      const first = await dir.create(input);
      expect(await dir.create(input)).toEqual(first);
      // Key order is not part of the payload.
      expect(
        await dir.create({ ...input, metadata: { seats: 5, tier: "core" } }),
      ).toEqual(first);

      for (const changed of [
        { slug: "beta" },
        { title: "Other" },
        { metadata: { tier: "core" } },
      ]) {
        await expect(
          dir.create({ ...input, ...changed }),
        ).rejects.toMatchObject({ status: 409, code: "idempotency_conflict" });
      }
      // A taken slug under a new key, or none, is still just taken.
      for (const idempotencyKey of ["key-2", undefined]) {
        await expect(
          dir.create({ ...input, idempotencyKey }),
        ).rejects.toMatchObject({ status: 409, code: "board_exists" });
      }

      // A retry answers the board as it is now, and deleting it frees the key.
      const renamed = await dir.update("alpha", { title: "Renamed" });
      expect(await dir.create(input)).toEqual(renamed);
      await dir.delete("alpha");
      expect((await dir.create(input)).id).not.toBe(first.id);

      // Boards made without a key never collide with each other.
      await dir.create({ slug: "gamma" });
      await dir.create({ slug: "delta" });

      for (const idempotencyKey of ["", "has space", "é", "k".repeat(256)]) {
        await expect(
          dir.create({ slug: "epsilon", idempotencyKey }),
        ).rejects.toMatchObject({
          status: 400,
          code: "invalid_idempotency_key",
        });
      }
    } finally {
      d1.close();
    }
  });

  test("applyDirectoryMigrations upgrades a database at 0000 or partly through 0001, keeping its boards", async () => {
    for (const applied of [0, 1, DIRECTORY_LIFECYCLE_MIGRATION_SQL.length]) {
      const d1 = new ShimD1Database(":memory:");
      try {
        for (const stmt of [
          ...DIRECTORY_MIGRATION_SQL,
          ...DIRECTORY_LIFECYCLE_MIGRATION_SQL.slice(0, applied),
        ]) {
          await d1.prepare(stmt).run();
        }
        await d1
          .prepare(
            "INSERT INTO boards (id, slug, title, created_at, updated_at) VALUES ('old-id', 'old', 'Old', 't0', 't0')",
          )
          .run();
        const dir = createBoardDirectory(d1);
        // Boards stay readable before the upgrade reaches the database.
        const before = await dir.getBySlug("old");
        expect(before?.id).toBe("old-id");
        expect((await dir.list()).boards).toEqual([before!]);
        if (applied === 0) {
          await expect(dir.list({ status: "active" })).rejects.toMatchObject({
            status: 503,
            code: "directory_not_migrated",
          });
        }

        await applyDirectoryMigrations(d1);
        await applyDirectoryMigrations(d1);

        expect(await dir.getBySlug("old")).toEqual(before);
        const input = { slug: "new", idempotencyKey: "key" };
        expect(await dir.create(input)).toEqual(await dir.create(input));

        const { results } = await d1
          .prepare("PRAGMA table_info(boards)")
          .all<{ name: string }>();
        expect(results.map((column) => column.name)).toEqual(
          Object.values(getTableColumns(boards)).map((column) => column.name),
        );
      } finally {
        d1.close();
      }
    }
  });

  test("applyDirectoryMigrations reports errors other than a column that is already there", async () => {
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      // Two boards holding one key make the unique index impossible to build.
      await d1.exec(`DROP INDEX boards_idempotency_key_idx;
        INSERT INTO boards (id, slug, title, created_at, updated_at, idempotency_key)
        VALUES ('a', 'a', 'A', 't0', 't0', 'k'), ('b', 'b', 'B', 't0', 't0', 'k')`);
      await expect(applyDirectoryMigrations(d1)).rejects.toThrow(
        "UNIQUE constraint failed",
      );
    } finally {
      d1.close();
    }
  });

  test("the bootstrap SQL stays in parity with app and worker template SQL migrations", () => {
    const normalizeSql = (sql: string): string =>
      sql.replace(/;\s*/g, ";").replace(/\s+/g, " ").trim();
    const repoRoot = resolve(import.meta.dir, "../../../..");
    const migrations: Record<string, readonly string[]> = {
      "0000_create_boards_directory.sql": DIRECTORY_MIGRATION_SQL,
      "0001_boards_lifecycle_and_idempotency.sql":
        DIRECTORY_LIFECYCLE_MIGRATION_SQL,
    };
    for (const owner of ["apps/boardwalk", "templates/worker"]) {
      const dir = resolve(repoRoot, owner, "migrations");
      expect(readdirSync(dir).sort()).toEqual(Object.keys(migrations));
      for (const [file, statements] of Object.entries(migrations)) {
        expect(normalizeSql(readFileSync(resolve(dir, file), "utf8"))).toBe(
          normalizeSql(statements.map((stmt) => `${stmt};`).join(" ")),
        );
      }
    }
  });
});
