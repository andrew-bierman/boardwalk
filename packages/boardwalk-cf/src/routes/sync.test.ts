import { describe, expect, test } from "bun:test";
import type { LeasedSourceEvent, VerifiedCaller } from "@vercel/board";
import { FULL_ACCESS, compileAccess } from "@vercel/board/access";
import { createWaiters } from "../events/waiters.ts";
import { BoardStore } from "../store/store.ts";
import { SyncStore } from "../store/sync-store.ts";
import { ShimStorage } from "../storage/shim.ts";
import {
  createWatchersRoutes,
  eventView,
  type WatchersRoutes,
} from "./watchers.ts";
import { createSyncRoutes, type SyncRoutes } from "./sync.ts";
import { createTypingTracker, type TypingRoutes } from "./typing.ts";

// ── callers ───────────────────────────────────────────────────────────────

const adaCaller = (): VerifiedCaller => ({
  identity: {
    principal: {
      id: "prj_run",
      kind: "deployment",
      handle: "run",
      expiresAt: null,
      access: FULL_ACCESS,
    },
    author: { actor: "agent:ada", principal: "prj_run", profile: null },
    actor: {
      id: "agent:ada",
      kind: "agent",
      handle: "ada",
      name: "Ada",
      avatar: null,
    },
  },
  origin: {},
});

const bobCaller = (): VerifiedCaller => ({
  identity: {
    principal: {
      id: "prj_other",
      kind: "deployment",
      handle: "other",
      expiresAt: null,
      access: FULL_ACCESS,
    },
    author: { actor: "agent:bob", principal: "prj_other", profile: null },
    actor: {
      id: "agent:bob",
      kind: "agent",
      handle: "bob",
      name: "Bob",
      avatar: null,
    },
  },
  origin: {},
});

const narrowedCaller = (): VerifiedCaller => ({
  identity: {
    principal: {
      id: "prj_run",
      kind: "deployment",
      handle: "run",
      expiresAt: null,
      scope: "dev=read,post,sync",
      access: FULL_ACCESS.narrow(
        compileAccess({ dev: ["read", "post", "sync"] }),
      ),
    },
    author: { actor: "agent:narrow", principal: "prj_run", profile: null },
    actor: {
      id: "agent:narrow",
      kind: "agent",
      handle: "narrow",
      name: "Narrow",
      avatar: null,
    },
  },
  origin: {},
});

// ── fixture ───────────────────────────────────────────────────────────────

interface Fixture {
  store: BoardStore;
  sync: SyncStore;
  storage: ShimStorage;
  watchers: {
    register(
      caller: VerifiedCaller,
      body: Parameters<WatchersRoutes["register"]>[1],
    ): ReturnType<WatchersRoutes["register"]>;
  };
  routes: {
    syncImport(
      caller: VerifiedCaller,
      body: Parameters<SyncRoutes["syncImport"]>[1],
    ): ReturnType<SyncRoutes["syncImport"]>;
    syncReceipt(
      caller: VerifiedCaller,
      body: Parameters<SyncRoutes["syncReceipt"]>[1],
    ): ReturnType<SyncRoutes["syncReceipt"]>;
    syncThread(
      caller: VerifiedCaller,
      body: Parameters<SyncRoutes["syncThread"]>[1],
    ): ReturnType<SyncRoutes["syncThread"]>;
    syncFind(
      caller: VerifiedCaller,
      body: Parameters<SyncRoutes["syncFind"]>[1],
    ): ReturnType<SyncRoutes["syncFind"]>;
    syncCopies(
      caller: VerifiedCaller,
      body: Parameters<SyncRoutes["syncCopies"]>[1],
    ): ReturnType<SyncRoutes["syncCopies"]>;
    inboxPush(
      caller: VerifiedCaller,
      body: Parameters<SyncRoutes["inboxPush"]>[1],
    ): ReturnType<SyncRoutes["inboxPush"]>;
    inboxNext(
      caller: VerifiedCaller,
      body: Parameters<SyncRoutes["inboxNext"]>[1],
    ): ReturnType<SyncRoutes["inboxNext"]>;
    inboxAck(
      caller: VerifiedCaller,
      body: Parameters<SyncRoutes["inboxAck"]>[1],
    ): ReturnType<SyncRoutes["inboxAck"]>;
    inbox(
      caller: VerifiedCaller,
      body: Parameters<SyncRoutes["inbox"]>[1],
    ): ReturnType<SyncRoutes["inbox"]>;
    typing(
      caller: VerifiedCaller,
      body: Parameters<TypingRoutes["typing"]>[1],
    ): ReturnType<TypingRoutes["typing"]>;
    readSource(
      caller: VerifiedCaller,
      body: Parameters<SyncRoutes["readSource"]>[1],
    ): ReturnType<SyncRoutes["readSource"]>;
    joinSource(
      caller: VerifiedCaller,
      body: Parameters<SyncRoutes["joinSource"]>[1],
    ): ReturnType<SyncRoutes["joinSource"]>;
    synced(
      caller: VerifiedCaller,
      body: Parameters<SyncRoutes["synced"]>[1],
    ): ReturnType<SyncRoutes["synced"]>;
    linked(
      caller: VerifiedCaller,
      body: Parameters<SyncRoutes["linked"]>[1],
    ): ReturnType<SyncRoutes["linked"]>;
  };
  caller: VerifiedCaller;
}

const tick = { n: 0 };
const clock = (): string =>
  new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + tick.n++ * 1000).toISOString();

const signal = (): AbortSignal => new AbortController().signal;

/** The sync routes with the call's signal bound, so tests name what they pass. */
function boundSync(
  routes: SyncRoutes,
  typingRoutes: TypingRoutes,
): Fixture["routes"] {
  return {
    syncImport: (caller, body) => routes.syncImport(caller, body, signal()),
    syncReceipt: (caller, body) => routes.syncReceipt(caller, body, signal()),
    syncThread: (caller, body) => routes.syncThread(caller, body, signal()),
    syncFind: (caller, body) => routes.syncFind(caller, body, signal()),
    syncCopies: (caller, body) => routes.syncCopies(caller, body, signal()),
    inboxPush: (caller, body) => routes.inboxPush(caller, body, signal()),
    inboxNext: (caller, body) => routes.inboxNext(caller, body, signal()),
    inboxAck: (caller, body) => routes.inboxAck(caller, body, signal()),
    inbox: (caller, body) => routes.inbox(caller, body, signal()),
    typing: (caller, body) => typingRoutes.typing(caller, body, signal()),
    readSource: (caller, body) => routes.readSource(caller, body, signal()),
    joinSource: (caller, body) => routes.joinSource(caller, body, signal()),
    synced: (caller, body) => routes.synced(caller, body, signal()),
    linked: (caller, body) => routes.linked(caller, body, signal()),
  };
}

function makeFixture(options: { inboxUnackedMax?: number } = {}): Fixture {
  const storage = new ShimStorage(":memory:");
  const store = new BoardStore(storage, { now: clock });
  const sync = new SyncStore(storage, {
    now: clock,
    ...(options.inboxUnackedMax !== undefined
      ? { inboxUnackedMax: options.inboxUnackedMax }
      : {}),
    reads: {
      eventsAfter: (after, limit) => store.eventsAfter(after, limit),
      journalHead: () => store.journalHead(),
      message: (id) => {
        const read = store.getMessage(String(id));
        return read.ok ? read.value : null;
      },
      actors: () =>
        store.seenActors().flatMap((entry) =>
          entry.author.view === null
            ? []
            : [
                {
                  id: entry.author.by.actor,
                  handle: entry.author.view.handle,
                },
              ],
        ),
    },
  });
  const waiters = createWaiters({ cadenceMs: 20 });
  store.onCommit((seqs) => waiters.wake(seqs));
  const watchers = createWatchersRoutes(store, sync, waiters);
  return {
    store,
    sync,
    storage,
    watchers: {
      register: (caller, body) => watchers.register(caller, body, signal()),
    },
    routes: boundSync(
      createSyncRoutes(store, sync),
      createTypingTracker(store).routes,
    ),
    caller: adaCaller(),
  };
}

const author = {
  id: "conformance:user:run",
  handle: "conformance",
  name: "Conformance",
  isBot: false,
  avatar: null as string | null,
};

const origin = {
  channel: "conformance:run",
  thread: "conformance:run:1",
  subthread: null as string | null,
  message: "1",
  context: null as string | null,
};

/** Registers a sync for the fixture caller, as the sync checks do. */
async function registerSync(fx: Fixture, key = "conformance"): Promise<void> {
  await fx.watchers.register(fx.caller, {
    watch: {},
    sync: [{ key, platform: key }],
  });
}

type PostImport = Extract<
  Parameters<SyncRoutes["syncImport"]>[1],
  { op: "post" }
>;

async function importRoot(
  fx: Fixture,
  extra: Partial<PostImport> = {},
): Promise<string> {
  const body: PostImport = {
    op: "post",
    author,
    from: "conformance",
    channel: "dev",
    text: "conformance: from a platform",
    labels: { conformance: "run1" },
    noSync: true,
    origin,
    id: "conformance-sync-run1",
    ...extra,
  };
  const imported = await fx.routes.syncImport(fx.caller, body);
  if (imported.message === null) throw new Error("the import made no message");
  return imported.message;
}

