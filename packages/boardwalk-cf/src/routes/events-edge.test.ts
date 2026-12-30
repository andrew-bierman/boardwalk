import { describe, expect, test } from "bun:test";
import type { Caller } from "@vercel/board";
import { createEventsRoutes } from "./events.ts";
import { createWaiters } from "../events/waiters.ts";
import type { AuthorBlob } from "../model/types.ts";
import { ShimStorage } from "../storage/shim.ts";
import { BoardStore } from "../store/store.ts";

const AUTHOR: AuthorBlob = {
  by: { actor: "ada", principal: "prj_1", profile: null },
  view: { kind: "person", handle: "ada", name: "Ada", avatar: null },
};
const CALLER: Caller = { self: null, origin: {} };
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function fixture() {
  const store = new BoardStore(new ShimStorage(":memory:"));
  const waiters = createWaiters({ cadenceMs: 20 });
  store.onCommit((seqs) => waiters.wake(seqs));
  const { events } = createEventsRoutes(store, waiters);
  return { store, waiters, events };
}

function post(store: BoardStore, text: string): string {
  const posted = store.post({ channel: "dev", text, author: AUTHOR });
  if (!posted.ok) throw new Error("fixture post failed");
  return posted.value.id;
}

describe("events edge cases", () => {
  test("reverse-tail boundaries and cursor monotonicity across writes", async () => {
    const { store, events } = fixture();
    try {
      for (let i = 0; i < 5; i++) post(store, `message ${i}`);
      const tail = await events(
        CALLER,
        { last: 2 },
        new AbortController().signal,
      );
      expect(tail.events).toHaveLength(2);
      expect(tail.events.map((e) => Number(e.cursor))).toEqual([4, 5]);
      expect(tail.cursor).toBe(String(store.journalHead()));

      const all = await events(
        CALLER,
        { last: 99 },
        new AbortController().signal,
      );
      expect(all.events.map((e) => Number(e.cursor))).toEqual([1, 2, 3, 4, 5]);

      const first = await events(
        CALLER,
        { after: "0" },
        new AbortController().signal,
      );
      expect(first.cursor).toBe("5");
      const extra = post(store, "after cursor");
      const next = await events(
        CALLER,
        { after: first.cursor },
        new AbortController().signal,
      );
      expect(next.events).toHaveLength(1);
      expect(next.events[0]?.type).toBe("message.posted");
      expect(next.events[0]?.message?.id).toBe(extra);
      expect(Number(next.cursor)).toBeGreaterThan(Number(first.cursor));
    } finally {
      store.close();
    }
  });

  test("truncated and malformed cursors are rejected, and aborts clean up holds", async () => {
    const { store, waiters, events } = fixture();
    try {
      for (const cursor of ["-1", "1.5", "01", "1 ", "x1", "1e3"]) {
        await expect(
          events(CALLER, { after: cursor }, new AbortController().signal),
        ).rejects.toMatchObject({ status: 400, code: "invalid_cursor" });
      }
      post(store, "held");
      const controller = new AbortController();
      const started = Date.now();
      const held = events(
        CALLER,
        { after: String(store.journalHead()), wait: 5 },
        controller.signal,
      );
      await sleep(40);
      expect(waiters.size).toBe(1);
      controller.abort();
      const page = await held;
      expect(page.events).toEqual([]);
      expect(page.cursor).toBe(String(store.journalHead()));
      expect(waiters.size).toBe(0);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      store.close();
    }
  });
});
