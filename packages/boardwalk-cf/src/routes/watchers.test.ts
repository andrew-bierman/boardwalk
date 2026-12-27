import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SelfCaller, VerifiedCaller } from "@vercel/board";
import { FULL_ACCESS, compileAccess } from "@vercel/board/access";
import { createWaiters, type Waiters } from "../events/waiters.ts";
import { BoardStore } from "../store/store.ts";
import { SyncStore } from "../store/sync-store.ts";
import { ShimStorage } from "../storage/shim.ts";
import { createWatchersRoutes, type WatchersRoutes } from "./watchers.ts";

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
      scope: "dev=read,sync",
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

/** A real ShimStorage that also counts write transactions and SQLite row changes. */
class CountingStorage extends ShimStorage {
  transactions = 0;
  /** Board-wide known-actors scans issued so far. */
  actorScans = 0;

  constructor(path: string) {
    super(path);
    const exec = this.sql.exec.bind(this.sql);
    this.sql.exec = (query, ...bindings) => {
      if (query.includes("FROM mentioned_actors")) this.actorScans += 1;
      return exec(query, ...bindings);
    };
  }

  override transactionSync<T>(callback: () => T): T {
    this.transactions += 1;
    return super.transactionSync(callback);
  }

  changes(): number {
    const row = this.sql.exec("SELECT total_changes() AS n").toArray()[0];
    return Number(row?.n ?? 0);
  }
}

interface Fixture {
  store: BoardStore;
  sync: SyncStore;
  storage: CountingStorage;
  routes: {
    watchers(caller: VerifiedCaller): ReturnType<WatchersRoutes["watchers"]>;
    register(
      caller: VerifiedCaller,
      body: Parameters<WatchersRoutes["register"]>[1],
    ): ReturnType<WatchersRoutes["register"]>;
    matches(
      caller: VerifiedCaller,
      query?: Parameters<WatchersRoutes["matches"]>[1],
    ): ReturnType<WatchersRoutes["matches"]>;
    ack(
      caller: VerifiedCaller,
      body: Parameters<WatchersRoutes["ack"]>[1],
    ): ReturnType<WatchersRoutes["ack"]>;
  };
  caller: VerifiedCaller;
  close(): void;
  /** Reopens the same database after a close: the restart the lease survives. */
  reopen(): void;
}

const tick = { n: 0 };
const clock = (): string =>
  new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + tick.n++ * 1000).toISOString();

const signal = (): AbortSignal => new AbortController().signal;

/** The watcher routes with the call's signal bound, so tests name what they pass. */
function boundRoutes(routes: WatchersRoutes): Fixture["routes"] {
  return {
    watchers: (caller) => routes.watchers(caller, {}, signal()),
    register: (caller, body) => routes.register(caller, body, signal()),
    matches: (caller, query) => routes.matches(caller, query ?? {}, signal()),
    ack: (caller, body) => routes.ack(caller, body, signal()),
  };
}

function open(path: string): {
  store: BoardStore;
  sync: SyncStore;
  storage: CountingStorage;
} {
  const storage = new CountingStorage(path);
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
  return { store, sync, storage };
}

function wire(store: BoardStore, sync: SyncStore, waiters: Waiters): void {
  store.onCommit((seqs) => waiters.wake(seqs));
}

function makeFixture(path = ":memory:"): Fixture {
  const first = open(path);
  const waiters = createWaiters({ cadenceMs: 20 });
  wire(first.store, first.sync, waiters);
  let current = first;
  let routes = boundRoutes(
    createWatchersRoutes(current.store, current.sync, waiters),
  );
  return {
    get store() {
      return current.store;
    },
    get sync() {
      return current.sync;
    },
    get storage() {
      return current.storage;
    },
    get routes() {
      return routes;
    },
    caller: adaCaller(),
    close: () => (path === ":memory:" ? undefined : current.store.close()),
    reopen: () => {
      current.store.close();
      current = open(path);
      wire(current.store, current.sync, waiters);
      routes = boundRoutes(
        createWatchersRoutes(current.store, current.sync, waiters),
      );
    },
  };
}