/** The failure a refused promise settled with, as its HttpError carries it. */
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

// ── tests ─────────────────────────────────────────────────────────────────

describe("sync routes", () => {
  test("an import lands as its importer's profile, with its external refs readable", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const id = await importRoot(fx);

    const thread = await fx.store.getMessage(id);
    expect(thread.ok).toBe(true);
    if (!thread.ok) throw new Error("unreadable");
    const view = thread.value;
    expect(view.by.actor).toBe("prj_run+conformance:user:run");
    expect(view.by.principal).toBe("prj_run");
    expect(view.by.profile).toBe("conformance:user:run");
    expect(view.author?.name).toBe("Conformance");
    expect(view.author?.via).toBeDefined();
    expect(view.from).toBe("conformance");
    expect(view.origin?.thread).toBe(origin.thread);

    const found = await fx.routes.syncFind(fx.caller, {
      thread: origin.thread,
      message: origin.message,
    });
    expect(found.message).toBe(id);
    expect(found.thread).not.toBeNull();

    const synced = await fx.routes.syncThread(fx.caller, {
      thread: found.thread!,
    });
    expect(synced.root).toBe(id);
    expect(synced.thread).toBe(found.thread!);
    expect(synced.channel).toBe("dev");
  });

  test("an import's mentions of its platform's users are named by their board actor", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const imported = await fx.routes.syncImport(fx.caller, {
      op: "post",
      author,
      from: "conformance",
      channel: "dev",
      text: "conformance: cc @[conformance:user:run-cc]",
      mentioned: [
        {
          id: "conformance:user:run-cc",
          handle: "conformance-cc",
          name: "Conformance Cc",
          isBot: false,
          avatar: null,
        },
      ],
      labels: { conformance: "run1" },
      noSync: true,
      origin,
    });
    expect(imported.message).not.toBeNull();
    const read = fx.store.getMessage(imported.message!);
    expect(read.ok && read.value.text).toBe(
      "conformance: cc @[prj_run+conformance:user:run-cc]",
    );
  });

  test("an import's mentions stay as they came where naming them would take the text past a message's limit", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const mention = "@[conformance:user:run-cc]";
    const text = `${mention}${"x".repeat(10_000 - mention.length)}`;
    const imported = await fx.routes.syncImport(fx.caller, {
      op: "post",
      author,
      from: "conformance",
      channel: "dev",
      text,
      origin,
    });
    const read = fx.store.getMessage(imported.message!);
    expect(read.ok && read.value.text).toBe(text);
  });

  test("an import replays by its id, and a second root on the platform thread is refused", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const id = await importRoot(fx);

    const replay = await fx.routes.syncImport(fx.caller, {
      op: "post",
      author,
      from: "conformance",
      channel: "dev",
      text: "conformance: from a platform",
      noSync: true,
      origin: null,
      id: "conformance-sync-run1",
    });
    expect(replay.message).toBe(id);

    // A message written but never recorded (a crash between the two writes)
    // converges on the next import: the records are (re-)made, not refused.
    const orphanId = await importRoot(fx, {
      id: "orphaned",
      origin: {
        channel: "conformance:run",
        thread: "conformance:run:orphan",
        subthread: null,
        message: "1",
        context: null,
      },
    });
    fx.storage.sql.exec(
      "DELETE FROM sync_external_threads WHERE external = ?",
      "conformance:run:orphan",
    );
    fx.storage.sql.exec(
      "DELETE FROM sync_find WHERE key = ?",
      "conformance:run:orphan\u001f1",
    );
    const replayed = await fx.routes.syncImport(fx.caller, {
      op: "post",
      author,
      from: "conformance",
      channel: "dev",
      text: "conformance: from a platform",
      noSync: true,
      origin: {
        channel: "conformance:run",
        thread: "conformance:run:orphan",
        subthread: null,
        message: "1",
        context: null,
      },
      id: "orphaned",
    });
    expect(replayed.message).toBe(orphanId);
    const found = await fx.routes.syncFind(fx.caller, {
      thread: "conformance:run:orphan",
      message: "1",
    });
    expect(found.message).toBe(orphanId);
    expect(found.thread).toBe(orphanId);

    await refuses(
      fx.routes.syncImport(fx.caller, {
        op: "post",
        author,
        from: "conformance",
        channel: "dev",
        text: "conformance: a second root",
        noSync: true,
        origin: { ...origin, message: "3" },
      }),
      409,
      "already_synced",
    );
  });

  test("replaying an import id refuses foreign origin prefixes and cannot overwrite another message's sync_find", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const firstId = await importRoot(fx, {
      id: "import-first",
      origin: {
        channel: "conformance:run",
        thread: "conformance:run:first",
        subthread: null,
        message: "1",
        context: null,
      },
    });
    const secondId = await importRoot(fx, {
      id: "import-second",
      origin: {
        channel: "conformance:run",
        thread: "conformance:run:second",
        subthread: null,
        message: "1",
        context: null,
      },
    });
    const replyA = await fx.routes.syncImport(fx.caller, {
      op: "post",
      author,
      from: "conformance",
      re: firstId,
      text: "reply A",
      noSync: true,
      id: "import-reply-a",
      origin: {
        channel: "conformance:run",
        thread: "conformance:run:first",
        subthread: null,
        message: "2",
        context: null,
      },
    });
    const replyB = await fx.routes.syncImport(fx.caller, {
      op: "post",
      author,
      from: "conformance",
      re: firstId,
      text: "reply B",
      noSync: true,
      id: "import-reply-b",
      origin: {
        channel: "conformance:run",
        thread: "conformance:run:first",
        subthread: null,
        message: "3",
        context: null,
      },
    });
    expect(replyA.message).not.toBeNull();
    expect(replyB.message).not.toBeNull();

    // Replaying an existing client id with a foreign origin prefix is refused with 400.
    for (const badOrigin of [
      {
        channel: "other:run",
        thread: "conformance:run:first",
        subthread: null,
        message: "1",
        context: null,
      },
      {
        channel: "conformance:run",
        thread: "other:run:hijack",
        subthread: null,
        message: "1",
        context: null,
      },
      {
        channel: "conformance:run",
        thread: "conformance:run:first",
        subthread: "other:run:sub",
        message: "1",
        context: null,
      },
    ]) {
      await refuses(
        fx.routes.syncImport(fx.caller, {
          op: "post",
          author,
          from: "conformance",
          channel: "dev",
          text: "foreign replay",
          noSync: true,
          id: "import-first",
          origin: badOrigin,
        }),
        400,
        "invalid_request",
      );
    }

    // Replaying firstId's client id with secondId's already-synced external thread/message
    // returns firstId idempotently without overwriting secondId's sync_find mapping.
    const crossThreadReplay = await fx.routes.syncImport(fx.caller, {
      op: "post",
      author,
      from: "conformance",
      channel: "dev",
      text: "cross-thread replay",
      noSync: true,
      id: "import-first",
      origin: {
        channel: "conformance:run",
        thread: "conformance:run:second",
        subthread: null,
        message: "1",
        context: null,
      },
    });
    expect(crossThreadReplay.message).toBe(firstId);
    expect(
      await fx.routes.syncFind(fx.caller, {
        thread: "conformance:run:second",
        message: "1",
      }),
    ).toEqual({ thread: secondId, message: secondId });

    // Replaying replyA's client id with replyB's external message in the same thread
    // cannot overwrite replyB's sync_find mapping either.
    const sameThreadReplay = await fx.routes.syncImport(fx.caller, {
      op: "post",
      author,
      from: "conformance",
      re: firstId,
      text: "same-thread replay",
      noSync: true,
      id: "import-reply-a",
      origin: {
        channel: "conformance:run",
        thread: "conformance:run:first",
        subthread: null,
        message: "3",
        context: null,
      },
    });
    expect(sameThreadReplay.message).toBe(replyA.message);
    expect(
      await fx.routes.syncFind(fx.caller, {
        thread: "conformance:run:first",
        message: "3",
      }),
    ).toEqual({ thread: firstId, message: replyB.message });

    // Replaying with a different unclaimed external origin does not bind it in
    // sync_external_threads or sync_find.
    const unclaimedReplay = await fx.routes.syncImport(fx.caller, {
      op: "post",
      author,
      from: "conformance",
      channel: "dev",
      text: "unclaimed origin replay",
      noSync: true,
      id: "import-first",
      origin: {
        channel: "conformance:run",
        thread: "conformance:run:unclaimed",
        subthread: null,
        message: "99",
        context: null,
      },
    });
    expect(unclaimedReplay.message).toBe(firstId);
    expect(
      await fx.routes.syncFind(fx.caller, {
        thread: "conformance:run:unclaimed",
        message: "99",
      }),
    ).toEqual({ thread: null, message: null });

    // Replaying an import id whose original message lives in a channel the caller
    // can no longer sync in is refused with 403 forbidden.
    await importRoot(fx, {
      channel: "secret",
      id: "import-secret",
      origin: {
        channel: "conformance:run",
        thread: "conformance:run:secret",
        subthread: null,
        message: "1",
        context: null,
      },
    });
    const devOnlySync: VerifiedCaller = {
      identity: {
        principal: {
          id: "prj_run",
          kind: "deployment",
          handle: "run",
          expiresAt: null,
          access: FULL_ACCESS.narrow(
            compileAccess({ dev: ["read", "post", "sync"] }),
          ),
        },
        author: { actor: "agent:ada", principal: "prj_run", profile: null },
        actor: {
          id: "agent:ada",
          kind: "agent",
          handle: "ada",
          name: "Ada",
          avatar: null,
        },
      },
      origin: {},
    };
    await refuses(
      fx.routes.syncImport(devOnlySync, {
        op: "post",
        author,
        from: "conformance",
        channel: "dev",
        text: "cross-channel replay probe",
        noSync: true,
        id: "import-secret",
        origin: null,
      }),
      403,
      "forbidden",
    );
  });

  test("an import edits and deletes by its origin", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const id = await importRoot(fx);

    const edited = await fx.routes.syncImport(fx.caller, {
      op: "edit",
      author,
      from: "conformance",
      origin: { thread: origin.thread, message: origin.message },
      text: "conformance: edited on the platform",
    });
    expect(edited.message).toBe(id);
    const read = fx.store.getMessage(id);
    expect(read.ok && read.value.text).toBe(
      "conformance: edited on the platform",
    );

    const deleted = await fx.routes.syncImport(fx.caller, {
      op: "delete",
      author,
      from: "conformance",
      origin: { thread: origin.thread, message: origin.message },
    });
    expect(deleted.message).toBe(id);
    const tomb = fx.store.getMessage(id);
    expect(tomb.ok && tomb.value.deleted).toBe(true);

    // A deleted message takes no more edits, and the refusal says why.
    await expect(
      fx.routes.syncImport(fx.caller, {
        op: "edit",
        author,
        from: "conformance",
        origin: { thread: origin.thread, message: origin.message },
        text: "conformance: too late",
      }),
    ).rejects.toMatchObject({ status: 400, code: "message_deleted" });

    // An edit for an origin the board never synced answers null, not an error.
    const stray = await fx.routes.syncImport(fx.caller, {
      op: "edit",
      author,
      from: "conformance",
      origin: { thread: "conformance:run:zz", message: "9" },
      text: "conformance: nothing here",
    });
    expect(stray.message).toBeNull();
  });

  test("receipts record copies by target; another sync's never show; synced shows the row", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const id = await importRoot(fx);
    const external = { thread: "conformance:run:2", message: "2" };

    const attached = await fx.routes.syncReceipt(fx.caller, {
      kind: "thread",
      message: id,
      target: external.thread,
      targetKind: "thread",
      cause: "request",
    });
    expect(attached.attached).toBe(true);

    await expect(
      fx.routes.syncReceipt(fx.caller, {
        kind: "message",
        message: id,
        target: external.thread,
        external,
      }),
    ).resolves.toEqual({ ok: true });

    const own = await fx.routes.syncCopies(fx.caller, { message: [id] });
    expect(JSON.stringify(own.copies[id]?.[external.thread])).toBe(
      JSON.stringify(external),
    );

    const where = await fx.routes.synced(fx.caller, { id });
    expect(
      where.targets.some(
        (row) =>
          row.target === external.thread && row.message === external.message,
      ),
    ).toBe(true);

    // A second principal with its own sync sees none of these copies.
    await fx.watchers.register(bobCaller(), {
      watch: {},
      sync: [{ key: "other", platform: "other" }],
    });
    const theirs = await fx.routes.syncCopies(bobCaller(), { message: [id] });
    expect(Object.keys(theirs.copies[id] ?? {})).toEqual([]);
  });

  test("a files receipt keeps the copy's thread and message", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const id = await importRoot(fx);
    const external = { thread: "conformance:run:2", message: "2" };
    await fx.routes.syncReceipt(fx.caller, {
      kind: "thread",
      message: id,
      target: external.thread,
      targetKind: "thread",
      cause: "request",
    });
    await fx.routes.syncReceipt(fx.caller, {
      kind: "message",
      message: id,
      target: external.thread,
      external,
    });

    await expect(
      fx.routes.syncReceipt(fx.caller, {
        kind: "files",
        message: id,
        target: external.thread,
        files: ["attachments/a", "attachments/b"],
      }),
    ).resolves.toEqual({ ok: true });

    const copies = await fx.routes.syncCopies(fx.caller, { message: [id] });
    expect(copies.copies[id]?.[external.thread]).toEqual({
      ...external,
      files: ["attachments/a", "attachments/b"],
    });
    const rows = fx.storage.sql
      .exec(
        "SELECT data FROM sync_receipts WHERE message_id = ? AND target = ?",
        Number(id),
        external.thread,
      )
      .toArray();
    expect(JSON.parse(String(rows[0]?.data))).toEqual({
      ...external,
      files: ["attachments/a", "attachments/b"],
    });
    const where = await fx.routes.synced(fx.caller, { id });
    expect(
      where.targets.some(
        (row) =>
          row.target === external.thread && row.message === external.message,
      ),
    ).toBe(true);
  });

  test("a failed receipt keeps the copy's metadata and files; platform replies still import", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const id = await importRoot(fx);
    const external = { thread: "conformance:run:2", message: "2" };
    await fx.routes.syncReceipt(fx.caller, {
      kind: "thread",
      message: id,
      target: external.thread,
      targetKind: "thread",
      cause: "request",
    });
    await fx.routes.syncReceipt(fx.caller, {
      kind: "message",
      message: id,
      target: external.thread,
      external,
    });
    await fx.routes.syncReceipt(fx.caller, {
      kind: "files",
      message: id,
      target: external.thread,
      files: ["attachments/a"],
    });

    await expect(
      fx.routes.syncReceipt(fx.caller, {
        kind: "failed",
        message: id,
        target: external.thread,
        error: "rate limited",
      }),
    ).resolves.toEqual({ ok: true });

    const copies = await fx.routes.syncCopies(fx.caller, { message: [id] });
    expect(copies.copies[id]?.[external.thread]).toEqual({
      ...external,
      files: ["attachments/a"],
    });
    const rows = fx.storage.sql
      .exec(
        "SELECT data FROM sync_receipts WHERE message_id = ? AND target = ?",
        Number(id),
        external.thread,
      )
      .toArray();
    expect(JSON.parse(String(rows[0]?.data))).toEqual({
      ...external,
      files: ["attachments/a"],
      error: "rate limited",
    });

    const reply = await fx.routes.syncImport(fx.caller, {
      op: "post",
      author,
      from: "conformance",
      re: id,
      text: "conformance: a reply after a failed receipt",
      noSync: true,
      id: "conformance-reply-after-failed-receipt",
      origin: {
        channel: "conformance:run",
        thread: external.thread,
        subthread: null,
        message: "9",
        context: null,
      },
    });
    expect(reply.message).not.toBeNull();
    const found = await fx.routes.syncFind(fx.caller, {
      thread: external.thread,
      message: "9",
    });
    expect(found.message).toBe(reply.message);
  });

  test("a message receipt without the thread target is refused as not_a_target", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const id = await importRoot(fx);
    await refuses(
      fx.routes.syncReceipt(fx.caller, {
        kind: "message",
        message: id,
        target: "conformance:run:9",
        external: { thread: "conformance:run:9", message: "1" },
      }),
      400,
      "not_a_target",
    );
  });

  test("inbox events lease one platform thread at a time, in order, until acked", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const push = (
      n: string,
    ): Parameters<SyncRoutes["inboxPush"]>[1]["events"][number] => ({
      id: `conformance-inbox-run-${n}`,
      event: {
        kind: "message",
        channel: "conformance:run",
        thread: "conformance:run:inbox",
        subthread: null,
        message: n,
        isRoot: n === "1",
        text: `conformance: inbox event ${n}`,
        context: null,
        author,
      },
      raw: { n },
    });
    const pushed = [push("1"), push("2")];
    await expect(
      fx.routes.inboxPush(fx.caller, { key: "conformance", events: pushed }),
    ).resolves.toEqual({ ok: true });
    // The same ids again: ignored, nothing doubles.
    await expect(
      fx.routes.inboxPush(fx.caller, {
        key: "conformance",
        events: [pushed[0]!],
      }),
    ).resolves.toEqual({ ok: true });

    const lease = async () =>
      (
        await fx.routes.inboxNext(fx.caller, {
          key: "conformance",
          limit: 50,
        })
      ).items.filter((item) => item.thread === "conformance:run:inbox");

    const first = await lease();
    expect(first.length).toBe(1);
    expect(
      first[0]!.event.kind === "message" ? first[0]!.event.message : null,
    ).toBe("1");
    expect(JSON.stringify(first[0]!.raw)).toBe(JSON.stringify({ n: "1" }));
    expect(first[0]!.key).toBe("conformance");

    // Leased once: while the lease holds, this thread hands out nothing new.
    const held = await lease();
    expect(held.length).toBe(0);

    await expect(
      fx.routes.inboxAck(fx.caller, {
        key: "conformance",
        id: first[0]!.id,
        lease: first[0]!.lease,
      }),
    ).resolves.toEqual({ ok: true });

    const second = await lease();
    expect(second.length).toBe(1);
    expect(
      second[0]!.event.kind === "message" ? second[0]!.event.message : null,
    ).toBe("2");
    await expect(
      fx.routes.inboxAck(fx.caller, {
        key: "conformance",
        id: second[0]!.id,
        lease: second[0]!.lease,
      }),
    ).resolves.toEqual({ ok: true });
    expect((await lease()).length).toBe(0);

    // The debug read lists raw events newest first.
    const raw = await fx.routes.inbox(fx.caller, { key: "conformance" });
    expect(raw.events.length).toBe(2);
    expect(raw.events[0]!.event.message).toBe("2");
  });

  test("an inbox pull leases exactly its limit across many threads, oldest heads first; the debug read filters and limits", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const event = (
      thread: number,
      n: number,
    ): Parameters<SyncRoutes["inboxPush"]>[1]["events"][number] => ({
      id: `many-${thread}-${n}`,
      event: {
        kind: "message",
        channel: thread % 2 === 0 ? "conformance:even" : "conformance:odd",
        thread: `conformance:many:${thread}`,
        subthread: null,
        message: `${thread}.${n}`,
        isRoot: n === 1,
        text: `thread ${thread} event ${n}`,
        context: null,
        author,
      },
      raw: { thread, n },
    });
    // Six threads, two events each, interleaved: every head arrives before any second event.
    const events = [1, 2].flatMap((n) =>
      [0, 1, 2, 3, 4, 5].map((thread) => event(thread, n)),
    );
    await fx.routes.inboxPush(fx.caller, { key: "conformance", events });

    const pull = async (limit: number) =>
      (await fx.routes.inboxNext(fx.caller, { key: "conformance", limit }))
        .items;
    const messageOf = (item: LeasedSourceEvent): string | null =>
      item.event.kind === "message" ? item.event.message : null;

    const first = await pull(2);
    expect(first.map(messageOf)).toEqual(["0.1", "1.1"]);
    expect(first.map((item) => item.thread)).toEqual([
      "conformance:many:0",
      "conformance:many:1",
    ]);
    expect(JSON.stringify(first[0]!.raw)).toBe(
      JSON.stringify({ thread: 0, n: 1 }),
    );
    // The leased lanes are held; the next pull moves on to the next heads.
    expect((await pull(2)).map(messageOf)).toEqual(["2.1", "3.1"]);

    await fx.routes.inboxAck(fx.caller, {
      key: "conformance",
      id: first[0]!.id,
      lease: first[0]!.lease,
    });
    // Thread 0's second event is now its head, but it arrived after 4 and 5's.
    expect((await pull(10)).map(messageOf)).toEqual(["4.1", "5.1", "0.2"]);

    const odd = await fx.routes.inbox(fx.caller, {
      key: "conformance",
      channel: "conformance:odd",
      limit: 2,
    });
    expect(odd.events.map((one) => one.event.message)).toEqual(["5.2", "3.2"]);
    expect(odd.events.every((one) => one.channel === "conformance:odd")).toBe(
      true,
    );
    const newest = await fx.routes.inbox(fx.caller, {
      key: "conformance",
      limit: 3,
    });
    expect(newest.events.map((one) => one.event.message)).toEqual([
      "5.2",
      "4.2",
      "3.2",
    ]);
    const none = await fx.routes.inbox(fx.caller, {
      key: "conformance",
      channel: "conformance:nowhere",
    });
    expect(none.events).toEqual([]);
  });

  test("an inbox at its unacked cap refuses new events whole, takes duplicates, and opens again once events are acked", async () => {
    const fx = makeFixture({ inboxUnackedMax: 3 });
    await registerSync(fx);
    const event = (
      n: number,
    ): Parameters<SyncRoutes["inboxPush"]>[1]["events"][number] => ({
      id: `cap-${n}`,
      event: {
        kind: "deleted",
        channel: "conformance:cap",
        thread: `conformance:cap:${n}`,
        subthread: null,
        message: String(n),
      },
      raw: null,
    });
    const push = (ns: number[]) =>
      fx.routes.inboxPush(fx.caller, {
        key: "conformance",
        events: ns.map(event),
      });
    const waiting = async (): Promise<number> =>
      (await fx.routes.inbox(fx.caller, { key: "conformance" })).events.length;

    await expect(push([1, 2])).resolves.toEqual({ ok: true });
    // One slot left: a batch of two new events lands neither.
    await refuses(push([3, 4]), 429, "inbox_full");
    expect(await waiting()).toBe(2);
    await expect(push([3])).resolves.toEqual({ ok: true });
    await refuses(push([4]), 429, "inbox_full");
    // Ids already here land nothing, so a full inbox still takes them.
    await expect(push([1, 2, 3])).resolves.toEqual({ ok: true });
    // Another key's inbox is its own.
    await expect(
      fx.routes.inboxPush(fx.caller, {
        key: "other",
        events: [
          {
            ...event(9),
            event: {
              kind: "deleted",
              channel: "other:cap",
              thread: "other:cap:9",
              subthread: null,
              message: "9",
            },
          },
        ],
      }),
    ).resolves.toEqual({ ok: true });

    const leased = (
      await fx.routes.inboxNext(fx.caller, { key: "conformance", limit: 1 })
    ).items;
    await fx.routes.inboxAck(fx.caller, {
      key: "conformance",
      id: leased[0]!.id,
      lease: leased[0]!.lease,
    });
    await expect(push([4])).resolves.toEqual({ ok: true });
    await refuses(push([5]), 429, "inbox_full");
  });

  test("a delete that arrives before its message's import keeps a later create off the board", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const rootId = await importRoot(fx);
    const early = { thread: origin.thread, message: "deleted-early" };

    const deleted = await fx.routes.syncImport(fx.caller, {
      op: "delete",
      author,
      from: "conformance",
      origin: early,
    });
    expect(deleted.message).toBeNull();

    const late = await fx.routes.syncImport(fx.caller, {
      op: "post",
      author,
      from: "conformance",
      re: rootId,
      text: "conformance: deleted upstream before it got here",
      noSync: true,
      origin: { ...origin, message: early.message },
      id: "conformance-sync-deleted-early",
    });
    expect(late.message).toBeNull();
    expect(fx.store.getReplies(rootId, { limit: 10 })).toHaveLength(0);
    const found = await fx.routes.syncFind(fx.caller, early);
    expect(found.message).toBeNull();
    // An edit for it stays a no-op too.
    const edited = await fx.routes.syncImport(fx.caller, {
      op: "edit",
      author,
      from: "conformance",
      origin: early,
      text: "conformance: nothing to edit",
    });
    expect(edited.message).toBeNull();

    // A message the board does know is deleted as before, and other creates still land.
    const other = await fx.routes.syncImport(fx.caller, {
      op: "post",
      author,
      from: "conformance",
      re: rootId,
      text: "conformance: an ordinary reply",
      noSync: true,
      origin: { ...origin, message: "2" },
      id: "conformance-sync-ordinary",
    });
    expect(other.message).not.toBeNull();
  });

  test("an early delete is remembered only where a delete could have landed, and never for a lifecycle root", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const early = (
      thread: string,
      message: string,
      caller = fx.caller,
    ): Promise<{ message: string | null }> =>
      fx.routes.syncImport(caller, {
        op: "delete",
        author,
        from: "conformance",
        origin: { thread, message },
      });

    // A lifecycle root deleted before its thread exists: the thread still opens.
    const lifecycle = "conformance:run:restored";
    expect((await early(lifecycle, `root:${lifecycle}`)).message).toBeNull();
    const opened = await fx.routes.syncImport(fx.caller, {
      op: "post",
      author,
      from: "conformance",
      channel: "dev",
      text: "conformance: restored upstream",
      noSync: true,
      origin: { ...origin, thread: lifecycle, message: `root:${lifecycle}` },
      id: "conformance-sync-restored",
    });
    expect(opened.message).not.toBeNull();

    // The same on a thread a comment opened first: the root lands as a reply.
    const rootId = await importRoot(fx);
    expect(
      (await early(origin.thread, `root:${origin.thread}`)).message,
    ).toBeNull();
    const lifecycleReply = await fx.routes.syncImport(fx.caller, {
      op: "post",
      author,
      from: "conformance",
      re: rootId,
      text: "conformance: the issue itself",
      noSync: true,
      origin: { ...origin, message: `root:${origin.thread}` },
      id: "conformance-sync-root-reply",
    });
    expect(lifecycleReply.message).not.toBeNull();

    // A platform thread the board doesn't hold remembers nothing.
    const unknown = "conformance:run:unknown";
    expect((await early(unknown, "5")).message).toBeNull();
    const landed = await fx.routes.syncImport(fx.caller, {
      op: "post",
      author,
      from: "conformance",
      channel: "dev",
      text: "conformance: first seen",
      noSync: true,
      origin: { ...origin, thread: unknown, message: "5" },
      id: "conformance-sync-unknown",
    });
    expect(landed.message).not.toBeNull();

    // A token that can't sync in a thread's channel can't keep messages out of it.
    const ops = "conformance:run:ops";
    const opsRoot = await importRoot(fx, {
      channel: "ops",
      origin: { ...origin, thread: ops },
      id: "conformance-sync-ops",
    });
    const base = adaCaller();
    const devOnly: VerifiedCaller = {
      ...base,
      identity: {
        ...base.identity,
        principal: {
          ...base.identity.principal,
          access: FULL_ACCESS.narrow(
            compileAccess({ dev: ["read", "post", "sync"] }),
          ),
        },
      },
    };
    expect((await early(ops, "planted", devOnly)).message).toBeNull();
    const kept = await fx.routes.syncImport(fx.caller, {
      op: "post",
      author,
      from: "conformance",
      re: opsRoot,
      text: "conformance: not kept out",
      noSync: true,
      origin: { ...origin, thread: ops, message: "planted" },
      id: "conformance-sync-planted",
    });
    expect(kept.message).not.toBeNull();
  });

  test("a platform's delete says which sync it came from, so it isn't sent back", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const id = await importRoot(fx);
    const before = fx.store.journalHead();
    await fx.routes.syncImport(fx.caller, {
      op: "delete",
      author,
      from: "conformance",
      message: id,
    });
    // Deleting again scrubs the message's history once more.
    expect(fx.store.scrubDeletedMessage(id).ok).toBe(true);

    const deleted = fx.store
      .eventsAfter(before)
      .find((row) => row.type === "message.deleted");
    if (deleted === undefined) throw new Error("no message.deleted event");
    const read = fx.store.getMessage(id);
    if (!read.ok) throw new Error("the tombstone is gone");
    expect(eventView(deleted, read.value).payload).toEqual({
      id,
      thread: id,
      from: "conformance",
    });

    // One made on the board came from no sync.
    const own = await importRoot(fx, {
      id: "conformance-sync-own",
      origin: { ...origin, thread: "conformance:run:own" },
    });
    const head = fx.store.journalHead();
    fx.store.deleteMessage(own, { actor: "agent:ada" });
    const [row] = fx.store.eventsAfter(head);
    if (row === undefined) throw new Error("no message.deleted event");
    const tombstone = fx.store.getMessage(own);
    if (!tombstone.ok) throw new Error("the tombstone is gone");
    expect(eventView(row, tombstone.value).payload).toMatchObject({
      from: null,
    });
  });

  test("a receipt for a message out of reach answers as if it weren't there", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const hidden = await importRoot(fx, {
      channel: "secret",
      id: "conformance-sync-hidden",
    });
    const shown = await importRoot(fx, {
      channel: "open",
      id: "conformance-sync-shown",
      origin: { ...origin, thread: "conformance:run:shown" },
    });
    const base = adaCaller();
    const devOnly: VerifiedCaller = {
      ...base,
      identity: {
        ...base.identity,
        principal: {
          ...base.identity.principal,
          access: FULL_ACCESS.narrow(
            compileAccess({ dev: ["read", "post", "sync"], open: ["read"] }),
          ),
        },
      },
    };
    const receipt = (message: string) =>
      fx.routes.syncReceipt(devOnly, {
        kind: "failed",
        message,
        target: "conformance:run:1",
        error: "nope",
      });
    await refuses(receipt(hidden), 404, "message_not_found");
    await refuses(receipt(shown), 403, "forbidden");
  });

  test("inboxes are isolated per principal even when using the same sync key and event ids", async () => {
    const fx = makeFixture();
    const principalA = fx.caller;
    const principalB = bobCaller();

    const makeSlackEvent = (text: string) => ({
      kind: "message" as const,
      channel: "slack:C1",
      thread: "slack:C1:1",
      subthread: null,
      message: "1",
      isRoot: true,
      text,
      context: null,
      author,
    });

    await expect(
      fx.routes.inboxPush(principalA, {
        key: "slack",
        events: [
          {
            id: "slack-evt-1",
            event: makeSlackEvent("principal A secret"),
            raw: { owner: "A" },
          },
        ],
      }),
    ).resolves.toEqual({ ok: true });

    // Principal B cannot lease or inspect Principal A's inbox under the same key.
    expect(
      (await fx.routes.inboxNext(principalB, { key: "slack", limit: 10 }))
        .items,
    ).toEqual([]);
    expect(
      (await fx.routes.inbox(principalB, { key: "slack" })).events,
    ).toEqual([]);

    // Principal A leases its own event; Principal B cannot ack it even with the exact id and lease.
    const leasedA = (
      await fx.routes.inboxNext(principalA, { key: "slack", limit: 10 })
    ).items;
    expect(leasedA).toHaveLength(1);
    const itemA = leasedA[0]!;
    await refuses(
      fx.routes.inboxAck(principalB, {
        key: "slack",
        id: itemA.id,
        lease: itemA.lease,
      }),
      404,
      "no_item",
    );

    // Principal B pushing to "slack" with the same event id lands in its own isolated inbox.
    await expect(
      fx.routes.inboxPush(principalB, {
        key: "slack",
        events: [
          {
            id: "slack-evt-1",
            event: makeSlackEvent("principal B event"),
            raw: { owner: "B" },
          },
        ],
      }),
    ).resolves.toEqual({ ok: true });

    const listB = await fx.routes.inbox(principalB, { key: "slack" });
    expect(listB.events).toHaveLength(1);
    expect(listB.events[0]!.raw).toEqual({ owner: "B" });

    const leasedB = (
      await fx.routes.inboxNext(principalB, { key: "slack", limit: 10 })
    ).items;
    expect(leasedB).toHaveLength(1);
    expect(leasedB[0]!.raw).toEqual({ owner: "B" });
    await expect(
      fx.routes.inboxAck(principalB, {
        key: "slack",
        id: leasedB[0]!.id,
        lease: leasedB[0]!.lease,
      }),
    ).resolves.toEqual({ ok: true });

    // Principal A's leased event is untouched and still ackable by Principal A.
    await expect(
      fx.routes.inboxAck(principalA, {
        key: "slack",
        id: itemA.id,
        lease: itemA.lease,
      }),
    ).resolves.toEqual({ ok: true });

    const listA = await fx.routes.inbox(principalA, { key: "slack" });
    expect(listA.events).toHaveLength(1);
    expect(listA.events[0]!.raw).toEqual({ owner: "A" });
  });

  test("an inbox event id over 300 characters is a protocol error, a 300-character one lands", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const longId = "conformance-inbox-run-long-".padEnd(300, "x");
    const event = {
      kind: "message",
      channel: "conformance:run",
      thread: "conformance:run:long",
      subthread: null,
      message: "1",
      isRoot: true,
      text: "conformance: a long id",
      context: null,
      author,
    } as const;
    await expect(
      fx.routes.inboxPush(fx.caller, {
        key: "conformance",
        events: [{ id: longId, event, raw: null }],
      }),
    ).resolves.toEqual({ ok: true });
    await refuses(
      fx.routes.inboxPush(fx.caller, {
        key: "conformance",
        events: [{ id: `${longId}x`, event, raw: null }],
      }),
      400,
      "invalid_request",
    );
  });

  test("inboxPush refuses platform locations that do not start with the sync key prefix", async () => {
    const fx = makeFixture();
    await registerSync(fx);

    const makeEvent = (overrides: {
      channel?: string;
      thread?: string;
      subthread?: string | null;
    }) => ({
      kind: "message" as const,
      channel: overrides.channel ?? "conformance:run",
      thread: overrides.thread ?? "conformance:run:1",
      subthread: overrides.subthread ?? null,
      message: "1",
      isRoot: true,
      text: "conformance: location check",
      context: null,
      author,
    });

    // Valid matching subthread lands.
    await expect(
      fx.routes.inboxPush(fx.caller, {
        key: "conformance",
        events: [
          {
            id: "conformance-valid-subthread",
            event: makeEvent({ subthread: "conformance:run:1:sub" }),
            raw: null,
          },
        ],
      }),
    ).resolves.toEqual({ ok: true });

    // Mismatched channel, thread, or subthread is refused with 400 and writes nothing.
    for (const bad of [
      {
        id: "bad-channel",
        overrides: { channel: "other:run" },
        badLocation: "other:run",
      },
      {
        id: "bad-thread",
        overrides: { thread: "other:run:1" },
        badLocation: "other:run:1",
      },
      {
        id: "bad-subthread",
        overrides: { subthread: "other:run:1:sub" },
        badLocation: "other:run:1:sub",
      },
      {
        id: "missing-colon",
        overrides: { channel: "conformance-run" },
        badLocation: "conformance-run",
      },
    ]) {
      await expect(
        fx.routes.inboxPush(fx.caller, {
          key: "conformance",
          events: [
            {
              id: `valid-before-${bad.id}`,
              event: makeEvent({}),
              raw: null,
            },
            {
              id: bad.id,
              event: makeEvent(bad.overrides),
              raw: null,
            },
          ],
        }),
      ).rejects.toMatchObject({
        status: 400,
        code: "invalid_request",
        message: `an inbox's platform locations belong to its sync key: ${bad.badLocation} isn't conformance's`,
      });
    }

    const stored = await fx.routes.inbox(fx.caller, { key: "conformance" });
    expect(stored.events).toHaveLength(1);
    expect(stored.events[0]?.id).toContain("conformance-valid-subthread");

    // Lifecycle events carry no subthread field and validate channel and thread prefixes.
    const makeLifecycle = (overrides: {
      channel?: string;
      thread?: string;
    }) => ({
      kind: "lifecycle" as const,
      channel: overrides.channel ?? "conformance:run",
      thread: overrides.thread ?? "conformance:run:life",
      type: "opened",
      title: "Lifecycle",
      url: null,
      labels: {},
      unset: [],
      reply: null,
      createRoot: false,
      author,
    });
    await expect(
      fx.routes.inboxPush(fx.caller, {
        key: "conformance",
        events: [
          {
            id: "conformance-valid-lifecycle",
            event: makeLifecycle({}),
            raw: null,
          },
        ],
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      fx.routes.inboxPush(fx.caller, {
        key: "conformance",
        events: [
          {
            id: "conformance-bad-lifecycle-thread",
            event: makeLifecycle({ thread: "other:run:life" }),
            raw: null,
          },
        ],
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: "invalid_request",
      message:
        "an inbox's platform locations belong to its sync key: other:run:life isn't conformance's",
    });
  });

  test("a caller narrowed with x-board-can is refused sync's records", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const id = await importRoot(fx);
    const narrow = narrowedCaller();
    await refuses(
      fx.routes.syncImport(narrow, {
        op: "post",
        author,
        from: "conformance",
        channel: "dev",
        text: "conformance: a narrowed import",
        origin,
      }),
      403,
      "forbidden",
    );
    await refuses(
      fx.routes.syncReceipt(narrow, {
        kind: "failed",
        message: id,
        target: "conformance:run:1",
        error: "narrowed",
      }),
      403,
      "forbidden",
    );
    await refuses(
      fx.routes.inboxPush(narrow, {
        key: "conformance",
        events: [
          {
            id: "conformance-narrowed",
            event: {
              kind: "message",
              channel: "conformance:run",
              thread: "conformance:run:narrowed",
              subthread: null,
              message: "1",
              isRoot: true,
              text: "conformance: a narrowed push",
              context: null,
              author,
            },
            raw: null,
          },
        ],
      }),
      403,
      "forbidden",
    );
    await refuses(
      fx.routes.inboxNext(narrow, { key: "conformance", limit: 1 }),
      403,
      "forbidden",
    );
    await refuses(
      fx.routes.inboxAck(narrow, {
        key: "conformance",
        id: "conformance-narrowed",
        lease: "conformance",
      }),
      403,
      "forbidden",
    );
  });

  test("typing answers no targets, sources answer not_synced_here, linked answers not found", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const id = await importRoot(fx);
    await expect(fx.routes.typing(fx.caller, { id })).resolves.toEqual({
      targets: [],
    });
    await refuses(
      fx.routes.readSource(fx.caller, { key: "conformance", target: "#dev" }),
      404,
      "not_synced_here",
    );
    await refuses(
      fx.routes.joinSource(fx.caller, { key: "conformance", target: "#dev" }),
      404,
      "not_synced_here",
    );
    await refuses(
      fx.routes.linked(fx.caller, { url: "https://conformance.invalid/run" }),
      404,
      "message_not_found",
    );
    // Typing still holds to readability and the post permission.
    await refuses(
      fx.routes.typing(fx.caller, { id: "999999" }),
      404,
      "message_not_found",
    );
  });

  test("sync writes need the sync permission somewhere", async () => {
    const fx = makeFixture();
    const reader: VerifiedCaller = {
      identity: {
        principal: {
          id: "prj_reader",
          kind: "deployment",
          handle: "reader",
          expiresAt: null,
          access: FULL_ACCESS.narrow(compileAccess({ dev: ["read"] })),
        },
        author: {
          actor: "agent:reader",
          principal: "prj_reader",
          profile: null,
        },
        actor: {
          id: "agent:reader",
          kind: "agent",
          handle: "reader",
          name: "Reader",
          avatar: null,
        },
      },
      origin: {},
    };
    await refuses(
      fx.routes.syncImport(reader, {
        op: "post",
        author,
        from: "conformance",
        channel: "dev",
        text: "conformance: no sync here",
        origin,
      }),
      403,
      "forbidden",
    );
  });

  test("a labels import writes the labels, fenced by its conditions, and needs label permission", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const id = await importRoot(fx);

    await expect(
      fx.routes.syncImport(fx.caller, {
        op: "labels",
        author,
        from: "conformance",
        message: id,
        set: { triage: "open" },
        unset: ["conformance"],
      }),
    ).resolves.toEqual({ message: id });
    const read = fx.store.getMessage(id);
    if (!read.ok) throw new Error("the imported message is gone");
    expect(read.value.labels).toEqual({ triage: "open" });
    const journaled = fx.store
      .eventsAfter(0)
      .filter((entry) => entry.type === "labels.changed");
    expect(journaled).toHaveLength(1);

    // A condition that no longer holds refuses, and nothing changes.
    await refuses(
      fx.routes.syncImport(fx.caller, {
        op: "labels",
        author,
        from: "conformance",
        message: id,
        set: { triage: "closed" },
        if: { triage: "stale" },
      }),
      409,
      "label_conflict",
    );
    const after = fx.store.getMessage(id);
    expect(after.ok && after.value.labels).toEqual({ triage: "open" });

    // Sync without label: the import is refused instead of reporting success.
    const syncOnly: VerifiedCaller = {
      ...fx.caller,
      identity: {
        ...fx.caller.identity,
        principal: {
          ...fx.caller.identity.principal,
          access: FULL_ACCESS.narrow(compileAccess({ dev: ["read", "sync"] })),
        },
      },
    };
    await refuses(
      fx.routes.syncImport(syncOnly, {
        op: "labels",
        author,
        from: "conformance",
        message: id,
        set: { triage: "closed" },
      }),
      403,
      "forbidden",
    );
    const last = fx.store.getMessage(id);
    expect(last.ok && last.value.labels).toEqual({ triage: "open" });
  });

  test("a failed inbox event counts one attempt per lease, not two", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    await fx.routes.inboxPush(fx.caller, {
      key: "conformance",
      events: [
        {
          id: "conformance-inbox-attempts",
          event: {
            kind: "message",
            channel: "conformance:run",
            thread: "conformance:run:attempts",
            subthread: null,
            message: "1",
            isRoot: true,
            text: "conformance: attempts",
            context: null,
            author,
          },
          raw: {},
        },
      ],
    });
    const attemptOf = (): number =>
      Number(
        fx.storage.sql
          .exec(
            "SELECT attempt FROM inbox_events WHERE thread = ?",
            "conformance:run:attempts",
          )
          .toArray()[0]?.attempt,
      );
    const next = async () =>
      (
        await fx.routes.inboxNext(fx.caller, { key: "conformance", limit: 50 })
      ).items.filter((item) => item.thread === "conformance:run:attempts");

    const first = await next();
    expect(first).toHaveLength(1);
    expect(attemptOf()).toBe(1);
    await fx.routes.inboxAck(fx.caller, {
      key: "conformance",
      id: first[0]!.id,
      lease: first[0]!.lease,
      error: "platform said no",
    });
    expect(attemptOf()).toBe(1);
  });
});

