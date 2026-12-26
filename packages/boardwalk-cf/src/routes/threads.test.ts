import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SelfCaller, VerifiedCaller } from "@vercel/board";
import { FULL_ACCESS, compileAccess } from "@vercel/board/access";
import { BoardStore } from "../store/store.ts";
import { ShimStorage } from "../storage/shim.ts";
import { createThreadsRoutes, type ThreadsRoutes } from "./threads.ts";
import manifest from "../../package.json" with { type: "json" };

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

const narrowedReader = (): VerifiedCaller => ({
  identity: {
    principal: {
      id: "prj_run",
      kind: "deployment",
      handle: "run",
      expiresAt: null,
      access: FULL_ACCESS.narrow(compileAccess({ dev: ["read"] })),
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

/** The message author's own actor, narrowed to reading everywhere: no post. */
const narrowedAuthor = (): VerifiedCaller => {
  const ada = adaCaller();
  return {
    identity: {
      ...ada.identity,
      principal: {
        ...ada.identity.principal,
        access: FULL_ACCESS.narrow(compileAccess({ "*": ["read"] })),
      },
    },
    origin: {},
  };
};

const selfCaller = (): SelfCaller => ({ self: null, origin: {} });

const signal = (): AbortSignal => new AbortController().signal;

/** The failure a refused promise settled with, as its HttpError carries it. */
function failureOf(result: PromiseSettledResult<unknown>): {
  status: number;
  code: string;
} {
  if (result.status === "fulfilled")
    throw new Error("expected a refusal, got a value");
  const error = result.reason as { status?: number; code?: string };
  return { status: error.status ?? 0, code: error.code ?? "" };
}

/** Expects the call to refuse with the protocol's exact status and code. */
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

// ── fixture ───────────────────────────────────────────────────────────────

interface Fixture {
  routes: ThreadsRoutes;
  caller: VerifiedCaller;
  close(): void;
}

let tick = 0;
const clock = (): string =>
  new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + tick++ * 1000).toISOString();

function makeFixture(kind: "memory" | "file"): Fixture {
  if (kind === "file") {
    const dir = mkdtempSync(join(tmpdir(), "board-routes-"));
    const store = new BoardStore(new ShimStorage(join(dir, "board.db")), {
      now: clock,
    });
    return {
      routes: createThreadsRoutes(store),
      caller: adaCaller(),
      close: () => rmSync(dir, { recursive: true, force: true }),
    };
  }
  const store = new BoardStore(new ShimStorage(":memory:"), { now: clock });
  return {
    routes: createThreadsRoutes(store),
    caller: adaCaller(),
    close: () => undefined,
  };
}

async function post(
  fixture: Fixture,
  text: string,
  extra: {
    channel?: string;
    re?: string;
    after?: string;
    id?: string;
    labels?: Record<string, string>;
    caller?: VerifiedCaller;
  } = {},
): Promise<string> {
  const answer = await fixture.routes.post(
    extra.caller ?? fixture.caller,
    {
      channel: extra.channel,
      re: extra.re,
      after: extra.after,
      id: extra.id,
      labels: extra.labels,
      text,
    },
    signal(),
  );
  return answer.message.id;
}

// ── the tests ─────────────────────────────────────────────────────────────

for (const kind of ["memory", "file"] as const) {
  describe(`the threads routes on ${kind}`, () => {
    test("discovery answers where the board is, and no wake path", async () => {
      const { routes, close } = makeFixture(kind);
      try {
        const answer = await routes.discovery(adaCaller(), {}, signal());
        expect(answer.version).toBe(manifest.version);
        expect(answer.url).toBe("http://in-process.board");
        expect(answer.audience).toBe("http://in-process.board");
        expect(answer.team_id).toBeNull();
        expect(answer.project_id).toBeNull();
        expect(answer.sync).toEqual([]);
        expect("wake_by_path" in answer).toBe(false);
      } finally {
        close();
      }
    });

    test("me answers who the caller writes as and what it may do", async () => {
      const { routes, close } = makeFixture(kind);
      try {
        const ada = await routes.me(adaCaller(), {}, signal());
        expect(ada).toMatchObject({
          actor: "agent:ada",
          principal: "prj_run",
          kind: "agent",
          handle: "ada",
          name: "Ada",
          profile: null,
          expiresAt: null,
        });
        expect(ada.can["*"]).toContain("read");
        expect(ada.can["*"]).toContain("post");

        const self = await routes.me(selfCaller(), {}, signal());
        expect(self).toMatchObject({
          actor: "board:client",
          principal: "board:client",
          kind: "deployment",
          handle: "client",
        });

        const narrowed = await routes.me(narrowedReader(), {}, signal());
        expect(narrowed.can["dev"]).toContain("read");
        expect(narrowed.can["dev"]).not.toContain("post");
      } finally {
        close();
      }
    });

    test("a post and its reply read back as a thread", async () => {
      const { routes, caller, close } = makeFixture(kind);
      try {
        const fixture = { routes, caller, close };
        const root = await post(fixture, "a root", { channel: "dev" });
        expect(root).toBe("1");
        const thread0 = await routes.message(caller, { id: root }, signal());
        expect(thread0.message).toMatchObject({
          channel: "dev",
          text: "a root",
          re: null,
          replyTo: null,
          version: 1,
          revision: 1,
          deleted: false,
          by: { actor: "agent:ada", principal: "prj_run", profile: null },
        });
        expect(thread0.message.author).toMatchObject({
          kind: "agent",
          handle: "ada",
          name: "Ada",
        });

        const reply = await post(fixture, "a reply", { re: root });
        // A thread reads the same by one of its replies: its root as the message.
        const byReply = await routes.message(caller, { id: reply }, signal());
        expect(byReply.message.id).toBe(root);
        const replyView = byReply.replies.find(
          (message) => message.id === reply,
        );
        expect(replyView).toMatchObject({
          re: root,
          thread: root,
          replyTo: null,
        });

        const deeper = await post(fixture, "a deeper reply", { re: reply });
        const deeperView = (
          await routes.message(caller, { id: deeper }, signal())
        ).replies.find((message) => message.id === deeper);
        expect(deeperView).toMatchObject({ re: root, replyTo: reply });

        const thread = await routes.message(caller, { id: root }, signal());
        expect(thread.message.id).toBe(root);
        expect(thread.replies.map((message) => message.id)).toEqual([
          reply,
          deeper,
        ]);
        expect(thread.cursor).toBe(deeper);
      } finally {
        close();
      }
    });

    test("replies race for one after slot, and exactly one wins", async () => {
      const { routes, caller, close } = makeFixture(kind);
      try {
        const fixture = { routes, caller, close };
        const root = await post(fixture, "racy root", { channel: "dev" });
        const first = await post(fixture, "first", { re: root, after: root });

        // The slot is taken: a second reply after the same message loses.
        await refuses(
          routes.post(
            caller,
            { re: root, after: root, text: "late" },
            signal(),
          ),
          409,
          "newer_message",
        );

        // Three writers race for the next slot: one lands, the rest refuse.
        const racing = await Promise.allSettled([
          routes.post(
            caller,
            { re: root, after: first, text: "racing 1" },
            signal(),
          ),
          routes.post(
            caller,
            { re: root, after: first, text: "racing 2" },
            signal(),
          ),
          routes.post(
            caller,
            { re: root, after: first, text: "racing 3" },
            signal(),
          ),
        ]);
        expect(racing.filter((one) => one.status === "fulfilled")).toHaveLength(
          1,
        );
        for (const one of racing) {
          if (one.status === "fulfilled") continue;
          expect(failureOf(one)).toEqual({
            status: 409,
            code: "newer_message",
          });
        }

        // `after` names a message of the thread, or the request is a 400.
        await refuses(
          routes.post(
            caller,
            { re: root, after: "999", text: "stray" },
            signal(),
          ),
          400,
          "invalid_request",
        );
        const other = await post(fixture, "another root", { channel: "dev" });
        await refuses(
          routes.post(
            caller,
            { re: root, after: other, text: "crossed" },
            signal(),
          ),
          400,
          "invalid_request",
        );

        const thread = await routes.message(caller, { id: root }, signal());
        expect(thread.replies).toHaveLength(2);
      } finally {
        close();
      }
    });

    test("posted finds the caller's own write back by its client id", async () => {
      const { routes, caller, close } = makeFixture(kind);
      try {
        const fixture = { routes, caller, close };
        const first = await post(fixture, "once", {
          channel: "dev",
          id: "op-1",
        });
        const again = await post(fixture, "once", {
          channel: "dev",
          id: "op-1",
        });
        expect(again).toBe(first);

        const found = await routes.posted(caller, { id: "op-1" }, signal());
        expect(found.message.id).toBe(first);

        await refuses(
          routes.posted(caller, { id: "op-absent" }, signal()),
          404,
          "post_not_found",
        );

        // Another caller's client id is not this caller's to find.
        await post(fixture, "bob's", {
          channel: "dev",
          id: "op-2",
          caller: bobCaller(),
        });
        await refuses(
          routes.posted(caller, { id: "op-2" }, signal()),
          404,
          "post_not_found",
        );

        // The same id used for a different write is refused, not replayed.
        await refuses(
          routes.post(
            caller,
            { channel: "elsewhere", id: "op-1", text: "moved" },
            signal(),
          ),
          409,
          "duplicate_id",
        );
      } finally {
        close();
      }
    });

    test("retrying a second reply to a root with the same id returns it", async () => {
      const { routes, caller, close } = makeFixture(kind);
      try {
        const fixture = { routes, caller, close };
        const root = await post(fixture, "a root", { channel: "dev" });
        const first = await post(fixture, "first reply", { re: root });
        const second = await post(fixture, "second reply", {
          re: root,
          id: "reply-2",
        });
        expect(second).not.toBe(first);

        // The retry carries the same id and target: it gets the same reply back.
        const retried = await post(fixture, "second reply", {
          re: root,
          id: "reply-2",
        });
        expect(retried).toBe(second);

        const thread = await routes.message(caller, { id: root }, signal());
        expect(thread.replies.map((message) => message.id)).toEqual([
          first,
          second,
        ]);
        expect(
          thread.replies.find((message) => message.id === second),
        ).toMatchObject({ re: root, thread: root, replyTo: null });
      } finally {
        close();
      }
    });

    test("an edit bumps version and revision; stale revisions lose", async () => {
      const { routes, caller, close } = makeFixture(kind);
      try {
        const fixture = { routes, caller, close };
        const root = await post(fixture, "to edit", { channel: "dev" });
        const read = async () =>
          (await routes.message(caller, { id: root }, signal())).message;

        await routes.edit(
          caller,
          { id: root, text: "edited", revision: 1 },
          signal(),
        );
        expect(await read()).toMatchObject({
          text: "edited",
          version: 2,
          revision: 2,
          editedAt: expect.any(String),
        });

        // A reaction and a label raise the version, never the revision.
        await routes.react(caller, { id: root, emoji: "eyes" }, signal());
        expect(await read()).toMatchObject({ version: 3, revision: 2 });
        expect((await read()).reactions).toMatchObject({ eyes: ["agent:ada"] });
        await routes.label(
          caller,
          { id: root, set: { state: "open" } },
          signal(),
        );
        expect(await read()).toMatchObject({ version: 4, revision: 2 });

        await refuses(
          routes.edit(
            caller,
            { id: root, text: "stale", revision: 1 },
            signal(),
          ),
          409,
          "revision_conflict",
        );

        // Three edits race at the same revision: exactly one lands.
        const racing = await Promise.allSettled([
          routes.edit(
            caller,
            { id: root, text: "racing 1", revision: 2 },
            signal(),
          ),
          routes.edit(
            caller,
            { id: root, text: "racing 2", revision: 2 },
            signal(),
          ),
          routes.edit(
            caller,
            { id: root, text: "racing 3", revision: 2 },
            signal(),
          ),
        ]);
        expect(racing.filter((one) => one.status === "fulfilled")).toHaveLength(
          1,
        );
        for (const one of racing) {
          if (one.status === "fulfilled") continue;
          expect(failureOf(one)).toEqual({
            status: 409,
            code: "revision_conflict",
          });
        }
        expect((await read()).revision).toBe(3);
      } finally {
        close();
      }
    });

    test("a delete leaves a readable tombstone; deleting again is a nothing", async () => {
      const { routes, caller, close } = makeFixture(kind);
      try {
        const fixture = { routes, caller, close };
        const root = await post(fixture, "to delete", {
          channel: "dev",
          labels: { gone: "soon" },
        });
        const current = (await routes.message(caller, { id: root }, signal()))
          .message;

        await refuses(
          routes.delete(
            caller,
            { id: root, revision: current.revision - 1 },
            signal(),
          ),
          409,
          "revision_conflict",
        );
        await routes.delete(
          caller,
          { id: root, revision: current.revision },
          signal(),
        );

        const tombstone = (await routes.message(caller, { id: root }, signal()))
          .message;
        expect(tombstone).toMatchObject({
          deleted: true,
          text: "",
          labels: {},
        });

        // Deleting again answers ok, at the tombstone's own revision.
        await routes.delete(caller, { id: root }, signal());
        await routes.delete(
          caller,
          { id: root, revision: tombstone.revision },
          signal(),
        );
        await refuses(
          routes.delete(caller, { id: root, revision: 1 }, signal()),
          409,
          "revision_conflict",
        );

        // An edit of a tombstone at its own revision says so; a stale one fences.
        await refuses(
          routes.edit(
            caller,
            { id: root, text: "too late", revision: tombstone.revision },
            signal(),
          ),
          400,
          "message_deleted",
        );
        await refuses(
          routes.edit(
            caller,
            { id: root, text: "stale", revision: 1 },
            signal(),
          ),
          409,
          "revision_conflict",
        );
      } finally {
        close();
      }
    });

    test("labels round-trip, refuse reserved names, and fence on their conditions", async () => {
      const { routes, caller, close } = makeFixture(kind);
      try {
        const fixture = { routes, caller, close };
        const root = await post(fixture, "labeled", {
          channel: "dev",
          labels: { triage: "" },
        });
        const read = async () =>
          (await routes.message(caller, { id: root }, signal())).message;
        expect((await read()).labels).toEqual({ triage: "" });

        await routes.label(
          caller,
          { id: root, set: { owner: "ada" } },
          signal(),
        );
        expect((await read()).labels).toEqual({ triage: "", owner: "ada" });

        await refuses(
          routes.label(
            caller,
            { id: root, set: { owner: "bob" }, if: { owner: "no-one" } },
            signal(),
          ),
          409,
          "label_conflict",
        );
        await routes.label(
          caller,
          { id: root, unset: ["owner"], if: { owner: "ada" } },
          signal(),
        );
        expect((await read()).labels).toEqual({ triage: "" });

        // Three claims race where no one had one: exactly one lands.
        const racing = await Promise.allSettled([
          routes.label(
            caller,
            { id: root, set: { owner: "a" }, if: { owner: null } },
            signal(),
          ),
          routes.label(
            caller,
            { id: root, set: { owner: "b" }, if: { owner: null } },
            signal(),
          ),
          routes.label(
            caller,
            { id: root, set: { owner: "c" }, if: { owner: null } },
            signal(),
          ),
        ]);
        expect(racing.filter((one) => one.status === "fulfilled")).toHaveLength(
          1,
        );
        for (const one of racing) {
          if (one.status === "fulfilled") continue;
          expect(failureOf(one)).toEqual({
            status: 409,
            code: "label_conflict",
          });
        }

        await refuses(
          routes.label(
            caller,
            { id: root, set: { "board.task": "ready" } },
            signal(),
          ),
          400,
          "reserved_label",
        );
        await refuses(
          routes.label(caller, { id: root, unset: ["bc.thing"] }, signal()),
          400,
          "reserved_label",
        );
        await refuses(
          routes.label(caller, { id: root, set: { "a=b": "" } }, signal()),
          400,
          "invalid_label",
        );
      } finally {
        close();
      }
    });

    test("narrowed callers read not-found where they cannot read, and write nowhere", async () => {
      const { routes, caller, close } = makeFixture(kind);
      try {
        const fixture = { routes, caller, close };
        const root = await post(fixture, "theirs", { channel: "dev" });
        await post(fixture, "secret", { channel: "secret" });

        const narrow = narrowedReader();
        const seen = await routes.message(narrow, { id: root }, signal());
        expect(seen.message.id).toBe(root);

        await refuses(
          routes.message(narrow, { id: "2" }, signal()),
          404,
          "message_not_found",
        );
        const feed = await routes.channelMessages(
          narrow,
          { channel: "secret" },
          signal(),
        );
        expect(feed.messages).toEqual([]);

        await refuses(
          routes.post(narrow, { channel: "dev", text: "nope" }, signal()),
          403,
          "forbidden",
        );
        await refuses(
          routes.edit(narrow, { id: root, text: "hijacked" }, signal()),
          403,
          "forbidden",
        );
        await refuses(
          routes.delete(narrow, { id: root }, signal()),
          403,
          "forbidden",
        );
      } finally {
        close();
      }
    });

    test("an author narrowed to read cannot edit or delete their own message", async () => {
      const { routes, caller, close } = makeFixture(kind);
      try {
        const fixture = { routes, caller, close };
        const root = await post(fixture, "mine to keep", { channel: "dev" });
        const narrow = narrowedAuthor();

        // The narrowed token still writes as the author and can read the message.
        const seen = await routes.message(narrow, { id: root }, signal());
        expect(seen.message.id).toBe(root);

        await refuses(
          routes.edit(
            narrow,
            { id: root, text: "edited by a read-only author" },
            signal(),
          ),
          403,
          "forbidden",
        );
        await refuses(
          routes.delete(narrow, { id: root }, signal()),
          403,
          "forbidden",
        );

        // Neither refused attempt landed.
        const untouched = await routes.message(caller, { id: root }, signal());
        expect(untouched.message).toMatchObject({
          text: "mine to keep",
          deleted: false,
          revision: 1,
        });

        // A post-permitted author still edits and deletes their own message.
        await routes.edit(
          caller,
          { id: root, text: "edited", revision: 1 },
          signal(),
        );
        await routes.delete(caller, { id: root, revision: 2 }, signal());
        const gone = await routes.message(caller, { id: root }, signal());
        expect(gone.message).toMatchObject({ text: "", deleted: true });
      } finally {
        close();
      }
    });

    test("unknown ids answer message_not_found from the backend", async () => {
      const { routes, caller, close } = makeFixture(kind);
      try {
        await refuses(
          routes.message(caller, { id: "no-such-message" }, signal()),
          404,
          "message_not_found",
        );
        await refuses(
          routes.message(caller, { id: "999" }, signal()),
          404,
          "message_not_found",
        );
        await refuses(
          routes.edit(caller, { id: "999", text: "x" }, signal()),
          404,
          "message_not_found",
        );
        await refuses(
          routes.react(caller, { id: "999", emoji: "eyes" }, signal()),
          404,
          "message_not_found",
        );
        await refuses(
          routes.label(caller, { id: "999", set: { a: "" } }, signal()),
          404,
          "message_not_found",
        );
        await refuses(
          routes.delete(caller, { id: "999" }, signal()),
          404,
          "message_not_found",
        );
      } finally {
        close();
      }
    });

    test("cursors round-trip, and garbage refuses as invalid_cursor", async () => {
      const { routes, caller, close } = makeFixture(kind);
      try {
        const fixture = { routes, caller, close };
        const roots: string[] = [];
        for (const text of ["one", "two", "three"]) {
          roots.push(await post(fixture, text, { channel: "dev" }));
        }

        // The channel feed answers its newest messages oldest first, and reads
        // on from a cursor of its own.
        const newest = await routes.channelMessages(
          caller,
          { channel: "dev", limit: 2 },
          signal(),
        );
        expect(newest.messages.map((message) => message.text)).toEqual([
          "two",
          "three",
        ]);
        expect(newest.cursor).toBe(roots[2]!);
        const afterNewest = await routes.channelMessages(
          caller,
          { channel: "dev", after: newest.cursor },
          signal(),
        );
        expect(afterNewest.messages).toEqual([]);
        const onward = await routes.channelMessages(
          caller,
          { channel: "dev", after: "0", limit: 2 },
          signal(),
        );
        expect(onward.messages.map((message) => message.text)).toEqual([
          "one",
          "two",
        ]);
        expect(onward.cursor).toBe(roots[1]!);
        const rest = await routes.channelMessages(
          caller,
          { channel: "dev", after: onward.cursor },
          signal(),
        );
        expect(rest.messages.map((message) => message.text)).toEqual(["three"]);

        await refuses(
          routes.channelMessages(
            caller,
            { channel: "dev", after: "garbage!" },
            signal(),
          ),
          400,
          "invalid_cursor",
        );
        await refuses(
          routes.threads(
            caller,
            { channel: "dev", after: "garbage!" },
            signal(),
          ),
          400,
          "invalid_cursor",
        );
        await refuses(
          routes.threads(
            caller,
            { channel: "dev", before: "garbage!" },
            signal(),
          ),
          400,
          "invalid_cursor",
        );
        await refuses(
          routes.threads(
            caller,
            { channel: "dev", after: "1", before: "1" },
            signal(),
          ),
          400,
          "invalid_request",
        );

        // Threads page back through `older`, each page oldest-first.
        const first = await routes.threads(
          caller,
          { channel: "dev", limit: 2 },
          signal(),
        );
        expect(first.threads.map((thread) => thread.message.id)).toEqual([
          roots[1]!,
          roots[2]!,
        ]);
        expect(first.older).toBeString();
        const older = await routes.threads(
          caller,
          { channel: "dev", before: first.older ?? "" },
          signal(),
        );
        expect(older.threads.map((thread) => thread.message.id)).toEqual([
          roots[0]!,
        ]);
        expect(older.older).toBeNull();

        // A thread read without `after` answers its newest replies.
        const root = roots[0]!;
        const firstReply = await post(fixture, "r1", { re: root });
        const secondReply = await post(fixture, "r2", { re: root });
        const latest = await routes.message(
          caller,
          { id: root, limit: 1 },
          signal(),
        );
        expect(latest.replies.map((message) => message.id)).toEqual([
          secondReply,
        ]);
        const onwardReplies = await routes.message(
          caller,
          { id: root, after: firstReply },
          signal(),
        );
        expect(onwardReplies.replies.map((message) => message.id)).toEqual([
          secondReply,
        ]);
      } finally {
        close();
      }
    });

    test("channels page under a prefix, and createChannel makes one once", async () => {
      const { routes, caller, close } = makeFixture(kind);
      try {
        const fixture = { routes, caller, close };
        await post(fixture, "seeds dev", { channel: "dev" });
        await post(fixture, "seeds the child", { channel: "dev/inner" });

        const made = await routes.createChannel(
          caller,
          { path: "ops" },
          signal(),
        );
        expect(made.created).toBe(true);
        expect(made.channel).toMatchObject({
          path: "ops",
          messages: 0,
          threads: 0,
        });
        const again = await routes.createChannel(
          caller,
          { path: "ops" },
          signal(),
        );
        expect(again.created).toBe(false);
        const dev = await routes.createChannel(
          caller,
          { path: "dev" },
          signal(),
        );
        expect(dev.created).toBe(false);
        expect(dev.channel).toMatchObject({
          path: "dev",
          messages: 1,
          threads: 1,
        });

        await refuses(
          routes.createChannel(caller, { path: "Not A Channel" }, signal()),
          400,
          "invalid_request",
        );

        const seen: string[] = [];
        let after: string | undefined;
        for (;;) {
          const page = await routes.channels(
            caller,
            {
              prefix: "dev",
              limit: 1,
              ...(after === undefined ? {} : { after }),
            },
            signal(),
          );
          seen.push(...page.channels.map((channel) => channel.path));
          if (page.next === null) break;
          after = page.next;
        }
        expect(seen).toEqual(["dev", "dev/inner"]);
      } finally {
        close();
      }
    });

    test("actors list who the board has seen, by handle", async () => {
      const { routes, caller, close } = makeFixture(kind);
      try {
        const fixture = { routes, caller, close };
        await post(fixture, "by ada", { channel: "dev" });
        await post(fixture, "by bob", { channel: "dev", caller: bobCaller() });
        const answer = await routes.actors(caller, {}, signal());
        const ids = answer.actors.map((actor) => actor.id);
        expect(ids).toContain("agent:ada");
        expect(ids).toContain("agent:bob");
        const handles = answer.actors.map((actor) => actor.handle);
        expect([...handles].sort()).toEqual(handles);
      } finally {
        close();
      }
    });

    test("threads carry each thread's reply count and latest reply, under a label", async () => {
      const { routes, caller, close } = makeFixture(kind);
      try {
        const fixture = { routes, caller, close };
        const root = await post(fixture, "a thread", {
          channel: "dev",
          labels: { conformance: "abc" },
        });
        const reply = await post(fixture, "a reply", { re: root });
        await post(fixture, "an unlabeled thread", { channel: "dev" });

        const found = await routes.threads(
          caller,
          { channel: "dev", label: [["conformance", ["abc"]]] },
          signal(),
        );
        expect(found.threads).toHaveLength(1);
        expect(found.threads[0]).toMatchObject({ replies: 1 });
        expect(found.threads[0]?.last?.id).toBe(reply);
        expect(found.threads[0]?.message.id).toBe(root);

        // Threads list oldest-first within the page, each with its count and latest reply.
        const all = await routes.threads(caller, { channel: "dev" }, signal());
        expect(all.threads.map((thread) => thread.message.id)).toEqual([
          root,
          "3",
        ]);
        expect(all.older).toBeNull();
      } finally {
        close();
      }
    });

    test("bare-label thread queries match threads carrying the label with any value and exclude unlabeled ones", async () => {
      const { routes, caller, close } = makeFixture(kind);
      try {
        const fixture = { routes, caller, close };
        const bare = await post(fixture, "bare urgent", {
          channel: "dev",
          labels: { urgent: "" },
        });
        const valued = await post(fixture, "valued urgent", {
          channel: "dev",
          labels: { urgent: "high" },
        });
        const absent = await post(fixture, "not urgent", {
          channel: "dev",
          labels: { other: "x" },
        });

        const found = await routes.threads(
          caller,
          { channel: "dev", label: [["urgent", null]] },
          signal(),
        );
        const ids = found.threads.map((thread) => thread.message.id);
        expect(ids).toContain(bare);
        expect(ids).toContain(valued);
        expect(ids).not.toContain(absent);
        expect(ids).toHaveLength(2);

        const protoKey = await routes.threads(
          caller,
          { channel: "dev", label: [["constructor", null]] },
          signal(),
        );
        expect(protoKey.threads).toEqual([]);
      } finally {
        close();
      }
    });

    test("the board's bounds answer typed 4xx", async () => {
      const { routes, caller, close } = makeFixture(kind);
      try {
        const fixture = { routes, caller, close };
        await post(fixture, "seeds dev", { channel: "dev" });
        await refuses(
          routes.post(caller, { channel: "dev", text: "" }, signal()),
          400,
          "invalid_request",
        );
        await refuses(
          routes.post(
            caller,
            { channel: "dev", text: "x".repeat(10_001) },
            signal(),
          ),
          400,
          "text_too_long",
        );
        const fits = await routes.post(
          caller,
          { channel: "dev", text: "x".repeat(10_000) },
          signal(),
        );
        expect(fits.message.id).toBeString();
        await refuses(
          routes.post(
            caller,
            {
              channel: "dev",
              text: "heavy",
              labels: { big: "y".repeat(8 * 1024 * 1024) },
            },
            signal(),
          ),
          400,
          "too_large",
        );
        await refuses(
          routes.post(caller, { text: "no channel" }, signal()),
          400,
          "invalid_request",
        );
        await refuses(
          routes.post(
            caller,
            { channel: "dev", re: "1", text: "both" },
            signal(),
          ),
          400,
          "invalid_request",
        );
        await refuses(
          routes.post(
            caller,
            { channel: "dev", after: "1", text: "root with after" },
            signal(),
          ),
          400,
          "invalid_request",
        );
      } finally {
        close();
      }
    });
  });
}

describe("the threads routes across a restart", () => {
  test("a reopened store reads everything it committed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "board-routes-restart-"));
    const path = join(dir, "board.db");
    try {
      const first = new BoardStore(new ShimStorage(path), { now: clock });
      const opened = createThreadsRoutes(first);
      const caller = adaCaller();
      const root = (
        await opened.post(
          caller,
          { channel: "dev", text: "durable", id: "op-keep" },
          signal(),
        )
      ).message.id;
      await opened.post(caller, { re: root, text: "kept too" }, signal());
      first.close();

      const reopenedStore = new BoardStore(new ShimStorage(path), {
        now: clock,
      });
      const routes = createThreadsRoutes(reopenedStore);
      const thread = await routes.message(caller, { id: root }, signal());
      expect(thread.message.text).toBe("durable");
      expect(thread.replies.map((message) => message.text)).toEqual([
        "kept too",
      ]);
      const found = await routes.posted(caller, { id: "op-keep" }, signal());
      expect(found.message.id).toBe(root);
      reopenedStore.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cross-channel search, subtree patterns, and thread filters", () => {
  test("respects readable access on cross-channel and subtree queries, and filters by text, by, mentions, from, and re", async () => {
    const store = new BoardStore(new ShimStorage(":memory:"), { now: clock });
    try {
      const routes = createThreadsRoutes(store);
      const ada = adaCaller();
      const grace: VerifiedCaller = {
        identity: {
          principal: {
            id: "vercel:user:grace",
            kind: "person",
            handle: "grace",
            expiresAt: null,
            access: FULL_ACCESS.narrow(compileAccess({ "work/": "all" })),
          },
          author: {
            actor: "vercel:user:grace",
            principal: "vercel:user:grace",
            profile: null,
          },
          actor: {
            id: "vercel:user:grace",
            kind: "person",
            handle: "grace",
            name: "Grace",
            avatar: null,
          },
        },
        origin: {},
      };
      const adaAgent: VerifiedCaller = {
        identity: {
          principal: {
            id: "prj_run",
            kind: "deployment",
            handle: "run",
            expiresAt: null,
            access: FULL_ACCESS,
          },
          author: {
            actor: "agent:ada+bot",
            principal: "prj_run",
            profile: "bot",
          },
          actor: {
            id: "agent:ada+bot",
            kind: "agent",
            handle: "ada/bot",
            name: "Ada Bot",
            avatar: null,
          },
        },
        origin: {},
      };

      const pubRoot = (
        await routes.post(
          ada,
          {
            channel: "work",
            text: "needle in work root",
            labels: { kind: "release" },
          },
          signal(),
        )
      ).message;
      const pubReply = (
        await routes.post(
          adaAgent,
          {
            re: pubRoot.id,
            text: "needle by agent mentioning @grace/ci and `ignored @nobody`",
          },
          signal(),
        )
      ).message;
      const subRoot = (
        await routes.post(
          grace,
          {
            channel: "work/sub",
            text: "needle in subtree mentioning @[agent:ada+unknown]",
          },
          signal(),
        )
      ).message;
      const secretRoot = (
        await routes.post(
          ada,
          {
            channel: "secret",
            text: "needle in secret channel",
          },
          signal(),
        )
      ).message;

      // Cross-channel search respects readable access.
      const adaAll = await routes.threads(ada, { text: "needle" }, signal());
      expect(adaAll.threads.map((t) => t.message.id)).toEqual([
        pubRoot.id,
        subRoot.id,
        secretRoot.id,
      ]);
      const graceAll = await routes.threads(
        grace,
        { text: "needle" },
        signal(),
      );
      expect(graceAll.threads.map((t) => t.message.id)).toEqual([
        pubRoot.id,
        subRoot.id,
      ]);

      // Channel subtree pattern `work/`.
      const subtree = await routes.threads(
        ada,
        { channel: "work/", text: "needle" },
        signal(),
      );
      expect(subtree.threads.map((t) => t.message.id)).toEqual([
        pubRoot.id,
        subRoot.id,
      ]);

      // `by: "me"` matches only caller's own actor, not their profiles; trailing `/` includes profiles.
      const byMe = await routes.threads(
        ada,
        { channel: "work", by: "me", text: "by agent" },
        signal(),
      );
      expect(byMe.threads).toEqual([]);
      const bySubtree = await routes.threads(
        ada,
        { channel: "work", by: "ada/", text: "by agent" },
        signal(),
      );
      expect(bySubtree.threads.map((t) => t.message.id)).toEqual([pubRoot.id]);

      // `mentions` exact vs trailing `/` (including unknown agents under a known actor ID).
      const mentionExact = await routes.threads(
        ada,
        { channel: "work/", mentions: "ada" },
        signal(),
      );
      expect(mentionExact.threads).toEqual([]);
      const mentionSubtree = await routes.threads(
        ada,
        { channel: "work/", mentions: "ada/" },
        signal(),
      );
      expect(mentionSubtree.threads.map((t) => t.message.id)).toEqual([
        subRoot.id,
      ]);
      const mentionInCode = await routes.threads(
        ada,
        { channel: "work/", mentions: "nobody" },
        signal(),
      );
      expect(mentionInCode.threads).toEqual([]);

      // `from: "board"` matches board-authored messages and rejects other sync keys.
      const fromBoard = await routes.threads(
        ada,
        { channel: "work", from: "board", text: "needle" },
        signal(),
      );
      expect(fromBoard.threads.map((t) => t.message.id)).toEqual([pubRoot.id]);
      const fromSlack = await routes.threads(
        ada,
        { channel: "work", from: "slack", text: "needle" },
        signal(),
      );
      expect(fromSlack.threads).toEqual([]);

      // `re` targeting a single reply only checks that reply, not siblings.
      const reReplyHit = await routes.threads(
        ada,
        { re: pubReply.id, text: "by agent" },
        signal(),
      );
      expect(reReplyHit.threads.map((t) => t.message.id)).toEqual([pubRoot.id]);
      const reReplyMiss = await routes.threads(
        ada,
        { re: pubReply.id, text: "work root" },
        signal(),
      );
      expect(reReplyMiss.threads).toEqual([]);

      // `after` accepts a message ID and reads active threads oldest-first.
      const afterPub = await routes.threads(
        ada,
        { channel: "work/", text: "needle", after: pubRoot.id },
        signal(),
      );
      expect(afterPub.threads.map((t) => t.message.id)).toEqual([
        pubRoot.id,
        subRoot.id,
      ]);
    } finally {
      store.close();
    }
  });
});

describe("per-message caps and canonical refs", () => {
  const LABELS_MAX = 64;
  const REACTIONS_MAX = 50;
  const labelsNamed = (count: number): Record<string, string> => {
    const labels: Record<string, string> = {};
    for (let at = 0; at < count; at++) labels[`l${at}`] = "";
    return labels;
  };

  test("a post carries 64 labels at most", async () => {
    const fixture = makeFixture("memory");
    const { routes, caller, close } = fixture;
    try {
      await refuses(
        routes.post(
          caller,
          { channel: "dev", text: "too many", labels: labelsNamed(65) },
          signal(),
        ),
        400,
        "too_many_labels",
      );
      const root = await post(fixture, "at the cap", {
        channel: "dev",
        labels: labelsNamed(LABELS_MAX),
      });
      const read = (await routes.message(caller, { id: root }, signal()))
        .message;
      expect(Object.keys(read.labels)).toHaveLength(LABELS_MAX);
      await refuses(
        routes.post(
          caller,
          { re: root, text: "a reply", labels: labelsNamed(65) },
          signal(),
        ),
        400,
        "too_many_labels",
      );
    } finally {
      close();
    }
  });

  test("repeated label writes stop at the cap, and unsetting still works", async () => {
    const fixture = makeFixture("memory");
    const { routes, caller, close } = fixture;
    try {
      const root = await post(fixture, "labelled", { channel: "dev" });
      for (let at = 0; at < LABELS_MAX; at++) {
        await routes.label(
          caller,
          { id: root, set: { [`l${at}`]: "" } },
          signal(),
        );
      }
      await refuses(
        routes.label(caller, { id: root, set: { extra: "" } }, signal()),
        400,
        "too_many_labels",
      );
      await refuses(
        routes.label(
          caller,
          {
            id: root,
            unset: Array.from({ length: 65 }, (_, at) => `l${at}`),
          },
          signal(),
        ),
        400,
        "too_many_labels",
      );
      await refuses(
        routes.label(caller, { id: root, set: labelsNamed(65) }, signal()),
        400,
        "too_many_labels",
      );
      await routes.label(
        caller,
        { id: root, set: { extra: "" }, unset: ["l0"] },
        signal(),
      );
      const read = (await routes.message(caller, { id: root }, signal()))
        .message;
      expect(Object.keys(read.labels)).toHaveLength(LABELS_MAX);
      expect(read.labels.extra).toBe("");
      expect(read.labels.l0).toBeUndefined();
    } finally {
      close();
    }
  });

  test("label writes that merge past the payload guard answer 400 too_large", async () => {
    const fixture = makeFixture("memory");
    const { routes, caller, close } = fixture;
    try {
      const root = await post(fixture, "heavy", { channel: "dev" });
      const chunk = "v".repeat(2 * 1024 * 1024);
      for (const name of ["a", "b", "c"]) {
        await routes.label(
          caller,
          { id: root, set: { [name]: chunk } },
          signal(),
        );
      }
      await refuses(
        routes.label(caller, { id: root, set: { d: chunk } }, signal()),
        400,
        "too_large",
      );
      const read = (await routes.message(caller, { id: root }, signal()))
        .message;
      expect(Object.keys(read.labels)).toEqual(["a", "b", "c"]);
    } finally {
      close();
    }
  });

  test("the 51st distinct reaction is refused while a held emoji still toggles", async () => {
    const fixture = makeFixture("memory");
    const { routes, caller, close } = fixture;
    try {
      const root = await post(fixture, "popular", { channel: "dev" });
      for (let at = 0; at < REACTIONS_MAX; at++) {
        await routes.react(caller, { id: root, emoji: `e${at}` }, signal());
      }
      await refuses(
        routes.react(caller, { id: root, emoji: "one_more" }, signal()),
        400,
        "too_many_reactions",
      );
      await routes.react(bobCaller(), { id: root, emoji: "e0" }, signal());
      await routes.react(
        bobCaller(),
        { id: root, emoji: "e0", remove: true },
        signal(),
      );
      await routes.react(
        caller,
        { id: root, emoji: "e1", remove: true },
        signal(),
      );
      await routes.react(caller, { id: root, emoji: "one_more" }, signal());
      const read = (await routes.message(caller, { id: root }, signal()))
        .message;
      expect(Object.keys(read.reactions)).toHaveLength(REACTIONS_MAX);
      expect(read.reactions.e0).toEqual(["agent:ada"]);
      expect(read.reactions.one_more).toEqual(["agent:ada"]);
      expect(read.reactions.e1).toBeUndefined();
    } finally {
      close();
    }
  });

  test("a ref with a leading zero names no message", async () => {
    const fixture = makeFixture("memory");
    const { routes, caller, close } = fixture;
    try {
      const root = await post(fixture, "root", { channel: "dev" });
      await refuses(
        routes.post(caller, { re: `0${root}`, text: "reply" }, signal()),
        404,
        "message_not_found",
      );
      await refuses(
        routes.message(caller, { id: `0${root}` }, signal()),
        404,
        "message_not_found",
      );
      await refuses(
        routes.post(
          caller,
          { re: "9007199254740993", text: "reply" },
          signal(),
        ),
        404,
        "message_not_found",
      );
    } finally {
      close();
    }
  });

  test("a reply retried with its id replays, to the root and to a reply alike", async () => {
    const fixture = makeFixture("memory");
    const { routes, caller, close } = fixture;
    try {
      const root = await post(fixture, "root", { channel: "dev" });
      const first = await post(fixture, "to the root", { re: root, id: "r-1" });
      expect(await post(fixture, "to the root", { re: root, id: "r-1" })).toBe(
        first,
      );
      const second = await post(fixture, "to the reply", {
        re: first,
        id: "r-2",
      });
      expect(
        await post(fixture, "to the reply", { re: first, id: "r-2" }),
      ).toBe(second);
      const thread = await routes.message(caller, { id: second }, signal());
      expect(
        thread.replies.map((reply) => [reply.id, reply.re, reply.replyTo]),
      ).toEqual([
        [first, root, null],
        [second, root, first],
      ]);
      // The same id aimed at a different message is still a different write.
      await refuses(
        routes.post(caller, { re: root, id: "r-2", text: "moved" }, signal()),
        409,
        "duplicate_id",
      );
    } finally {
      close();
    }
  });

  test("a self caller's can that does not parse is 400 invalid_scope", async () => {
    const { routes, close } = makeFixture("memory");
    try {
      const malformed: SelfCaller = {
        self: null,
        can: "not a can",
        origin: {},
      };
      await refuses(
        routes.post(malformed, { channel: "dev", text: "hello" }, signal()),
        400,
        "invalid_scope",
      );
      await refuses(
        routes.threads(malformed, { channel: "dev" }, signal()),
        400,
        "invalid_scope",
      );
    } finally {
      close();
    }
  });
});
