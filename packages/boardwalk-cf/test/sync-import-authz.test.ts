import { describe, expect, test } from "bun:test";
import type { VerifiedCaller } from "@vercel/board";
import { FULL_ACCESS, compileAccess, type Access } from "@vercel/board/access";
import { createWaiters } from "../src/events/waiters.ts";
import { createSyncRoutes, type SyncRoutes } from "../src/routes/sync.ts";
import { createWatchersRoutes } from "../src/routes/watchers.ts";
import { BoardStore } from "../src/store/store.ts";
import { SyncStore } from "../src/store/sync-store.ts";
import { ShimStorage } from "../src/storage/shim.ts";

type ImportBody = Parameters<SyncRoutes["syncImport"]>[1];
type PostImport = Extract<ImportBody, { op: "post" }>;

const tick = { n: 0 };
const clock = (): string =>
  new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + tick.n++ * 1000).toISOString();

const signal = (): AbortSignal => new AbortController().signal;

function callerFor(
  principalId: string,
  handle: string,
  access: Access = FULL_ACCESS,
): VerifiedCaller {
  return {
    identity: {
      principal: {
        id: principalId,
        kind: "deployment",
        handle,
        expiresAt: null,
        access,
      },
      author: {
        actor: `agent:${handle}`,
        principal: principalId,
        profile: null,
      },
      actor: {
        id: `agent:${handle}`,
        kind: "agent",
        handle,
        name: handle,
        avatar: null,
      },
    },
    origin: {},
  };
}

function makeFixture() {
  const storage = new ShimStorage(":memory:");
  const store = new BoardStore(storage, { now: clock });
  const sync = new SyncStore(storage, {
    now: clock,
    reads: {
      eventsAfter: (after, limit) => store.eventsAfter(after, limit),
      journalHead: () => store.journalHead(),
      message: (id) => {
        const read = store.getMessage(String(id));
        return read.ok ? read.value : null;
      },
    },
  });
  const waiters = createWaiters({ cadenceMs: 20 });
  store.onCommit((seqs) => waiters.wake(seqs));
  const watchers = createWatchersRoutes(store, sync, waiters);
  const routes = createSyncRoutes(store, sync);
  return {
    store,
    storage,
    register: (caller: VerifiedCaller, key = "conformance") =>
      watchers.register(
        caller,
        { watch: {}, sync: [{ key, platform: key }] },
        signal(),
      ),
    run: (caller: VerifiedCaller, body: ImportBody) =>
      routes.syncImport(caller, body, signal()),
  };
}

const author = (id = "conformance:user:run", handle = "run") => ({
  id,
  handle,
  name: handle,
  isBot: false,
  avatar: null as string | null,
});

const origin = {
  channel: "conformance:run",
  thread: "conformance:run:1",
  subthread: null as string | null,
  message: "1",
  context: null as string | null,
};

async function importRoot(
  fx: ReturnType<typeof makeFixture>,
  caller: VerifiedCaller,
  extra: Partial<PostImport> = {},
): Promise<string> {
  const body: PostImport = {
    op: "post",
    author: author(),
    from: "conformance",
    channel: "dev",
    text: "conformance: from a platform",
    noSync: true,
    origin,
    id: "conformance-sync-run1",
    ...extra,
  };
  const imported = await fx.run(caller, body);
  if (imported.message === null) throw new Error("the import made no message");
  return imported.message;
}

async function refuses(
  attempt: Promise<unknown>,
  status: number,
  code: string,
): Promise<void> {
  try {
    await attempt;
  } catch (error) {
    const http = error as { status?: number; code?: string };
    expect(http.status).toBe(status);
    expect(http.code).toBe(code);
    return;
  }
  throw new Error(`expected ${status} ${code}, and the call succeeded`);
}