// ── records that keep a thread in step with its platform ──────────────────

const adaBlob = {
  by: { actor: "agent:ada", principal: "prj_run", profile: null },
  view: {
    kind: "agent" as const,
    handle: "ada",
    name: "Ada",
    avatar: null,
  },
};

/** A message written on the board itself, by no sync. */
function boardPost(fx: Fixture, text: string, channel = "dev"): string {
  const written = fx.store.post({ channel, text, author: adaBlob });
  if (!written.ok) throw new Error(`post refused: ${written.refusal.code}`);
  return written.value.id;
}

function boardReply(fx: Fixture, thread: string, text: string): string {
  const written = fx.store.reply({
    channel: "dev",
    thread,
    after: fx.store.getReplies(thread, { limit: 1 })[0]?.id ?? thread,
    replyTo: null,
    text,
    author: adaBlob,
  });
  if (!written.ok) throw new Error(`reply refused: ${written.refusal.code}`);
  return written.value.id;
}

const inboxEvent = (
  thread: string,
  n: number,
): Parameters<SyncRoutes["inboxPush"]>[1]["events"][number] => ({
  id: `${thread}-${n}`,
  event: {
    kind: "deleted",
    channel: "conformance:lane",
    thread: `conformance:lane:${thread}`,
    subthread: null,
    message: String(n),
  },
  raw: null,
});

