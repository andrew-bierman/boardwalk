import { describe, expect, test } from "bun:test";
import type { Caller, SelfCaller, VerifiedCaller } from "@vercel/board";
import { FULL_ACCESS, compileAccess } from "@vercel/board/access";
import { createEventsRoutes, type EventsMethod } from "./events.ts";
import { createWaiters, type Waiters } from "../events/waiters.ts";
import type { AuthorBlob } from "../model/types.ts";
import { ShimStorage } from "../storage/shim.ts";
import { commit, fenceless } from "../store/commit.ts";
import { BoardStore } from "../store/store.ts";

const AUTHOR: AuthorBlob = {
  by: { actor: "ada", principal: "prj_1", profile: null },
  view: { kind: "person", handle: "ada", name: "Ada", avatar: null },
};

const CALLER: Caller = { self: null, origin: {} };

/** The cadence the tests run at: the default 500 ms is for production. */
const CADENCE_MS = 20;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

interface Fixture {
  store: BoardStore;
  waiters: Waiters;
  events: EventsMethod;
  head(): string;
  /** Points the commit wake at another registry — a restart's hand-off. */
  rewire(registry: Waiters): void;
}

/** The slotless sleep a read past the cap takes, kept short for the tests. */
const SATURATED_HOLD_MS = 60;

function makeFixture(
  overrides: { maxWaiters?: number; pageSize?: number } = {},
): Fixture {
  const store = new BoardStore(new ShimStorage(":memory:"));
  const waiters = createWaiters({
    cadenceMs: CADENCE_MS,
    saturatedHoldMs: SATURATED_HOLD_MS,
    ...(overrides.maxWaiters !== undefined
      ? { maxWaiters: overrides.maxWaiters }
      : {}),
  });
  let wakeTarget: Waiters = waiters;
  store.onCommit((seqs) => wakeTarget.wake(seqs));
  const { events } = createEventsRoutes(
    store,
    waiters,
    overrides.pageSize !== undefined ? { pageSize: overrides.pageSize } : {},
  );
  return {
    store,
    waiters,
    events,
    head: () => String(store.journalHead()),
    rewire: (registry) => {
      wakeTarget = registry;
    },
  };
}

/** A real ShimStorage that also counts the board-wide known-actors scans. */
class ActorScanStorage extends ShimStorage {
  actorScans = 0;

  constructor() {
    super(":memory:");
    const exec = this.sql.exec.bind(this.sql);
    this.sql.exec = (query, ...bindings) => {
      if (query.includes("FROM mentioned_actors")) this.actorScans += 1;
      return exec(query, ...bindings);
    };
  }
}

function post(store: BoardStore, text: string, channel = "dev"): string {
  const written = store.post({ channel, text, author: AUTHOR });
  if (!written.ok) throw new Error("fixture post failed");
  return written.value.id;
}

function postedOf(
  page: { events: { type: string; message?: { id: string } }[] },
  id: string,
): boolean {
  return page.events.some(
    (event) => event.type === "message.posted" && event.message?.id === id,
  );
}

