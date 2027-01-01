import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { HttpError } from "@vercel/board";
import { ShimD1Database } from "../storage/d1-shim.ts";
import { applyDirectoryMigrations, createBoardDirectory } from "./directory.ts";
import { DIRECTORY_MIGRATION_SQL } from "./schema.ts";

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
      expect(page1.next).toBe("alpha-ops");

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

  test("DIRECTORY_MIGRATION_SQL stays in parity with app and worker template SQL migrations", () => {
    const normalizeSql = (sql: string): string =>
      sql.replace(/;\s*/g, ";").replace(/\s+/g, " ").trim();
    const repoRoot = resolve(import.meta.dir, "../../../..");
    const appMigration = readFileSync(
      resolve(
        repoRoot,
        "apps/boardwalk/migrations/0000_create_boards_directory.sql",
      ),
      "utf8",
    );
    const templateMigration = readFileSync(
      resolve(
        repoRoot,
        "templates/worker/migrations/0000_create_boards_directory.sql",
      ),
      "utf8",
    );
    const schemaSql = DIRECTORY_MIGRATION_SQL.map((stmt) => `${stmt};`).join(
      " ",
    );

    expect(normalizeSql(appMigration)).toBe(normalizeSql(schemaSql));
    expect(normalizeSql(templateMigration)).toBe(normalizeSql(schemaSql));
  });
});