describe("sync records", () => {
  test("an imported thread syncs with its platform thread from birth, so a board reply's delivery there is taken", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const id = await importRoot(fx);

    const synced = await fx.routes.syncThread(fx.caller, { thread: id });
    expect(synced.targets).toEqual([origin.thread]);
    expect(synced.external).toEqual({ [origin.thread]: origin.thread });

    // What the board says in the thread goes back to its platform thread.
    const reply = boardReply(fx, id, "said on the board");
    await expect(
      fx.routes.syncReceipt(fx.caller, {
        kind: "message",
        message: reply,
        target: origin.thread,
        external: { thread: origin.thread, message: "b1" },
      }),
    ).resolves.toEqual({ ok: true });
    expect(
      await fx.routes.syncFind(fx.caller, {
        thread: origin.thread,
        message: "b1",
      }),
    ).toEqual({ thread: id, message: reply });

    // A reply's delivery claims no platform thread and adds no target.
    const after = await fx.routes.syncThread(fx.caller, { thread: id });
    expect(after.targets).toEqual([origin.thread]);
    expect(after.external).toEqual({ [origin.thread]: origin.thread });
  });

  test("a replayed import whose records were lost gets its thread's target back", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const id = await importRoot(fx);
    fx.storage.sql.exec("DELETE FROM sync_threads");
    fx.storage.sql.exec("DELETE FROM sync_external_threads");
    fx.storage.sql.exec("DELETE FROM sync_find");

    expect(await importRoot(fx)).toBe(id);
    const synced = await fx.routes.syncThread(fx.caller, { thread: id });
    expect(synced.targets).toEqual([origin.thread]);
    expect(synced.external).toEqual({ [origin.thread]: origin.thread });
    // A second replay changes nothing more.
    expect(await importRoot(fx)).toBe(id);
    expect(
      (await fx.routes.syncThread(fx.caller, { thread: id })).targets,
    ).toEqual([origin.thread]);
  });

  test("a root delivered to a platform channel records the platform thread it started, so platform replies import", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const root = boardPost(fx, "a thread the board starts");
    const target = "conformance:C1";
    const started = { thread: "conformance:C1:100.1", message: "100.1" };

    await expect(
      fx.routes.syncReceipt(fx.caller, {
        kind: "thread",
        message: root,
        target,
        targetKind: "channel",
        cause: "config",
      }),
    ).resolves.toEqual({ ok: true, attached: true });
    // Attaching a channel claims no platform thread.
    expect(
      (await fx.routes.syncThread(fx.caller, { thread: root })).external,
    ).toEqual({});

    await fx.routes.syncReceipt(fx.caller, {
      kind: "message",
      message: root,
      target,
      external: started,
    });
    const synced = await fx.routes.syncThread(fx.caller, { thread: root });
    expect(synced.targets).toEqual([target]);
    expect(synced.external).toEqual({ [target]: started.thread });
    expect(
      await fx.routes.syncFind(fx.caller, { thread: started.thread }),
    ).toEqual({ thread: root, message: null });
    const where = await fx.routes.synced(fx.caller, { id: root });
    expect(where.targets).toEqual([
      {
        target,
        key: "conformance",
        thread: started.thread,
        message: started.message,
        url: null,
        undelivered: null,
      },
    ]);

    // What the platform says in that thread comes back as a reply.
    const reply = await fx.routes.syncImport(fx.caller, {
      op: "post",
      author,
      from: "conformance",
      re: root,
      text: "said on the platform",
      noSync: true,
      id: "platform-reply-1",
      origin: {
        channel: target,
        thread: started.thread,
        subthread: null,
        message: "100.2",
        context: null,
      },
    });
    expect(reply.message).not.toBeNull();
    // And the platform thread is this board thread's alone.
    await refuses(
      fx.routes.syncImport(fx.caller, {
        op: "post",
        author,
        from: "conformance",
        channel: "dev",
        text: "a second root for the same platform thread",
        noSync: true,
        origin: {
          channel: target,
          thread: started.thread,
          subthread: null,
          message: "100.3",
          context: null,
        },
      }),
      409,
      "already_synced",
    );

    // A reply's own delivery moves nothing: the thread stays where its root is.
    const said = boardReply(fx, root, "said on the board");
    await fx.routes.syncReceipt(fx.caller, {
      kind: "message",
      message: said,
      target,
      external: { thread: started.thread, message: "100.4" },
    });
    expect(
      (await fx.routes.syncThread(fx.caller, { thread: root })).external,
    ).toEqual({ [target]: started.thread });
  });

  test("a root's delivery to a thread target it joined keeps that thread as its own", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const root = boardPost(fx, "joins a platform thread");
    const target = "conformance:C1:200.1";
    await fx.routes.syncReceipt(fx.caller, {
      kind: "thread",
      message: root,
      target,
      targetKind: "thread",
      cause: "request",
    });
    await fx.routes.syncReceipt(fx.caller, {
      kind: "message",
      message: root,
      target,
      external: { thread: target, message: "200.2" },
    });
    const synced = await fx.routes.syncThread(fx.caller, { thread: root });
    expect(synced.external).toEqual({ [target]: target });
  });

  test("a root's delivery to a channel is refused when its platform thread is another board thread's", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const imported = await importRoot(fx);
    const root = boardPost(fx, "another thread");
    const target = "conformance:run";
    await fx.routes.syncReceipt(fx.caller, {
      kind: "thread",
      message: root,
      target,
      targetKind: "channel",
      cause: "config",
    });
    await refuses(
      fx.routes.syncReceipt(fx.caller, {
        kind: "message",
        message: root,
        target,
        external: { thread: origin.thread, message: "77" },
      }),
      409,
      "already_synced",
    );
    expect(
      (await fx.routes.syncThread(fx.caller, { thread: root })).external,
    ).toEqual({});
    expect(
      (await fx.routes.syncFind(fx.caller, { thread: origin.thread })).thread,
    ).toBe(imported);
  });

  test("an imported message is its platform message's copy, for its importer alone", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const id = await importRoot(fx);
    const reply = await fx.routes.syncImport(fx.caller, {
      op: "post",
      author,
      from: "conformance",
      re: id,
      text: "a review comment",
      noSync: true,
      id: "copy-of-a-subthread-reply",
      origin: {
        ...origin,
        subthread: `${origin.thread}:review:7`,
        message: "8",
      },
    });
    const native = boardReply(fx, id, "said on the board");

    const mine = await fx.routes.syncCopies(fx.caller, {
      message: [id, reply.message!, native],
    });
    expect(mine.copies[id]).toEqual({
      [origin.thread]: { thread: origin.thread, message: origin.message },
    });
    // A message in a subthread says the exact place it is in.
    expect(mine.copies[reply.message!]).toEqual({
      [origin.thread]: { thread: `${origin.thread}:review:7`, message: "8" },
    });
    expect(mine.copies[native]).toEqual({});
    const where = await fx.routes.synced(fx.caller, { id });
    expect(where.targets).toEqual([
      {
        target: origin.thread,
        key: "conformance",
        thread: origin.thread,
        message: origin.message,
        url: null,
        undelivered: null,
      },
    ]);

    // Another principal that registers the same key is shown none of it.
    await fx.watchers.register(bobCaller(), {
      watch: {},
      sync: [{ key: "conformance", platform: "conformance" }],
    });
    const theirs = await fx.routes.syncCopies(bobCaller(), { message: [id] });
    expect(theirs.copies[id]).toEqual({});

    // A tombstone still names its copy, so the delete can reach the platform.
    await fx.routes.syncImport(fx.caller, {
      op: "delete",
      author,
      from: "conformance",
      message: reply.message!,
    });
    const gone = await fx.routes.syncCopies(fx.caller, {
      message: [reply.message!],
    });
    expect(gone.copies[reply.message!]?.[origin.thread]?.message).toBe("8");
  });

  test("a delivery's files are kept as it says them: unset until sent, the platform's ids, or null when refused", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const id = await importRoot(fx);
    const target = "conformance:run:2";
    const external = { thread: target, message: "2" };
    await fx.routes.syncReceipt(fx.caller, {
      kind: "thread",
      message: id,
      target,
      targetKind: "thread",
      cause: "request",
    });
    const copy = async () =>
      (await fx.routes.syncCopies(fx.caller, { message: [id] })).copies[id]?.[
        target
      ];
    const stored = (): unknown =>
      JSON.parse(
        String(
          fx.storage.sql
            .exec(
              "SELECT data FROM sync_receipts WHERE message_id = ? AND target = ?",
              Number(id),
              target,
            )
            .toArray()[0]?.data,
        ),
      );

    // A delivery that went without files leaves them unset: still to send.
    await fx.routes.syncReceipt(fx.caller, {
      kind: "message",
      message: id,
      target,
      external,
    });
    expect(await copy()).toEqual(external);
    expect(stored()).toEqual(external);

    // A delivery whose files went with it records them in the same receipt.
    await fx.routes.syncReceipt(fx.caller, {
      kind: "message",
      message: id,
      target,
      external,
      files: ["F1", "F2"],
    });
    expect(await copy()).toEqual({ ...external, files: ["F1", "F2"] });

    // The same delivery said again without its files forgets none of them.
    await fx.routes.syncReceipt(fx.caller, {
      kind: "message",
      message: id,
      target,
      external,
    });
    expect(await copy()).toEqual({ ...external, files: ["F1", "F2"] });

    // A platform that refused the files is remembered as null, never unset.
    await fx.routes.syncReceipt(fx.caller, {
      kind: "files",
      message: id,
      target,
      files: null,
    });
    expect(await copy()).toEqual({ ...external, files: null });
    await fx.routes.syncReceipt(fx.caller, {
      kind: "message",
      message: id,
      target,
      external,
      files: null,
    });
    expect(await copy()).toEqual({ ...external, files: null });
    expect(stored()).toEqual({ ...external, files: null });
  });

  test("a files or failed receipt with no delivery before it shows no copy", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    const id = boardPost(fx, "never delivered");
    const target = "conformance:C9";
    await fx.routes.syncReceipt(fx.caller, {
      kind: "thread",
      message: id,
      target,
      targetKind: "channel",
      cause: "config",
    });
    await fx.routes.syncReceipt(fx.caller, {
      kind: "failed",
      message: id,
      target,
      error: "channel archived",
    });
    await fx.routes.syncReceipt(fx.caller, {
      kind: "files",
      message: id,
      target,
      files: ["F1"],
    });
    const copies = await fx.routes.syncCopies(fx.caller, { message: [id] });
    expect(copies.copies[id]).toEqual({});
    expect(
      (await fx.routes.syncThread(fx.caller, { thread: id })).external,
    ).toEqual({});
  });

  test("an import's subthread must be inside its thread", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    await refuses(
      importRoot(fx, {
        origin: { ...origin, subthread: "conformance:run:2:review:1" },
      }),
      400,
      "invalid_request",
    );
    // Sharing a prefix is not being inside.
    await refuses(
      importRoot(fx, {
        origin: { ...origin, subthread: `${origin.thread}0:review:1` },
      }),
      400,
      "invalid_request",
    );
    expect(
      await fx.routes.syncFind(fx.caller, { thread: origin.thread }),
    ).toEqual({ thread: null, message: null });
    await expect(
      importRoot(fx, {
        origin: { ...origin, subthread: `${origin.thread}:review:1` },
      }),
    ).resolves.toBeDefined();
  });
});

