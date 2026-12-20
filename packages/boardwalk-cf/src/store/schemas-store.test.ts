import { describe, expect, test } from "bun:test";
import { block } from "@vercel/board/schemas";
import { ShimStorage } from "../storage/shim.ts";
import { SchemasStore } from "./schemas-store.ts";

describe("SchemasStore", () => {
  test("lists built-in schemas first, persists registered schemas, and enforces immutability", () => {
    const storage = new ShimStorage(":memory:");
    const store = new SchemasStore(storage, {
      now: () => "2026-01-01T00:00:00.000Z",
    });
    try {
      const initial = store.list();
      expect(initial.map((s) => s.id)).toEqual([
        "git-commit@1",
        "vercel-deployment@1",
      ]);
      expect(
        initial.every((s) => s.builtIn && s.by === null && s.at === null),
      ).toBe(true);

      const def = {
        type: "object",
        required: ["run", "outcome"],
        properties: {
          run: { type: "string" },
          outcome: { type: "string", enum: ["passed", "failed"] },
        },
      };

      const first = store.create({
        name: "deploy-check",
        version: 1,
        description: "Check result",
        schema: def,
        by: "vercel:user:ada",
      });
      expect(first).toEqual({
        ok: true,
        created: true,
        schema: {
          id: "deploy-check@1",
          name: "deploy-check",
          version: 1,
          description: "Check result",
          schema: def,
          builtIn: false,
          by: "vercel:user:ada",
          at: "2026-01-01T00:00:00.000Z",
        },
      });

      // Re-registering with different key order is idempotent (`created: false`).
      const reordered = {
        properties: {
          outcome: { enum: ["passed", "failed"], type: "string" },
          run: { type: "string" },
        },
        required: ["run", "outcome"],
        type: "object",
      };
      const same = store.create({
        name: "deploy-check",
        version: 1,
        description: "Check result",
        schema: reordered,
        by: "vercel:user:bob",
      });
      expect(same).toMatchObject({
        ok: true,
        created: false,
        schema: { id: "deploy-check@1", by: "vercel:user:ada" },
      });

      // Differing definition or description is refused as immutable.
      expect(
        store.create({
          name: "deploy-check",
          version: 1,
          description: "Check result",
          schema: { type: "object", required: ["run"] },
          by: "vercel:user:ada",
        }),
      ).toEqual({
        ok: false,
        code: "schema_immutable",
        differs: "definition",
      });
      expect(
        store.create({
          name: "deploy-check",
          version: 1,
          description: "Different description",
          schema: def,
          by: "vercel:user:ada",
        }),
      ).toEqual({
        ok: false,
        code: "schema_immutable",
        differs: "description",
      });

      // Built-ins stay listed first, custom sorted by name and version.
      store.create({
        name: "alpha",
        version: 2,
        description: null,
        schema: { type: "object" },
        by: "vercel:user:ada",
      });
      store.create({
        name: "alpha",
        version: 1,
        description: null,
        schema: { type: "object" },
        by: "vercel:user:ada",
      });
      expect(store.list().map((s) => s.id)).toEqual([
        "git-commit@1",
        "vercel-deployment@1",
        "alpha@1",
        "alpha@2",
        "deploy-check@1",
      ]);

      // Re-opening over the same storage preserves everything idempotently.
      const reopened = new SchemasStore(storage);
      expect(reopened.get("deploy-check@1")).toMatchObject({
        id: "deploy-check@1",
        builtIn: false,
      });
    } finally {
      storage.close();
    }
  });

  test("validates top-level fenced blocks against built-in and registered schemas", () => {
    const storage = new ShimStorage(":memory:");
    const store = new SchemasStore(storage);
    try {
      store.create({
        name: "check",
        version: 1,
        description: null,
        schema: {
          type: "object",
          required: ["status"],
          properties: { status: { type: "string", enum: ["ok", "fail"] } },
        },
        by: "vercel:user:ada",
      });

      // Valid built-in and custom blocks pass.
      expect(
        store.validateBlocks(
          block("git-commit@1", {
            sha: "0123456789abcdef0123456789abcdef01234567",
            title: "initial commit",
          }),
        ),
      ).toEqual({ ok: true });
      expect(
        store.validateBlocks(`note\n\n${block("check@1", { status: "ok" })}`),
      ).toEqual({ ok: true });

      // Shown block inside a longer fence is not parsed as a block.
      expect(
        store.validateBlocks(
          `\`\`\`\`\n${block("check@1", { status: "bad" })}\n\`\`\`\``,
        ),
      ).toEqual({ ok: true });

      // Invalid payload fails with invalid_block.
      expect(
        store.validateBlocks(block("check@1", { status: "maybe" })),
      ).toMatchObject({ ok: false, code: "invalid_block" });

      // Unknown schema fails with schema_not_found.
      expect(store.validateBlocks(block("missing@1", { a: 1 }))).toMatchObject({
        ok: false,
        code: "schema_not_found",
      });

      // Malformed JSON inside fence fails with invalid_block.
      expect(
        store.validateBlocks("```json#check@1\n{not json}\n```"),
      ).toMatchObject({ ok: false, code: "invalid_block" });
    } finally {
      storage.close();
    }
  });
});