describe("the events long-poll", () => {
  test("a write then a poll from the start answers at once, in seq order", async () => {
    const fx = makeFixture();
    try {
      fx.store.createChannel("dev"); // seq 1: channel.created, no message
      const root = post(fx.store, "one"); // seq 2
      const made = fx.store.reply({
        channel: "dev",
        text: "two",
        thread: root,
        after: null,
        replyTo: null,
        author: AUTHOR,
      });
      if (!made.ok) throw new Error("fixture reply failed");

      const page = await fx.events(
        CALLER,
        { after: "0" },
        new AbortController().signal,
      );
      expect(page.events.map((event) => event.cursor)).toEqual(["1", "2", "3"]);
      expect(page.events[0]!.type).toBe("channel.created");

      const posted = page.events[1]!;
      expect(posted.type).toBe("message.posted");
      expect(posted.createdAt).toEqual(expect.any(String));
      expect(posted.message?.id).toBe(root);
      if (posted.type !== "message.posted")
        throw new Error("not a posted event");
      // The payload reads as clients see it: ids are refs.
      expect(posted.payload).toMatchObject({
        channel: "dev",
        text: "one",
        thread: root,
        re: null,
        replyTo: null,
      });

      const reply = page.events[2]!;
      expect(reply.message?.id).toBe(made.value.id);
      expect(page.cursor).toBe("3");
    } finally {
      fx.store.close();
    }
  });

  test("reading on from the page's cursor never repeats what it read", async () => {
    const fx = makeFixture();
    try {
      post(fx.store, "one");
      post(fx.store, "two");
      const first = await fx.events(
        CALLER,
        { after: "0" },
        new AbortController().signal,
      );
      expect(first.events).toHaveLength(2);
      const second = await fx.events(
        CALLER,
        { after: first.cursor },
        new AbortController().signal,
      );
      expect(second.events).toEqual([]);
    } finally {
      fx.store.close();
    }
  });

  test("a long-poll with no writes answers empty after its wait", async () => {
    const fx = makeFixture();
    try {
      const started = Date.now();
      const page = await fx.events(
        CALLER,
        { after: fx.head(), wait: 0.3 },
        new AbortController().signal,
      );
      expect(page.events).toEqual([]);
      expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    } finally {
      fx.store.close();
    }
  });

  test("a write released a held poller early, with the event it waited for", async () => {
    const fx = makeFixture();
    try {
      post(fx.store, "one");
      const started = Date.now();
      const held = fx.events(
        CALLER,
        { after: fx.head(), wait: 5 },
        new AbortController().signal,
      );
      await sleep(50);
      const later = post(fx.store, "while it waits"); // the commit wakes the hold
      const page = await held;
      expect(postedOf(page, later)).toBe(true);
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      fx.store.close();
    }
  });

  test("a registry lost mid-wait delays delivery, never loses it: the poller replays from its cursor", async () => {
    const fx = makeFixture();
    try {
      post(fx.store, "one");
      const held = fx.events(
        CALLER,
        { after: fx.head(), wait: 5 },
        new AbortController().signal,
      );
      await sleep(40);
      // The restart: the old registry (and the hold registered on it) is
      // gone; a fresh one takes over the commit wake.
      fx.rewire(createWaiters({ cadenceMs: CADENCE_MS }));
      const later = post(fx.store, "after the restart"); // wakes only the new registry
      const page = await held;
      expect(postedOf(page, later)).toBe(true);
    } finally {
      fx.store.close();
    }
  });

  test("an empty first-page cursor reads as the feed's start", async () => {
    const fx = makeFixture();
    try {
      // The store's messages read answers "" when nothing was read yet;
      // a client turning that straight into an `after` reads from 0.
      const id = post(fx.store, "one");
      const page = await fx.events(
        CALLER,
        { after: "" },
        new AbortController().signal,
      );
      expect(page.events).toHaveLength(1);
      expect(page.events[0]!.message?.id).toBe(id);
    } finally {
      fx.store.close();
    }
  });

  test("omitted after reads from now; a cursor past the head clamps to it", async () => {
    const fx = makeFixture();
    try {
      const id = post(fx.store, "one");
      const fromNow = await fx.events(CALLER, {}, new AbortController().signal);
      expect(fromNow.events).toEqual([]);
      expect(fromNow.cursor).toBe(fx.head());

      const future = await fx.events(
        CALLER,
        { after: "999999" },
        new AbortController().signal,
      );
      expect(future.events).toEqual([]);
      // The clamped head, so reading on can never skip the unwritten middle.
      expect(future.cursor).toBe(fx.head());
      expect(id).toBe("1");
    } finally {
      fx.store.close();
    }
  });

  test("a garbage cursor is a 400 invalid_cursor", async () => {
    const fx = makeFixture();
    try {
      await expect(
        fx.events(
          CALLER,
          { after: "not-a-cursor" },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ status: 400, code: "invalid_cursor" });
      await expect(
        fx.events(CALLER, { after: "01" }, new AbortController().signal),
      ).rejects.toMatchObject({ status: 400, code: "invalid_cursor" });
    } finally {
      fx.store.close();
    }
  });

  test("last returns newest matching readable events in chronological order with cursor at head, carrying current state and redacting tombstones", async () => {
    const fx = makeFixture({ pageSize: 2 });
    try {
      const signal = new AbortController().signal;
      const empty = await fx.events(CALLER, { last: 5 }, signal);
      expect(empty).toEqual({ events: [], cursor: "0" });

      const first = post(fx.store, "alpha first", "dev");
      const secret = post(fx.store, "secret note", "secret");
      const second = post(fx.store, "beta original", "dev");
      const third = post(fx.store, "gamma deleted", "dev");

      // Edit second and delete third to verify current-state projection and tombstone redaction.
      fx.store.edit(second, { text: "beta edited", actor: "ada" });
      fx.store.deleteMessage(third, { actor: "ada" });

      const page = await fx.events(
        CALLER,
        { channel: "dev", last: 10 },
        signal,
      );
      expect(page.cursor).toBe(fx.head());
      // Chronological (oldest-first) order.
      const seqs = page.events.map((e) => Number(e.cursor));
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      // Unreadable or non-matching channel excluded.
      expect(page.events.some((e) => e.message?.id === secret)).toBe(false);

      // Edited message carries current text on both message and earlier posted payload.
      const secondPosted = page.events.find(
        (e) => e.type === "message.posted" && e.message?.id === second,
      );
      expect(secondPosted?.message?.text).toBe("beta edited");
      expect(secondPosted?.payload).toMatchObject({ text: "beta edited" });

      // Deleted message is redacted in message and payload.
      const thirdPosted = page.events.find(
        (e) => e.type === "message.posted" && e.message?.id === third,
      );
      expect(thirdPosted?.message?.deleted).toBe(true);
      expect(thirdPosted?.message?.text).toBe("");
      expect(thirdPosted?.payload).toMatchObject({ text: "" });

      // `last: 1` returns at most one event (the newest matching one).
      const one = await fx.events(CALLER, { channel: "dev", last: 1 }, signal);
      expect(one.events).toHaveLength(1);
      expect(one.events[0]?.type).toBe("message.deleted");
      expect(one.cursor).toBe(fx.head());

      // Continuing with `after: page.cursor` repeats nothing and sees new writes.
      const none = await fx.events(
        CALLER,
        { channel: "dev", after: page.cursor },
        signal,
      );
      expect(none.events).toEqual([]);
      const fourth = post(fx.store, "delta after", "dev");
      const onward = await fx.events(
        CALLER,
        { channel: "dev", after: page.cursor },
        signal,
      );
      expect(postedOf(onward, fourth)).toBe(true);
      expect(postedOf(onward, first)).toBe(false);

      // Narrowed caller never sees unreadable channels.
      const narrowed = {
        ...CALLER,
        can: "dev=read",
      };
      const scoped = await fx.events(narrowed, { last: 20 }, signal);
      expect(scoped.events.some((e) => e.message?.channel === "secret")).toBe(
        false,
      );

      // Rejects invalid combinations and bounds with 400 invalid_request.
      await expect(
        fx.events(CALLER, { last: 5, after: "0" }, signal),
      ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
      await expect(
        fx.events(CALLER, { last: 5, wait: 1 }, signal),
      ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
      await expect(
        fx.events(CALLER, { last: 0 }, signal),
      ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
      await expect(
        fx.events(CALLER, { last: 101 }, signal),
      ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    } finally {
      fx.store.close();
    }
  });

  test("an abort releases a held poller promptly and frees its slot", async () => {
    const fx = makeFixture();
    try {
      post(fx.store, "one");
      const controller = new AbortController();
      const started = Date.now();
      const held = fx.events(
        CALLER,
        { after: fx.head(), wait: 5 },
        controller.signal,
      );
      await sleep(40);
      controller.abort();
      const page = await held;
      expect(page.events).toEqual([]);
      expect(page.cursor).toBe(fx.head());
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(fx.waiters.size).toBe(0);
    } finally {
      fx.store.close();
    }
  });

  test("saturation paces the overflow to an empty page without a slot, and the first hold still resolves on write", async () => {
    const fx = makeFixture({ maxWaiters: 1 });
    try {
      post(fx.store, "one");
      const head = fx.head();
      const first = fx.events(
        CALLER,
        { after: head, wait: 5 },
        new AbortController().signal,
      );
      await sleep(40);
      // Past the cap the read holds no slot: it paces, then answers an empty
      // page at the cursor it was given, so a streaming client stays open.
      const started = Date.now();
      const overflow = await fx.events(
        CALLER,
        { after: head, wait: 5 },
        new AbortController().signal,
      );
      expect(overflow).toEqual({ events: [], cursor: head });
      expect(Date.now() - started).toBeGreaterThanOrEqual(
        SATURATED_HOLD_MS - 5,
      );
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(fx.waiters.size).toBe(1);

      // An abort ends the slotless sleep at once.
      const gone = new AbortController();
      const leaving = fx.events(CALLER, { after: head, wait: 5 }, gone.signal);
      gone.abort();
      expect(await leaving).toEqual({ events: [], cursor: head });

      const later = post(fx.store, "two"); // releases the held waiter
      const page = await first;
      expect(postedOf(page, later)).toBe(true);
      expect(fx.waiters.size).toBe(0);
    } finally {
      fx.store.close();
    }
  });

  test("filters run against the message as it stands when the row is read", async () => {
    const fx = makeFixture();
    try {
      fx.store.createChannel("other");
      post(fx.store, "tagged", "dev");
      const other = fx.store.post({
        channel: "other",
        text: "elsewhere",
        author: AUTHOR,
      });
      if (!other.ok) throw new Error("fixture post failed");
      fx.store.post({
        channel: "dev",
        text: "plain",
        labels: { triage: "" },
        author: AUTHOR,
      });

      const channel = await fx.events(
        CALLER,
        { after: "0", channel: "dev" },
        new AbortController().signal,
      );
      // channel.created names no message, so a channel filter drops it.
      expect(channel.events).toHaveLength(2);
      expect(
        channel.events.every((event) => event.message?.channel === "dev"),
      ).toBe(true);

      const labeled = await fx.events(
        CALLER,
        { after: "0", label: [["triage", null]] },
        new AbortController().signal,
      );
      expect(labeled.events).toHaveLength(1);
      expect(labeled.events[0]!.message?.labels).toMatchObject({ triage: "" });

      const protoKey = await fx.events(
        CALLER,
        { after: "0", label: [["constructor", null]] },
        new AbortController().signal,
      );
      expect(protoKey.events).toEqual([]);

      const text = await fx.events(
        CALLER,
        { after: "0", text: "TAGGED" },
        new AbortController().signal,
      );
      expect(text.events).toHaveLength(1);
      expect(text.events[0]!.message?.text).toBe("tagged");

      const by = await fx.events(
        CALLER,
        { after: "0", by: "nobody" },
        new AbortController().signal,
      );
      expect(by.events).toEqual([]);
    } finally {
      fx.store.close();
    }
  });

  test("historical task transitions keep event-time state and board.task=ready surfaces ready and claimed without token", async () => {
    const fx = makeFixture();
    try {
      const dep = fx.store.createTask({
        channel: "dev",
        text: "dep",
        author: AUTHOR,
        owner: "prj_1",
        claim: true,
        token: "tok-dep",
        leaseSeconds: 60,
      });
      if (!dep.ok) throw new Error("dep failed");
      const open = fx.store.createTask({
        channel: "dev",
        text: "open",
        author: AUTHOR,
        owner: "prj_1",
      });
      if (!open.ok) throw new Error("open failed");
      fx.store.completeTask(dep.value.message.id, {
        epoch: 1,
        token: "tok-dep",
      });

      const target = fx.store.createTask({
        channel: "dev",
        text: "target",
        author: AUTHOR,
        owner: "prj_1",
      });
      if (!target.ok) throw new Error("target failed");
      const id = target.value.message.id;
      const start = String(fx.store.journalHead());

      fx.store.setTaskNeeds(id, { needs: [open.value.message.id] });
      fx.store.setTaskNeeds(id, { needs: [dep.value.message.id] });
      fx.store.blockTask(id, { reason: "hold", kind: "manual" });
      fx.store.unblockTask(id);
      fx.store.claimTask(id, {
        token: "secret-claim-token",
        actor: "ada",
        leaseSeconds: 60,
      });

      const all = await fx.events(
        CALLER,
        { after: start },
        new AbortController().signal,
      );
      const transitions = all.events
        .filter((e) => e.message?.id === id)
        .map((e) => [e.type, e.message?.task?.state]);
      expect(transitions).toEqual([
        ["task.needs_changed", "waiting"],
        ["task.needs_changed", "waiting"],
        ["task.ready", "ready"],
        ["task.blocked", "blocked"],
        ["task.unblocked", "waiting"],
        ["task.ready", "ready"],
        ["task.claimed", "claimed"],
      ]);

      const readyFeed = await fx.events(
        CALLER,
        { after: start, label: [["board.task", ["ready"]]] },
        new AbortController().signal,
      );
      const readyTypes = readyFeed.events
        .filter((e) => e.message?.id === id)
        .map((e) => e.type);
      expect(readyTypes).toEqual(["task.ready", "task.ready", "task.claimed"]);
      const claimedEvent = readyFeed.events.find(
        (e) => e.type === "task.claimed" && e.message?.id === id,
      );
      expect(claimedEvent?.message?.task?.state).toBe("claimed");
      expect("token" in (claimedEvent?.payload ?? {})).toBe(false);
    } finally {
      fx.store.close();
    }
  });

  test("enforces caller channel read authorization for VerifiedCaller and SelfCaller", async () => {
    const storage = new ShimStorage(":memory:");
    const store = new BoardStore(storage);
    const waiters = createWaiters({ cadenceMs: CADENCE_MS });
    store.onCommit((seqs) => waiters.wake(seqs));
    const { events } = createEventsRoutes(store, waiters);
    try {
      store.createChannel("dev");
      store.createChannel("dev/sub");
      store.createChannel("secret");

      const devPost = post(store, "dev post", "dev");
      const devSubPost = post(store, "dev sub post", "dev/sub");
      const secretPost = post(store, "secret post", "secret");
      store.edit(secretPost, { text: "secret edited", actor: "ada" });
      store.deleteMessage(secretPost, { actor: "ada" });
      const devTask = store.createTask({
        channel: "dev",
        text: "dev task",
        author: AUTHOR,
        owner: "prj_1",
      });
      if (!devTask.ok) throw new Error("dev task failed");
      const secretTask = store.createTask({
        channel: "secret",
        text: "secret task",
        author: AUTHOR,
        owner: "prj_1",
      });
      if (!secretTask.ok) throw new Error("secret task failed");

      // A board-wide row carrying no message id and no channel requires readsAll.
      commit(storage, {
        claim: fenceless,
        conflict: () => null,
        apply: (tx) => {
          tx.journal("actor.seen", null, { actor: "agent:ada" });
          return { ok: true, value: null };
        },
      });

      const narrowedVerified: VerifiedCaller = {
        identity: {
          principal: {
            id: "prj_run",
            kind: "deployment",
            handle: "run",
            expiresAt: null,
            scope: "dev/=read",
            access: FULL_ACCESS.narrow(compileAccess({ "dev/": ["read"] })),
          },
          author: {
            actor: "agent:narrow",
            principal: "prj_run",
            profile: null,
          },
          actor: {
            id: "agent:narrow",
            kind: "agent",
            handle: "narrow",
            name: "Narrow",
            avatar: null,
          },
        },
        origin: {},
      };

      const fullVerified: VerifiedCaller = {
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
      };

      const narrowedSelf: SelfCaller = {
        self: null,
        can: "dev/=read",
        origin: {},
      };

      for (const caller of [narrowedVerified, narrowedSelf] as const) {
        const page = await events(
          caller,
          { after: "0" },
          new AbortController().signal,
        );
        expect(page.cursor).toBe(String(store.journalHead()));
        expect(
          page.events.map((event) => ({
            type: event.type,
            id: event.message?.id ?? null,
            channel:
              event.message?.channel ??
              (typeof (event.payload as { channel?: unknown }).channel ===
              "string"
                ? (event.payload as { channel: string }).channel
                : null),
          })),
        ).toEqual([
          { type: "channel.created", id: null, channel: "dev" },
          { type: "channel.created", id: null, channel: "dev/sub" },
          { type: "message.posted", id: devPost, channel: "dev" },
          { type: "message.posted", id: devSubPost, channel: "dev/sub" },
          {
            type: "task.created",
            id: devTask.value.message.id,
            channel: "dev",
          },
        ]);

        // Asking explicitly for an unreadable channel yields nothing.
        const forbiddenChannel = await events(
          caller,
          { after: "0", channel: "secret" },
          new AbortController().signal,
        );
        expect(forbiddenChannel.events).toEqual([]);
      }

      // A malformed self-caller scope answers 400 invalid_scope instead of throwing an unhandled error.
      const badScope: SelfCaller = {
        self: null,
        can: "bad*=read",
        origin: {},
      };
      await expect(
        events(badScope, { after: "0" }, new AbortController().signal),
      ).rejects.toMatchObject({ status: 400, code: "invalid_scope" });

      // Full-access callers (both VerifiedCaller and SelfCaller) see every event with all.
      for (const caller of [fullVerified, CALLER] as const) {
        const page = await events(
          caller,
          { after: "0", all: true },
          new AbortController().signal,
        );
        expect(page.events).toHaveLength(11);
        expect(page.events.some((event) => event.type === "actor.seen")).toBe(
          true,
        );
        expect(
          page.events.some(
            (event) =>
              event.type === "channel.created" &&
              (event.payload as { channel?: unknown }).channel === "secret",
          ),
        ).toBe(true);
        expect(
          page.events.some(
            (event) =>
              event.type === "message.edited" &&
              event.message?.id === secretPost,
          ),
        ).toBe(true);
        expect(
          page.events.some(
            (event) =>
              event.type === "message.deleted" &&
              event.message?.id === secretPost,
          ),
        ).toBe(true);
        expect(
          page.events.some(
            (event) =>
              event.type === "task.created" &&
              event.message?.id === secretTask.value.message.id,
          ),
        ).toBe(true);
      }

      // A held poll for a narrowed caller stays quiet on secret writes and wakes on dev writes.
      const held = events(
        narrowedSelf,
        { after: String(store.journalHead()), wait: 5 },
        new AbortController().signal,
      );
      await sleep(40);
      post(store, "another secret", "secret");
      await sleep(40);
      const visible = post(store, "visible now", "dev/sub");
      const woke = await held;
      expect(woke.events).toHaveLength(1);
      expect(woke.events[0]?.message?.id).toBe(visible);
    } finally {
      store.close();
    }
  });

  test("narrowed dev/=read caller omits unreadable channels from events pages and long-polls while the cursor advances past them", async () => {
    const fx = makeFixture({ pageSize: 2 });
    try {
      fx.store.createChannel("dev"); // seq 1
      fx.store.createChannel("dev/sub"); // seq 2
      fx.store.createChannel("secret"); // seq 3
      const devPost = post(fx.store, "dev question", "dev"); // seq 4
      post(fx.store, "secret one", "secret"); // seq 5
      post(fx.store, "secret two", "secret"); // seq 6
      const subPost = post(fx.store, "sub answer", "dev/sub"); // seq 7

      const narrowed: SelfCaller = {
        self: null,
        can: "dev/=read",
        origin: {},
      };
      const signal = new AbortController().signal;

      const first = await fx.events(narrowed, { after: "0" }, signal);
      expect(first.cursor).toBe("2");
      expect(
        first.events.map((event) => ({
          type: event.type,
          cursor: event.cursor,
          channel:
            event.message?.channel ??
            (event.payload as { channel?: unknown }).channel,
        })),
      ).toEqual([
        { type: "channel.created", cursor: "1", channel: "dev" },
        { type: "channel.created", cursor: "2", channel: "dev/sub" },
      ]);

      // Row 3 (secret channel.created) is skipped and the cursor moves on to row 4.
      const second = await fx.events(narrowed, { after: first.cursor }, signal);
      expect(second.cursor).toBe("4");
      expect(postedOf(second, devPost)).toBe(true);
      expect(second.events.map((event) => event.cursor)).toEqual(["4"]);

      // Rows 5 and 6 are both a full page of unreadable rows: no events, cursor
      // still advances past them instead of stalling or repeating them.
      const third = await fx.events(narrowed, { after: second.cursor }, signal);
      expect(third.events).toEqual([]);
      expect(third.cursor).toBe("6");

      const fourth = await fx.events(narrowed, { after: third.cursor }, signal);
      expect(fourth.events.map((event) => event.cursor)).toEqual(["7"]);
      expect(postedOf(fourth, subPost)).toBe(true);

      // Nothing the narrowed caller read names the secret channel.
      const serialized = JSON.stringify([first, second, third, fourth]);
      expect(serialized).not.toContain("secret");

      // A held long-poll (the SSE feed's read loop) wakes on a readable write
      // and only carries that write, never the unreadable rows before it.
      const head = fx.head();
      const held = fx.events(narrowed, { after: head, wait: 5 }, signal);
      await sleep(40);
      post(fx.store, "secret while held", "secret");
      await sleep(40);
      const visible = post(fx.store, "visible while held", "dev");
      const woke = await held;
      expect(woke.events.map((event) => event.message?.id ?? null)).toEqual([
        visible,
      ]);
      expect(woke.cursor).toBe(fx.head());
      expect(JSON.stringify(woke)).not.toContain("secret");
    } finally {
      fx.store.close();
    }
  });

  test("message-less rows and channel.created with an unreadable payload channel are readsAll-only", async () => {
    const storage = new ShimStorage(":memory:");
    const store = new BoardStore(storage);
    const waiters = createWaiters({ cadenceMs: CADENCE_MS });
    store.onCommit((seqs) => waiters.wake(seqs));
    const { events } = createEventsRoutes(store, waiters);
    try {
      store.createChannel("dev");
      store.createChannel("dev/sub");
      store.createChannel("secret");
      post(store, "dev post", "dev");
      post(store, "secret post", "secret");
      commit(storage, {
        claim: fenceless,
        conflict: () => null,
        apply: (tx) => {
          tx.journal("actor.seen", null, { actor: "agent:ada" });
          return { ok: true, value: null };
        },
      });

      const narrowed: SelfCaller = {
        self: null,
        can: "dev/=read",
        origin: {},
      };
      const signal = new AbortController().signal;

      const scoped = await events(narrowed, { after: "0" }, signal);
      expect(
        scoped.events.map((event) => ({
          type: event.type,
          channel:
            event.message?.channel ??
            (event.payload as { channel?: unknown }).channel ??
            null,
        })),
      ).toEqual([
        { type: "channel.created", channel: "dev" },
        { type: "channel.created", channel: "dev/sub" },
        { type: "message.posted", channel: "dev" },
      ]);
      // The unreadable channel.created and the message-less actor.seen row are absent.
      expect(JSON.stringify(scoped)).not.toContain("secret");
      expect(scoped.cursor).toBe(String(store.journalHead()));

      const withoutAll = await events(CALLER, { after: "0" }, signal);
      expect(withoutAll.events.map((event) => event.type)).toEqual([
        "channel.created",
        "channel.created",
        "channel.created",
        "message.posted",
        "message.posted",
      ]);

      const full = await events(CALLER, { after: "0", all: true }, signal);
      expect(full.events.map((event) => event.type)).toEqual([
        "channel.created",
        "channel.created",
        "channel.created",
        "message.posted",
        "message.posted",
        "actor.seen",
      ]);
      expect(
        full.events.some(
          (event) =>
            event.type === "channel.created" &&
            (event.payload as { channel?: unknown }).channel === "secret",
        ),
      ).toBe(true);
    } finally {
      store.close();
    }
  });

  test("redacts deleted message text, labels, and reactions on message.deleted and historical replays", async () => {
    const fx = makeFixture();
    try {
      const posted = fx.store.post({
        channel: "dev",
        text: "secret initial text",
        labels: { triage: "urgent", owner: "ada" },
        author: AUTHOR,
      });
      if (!posted.ok) throw new Error("post failed");
      const id = posted.value.id;

      fx.store.edit(id, { text: "secret edited text", actor: "ada" });
      fx.store.setLabels(id, {
        set: { status: "sensitive" },
        unset: ["triage"],
        actor: "ada",
        by: AUTHOR.by,
      });
      fx.store.react(id, {
        emoji: "eyes",
        actor: "ada",
        by: AUTHOR.by,
        from: "slack:SECRET-SOURCE",
      });
      fx.store.react(id, {
        emoji: "eyes",
        remove: true,
        actor: "ada",
        by: AUTHOR.by,
        from: "slack:SECRET-SOURCE",
      });

      const beforeDelete = fx.head();
      fx.store.deleteMessage(id, { actor: "ada" });

      // Reading the message.deleted event itself carries a redacted tombstone.
      const deletePage = await fx.events(
        CALLER,
        { after: beforeDelete },
        new AbortController().signal,
      );
      expect(deletePage.events).toHaveLength(1);
      const deletedEvent = deletePage.events[0]!;
      expect(deletedEvent.type).toBe("message.deleted");
      expect(deletedEvent.message?.deleted).toBe(true);
      expect(deletedEvent.message?.text).toBe("");
      expect(deletedEvent.message?.labels).toEqual({});
      expect(deletedEvent.message?.reactions).toEqual({});

      // Re-reading from cursor "0" redacts historical payloads and event.message views too.
      const replay = await fx.events(
        CALLER,
        { after: "0" },
        new AbortController().signal,
      );
      const forMessage = replay.events.filter(
        (event) => event.message?.id === id,
      );
      expect(forMessage.map((event) => event.type)).toEqual([
        "message.posted",
        "message.edited",
        "labels.changed",
        "reaction.added",
        "reaction.removed",
        "message.deleted",
      ]);
      const redactedBy = { actor: "", principal: "", profile: null };
      for (const event of forMessage) {
        expect(event.message?.deleted).toBe(true);
        expect(event.message?.text).toBe("");
        expect(event.message?.labels).toEqual({});
        expect(event.message?.reactions).toEqual({});
        expect(event.actor).toBeUndefined();
      }
      const payloads = new Map(
        forMessage.map((event) => [
          event.type,
          event.payload as Record<string, unknown>,
        ]),
      );
      const postedPayload = payloads.get("message.posted");
      expect(postedPayload?.text).toBe("");
      expect(postedPayload?.labels).toEqual({});
      expect(postedPayload?.by).toEqual(redactedBy);
      expect(postedPayload?.from).toBeNull();
      const editedPayload = payloads.get("message.edited");
      expect(editedPayload?.text).toBe("");
      expect(Object.hasOwn(editedPayload ?? {}, "actor")).toBe(false);
      expect(payloads.get("labels.changed")).toEqual({
        id,
        thread: id,
        set: {},
        unset: [],
        by: redactedBy,
      });
      expect(payloads.get("reaction.added")).toEqual({
        id,
        thread: id,
        emoji: "",
        by: redactedBy,
        from: null,
      });
      expect(payloads.get("reaction.removed")).toEqual({
        id,
        thread: id,
        emoji: "",
        by: redactedBy,
        from: null,
      });
      expect(payloads.get("message.deleted")).toEqual({
        id,
        thread: id,
        from: null,
      });

      // Text and label filters do not match the deleted message's former content.
      const byText = await fx.events(
        CALLER,
        { after: "0", text: "secret" },
        new AbortController().signal,
      );
      expect(byText.events).toEqual([]);
      const byLabel = await fx.events(
        CALLER,
        { after: "0", label: [["triage", ["urgent"]]] },
        new AbortController().signal,
      );
      expect(byLabel.events).toEqual([]);
    } finally {
      fx.store.close();
    }
  });

  test("deleted message origin context never appears in /events responses", async () => {
    const fx = makeFixture();
    try {
      const posted = fx.store.post({
        channel: "dev",
        text: "body from a platform",
        author: AUTHOR,
        origin: {
          channel: "slk:C1",
          thread: "slk:T1",
          subthread: null,
          message: "slk:M1",
          context: "SECRET_ORIGIN_CONTEXT",
        },
      });
      if (!posted.ok) throw new Error("post failed");
      const id = posted.value.id;
      fx.store.deleteMessage(id, { actor: "ada" });

      const replay = await fx.events(
        CALLER,
        { after: "0" },
        new AbortController().signal,
      );
      expect(JSON.stringify(replay)).not.toContain("SECRET_ORIGIN_CONTEXT");
      const postedEvent = replay.events.find(
        (event) => event.type === "message.posted" && event.message?.id === id,
      );
      expect(postedEvent?.message?.origin).toBeNull();
      expect(
        (postedEvent?.payload as { origin?: unknown } | undefined)?.origin,
      ).toBeNull();
    } finally {
      fx.store.close();
    }
  });

  test("label and mention filters share one matcher: bare labels, resolved mentions, and all", async () => {
    const fx = makeFixture();
    try {
      fx.store.createChannel("dev");
      const grace: AuthorBlob = {
        by: { actor: "slack:user:U7", principal: "prj_run", profile: null },
        view: { kind: "person", handle: "grace", name: "Grace", avatar: null },
      };
      const labelled = fx.store.post({
        channel: "dev",
        text: "ping @[slack:user:U7] about it",
        labels: { triage: "urgent" },
        author: grace,
      });
      if (!labelled.ok) throw new Error("fixture post failed");
      const plain = post(fx.store, "nothing special");

      const graceVerified: VerifiedCaller = {
        identity: {
          principal: {
            id: "prj_run",
            kind: "deployment",
            handle: "run",
            expiresAt: null,
            access: FULL_ACCESS,
          },
          author: {
            actor: "slack:user:U7",
            principal: "prj_run",
            profile: null,
          },
          actor: {
            id: "slack:user:U7",
            kind: "agent",
            handle: "grace",
            name: "Grace",
            avatar: null,
          },
        },
        origin: {},
      };
      const signal = new AbortController().signal;

      // A resolved `@[actor-id]` mention matches the actor's handle for any caller.
      for (const caller of [CALLER, graceVerified] as const) {
        const byHandle = await fx.events(
          caller,
          { after: "0", mentions: "grace" },
          signal,
        );
        expect(postedOf(byHandle, labelled.value.id)).toBe(true);
        expect(postedOf(byHandle, plain)).toBe(false);
      }

      // `me` names the caller's own actor even without a recorded actor row.
      const byMe = await fx.events(
        graceVerified,
        { after: "0", mentions: "me" },
        signal,
      );
      expect(postedOf(byMe, labelled.value.id)).toBe(true);
      expect(postedOf(byMe, plain)).toBe(false);

      // A bare label condition matches a carried label whatever its value.
      const bare = await fx.events(
        CALLER,
        { after: "0", label: [["triage", null]] },
        signal,
      );
      expect(postedOf(bare, labelled.value.id)).toBe(true);
      expect(postedOf(bare, plain)).toBe(false);

      const valued = await fx.events(
        CALLER,
        { after: "0", label: [["triage", ["urgent"]]] },
        signal,
      );
      expect(postedOf(valued, labelled.value.id)).toBe(true);
      expect(postedOf(valued, plain)).toBe(false);

      // Bookkeeping rows stay hidden without `all`, even when a label is asked for.
      const hidden = await fx.events(
        CALLER,
        { after: "0", label: [["triage", ["urgent"]]] },
        signal,
      );
      expect(hidden.events.some((event) => event.type === "actor.seen")).toBe(
        false,
      );
    } finally {
      fx.store.close();
    }
  });

  test("redacts deleted task lifecycle payloads and excludes deleted tasks from board.task=ready", async () => {
    const fx = makeFixture();
    try {
      const created = fx.store.createTask({
        channel: "dev",
        text: "secret task prompt",
        labels: { team: "security" },
        author: AUTHOR,
        owner: "prj_1",
      });
      if (!created.ok) throw new Error("createTask failed");
      const id = created.value.message.id;

      const blocked = fx.store.blockTask(id, {
        kind: "manual",
        reason: "secret hold reason",
      });
      if (!blocked.ok) throw new Error("blockTask failed");
      const unblocked = fx.store.unblockTask(id);
      if (!unblocked.ok) throw new Error("unblockTask failed");
      const claimed = fx.store.claimTask(id, {
        token: "tok-1",
        actor: "ada",
        leaseSeconds: 60,
      });
      if (!claimed.ok) throw new Error("claimTask failed");
      const failed = fx.store.failTask(id, {
        epoch: claimed.value.claim.epoch,
        token: claimed.value.claim.token,
        reason: "secret failure reason",
      });
      if (!failed.ok) throw new Error("failTask failed");
      const reopened = fx.store.reopenTask(id);
      if (!reopened.ok) throw new Error("reopenTask failed");
      const claimedAgain = fx.store.claimTask(id, {
        token: "tok-2",
        actor: "ada",
        leaseSeconds: 60,
      });
      if (!claimedAgain.ok) throw new Error("second claimTask failed");
      const completed = fx.store.completeTask(id, {
        epoch: claimedAgain.value.claim.epoch,
        token: claimedAgain.value.claim.token,
        result: "secret task result",
      });
      if (!completed.ok) throw new Error("completeTask failed");

      const canceledTask = fx.store.createTask({
        channel: "dev",
        text: "secret canceled prompt",
        author: AUTHOR,
        owner: "prj_1",
      });
      if (!canceledTask.ok) throw new Error("canceled createTask failed");
      const canceledId = canceledTask.value.message.id;
      const canceled = fx.store.cancelTask(canceledId, {
        reason: "secret cancel reason",
      });
      if (!canceled.ok) throw new Error("cancelTask failed");

      fx.store.deleteMessage(id, { actor: "ada" });
      fx.store.deleteMessage(canceledId, { actor: "ada" });

      const readyFeed = await fx.events(
        CALLER,
        { after: "0", label: [["board.task", ["ready"]]] },
        new AbortController().signal,
      );
      expect(readyFeed.events).toEqual([]);

      const replay = await fx.events(
        CALLER,
        { after: "0" },
        new AbortController().signal,
      );
      const taskEvents = replay.events.filter(
        (event) => event.message?.id === id || event.message?.id === canceledId,
      );
      expect(taskEvents.length).toBeGreaterThanOrEqual(8);
      for (const event of taskEvents) {
        expect(event.message?.deleted).toBe(true);
        expect(event.message?.text).toBe("");
        expect(event.message?.labels).toEqual({});
        expect(event.message?.reactions).toEqual({});
        expect(event.actor).toBeUndefined();
      }
      const payloadsOf = (type: string): Record<string, unknown>[] =>
        taskEvents
          .filter((event) => event.type === type)
          .map((event) => event.payload as Record<string, unknown>);
      const createdPayloads = payloadsOf("task.created");
      expect(createdPayloads.length).toBeGreaterThan(0);
      for (const payload of createdPayloads) {
        expect(Object.hasOwn(payload, "text")).toBe(false);
        expect(Object.hasOwn(payload, "labels")).toBe(false);
      }
      const blockedPayloads = payloadsOf("task.blocked");
      expect(blockedPayloads.length).toBeGreaterThan(0);
      for (const payload of blockedPayloads) {
        expect(payload.kind).toBeNull();
        expect(payload.reason).toBeNull();
      }
      const failedPayloads = payloadsOf("task.failed");
      expect(failedPayloads.length).toBeGreaterThan(0);
      for (const payload of failedPayloads) expect(payload.reason).toBeNull();
      const completedPayloads = payloadsOf("task.completed");
      expect(completedPayloads.length).toBeGreaterThan(0);
      for (const payload of completedPayloads)
        expect(payload.result).toBeNull();
      const canceledPayloads = payloadsOf("task.canceled");
      expect(canceledPayloads.length).toBeGreaterThan(0);
      for (const payload of canceledPayloads) expect(payload.reason).toBeNull();
      const serialized = JSON.stringify(taskEvents);
      expect(serialized).not.toContain("secret task prompt");
      expect(serialized).not.toContain("secret hold reason");
      expect(serialized).not.toContain("secret failure reason");
      expect(serialized).not.toContain("secret task result");
      expect(serialized).not.toContain("secret cancel reason");
    } finally {
      fx.store.close();
    }
  });

  test("label and reaction events carry protocol payloads and attach the actor", async () => {
    const fx = makeFixture();
    try {
      const posted = fx.store.post({
        channel: "dev",
        text: "react and label me",
        author: AUTHOR,
      });
      if (!posted.ok) throw new Error("fixture post failed");
      const id = posted.value.id;
      fx.store.setLabels(id, {
        set: { status: "sensitive" },
        unset: ["triage"],
        actor: "ada",
        by: AUTHOR.by,
      });
      fx.store.react(id, { emoji: "eyes", actor: "ada", by: AUTHOR.by });

      const page = await fx.events(
        CALLER,
        { after: "0" },
        new AbortController().signal,
      );
      const labels = page.events.find(
        (event) => event.type === "labels.changed",
      );
      expect(labels?.payload).toEqual({
        id,
        thread: id,
        set: { status: "sensitive" },
        unset: ["triage"],
        by: AUTHOR.by,
      });
      expect(labels?.actor).toMatchObject({
        id: "ada",
        ...AUTHOR.view,
      });
      expect(Object.hasOwn(labels?.payload as object, "actor")).toBe(false);

      const reaction = page.events.find(
        (event) => event.type === "reaction.added",
      );
      expect(reaction?.payload).toEqual({
        id,
        thread: id,
        emoji: "eyes",
        by: AUTHOR.by,
        from: null,
      });
      expect(reaction?.actor).toMatchObject({
        id: "ada",
        ...AUTHOR.view,
      });
      expect(Object.hasOwn(reaction?.payload as object, "actor")).toBe(false);
    } finally {
      fx.store.close();
    }
  });

  test("legacy label and reaction journal rows normalize on read and keep their actor", async () => {
    const storage = new ShimStorage(":memory:");
    const store = new BoardStore(storage);
    try {
      const posted = store.post({
        channel: "dev",
        text: "legacy rows",
        author: AUTHOR,
      });
      if (!posted.ok) throw new Error("fixture post failed");
      const id = posted.value.id;
      commit(storage, {
        claim: fenceless,
        conflict: () => null,
        apply: (tx) => {
          tx.journal("labels.changed", "ada", {
            id: Number(id),
            labels: { triage: "old" },
          });
          tx.journal("reaction.added", "ada", {
            id: Number(id),
            emoji: "eyes",
            actor: "ada",
          });
          return { ok: true, value: null };
        },
      });
      const waiters = createWaiters({ cadenceMs: CADENCE_MS });
      const { events } = createEventsRoutes(store, waiters);
      const page = await events(
        CALLER,
        { after: "0" },
        new AbortController().signal,
      );
      const labels = page.events.find(
        (event) => event.type === "labels.changed",
      );
      expect(labels?.payload).toEqual({
        id,
        thread: id,
        set: { triage: "old" },
        unset: [],
        by: AUTHOR.by,
      });
      expect(labels?.actor).toMatchObject({
        id: "ada",
        ...AUTHOR.view,
      });
      expect(Object.hasOwn(labels?.payload as object, "actor")).toBe(false);

      const reaction = page.events.find(
        (event) => event.type === "reaction.added",
      );
      expect(reaction?.payload).toEqual({
        id,
        thread: id,
        emoji: "eyes",
        by: AUTHOR.by,
        from: null,
      });
      expect(reaction?.actor).toMatchObject({
        id: "ada",
        ...AUTHOR.view,
      });
    } finally {
      store.close();
    }
  });

  test("an idle held poll scans no actors, and a page with events still carries them", async () => {
    const storage = new ActorScanStorage();
    const store = new BoardStore(storage);
    const waiters = createWaiters({ cadenceMs: CADENCE_MS });
    store.onCommit((seqs) => waiters.wake(seqs));
    const { events } = createEventsRoutes(store, waiters);
    try {
      post(store, "before the wait, @ada");
      const head = String(store.journalHead());
      storage.actorScans = 0;

      // Several cadence legs pass with nothing to read, filtered or not.
      for (const filter of [{}, { by: "ada" }, { mentions: "ada" }]) {
        const idle = await events(
          CALLER,
          { after: head, wait: 0.15, ...filter },
          new AbortController().signal,
        );
        expect(idle).toEqual({ events: [], cursor: head });
      }
      expect(storage.actorScans).toBe(0);

      const id = post(store, "after the wait");
      const page = await events(
        CALLER,
        { after: head },
        new AbortController().signal,
      );
      expect(postedOf(page, id)).toBe(true);
      expect(page.events[0]?.actor).toMatchObject({ id: "ada", handle: "ada" });
      expect(storage.actorScans).toBe(1);

      // The actor filters still resolve handles on a page that has rows.
      const byAda = await events(
        CALLER,
        { after: head, by: "ada" },
        new AbortController().signal,
      );
      expect(postedOf(byAda, id)).toBe(true);
      const byNobody = await events(
        CALLER,
        { after: head, by: "nobody" },
        new AbortController().signal,
      );
      expect(byNobody.events).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("more clients than slots each read every event exactly once, in order", async () => {
    const fx = makeFixture({ maxWaiters: 4 });
    try {
      const start = fx.head();
      const wanted = 6;
      const clients = Array.from({ length: 12 }, async () => {
        const seen: string[] = [];
        let cursor = start;
        const giveUp = Date.now() + 10_000;
        while (seen.length < wanted && Date.now() < giveUp) {
          const page = await fx.events(
            CALLER,
            { after: cursor, wait: 1 },
            new AbortController().signal,
          );
          for (const event of page.events) {
            if (event.type === "message.posted" && event.message) {
              seen.push(event.message.id);
            }
          }
          cursor = page.cursor;
        }
        return seen;
      });
      const ids: string[] = [];
      for (let i = 0; i < wanted; i++) {
        await sleep(15);
        ids.push(post(fx.store, `burst ${i}`));
      }
      // Held or paced past the cap, every client ends with the same feed.
      for (const seen of await Promise.all(clients)) {
        expect(seen).toEqual(ids);
      }
      expect(fx.waiters.size).toBe(0);
    } finally {
      fx.store.close();
    }
  });
});