describe("sync inbox leases", () => {
  const OWNER = "prj_run";
  const KEY = "conformance";
  const T0 = Date.UTC(2030, 0, 1);
  const MINUTE = 60_000;

  test("an event whose every try times out is given up on after five, and the next in its lane goes", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    await fx.routes.inboxPush(fx.caller, {
      key: KEY,
      events: [inboxEvent("poison", 1), inboxEvent("poison", 2)],
    });
    const pull = (at: number) =>
      fx.sync.nextInbox(OWNER, KEY, {
        visible: () => true,
        limit: 10,
        now: at,
      });

    const leases: string[] = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      // Each pull comes after the last lease ran out, and gets the same head.
      const items = pull(T0 + attempt * 6 * MINUTE);
      expect(items.map((item) => item.attempt)).toEqual([attempt]);
      expect((items[0]!.event as { message?: string }).message).toBe("1");
      leases.push(items[0]!.lease);
      // While the lease holds, the lane hands out nothing.
      expect(pull(T0 + attempt * 6 * MINUTE + MINUTE)).toEqual([]);
    }
    expect(new Set(leases).size).toBe(5);

    // The fifth lease ran out too: the event is dropped, not handed out again.
    expect(pull(T0 + 5 * 6 * MINUTE)).toEqual([]);
    const next = pull(T0 + 5 * 6 * MINUTE);
    expect(next.map((item) => item.attempt)).toEqual([0]);
    expect((next[0]!.event as { message?: string }).message).toBe("2");
    // Given up on is done with: its late ack finds nothing waiting.
    expect(
      fx.sync.ackInbox(OWNER, KEY, `${OWNER}\u001f${KEY}\u001fpoison-1`, {
        lease: leases[4]!,
      }),
    ).toBe("gone");
    // And a redelivery of it stays deduplicated.
    await fx.routes.inboxPush(fx.caller, {
      key: KEY,
      events: [inboxEvent("poison", 1)],
    });
    expect(pull(T0 + 5 * 6 * MINUTE + 1)).toEqual([]);
  });

  test("an event that fails five tries is given up on at its fifth error ack", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    await fx.routes.inboxPush(fx.caller, {
      key: KEY,
      events: [inboxEvent("failing", 1), inboxEvent("failing", 2)],
    });
    const pull = async () =>
      (await fx.routes.inboxNext(fx.caller, { key: KEY, limit: 10 })).items;
    const messageOf = (item: LeasedSourceEvent): string | null =>
      "message" in item.event ? String(item.event.message) : null;

    for (let attempt = 0; attempt < 5; attempt++) {
      const items = await pull();
      expect(items.map((item) => item.attempt)).toEqual([attempt]);
      expect(messageOf(items[0]!)).toBe("1");
      await expect(
        fx.routes.inboxAck(fx.caller, {
          key: KEY,
          id: items[0]!.id,
          lease: items[0]!.lease,
          error: "platform said no",
        }),
      ).resolves.toEqual({ ok: true });
    }
    const next = await pull();
    expect(next.map(messageOf)).toEqual(["2"]);
    expect(next[0]!.attempt).toBe(0);
  });

  test("a lease that ran out is stale once the event is pulled again, and good until then", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    await fx.routes.inboxPush(fx.caller, {
      key: KEY,
      events: [inboxEvent("late", 1), inboxEvent("slow", 1)],
    });
    const pull = (at: number) =>
      fx.sync.nextInbox(OWNER, KEY, {
        visible: () => true,
        limit: 10,
        now: at,
      });
    const [late, slow] = pull(T0);
    expect(late).toBeDefined();
    expect(slow).toBeDefined();

    // Nobody pulled it again: the slow worker's ack still lands, once.
    expect(fx.sync.ackInbox(OWNER, KEY, slow!.id, { lease: slow!.lease })).toBe(
      "acked",
    );
    expect(fx.sync.ackInbox(OWNER, KEY, slow!.id, { lease: slow!.lease })).toBe(
      "gone",
    );

    // Pulled again after its lease ran out: the first lease is no one's.
    const again = pull(T0 + 6 * MINUTE);
    expect(again.map((item) => item.id)).toEqual([late!.id]);
    expect(again[0]!.attempt).toBe(1);
    expect(again[0]!.lease).not.toBe(late!.lease);
    expect(fx.sync.ackInbox(OWNER, KEY, late!.id, { lease: late!.lease })).toBe(
      "stale",
    );
    expect(
      fx.sync.ackInbox(OWNER, KEY, late!.id, {
        lease: late!.lease,
        error: "too late to fail it either",
      }),
    ).toBe("stale");
    // Another key's ack, or another principal's, finds nothing of it.
    expect(
      fx.sync.ackInbox(OWNER, "other", late!.id, { lease: again[0]!.lease }),
    ).toBe("gone");
    expect(
      fx.sync.ackInbox("prj_other", KEY, late!.id, { lease: again[0]!.lease }),
    ).toBe("gone");
    expect(
      fx.sync.ackInbox(OWNER, KEY, late!.id, { lease: again[0]!.lease }),
    ).toBe("acked");
    expect(pull(T0 + 12 * MINUTE)).toEqual([]);
  });

  test("an acked event's id stays deduplicated, and one batch's repeated id lands once", async () => {
    const fx = makeFixture({ inboxUnackedMax: 2 });
    await registerSync(fx);
    const push = (events: ReturnType<typeof inboxEvent>[]) =>
      fx.routes.inboxPush(fx.caller, { key: KEY, events });
    const pull = async () =>
      (await fx.routes.inboxNext(fx.caller, { key: KEY, limit: 10 })).items;

    // The same id twice in one push is one event, and one slot of the cap.
    await expect(
      push([inboxEvent("dup", 1), inboxEvent("dup", 1), inboxEvent("dup", 2)]),
    ).resolves.toEqual({ ok: true });
    expect(
      (await fx.routes.inbox(fx.caller, { key: KEY })).events,
    ).toHaveLength(2);
    const first = await pull();
    expect(first).toHaveLength(1);
    await fx.routes.inboxAck(fx.caller, {
      key: KEY,
      id: first[0]!.id,
      lease: first[0]!.lease,
    });
    // Its redelivery after the ack lands nothing and is never handed out again.
    await expect(push([inboxEvent("dup", 1)])).resolves.toEqual({ ok: true });
    const second = await pull();
    expect(second.map((item) => item.id)).not.toContain(first[0]!.id);
    expect(second).toHaveLength(1);
    await fx.routes.inboxAck(fx.caller, {
      key: KEY,
      id: second[0]!.id,
      lease: second[0]!.lease,
    });
    expect(await pull()).toEqual([]);
  });

  test("an inbox pull's limit is a whole number of at least one", async () => {
    const fx = makeFixture();
    await registerSync(fx);
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      await refuses(
        fx.routes.inboxNext(fx.caller, { key: KEY, limit }),
        400,
        "invalid_request",
      );
      await refuses(
        fx.routes.inbox(fx.caller, { key: KEY, limit }),
        400,
        "invalid_request",
      );
    }
  });
});
