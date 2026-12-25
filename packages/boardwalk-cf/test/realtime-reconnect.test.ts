import { describe, expect, test } from "bun:test";
import type { BoardEventView, SelfCaller } from "@vercel/board";
import { createBackend } from "../src/backend.ts";
import { cf } from "../src/cf.ts";
import type { CfBinding, CfTransport } from "../src/cf.ts";
import {
  handleBackendRequest,
  serializeCaller,
  type BackendAnswer,
  type BackendRequest,
} from "../src/do/core.ts";

const fakeBinding = (): CfBinding => ({
  idFromName: (name) => ({ name }),
  get() {
    throw new Error("the transport is injected; the DO stub is never fetched");
  },
});

const FULL: SelfCaller = { self: null, origin: {} };
const signal = (): AbortSignal => new AbortController().signal;
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One board behind cf(): the real backend, reached through the core handler
 * with the request and the answer both crossing JSON, as the Worker→DO pair
 * carries them.
 */
function makeBoard(name: string): ReturnType<typeof cf> {
  const backend = createBackend();
  const transport: CfTransport = async (method, caller, input, sig) => {
    const request = JSON.parse(
      JSON.stringify({ method, caller: serializeCaller(caller), input }),
    ) as BackendRequest;
    const answer = await handleBackendRequest(backend, request, sig);
    return JSON.parse(JSON.stringify(answer)) as BackendAnswer;
  };
  return cf(fakeBinding(), { name, transport });
}

/** Posts a root and a reply in each named channel, `rounds` times over. */
async function write(
  board: ReturnType<typeof cf>,
  channels: readonly string[],
  rounds: number,
  pauseMs: number,
): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    for (const channel of channels) {
      const { message } = await board.post(
        FULL,
        { channel, text: `${channel} ${round}` },
        signal(),
      );
      await board.post(FULL, { re: message.id, text: "reply" }, signal());
    }
    if (pauseMs > 0) await sleep(pauseMs);
  }
}

/**
 * A client that keeps dropping: every `dropEvery`-th poll is abandoned
 * mid-hold, its answer never read, and the next one resumes from the cursor of
 * the last page the client did read.
 */
async function flakyClient(
  board: ReturnType<typeof cf>,
  caller: SelfCaller,
  options: { dropEvery: number; until: () => boolean },
): Promise<{ events: BoardEventView[]; cursor: string }> {
  const events: BoardEventView[] = [];
  let cursor = "0";
  let polls = 0;
  let idle = 0;
  while (idle < 2) {
    polls += 1;
    const controller = new AbortController();
    const dropped = polls % options.dropEvery === 0;
    if (dropped) setTimeout(() => controller.abort(), 5);
    let page: { events: BoardEventView[]; cursor: string } | null = null;
    try {
      page = await board.events(
        caller,
        { after: cursor, wait: 0.2, all: true },
        controller.signal,
      );
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    }
    // A dropped connection never delivers its answer, whatever it carried.
    if (controller.signal.aborted || page === null) continue;
    events.push(...page.events);
    cursor = page.cursor;
    idle = options.until() && page.events.length === 0 ? idle + 1 : 0;
  }
  return { events, cursor };
}

describe("a client that drops mid-poll and resumes from its last cursor", () => {
  test("reads every journal row exactly once, in order, however often it drops", async () => {
    const board = makeBoard("reconnect");
    let done = false;
    const clients = [2, 3, 5, 1_000].map((dropEvery) =>
      flakyClient(board, FULL, { dropEvery, until: () => done }),
    );
    await write(board, ["dev", "ops"], 8, 10);
    done = true;

    const head = (await board.events(FULL, { last: 1, all: true }, signal()))
      .cursor;
    expect(Number(head)).toBeGreaterThanOrEqual(32);
    const everySeq = Array.from({ length: Number(head) }, (_, i) =>
      String(i + 1),
    );
    for (const client of await Promise.all(clients)) {
      // No gap, no duplicate, no reordering: the feed is the journal.
      expect(client.events.map((event) => event.cursor)).toEqual(everySeq);
      expect(client.cursor).toBe(head);
    }
  });

  test("a narrowed client resuming across drops sees its channels' events and nothing else", async () => {
    const board = makeBoard("reconnect-narrowed");
    const narrowed: SelfCaller = {
      self: null,
      can: "dev/=read",
      origin: {},
    };
    let done = false;
    const watching = flakyClient(board, narrowed, {
      dropEvery: 2,
      until: () => done,
    });
    await write(board, ["dev", "secret", "dev/sub"], 5, 10);
    done = true;
    const seen = await watching;

    const all = await board.events(FULL, { after: "0", all: true }, signal());
    const head = all.cursor;
    const readable = all.events.filter((event) => {
      const channel =
        event.message?.channel ??
        (event.payload as { channel?: unknown }).channel;
      return (
        typeof channel === "string" &&
        (channel === "dev" || channel.startsWith("dev/"))
      );
    });
    expect(readable.length).toBeGreaterThanOrEqual(20);
    expect(seen.events.map((event) => event.cursor)).toEqual(
      readable.map((event) => event.cursor),
    );
    expect(JSON.stringify(seen.events)).not.toContain("secret");
    // The cursor still passes the rows it may not read: no rescans, no stall.
    expect(seen.cursor).toBe(head);
  });
});

describe("cursors a board did not hand out", () => {
  test("a cursor from a longer board, or from the future, clamps to the head and loses nothing after it", async () => {
    const long = makeBoard("long");
    const short = makeBoard("short");
    await write(long, ["dev"], 6, 0);
    await write(short, ["dev"], 1, 0);
    const foreign = (await long.events(FULL, { last: 1 }, signal())).cursor;
    const head = (await short.events(FULL, { last: 1 }, signal())).cursor;
    expect(Number(foreign)).toBeGreaterThan(Number(head));

    for (const after of [foreign, "9007199254740991"]) {
      const clamped = await short.events(FULL, { after }, signal());
      expect(clamped).toEqual({ events: [], cursor: head });
    }
    // A held read from a clamped cursor waits at the head like any other.
    const held = await short.events(
      FULL,
      { after: foreign, wait: 0.1 },
      signal(),
    );
    expect(held).toEqual({ events: [], cursor: head });

    const { message } = await short.post(
      FULL,
      { channel: "dev", text: "after the clamp" },
      signal(),
    );
    const next = await short.events(FULL, { after: head }, signal());
    expect(
      next.events
        .filter((event) => event.type === "message.posted")
        .map((event) => event.message?.id),
    ).toEqual([message.id]);
    expect(
      (await short.events(FULL, { after: next.cursor }, signal())).events,
    ).toEqual([]);
  });

  test("a malformed cursor is 400 invalid_cursor across the boundary, hint and all, for every caller", async () => {
    const board = makeBoard("malformed");
    await write(board, ["dev"], 1, 0);
    const narrowed: SelfCaller = { self: null, can: "dev/=read", origin: {} };
    for (const caller of [FULL, narrowed]) {
      for (const after of [
        "abc",
        "-1",
        "1.5",
        "01",
        " 1",
        "1e3",
        "9007199254740993",
        "MQ",
      ]) {
        const refusal = await board
          .events(caller, { after, wait: 60 }, signal())
          .then(
            () => null,
            (error: unknown) => error,
          );
        expect(refusal).toMatchObject({
          status: 400,
          code: "invalid_cursor",
          hint: expect.stringContaining("re-baseline"),
        });
      }
    }
    await expect(
      board.events(FULL, { last: 5, after: "1" }, signal()),
    ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    await expect(
      board.events(FULL, { last: 101 }, signal()),
    ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
  });
});
