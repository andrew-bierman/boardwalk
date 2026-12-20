import { describe, expect, test } from "bun:test";
import { HttpError, type VerifiedCaller } from "@vercel/board";
import { FULL_ACCESS, compileAccess } from "@vercel/board/access";
import { block } from "@vercel/board/schemas";
import { ShimStorage } from "../storage/shim.ts";
import { BoardStore } from "../store/store.ts";
import { SchemasStore } from "../store/schemas-store.ts";
import { assertValidBlocks, createSchemasRoutes } from "./schemas.ts";
import { createThreadsRoutes } from "./threads.ts";
import { createTasksRoutes } from "./tasks.ts";

const signal = (): AbortSignal => new AbortController().signal;

const adminCaller = (): VerifiedCaller => ({
  identity: {
    principal: {
      id: "vercel:user:ada",
      kind: "person",
      handle: "ada",
      expiresAt: null,
      access: FULL_ACCESS,
    },
    author: {
      actor: "vercel:user:ada",
      principal: "vercel:user:ada",
      profile: null,
    },
    actor: {
      id: "vercel:user:ada",
      kind: "person",
      handle: "ada",
      name: "Ada",
      avatar: null,
    },
  },
  origin: {},
});

const narrowedCaller = (): VerifiedCaller => ({
  identity: {
    principal: {
      id: "vercel:user:ada",
      kind: "person",
      handle: "ada",
      expiresAt: null,
      access: FULL_ACCESS.narrow(compileAccess({ dev: ["read", "post"] })),
    },
    author: {
      actor: "vercel:user:ada",
      principal: "vercel:user:ada",
      profile: null,
    },
    actor: {
      id: "vercel:user:ada",
      kind: "person",
      handle: "ada",
      name: "Ada",
      avatar: null,
    },
  },
  origin: {},
});

async function expectHttpError(
  promise: Promise<unknown>,
  status: number,
  code: string,
): Promise<HttpError> {
  try {
    await promise;
    throw new Error(`expected ${status} ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    const http = error as HttpError;
    expect(http.status).toBe(status);
    expect(http.code).toBe(code);
    return http;
  }
}

describe("schemas routes and message block validation", () => {
  test("lists, looks up, registers schemas, enforces access, and validates blocks across post, reply, edit, createTask, and createTasks", async () => {
    const storage = new ShimStorage(":memory:");
    const store = new BoardStore(storage);
    const schemasStore = new SchemasStore(storage);
    const schemas = createSchemasRoutes(schemasStore);
    const validateBlocks = (text: string): void => {
      assertValidBlocks(schemasStore, text);
    };
    const threads = createThreadsRoutes(store, { validateBlocks });
    const tasks = createTasksRoutes(store, { validateBlocks });
    const admin = adminCaller();
    const narrowed = narrowedCaller();

    try {
      // Narrowed caller can read built-ins, but cannot register.
      const list = await schemas.schemas(narrowed, {}, signal());
      expect(list.schemas.map((s) => s.id)).toEqual([
        "git-commit@1",
        "vercel-deployment@1",
      ]);
      const builtIn = await schemas.schema(
        narrowed,
        { id: "git-commit@1" },
        signal(),
      );
      expect(builtIn.schema.builtIn).toBe(true);

      await expectHttpError(
        schemas.schema(admin, { id: "Not A Schema" }, signal()),
        400,
        "invalid_schema_id",
      );
      await expectHttpError(
        schemas.schema(admin, { id: "missing@1" }, signal()),
        404,
        "schema_not_found",
      );
      await expectHttpError(
        schemas.createSchema(
          narrowed,
          { name: "note", version: 1, schema: { type: "object" } },
          signal(),
        ),
        403,
        "forbidden",
      );

      // Reserved built-in names and invalid schema definitions are rejected.
      await expectHttpError(
        schemas.createSchema(
          admin,
          { name: "git-commit", version: 2, schema: { type: "object" } },
          signal(),
        ),
        409,
        "reserved_schema",
      );
      await expectHttpError(
        schemas.createSchema(
          admin,
          { name: "bad", version: 1, schema: { type: "string" } },
          signal(),
        ),
        400,
        "invalid_schema",
      );

      // Register a custom schema and verify idempotency + immutability.
      const schemaDef = {
        type: "object",
        required: ["score"],
        properties: { score: { type: "integer", minimum: 0 } },
      };
      const made = await schemas.createSchema(
        admin,
        {
          name: "eval-run",
          version: 1,
          description: "Eval score",
          schema: schemaDef,
        },
        signal(),
      );
      expect(made.created).toBe(true);
      expect(made.schema.id).toBe("eval-run@1");

      const again = await schemas.createSchema(
        admin,
        {
          name: "eval-run",
          version: 1,
          description: "Eval score",
          schema: schemaDef,
        },
        signal(),
      );
      expect(again.created).toBe(false);

      await expectHttpError(
        schemas.createSchema(
          admin,
          {
            name: "eval-run",
            version: 1,
            description: "Changed",
            schema: schemaDef,
          },
          signal(),
        ),
        409,
        "schema_immutable",
      );

      // Post, reply, edit, createTask, and createTasks validate blocks and return them on MessageView.
      const validBlock = block("eval-run@1", { score: 100 });
      const badBlock = block("eval-run@1", { score: -5 });
      const unknownBlock = block("unknown@1", { score: 1 });

      const posted = await threads.post(
        admin,
        { channel: "dev", text: `Done\n\n${validBlock}` },
        signal(),
      );
      expect(posted.message.blocks).toEqual([
        { schema: "eval-run", version: 1, data: { score: 100 } },
      ]);

      const replied = await threads.post(
        admin,
        { re: posted.message.id, text: validBlock },
        signal(),
      );
      expect(replied.message.blocks).toEqual([
        { schema: "eval-run", version: 1, data: { score: 100 } },
      ]);

      await expectHttpError(
        threads.post(admin, { channel: "dev", text: badBlock }, signal()),
        400,
        "invalid_block",
      );
      await expectHttpError(
        threads.post(admin, { channel: "dev", text: unknownBlock }, signal()),
        400,
        "schema_not_found",
      );
      await expectHttpError(
        threads.edit(
          admin,
          { id: posted.message.id, text: badBlock },
          signal(),
        ),
        400,
        "invalid_block",
      );

      const createdTask = await tasks.createTask(
        admin,
        { channel: "dev", text: validBlock },
        signal(),
      );
      expect(createdTask.task.blocks).toEqual([
        { schema: "eval-run", version: 1, data: { score: 100 } },
      ]);

      await expectHttpError(
        tasks.createTask(admin, { channel: "dev", text: badBlock }, signal()),
        400,
        "invalid_block",
      );
      await expectHttpError(
        tasks.createTasks(
          admin,
          { channel: "dev", tasks: [{ text: validBlock }, { text: badBlock }] },
          signal(),
        ),
        400,
        "invalid_block",
      );

      // Tombstoned messages redact their blocks.
      await threads.delete(admin, { id: posted.message.id }, signal());
      const afterDelete = await threads.message(
        admin,
        { id: posted.message.id },
        signal(),
      );
      expect(afterDelete.message.deleted).toBe(true);
      expect(afterDelete.message.blocks).toEqual([]);
    } finally {
      store.close();
    }
  });
});