describe("sync import edit/delete authz", () => {
  const ada = callerFor("prj_run", "run");
  const bob = callerFor("prj_other", "other");

  test("refuses edits and deletes by another principal or platform author", async () => {
    const fx = makeFixture();
    await fx.register(ada);
    await fx.register(bob);
    const id = await importRoot(fx, ada);

    await refuses(
      fx.run(bob, {
        op: "edit",
        author: author("conformance:user:bob", "bob"),
        from: "conformance",
        message: id,
        text: "bob rewrites ada's import",
      }),
      403,
      "forbidden",
    );
    await refuses(
      fx.run(bob, {
        op: "delete",
        author: author("conformance:user:bob", "bob"),
        from: "conformance",
        message: id,
      }),
      403,
      "forbidden",
    );
    await refuses(
      fx.run(bob, {
        op: "edit",
        author: author("conformance:user:bob", "bob"),
        from: "conformance",
        origin: { thread: origin.thread, message: origin.message },
        text: "bob rewrites ada's import by origin",
      }),
      403,
      "forbidden",
    );
    await refuses(
      fx.run(ada, {
        op: "edit",
        author: author("conformance:user:other", "other"),
        from: "conformance",
        message: id,
        text: "ada rewrites as another platform user",
      }),
      403,
      "forbidden",
    );
    await refuses(
      fx.run(ada, {
        op: "delete",
        author: author("conformance:user:other", "other"),
        from: "conformance",
        message: id,
      }),
      403,
      "forbidden",
    );

    const read = fx.store.getMessage(id);
    expect(read.ok && read.value.text).toBe("conformance: from a platform");
    expect(read.ok && read.value.deleted).toBe(false);
  });

  test("requires post and channel sync permission for sync edits and deletes", async () => {
    const fx = makeFixture();
    await fx.register(ada);
    const id = await importRoot(fx, ada);

    const noPost = callerFor(
      "prj_run",
      "run",
      FULL_ACCESS.narrow(compileAccess({ dev: ["read", "sync"] })),
    );
    await refuses(
      fx.run(noPost, {
        op: "edit",
        author: author(),
        from: "conformance",
        message: id,
        text: "cannot post here",
      }),
      403,
      "forbidden",
    );
    await refuses(
      fx.run(noPost, {
        op: "delete",
        author: author(),
        from: "conformance",
        origin: { thread: origin.thread, message: origin.message },
      }),
      403,
      "forbidden",
    );

    const noSyncHere = callerFor(
      "prj_run",
      "run",
      FULL_ACCESS.narrow(
        compileAccess({ dev: ["read", "post"], secret: ["sync"] }),
      ),
    );
    await refuses(
      fx.run(noSyncHere, {
        op: "edit",
        author: author(),
        from: "conformance",
        message: id,
        text: "cannot sync here",
      }),
      403,
      "forbidden",
    );
    await refuses(
      fx.run(noSyncHere, {
        op: "delete",
        author: author(),
        from: "conformance",
        origin: { thread: origin.thread, message: origin.message },
      }),
      403,
      "forbidden",
    );

    const read = fx.store.getMessage(id);
    expect(read.ok && read.value.text).toBe("conformance: from a platform");
    expect(read.ok && read.value.deleted).toBe(false);
  });

  test("rejects author IDs and origin locations outside the sync key", async () => {
    const fx = makeFixture();
    await fx.register(ada);

    await refuses(
      fx.run(ada, {
        op: "post",
        author: author("other:user:run", "run"),
        from: "conformance",
        channel: "dev",
        text: "wrong key author",
        noSync: true,
        origin: null,
      }),
      403,
      "forbidden",
    );
    await refuses(
      fx.run(ada, {
        op: "post",
        author: author("vercel:user:run", "run"),
        from: "conformance",
        channel: "dev",
        text: "board-authenticated author",
        noSync: true,
        origin: null,
      }),
      403,
      "forbidden",
    );
    await refuses(
      fx.run(ada, {
        op: "post",
        author: author(),
        from: "conformance",
        channel: "dev",
        text: "wrong key mention",
        noSync: true,
        origin: null,
        mentioned: [author("other:user:cc", "cc")],
      }),
      403,
      "forbidden",
    );
    await refuses(
      fx.run(ada, {
        op: "post",
        author: author(),
        from: "conformance",
        channel: "dev",
        text: "wrong key origin",
        noSync: true,
        origin: { ...origin, channel: "other:run" },
      }),
      400,
      "invalid_request",
    );

    const id = await importRoot(fx, ada);
    await refuses(
      fx.run(ada, {
        op: "edit",
        author: author("other:user:run", "run"),
        from: "conformance",
        message: id,
        text: "wrong key edit",
      }),
      403,
      "forbidden",
    );
    await refuses(
      fx.run(ada, {
        op: "edit",
        author: author(),
        from: "conformance",
        message: id,
        text: "wrong key edit mention",
        mentioned: [author("other:user:cc", "cc")],
      }),
      403,
      "forbidden",
    );
    await refuses(
      fx.run(ada, {
        op: "edit",
        author: author(),
        from: "conformance",
        origin: { thread: "other:thread:1", message: "1" },
        text: "wrong key origin edit",
      }),
      400,
      "invalid_request",
    );
    await refuses(
      fx.run(ada, {
        op: "delete",
        author: author(),
        from: "conformance",
        origin: { thread: "other:thread:1", message: "1" },
      }),
      400,
      "invalid_request",
    );

    const read = fx.store.getMessage(id);
    expect(read.ok && read.value.text).toBe("conformance: from a platform");
    expect(read.ok && read.value.deleted).toBe(false);
  });

  test("rejects replays whose author or sync key does not match the original", async () => {
    const fx = makeFixture();
    await fx.register(ada);
    const id = await importRoot(fx, ada, { id: "replay-event" });

    const replay = async (overrides: Partial<PostImport>) =>
      fx.run(ada, {
        op: "post",
        author: author(),
        from: "conformance",
        channel: "dev",
        text: "conformance: from a platform",
        noSync: true,
        origin,
        id: "replay-event",
        ...overrides,
      });

    expect((await replay({})).message).toBe(id);
    await refuses(
      replay({ author: author("conformance:user:other", "other") }),
      409,
      "duplicate_id",
    );

    // A different registered key still names the same client ID, but must not
    // replay a message imported through another key.
    await fx.register(ada, "otherkey");
    await refuses(
      replay({
        from: "otherkey",
        author: author("otherkey:user:run", "run"),
        origin: {
          channel: "otherkey:run",
          thread: "otherkey:run:1",
          subthread: null,
          message: "1",
          context: null,
        },
      }),
      409,
      "duplicate_id",
    );

    const read = fx.store.getMessage(id);
    expect(read.ok && read.value.text).toBe("conformance: from a platform");
  });

  test("propagates store refusals as errors and keeps the delete tombstone", async () => {
    const fx = makeFixture();
    await fx.register(ada);
    const id = await importRoot(fx, ada);

    await refuses(
      fx.run(ada, {
        op: "edit",
        author: author(),
        from: "conformance",
        message: id,
        revision: 999999,
        text: "stale edit",
      }),
      409,
      "revision_conflict",
    );
    await refuses(
      fx.run(ada, {
        op: "delete",
        author: author(),
        from: "conformance",
        message: id,
        revision: 999999,
      }),
      409,
      "revision_conflict",
    );

    const before = fx.store.getMessage(id);
    expect(before.ok && before.value.text).toBe("conformance: from a platform");
    expect(before.ok && before.value.deleted).toBe(false);

    const deleted = await fx.run(ada, {
      op: "delete",
      author: author(),
      from: "conformance",
      message: id,
    });
    expect(deleted.message).toBe(id);
    const again = await fx.run(ada, {
      op: "delete",
      author: author(),
      from: "conformance",
      message: id,
    });
    expect(again.message).toBe(id);
    const tomb = fx.store.getMessage(id);
    expect(tomb.ok && tomb.value.deleted).toBe(true);
  });
});