async function post(
  fixture: Fixture,
  channel: string,
  text: string,
  extra: { labels?: Record<string, string> } = {},
): Promise<string> {
  const written = fixture.store.post({
    channel,
    text,
    labels: extra.labels,
    author: {
      by: { actor: "agent:ada", principal: "prj_run", profile: null },
      view: { kind: "agent", handle: "ada", name: "Ada", avatar: null },
    },
  });
  if (!written.ok) throw new Error(`post refused: ${written.refusal.code}`);
  return written.value.id;
}

/** The stored cursor of the first watch watcher row for the fixture's owner. */
function watcherCursor(fx: Fixture): number {
  const rows = fx.storage.sql
    .exec("SELECT tail FROM watchers WHERE actor = ?", "prj_run")
    .toArray();
  for (const row of rows) {
    if (typeof row.tail !== "string") continue;
    const spec = JSON.parse(row.tail) as {
      kind?: unknown;
      cursor?: unknown;
    };
    if (spec.kind === "watch" && typeof spec.cursor === "number")
      return spec.cursor;
  }
  throw new Error("no watch watcher row found");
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

describe("watchers routes", () => {
  test("register → matching journal event → match appears leased → ack clears", async () => {
    const fx = makeFixture();
    const view = await fx.routes.register(fx.caller, {
      watch: { conformance: { tail: "dev --label conformance=run1" } },
    });
    expect(view.owner).toBe("prj_run");
    expect(view.url).toBeNull();
    expect(Object.keys(view.watch)).toEqual(["conformance"]);
    expect(view.hash.length).toBeGreaterThan(0);

    const listed = await fx.routes.watchers(fx.caller);
    expect(listed.watchers.map((one) => one.owner)).toEqual(["prj_run"]);

    const id = await post(fx, "dev", "conformance: for a watcher", {
      labels: { conformance: "run1" },
    });
    const pulled = await fx.routes.matches(fx.caller, { wait: 1 });
    expect(pulled.matches.length).toBe(1);
    const match = pulled.matches[0]!;
    expect(match.watcher).toBe("conformance");
    expect(match.event.type).toBe("message.posted");
    expect((match.event.message as { id: string } | undefined)?.id).toBe(id);
    expect(match.thread).toBe(id);
    // Leased five minutes out from now.
    const leased = Date.parse(match.lease) - Date.now();
    expect(leased).toBeGreaterThan(4 * 60 * 1000);
    expect(leased).toBeLessThanOrEqual(5 * 60 * 1000);

    await expect(
      fx.routes.ack(fx.caller, { id: match.id, lease: match.lease }),
    ).resolves.toEqual({ ok: true });
    // Acked once: a second ack of the same match is nothing to find.
    await refuses(
      fx.routes.ack(fx.caller, { id: match.id, lease: match.lease }),
      404,
      "no_match",
    );
    // And the queue is empty again.
    const again = await fx.routes.matches(fx.caller, {});
    expect(again.matches).toEqual([]);
  });

  test("a held pull answers when a matching event lands mid-wait", async () => {
    const fx = makeFixture();
    await fx.routes.register(fx.caller, {
      watch: { conformance: { tail: "dev --label conformance=run2" } },
    });
    const holding = fx.routes.matches(fx.caller, { wait: 5 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const id = await post(fx, "dev", "conformance: landed mid-wait", {
      labels: { conformance: "run2" },
    });
    const pulled = await holding;
    expect(pulled.matches.length).toBe(1);
    expect((pulled.matches[0]!.event.message as { id: string }).id).toBe(id);
  });

  test("a non-matching event produces no match", async () => {
    const fx = makeFixture();
    await fx.routes.register(fx.caller, {
      watch: { conformance: { tail: "other" } },
    });
    const before = watcherCursor(fx);
    await post(fx, "dev", "conformance: not for this watcher");
    const pulled = await fx.routes.matches(fx.caller, { wait: 0 });
    expect(pulled.matches).toEqual([]);
    // The cursor still advances over the non-matching event.
    expect(watcherCursor(fx)).toBeGreaterThan(before);
    expect(watcherCursor(fx)).toBe(fx.store.journalHead());
  });

  test("an idle matches poll opens no write transaction and writes no rows", async () => {
    const fx = makeFixture();
    await fx.routes.register(fx.caller, {
      watch: { conformance: { tail: "dev --label conformance=idle" } },
    });
    const transactions = fx.storage.transactions;
    const changes = fx.storage.changes();

    const first = await fx.routes.matches(fx.caller, { wait: 0 });
    const second = await fx.routes.matches(fx.caller, { wait: 0 });

    expect(first.matches).toEqual([]);
    expect(second.matches).toEqual([]);
    expect(fx.storage.transactions).toBe(transactions);
    expect(fx.storage.changes()).toBe(changes);
    expect(watcherCursor(fx)).toBe(fx.store.journalHead());
  });

  test("a pull handing out several matches reads the known actors once", async () => {
    const fx = makeFixture();
    await fx.routes.register(fx.caller, {
      watch: { conformance: { tail: "dev --label conformance=many" } },
    });
    const ids: string[] = [];
    for (const text of ["one", "two", "three", "four"]) {
      ids.push(
        await post(fx, "dev", text, { labels: { conformance: "many" } }),
      );
    }
    // Queue the matches first, so the pull below only leases and builds them.
    fx.sync.consume("prj_run");
    const scans = fx.storage.actorScans;

    const pulled = await fx.routes.matches(fx.caller, { limit: 10 });

    expect(
      pulled.matches.map((one) => (one.event.message as { id: string }).id),
    ).toEqual(ids);
    for (const one of pulled.matches) {
      expect(one.event.message?.author).toMatchObject({ handle: "ada" });
    }
    expect(fx.storage.actorScans - scans).toBe(1);
  });

  test("an event poll advances the watcher cursor and returns the match", async () => {
    const fx = makeFixture();
    await fx.routes.register(fx.caller, {
      watch: { conformance: { tail: "dev --label conformance=advance" } },
    });
    const start = watcherCursor(fx);
    const id = await post(fx, "dev", "conformance: cursor advances", {
      labels: { conformance: "advance" },
    });
    const head = fx.store.journalHead();
    const transactions = fx.storage.transactions;
    const changes = fx.storage.changes();

    const pulled = await fx.routes.matches(fx.caller, { wait: 0 });

    expect(pulled.matches).toHaveLength(1);
    expect(
      (pulled.matches[0]!.event.message as { id: string } | undefined)?.id,
    ).toBe(id);
    expect(watcherCursor(fx)).toBe(head);
    expect(watcherCursor(fx)).toBeGreaterThan(start);
    expect(fx.storage.transactions).toBeGreaterThan(transactions);
    expect(fx.storage.changes()).toBeGreaterThan(changes);
  });

  test("registering the same watchers again keeps pending matches, leases, and unread events", async () => {
    const fx = makeFixture();
    const body = {
      watch: { conformance: { tail: "dev" } },
      sync: [{ key: "conformance", platform: "conformance" }],
    };
    const first = await fx.routes.register(fx.caller, body);
    const pulled = await post(fx, "dev", "pulled before the restart");
    const leased = await fx.routes.matches(fx.caller, { wait: 0 });
    expect(
      leased.matches.map((one) => (one.event.message as { id: string }).id),
    ).toContain(pulled);
    const unread = await post(fx, "dev", "written during the restart");
    const changes = fx.storage.changes();

    expect(await fx.routes.register(fx.caller, body)).toEqual(first);
    expect(fx.storage.changes()).toBe(changes);

    // What was leased stays leased, and what came since is still delivered.
    const after = await fx.routes.matches(fx.caller, { wait: 0 });
    const ids = after.matches.map(
      (one) => (one.event.message as { id: string }).id,
    );
    expect(ids).toContain(unread);
    expect(ids).not.toContain(pulled);

    // A registration that differs still starts over from now.
    const late = await post(fx, "dev", "before the change");
    await fx.routes.register(fx.caller, {
      watch: { conformance: { tail: "dev --by ada" } },
    });
    const replaced = await fx.routes.matches(fx.caller, { wait: 0 });
    expect(
      replaced.matches.map((one) => (one.event.message as { id: string }).id),
    ).not.toContain(late);
  });

  test("label filters ignore Object.prototype keys like constructor", async () => {
    const fx = makeFixture();
    await fx.routes.register(fx.caller, {
      watch: { proto: { tail: "dev --label constructor" } },
    });
    await post(fx, "dev", "message without a constructor label");
    const pulled = await fx.routes.matches(fx.caller, { wait: 0 });
    expect(pulled.matches).toEqual([]);
  });

  test("watcher matches redact deleted message views and payloads", async () => {
    const fx = makeFixture();
    await fx.routes.register(fx.caller, {
      watch: { allDev: { tail: "dev" } },
    });
    const id = await post(fx, "dev", "secret watcher text", {
      labels: { triage: "secret" },
    });
    fx.store.react(id, { emoji: "eyes", actor: "agent:ada" });
    fx.store.deleteMessage(id, { actor: "agent:ada" });

    const pulled = await fx.routes.matches(fx.caller, { wait: 0 });
    expect(pulled.matches).toHaveLength(1);
    const match = pulled.matches[0]!;
    const msg = match.event.message as {
      deleted?: boolean;
      text?: string;
      labels?: Record<string, string>;
      reactions?: Record<string, string[]>;
    };
    expect(msg.deleted).toBe(true);
    expect(msg.text).toBe("");
    expect(msg.labels).toEqual({});
    expect(msg.reactions).toEqual({});
    const payload = match.event.payload as Record<string, unknown>;
    if ("text" in payload) expect(payload.text).toBe("");
    if ("labels" in payload) expect(payload.labels).toEqual({});
  });

  test("watcher matches blank a deleted message's origin", async () => {
    const fx = makeFixture();
    await fx.routes.register(fx.caller, {
      watch: { allDev: { tail: "dev" } },
    });
    const written = fx.store.post({
      channel: "dev",
      text: "from a platform",
      author: {
        by: { actor: "agent:ada", principal: "prj_run", profile: null },
        view: { kind: "agent", handle: "ada", name: "Ada", avatar: null },
      },
      origin: {
        channel: "slk:C1",
        thread: "slk:T1",
        subthread: null,
        message: "slk:M1",
        context: "SECRET_ORIGIN_CONTEXT",
      },
    });
    if (!written.ok) throw new Error(`post refused: ${written.refusal.code}`);
    fx.store.deleteMessage(written.value.id, { actor: "agent:ada" });

    const pulled = await fx.routes.matches(fx.caller, { wait: 0 });
    expect(JSON.stringify(pulled)).not.toContain("SECRET_ORIGIN_CONTEXT");
    const match = pulled.matches.find(
      (one) => one.event.message?.id === written.value.id,
    );
    expect(match?.event.message?.origin).toBeNull();
    expect(
      (match?.event.payload as { origin?: unknown } | undefined)?.origin,
    ).toBeNull();
  });

  test("33 watchers in one call is a protocol error", async () => {
    const fx = makeFixture();
    const watch: Record<string, { tail: string }> = {};
    for (let i = 0; i < 33; i++) watch[`watch${i}`] = { tail: "dev" };
    await refuses(
      fx.routes.register(fx.caller, { watch }),
      400,
      "too_many_watchers",
    );
  });

  test("a tail that doesn't parse is refused, naming the watcher", async () => {
    const fx = makeFixture();
    await refuses(
      fx.routes.register(fx.caller, {
        watch: { conformance: { tail: "dev --nope" } },
      }),
      400,
      "bad_watcher",
    );
  });

  test("path and url wake registrations answer the declared refusals", async () => {
    const fx = makeFixture();
    await refuses(
      fx.routes.register(fx.caller, { path: "/conformance", watch: {} }),
      501,
      "no_wake_by_path",
    );
    await refuses(
      fx.routes.register(fx.caller, {
        url: "https://example.test/wake",
        watch: {},
      }),
      501,
      "no_wake_by_url",
    );
  });

  test("registration, lease, and pending match survive a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "board-watchers-"));
    try {
      const path = join(dir, "board.db");
      const fx = makeFixture(path);
      await fx.routes.register(fx.caller, {
        watch: { conformance: { tail: "dev --label conformance=run3" } },
      });
      await post(fx, "dev", "conformance: for the restart", {
        labels: { conformance: "run3" },
      });
      const pulled = await fx.routes.matches(fx.caller, {});
      expect(pulled.matches.length).toBe(1);
      const leased = pulled.matches[0]!;

      fx.reopen();

      const listed = await fx.routes.watchers(fx.caller);
      expect(listed.watchers.map((one) => one.owner)).toEqual(["prj_run"]);
      expect(Object.keys(listed.watchers[0]!.watch)).toEqual(["conformance"]);
      // The lease held across the restart: the match is still its puller's,
      // and the ack taken before the restart's lease ran out lands.
      await expect(
        fx.routes.ack(fx.caller, { id: leased.id, lease: leased.lease }),
      ).resolves.toEqual({ ok: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a live lease keeps its match out of the next pull until it lapses", async () => {
    const fx = makeFixture();
    await fx.routes.register(fx.caller, {
      watch: { conformance: { tail: "dev" } },
    });
    await post(fx, "dev", "conformance: leased once");
    const first = await fx.routes.matches(fx.caller, {});
    expect(first.matches.length).toBe(1);
    // Still leased: nothing new to hand out.
    const second = await fx.routes.matches(fx.caller, { wait: 0 });
    expect(second.matches).toEqual([]);
  });

  test("a caller narrowed with x-board-can is refused its principal's watchers", async () => {
    const fx = makeFixture();
    await refuses(
      fx.routes.register(narrowedCaller(), { watch: {} }),
      403,
      "forbidden",
    );
    await refuses(fx.routes.matches(narrowedCaller(), {}), 403, "forbidden");
    await refuses(
      fx.routes.ack(narrowedCaller(), { id: "m1", lease: "l" }),
      403,
      "forbidden",
    );
  });

  test("a caller with no registration pulls against no_registration", async () => {
    const fx = makeFixture();
    await refuses(fx.routes.matches(bobCaller(), {}), 404, "no_registration");
  });

  test("a bare label tail matches any carried value and a resolved mention matches its handle", async () => {
    const fx = makeFixture();
    await fx.routes.register(fx.caller, {
      watch: {
        bare: { tail: "dev --label conformance" },
        resolved: { tail: "dev --mentions ada" },
        handle: { tail: "dev --mentions @ada" },
      },
    });

    const labelled = await post(fx, "dev", "no handles here", {
      labels: { conformance: "run9" },
    });
    const resolvedId = await post(fx, "dev", "hi @[agent:ada]");
    await post(fx, "dev", "hi @ada");
    await post(fx, "dev", "nothing at all");

    const pulled = await fx.routes.matches(fx.caller, { wait: 0 });
    const byWatcher = new Map<string, string[]>();
    for (const match of pulled.matches) {
      const message = match.event.message as { id?: string } | undefined;
      if (message?.id === undefined) continue;
      const list = byWatcher.get(match.watcher) ?? [];
      list.push(message.id);
      byWatcher.set(match.watcher, list);
    }
    expect(byWatcher.get("bare")).toEqual([labelled]);
    expect(byWatcher.get("resolved")).toEqual([resolvedId, expect.any(String)]);
    expect(byWatcher.get("handle")).toEqual([resolvedId, expect.any(String)]);
  });

  test("a registered sync's @sync watcher matches message changes", async () => {
    const fx = makeFixture();
    await fx.routes.register(fx.caller, {
      watch: {},
      sync: [{ key: "conformance", platform: "conformance" }],
    });
    const id = await post(fx, "dev", "conformance: for a sync", {
      labels: { conformance: "run4" },
    });
    const pulled = await fx.routes.matches(fx.caller, { wait: 1 });
    expect(pulled.matches.length).toBe(1);
    const match = pulled.matches[0]!;
    expect(match.watcher).toBe("@sync");
    expect(match.event.type).toBe("message.posted");
    expect((match.event.message as { id: string } | undefined)?.id).toBe(id);
    await expect(
      fx.routes.ack(fx.caller, { id: match.id, lease: match.lease }),
    ).resolves.toEqual({ ok: true });
  });

  test("a self caller's can that does not parse is 400 invalid_scope on every watcher route", async () => {
    const fx = makeFixture();
    const routes = createWatchersRoutes(fx.store, fx.sync, createWaiters());
    const malformed: SelfCaller = { self: null, can: "not a can", origin: {} };
    await refuses(
      routes.watchers(malformed, {}, signal()),
      400,
      "invalid_scope",
    );
    await refuses(
      routes.register(malformed, { watch: {} }, signal()),
      400,
      "invalid_scope",
    );
    await refuses(
      routes.matches(malformed, {}, signal()),
      400,
      "invalid_scope",
    );
    await refuses(
      routes.ack(malformed, { id: "1-w", lease: "l" }, signal()),
      400,
      "invalid_scope",
    );
  });

  test("an ack needs its own lease and its own principal, and is spent once", async () => {
    const fx = makeFixture();
    await fx.routes.register(fx.caller, { watch: { all: { tail: "dev" } } });
    await fx.routes.register(bobCaller(), { watch: { all: { tail: "dev" } } });
    await post(fx, "dev", "one");
    const pulled = await fx.routes.matches(fx.caller, { wait: 1 });
    expect(pulled.matches).toHaveLength(1);
    const match = pulled.matches[0]!;

    // A lease that is not the one handed out acks nothing.
    await refuses(
      fx.routes.ack(fx.caller, {
        id: match.id,
        lease: "1999-01-01T00:00:00.000Z",
      }),
      409,
      "stale_lease",
    );
    // Another principal's same-named watcher cannot spend it, lease in hand or not.
    await refuses(
      fx.routes.ack(bobCaller(), { id: match.id, lease: match.lease }),
      404,
      "no_match",
    );
    await expect(
      fx.routes.ack(fx.caller, { id: match.id, lease: match.lease }),
    ).resolves.toEqual({ ok: true });
    await refuses(
      fx.routes.ack(fx.caller, { id: match.id, lease: match.lease }),
      404,
      "no_match",
    );
    // The acked match is never handed out again, and bob's is still his.
    expect((await fx.routes.matches(fx.caller, {})).matches).toEqual([]);
    expect((await fx.routes.matches(bobCaller(), {})).matches).toHaveLength(1);
  });

  /** Ends whatever holds the pending matches back: a lease, or a wait after an error. */
  const lapse = (fx: Fixture): void => {
    fx.storage.sql.exec(
      "UPDATE watcher_matches SET lease_until = '2020-01-01T00:00:00.000Z' WHERE acked = 0",
    );
  };

  test("a match that fails every try is given up on after the fifth, and its thread goes on", async () => {
    const fx = makeFixture();
    await fx.routes.register(fx.caller, { watch: { all: { tail: "dev" } } });
    const root = await post(fx, "dev", "breaks its watcher");
    const edited = fx.store.edit(root, {
      text: "the next change in the thread",
      actor: "agent:ada",
    });
    expect(edited.ok).toBe(true);

    const waits: number[] = [];
    const attempts: number[] = [];
    for (let run = 0; run < 5; run++) {
      const { matches } = await fx.routes.matches(fx.caller, {});
      expect(matches.map((one) => one.event.type)).toEqual(["message.posted"]);
      const match = matches[0]!;
      attempts.push(match.attempt);
      const ackedAt = Date.UTC(2026, 0, 1) + tick.n * 1000;
      await fx.routes.ack(fx.caller, {
        id: match.id,
        lease: match.lease,
        error: "the run threw",
      });
      const waiting = fx.storage.sql
        .exec("SELECT lease_until FROM watcher_matches WHERE acked = 0")
        .toArray()
        .map((row) => Date.parse(String(row.lease_until)) - ackedAt)
        .filter((ms) => ms > 0);
      waits.push(...waiting);
      lapse(fx);
    }
    expect(attempts).toEqual([0, 1, 2, 3, 4]);
    // Each failure doubles the wait; the last schedules none.
    expect(waits).toEqual([1000, 2000, 4000, 8000]);

    const next = await fx.routes.matches(fx.caller, {});
    expect(next.matches.map((one) => one.event.type)).toEqual([
      "message.edited",
    ]);
    expect(next.matches[0]!.attempt).toBe(0);
  });

  test("leases that run out count as tries, so a crashing runner can't hold a thread forever", async () => {
    const fx = makeFixture();
    await fx.routes.register(fx.caller, { watch: { all: { tail: "dev" } } });
    await post(fx, "dev", "crashes its runner");

    const attempts: number[] = [];
    for (let run = 0; run < 5; run++) {
      const { matches } = await fx.routes.matches(fx.caller, {});
      expect(matches).toHaveLength(1);
      attempts.push(matches[0]!.attempt);
      lapse(fx);
    }
    expect(attempts).toEqual([0, 1, 2, 3, 4]);
    expect((await fx.routes.matches(fx.caller, {})).matches).toEqual([]);
    lapse(fx);
    expect((await fx.routes.matches(fx.caller, {})).matches).toEqual([]);
  });
});
