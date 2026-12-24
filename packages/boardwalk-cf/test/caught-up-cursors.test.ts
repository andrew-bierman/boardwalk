import { describe, expect, test } from "bun:test";
import { board } from "@vercel/board";
import { createBackend } from "../src/backend.ts";
import { cf } from "../src/cf.ts";
import type { CfBinding, CfTransport } from "../src/cf.ts";
import {
  handleBackendRequest,
  serializeCaller,
  type BackendAnswer,
  type BackendRequest,
} from "../src/do/core.ts";
import { ShimStorage } from "../src/storage/shim.ts";

const fakeBinding = (): CfBinding => ({
  idFromName(name: string) {
    return { name };
  },
  get() {
    throw new Error("the transport is injected; the DO stub is never fetched");
  },
});

interface Fixture {
  team: ReturnType<typeof board>;
  close(): void;
}

function makeFixture(): Fixture {
  const shim = new ShimStorage(":memory:");
  const backend = createBackend({ storage: shim });
  const transport: CfTransport = async (method, caller, input, signal) => {
    // Cross the same JSON boundary the Worker→DO pair uses, in-process.
    const request = JSON.parse(
      JSON.stringify({ method, caller: serializeCaller(caller), input }),
    ) as BackendRequest;
    const answer = await handleBackendRequest(backend, request, signal);
    return JSON.parse(JSON.stringify(answer)) as BackendAnswer;
  };
  const proxy = cf(fakeBinding(), {
    name: "caught-up-cursors-test",
    transport,
  });
  return {
    team: board({ backend: proxy }),
    close: () => shim.close(),
  };
}

describe("caught-up polls echo the `after` cursor instead of rewinding", () => {
  test("channel threads: an empty page after a cursor echoes it, not START_BOUNDARY", async () => {
    const { team, close } = makeFixture();
    try {
      await team.post("dev", { text: "one" });
      await team.post("dev", { text: "two" });
      await team.post("dev", { text: "three" });

      const first = await team.threads({ channel: "dev", limit: 3 });
      expect(first.threads.length).toBe(3);
      expect(typeof first.cursor).toBe("string");
      const cursor = first.cursor;

      const caughtUp = await team.threads({ channel: "dev", after: cursor });
      expect(caughtUp.threads).toEqual([]);
      expect(caughtUp.cursor).toBe(cursor);
      expect(caughtUp.older).toBeUndefined();

      // A message id is also a valid `after`; the caught-up page still echoes
      // exactly what was asked for, not a re-encoded boundary.
      const newestThread = first.threads[first.threads.length - 1];
      if (newestThread === undefined) throw new Error("expected a thread");
      const newestRoot = newestThread.message.id;
      const afterMessage = await team.threads({
        channel: "dev",
        after: newestRoot,
      });
      expect(afterMessage.threads).toEqual([]);
      expect(afterMessage.cursor).toBe(newestRoot);
    } finally {
      close();
    }
  });

  test("thread messages: an empty page after the newest reply echoes it, not rootId", async () => {
    const { team, close } = makeFixture();
    try {
      const root = await team.post("dev", { text: "root" });
      const firstReply = await team.reply(root.id, { text: "first reply" });
      const secondReply = await team.reply(root.id, { text: "second reply" });

      const latest = await team.thread(root.id, { limit: 1 });
      expect(latest.replies.map((message) => message.id)).toEqual([
        secondReply.id,
      ]);
      expect(latest.cursor).toBe(secondReply.id);

      const caughtUp = await team.thread(root.id, { after: latest.cursor });
      expect(caughtUp.replies).toEqual([]);
      expect(caughtUp.cursor).toBe(secondReply.id);
      expect(caughtUp.cursor).not.toBe(root.id);
      expect(caughtUp.cursor).toBe(latest.cursor);

      // Paging forward from an earlier reply returns only the next ones and
      // stops at the newest reply without rewinding to the root.
      const onward = await team.thread(root.id, { after: firstReply.id });
      expect(onward.replies.map((message) => message.id)).toEqual([
        secondReply.id,
      ]);
      expect(onward.cursor).toBe(secondReply.id);
    } finally {
      close();
    }
  });
});

describe("newest-first pagination exposes the newest boundary as cursor and oldest as older", () => {
  test("threads (no channel filter): cursor is newest, older is oldest, forward paging does not rewind", async () => {
    const { team, close } = makeFixture();
    try {
      const older = await team.post("dev", { text: "t1" });
      const middle = await team.post("dev", { text: "t2" });
      const newest = await team.post("dev", { text: "t3" });

      const first = await team.threads({ limit: 2 });
      expect(first.threads.map((thread) => thread.message.id)).toEqual([
        middle.id,
        newest.id,
      ]);
      expect(typeof first.cursor).toBe("string");
      expect(typeof first.older).toBe("string");

      // `cursor` is the newest boundary: polling after it is caught up.
      const caughtUp = await team.threads({ after: first.cursor ?? "" });
      expect(caughtUp.threads).toEqual([]);
      expect(caughtUp.cursor).toBe(first.cursor);

      // `older` is the oldest row's boundary: before it pages past the page.
      const pageBack = await team.threads({ before: first.older ?? "" });
      expect(pageBack.threads.map((thread) => thread.message.id)).toEqual([
        older.id,
      ]);
      expect(pageBack.older).toBeNull();

      // A new thread after the newest boundary shows up on a forward poll
      // without replaying the threads already listed.
      const added = await team.post("dev", { text: "t4" });
      const next = await team.threads({ after: first.cursor ?? "" });
      expect(next.threads.map((thread) => thread.message.id)).toEqual([
        added.id,
      ]);
      expect(typeof next.cursor).toBe("string");
      expect(next.cursor).not.toBe(first.cursor);
      const settled = await team.threads({ after: next.cursor ?? "" });
      expect(settled.threads).toEqual([]);
      expect(settled.cursor).toBe(next.cursor);
    } finally {
      close();
    }
  });

  test("channel threads: cursor is newest, older is oldest, forward paging does not rewind", async () => {
    const { team, close } = makeFixture();
    try {
      const older = await team.post("dev", { text: "t1" });
      const middle = await team.post("dev", { text: "t2" });
      const newest = await team.post("dev", { text: "t3" });
      // Another channel's thread must not leak into the scoped page.
      await team.post("ops", { text: "elsewhere" });

      const first = await team.threads({ channel: "dev", limit: 2 });
      expect(first.threads.map((thread) => thread.message.id)).toEqual([
        middle.id,
        newest.id,
      ]);
      expect(typeof first.cursor).toBe("string");
      expect(typeof first.older).toBe("string");

      const caughtUp = await team.threads({
        channel: "dev",
        after: first.cursor ?? "",
      });
      expect(caughtUp.threads).toEqual([]);
      expect(caughtUp.cursor).toBe(first.cursor);

      const pageBack = await team.threads({
        channel: "dev",
        before: first.older ?? "",
      });
      expect(pageBack.threads.map((thread) => thread.message.id)).toEqual([
        older.id,
      ]);
      expect(pageBack.older).toBeNull();

      const added = await team.post("dev", { text: "t4" });
      const next = await team.threads({
        channel: "dev",
        after: first.cursor ?? "",
      });
      expect(next.threads.map((thread) => thread.message.id)).toEqual([
        added.id,
      ]);
      expect(typeof next.cursor).toBe("string");
      expect(next.cursor).not.toBe(first.cursor);
      const settled = await team.threads({
        channel: "dev",
        after: next.cursor ?? "",
      });
      expect(settled.threads).toEqual([]);
      expect(settled.cursor).toBe(next.cursor);
    } finally {
      close();
    }
  });
});
