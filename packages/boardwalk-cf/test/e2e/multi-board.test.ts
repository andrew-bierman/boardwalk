import { afterEach, describe, expect, test } from "bun:test";
import {
  codeOf,
  createStage,
  fingerprint,
  hold,
  isSettled,
  must,
  typesOf,
  within,
  WORKER_TOKEN,
  type Client,
  type Probe,
  type WireMessage,
  type WorkerHarness,
} from "./harness.ts";

const stage = createStage();
afterEach(() => stage.cleanup());

interface OpenBoard {
  client: Client;
  /** The transport calls that reached this board's own database. */
  probe: Probe;
}

/** Creates a board in the directory and finds the database its first request opened. */
async function openBoard(
  worker: WorkerHarness,
  slug: string,
): Promise<OpenBoard> {
  const made = await worker
    .client(WORKER_TOKEN)
    .post("/boards", { slug, title: `Board ${slug}` });
  expect(made.status).toBe(201);
  const before = new Set(worker.boards);
  const client = worker.client(WORKER_TOKEN, `/boards/${slug}`);
  expect((await client.me()).principal).toBe("vercel:user:operator");
  const opened = worker.boards.filter((name) => !before.has(name));
  expect(opened).toHaveLength(1);
  return { client, probe: worker.probe(opened[0] ?? "") };
}

describe("two boards on one server", () => {
  test("a write on one board never appears on the other's reads or feeds", async () => {
    const worker = await stage.worker();
    const alpha = await openBoard(worker, "alpha");
    const beta = await openBoard(worker, "beta");
    // Each board has a database of its own behind the one listener.
    expect(new Set(worker.boards).size).toBe(worker.boards.length);
    const alphaStart = await alpha.client.head();
    const betaStart = await beta.client.head();

    const root = await alpha.client.say("dev", "alpha only", {
      id: "shared-key",
    });
    const reply = await alpha.client.reply(root.id, "alpha reply");
    await alpha.client.write(`/messages/${root.id}/reactions`, {
      emoji: "eyes",
    });
    await alpha.client.write(`/messages/${root.id}/labels`, {
      set: { status: "open" },
    });
    const task = await alpha.client.write<{ task: WireMessage }>(
      "/tasks",
      { channel: "work", text: "alpha task" },
      201,
    );

    const onAlpha = await alpha.client.drain(alphaStart);
    expect(typesOf(onAlpha.events)).toEqual([
      "message.posted",
      "message.posted",
      "reaction.added",
      "labels.changed",
      "task.created",
    ]);

    // Beta has heard nothing, lists nothing, and finds none of alpha's ids or keys.
    expect((await beta.client.drain(betaStart, { all: true })).events).toEqual(
      [],
    );
    expect(await beta.client.head()).toBe(betaStart);
    for (const read of await Promise.all([
      beta.client.get("/messages", { channel: "dev" }),
      beta.client.get("/threads"),
      beta.client.get("/channels"),
      beta.client.get("/tasks", { state: "all" }),
      beta.client.get("/events", { last: 50 }),
      beta.client.get(`/messages/${root.id}`),
      beta.client.get(`/messages/${reply.id}`),
      beta.client.get(`/messages/${task.task.id}`),
      beta.client.get("/posts/shared-key"),
    ])) {
      expect(read.text).not.toContain("alpha");
    }
    const missing = await beta.client.get(`/messages/${root.id}`);
    expect(missing.status).toBe(404);
    expect(codeOf(missing)).toBe("message_not_found");
    const claim = await beta.client.post(`/tasks/${task.task.id}/claim`, {});
    expect(claim.status).toBe(404);

    // The same ids and the same client key mean something else on beta, and beta's writes stay there.
    const other = await beta.client.say("dev", "beta only", {
      id: "shared-key",
    });
    expect(other.text).toBe("beta only");
    expect((await beta.client.thread(other.id)).replies).toEqual([]);
    const onBeta = await beta.client.drain(betaStart);
    expect(onBeta.events.map((event) => event.message?.text)).toEqual([
      "beta only",
    ]);
    expect((await alpha.client.drain(onAlpha.cursor)).events).toEqual([]);
    expect(fingerprint((await alpha.client.drain(alphaStart)).events)).toEqual(
      fingerprint(onAlpha.events),
    );
    const alphaDev = await alpha.client.channel("dev");
    expect(alphaDev.messages.map((message) => message.text)).toEqual([
      "alpha only",
      "alpha reply",
    ]);
    expect(
      (await alpha.client.read<{ message: WireMessage }>("/posts/shared-key"))
        .message.text,
    ).toBe("alpha only");
  });

  test("a poll held on one board sleeps through the other's writes and wakes on its own", async () => {
    const worker = await stage.worker();
    const alpha = await openBoard(worker, "alpha");
    const beta = await openBoard(worker, "beta");
    const betaStart = await beta.client.head();

    const controller = stage.controller();
    const poll = hold(
      beta.client.events({ after: betaStart, wait: 25 }, controller.signal),
    );
    await beta.probe.held("events");

    const alphaStart = await alpha.client.head();
    for (let turn = 0; turn < 5; turn++) {
      await alpha.client.say("dev", `alpha ${turn}`);
    }
    // Alpha's readers have all five; beta's held poll is still waiting.
    expect((await alpha.client.drain(alphaStart)).events).toHaveLength(5);
    expect(await isSettled(poll)).toBe(false);
    expect(beta.probe.inflight("events")).toBe(1);

    const own = await beta.client.say("dev", "beta wakes");
    const woke = must(await within(poll, 10_000, "beta's poll"), 200, "poll");
    expect(woke.events.map((event) => event.message?.id)).toEqual([own.id]);
    expect(woke.events[0]?.message?.text).toBe("beta wakes");
  });

  test("a board that was never created is not served, and one bearer does not open the server to another", async () => {
    const worker = await stage.worker();
    const alpha = await openBoard(worker, "alpha");
    await alpha.client.say("dev", "alpha only");
    const boards = worker.boards.length;

    const unknown = worker.client(WORKER_TOKEN, "/boards/ghost");
    for (const reply of [
      await unknown.get("/me"),
      await unknown.get("/events"),
      await unknown.post("/messages", {
        channel: "dev",
        text: "into the void",
      }),
    ]) {
      expect(reply.status).toBe(404);
      expect(codeOf(reply)).toBe("board_not_found");
    }
    // Asking for a board that does not exist opens no database for it.
    expect(worker.boards).toHaveLength(boards);

    for (const stranger of [worker.client(null), worker.client("wrong")]) {
      for (const path of [
        "/boards/alpha/messages?channel=dev",
        "/boards/alpha/events",
        "/boards",
        "/boards/alpha/inspect",
      ]) {
        const refused = await stranger.get(path);
        expect(refused.status).toBe(401);
        expect(refused.text).not.toContain("alpha only");
      }
      const made = await stranger.post("/boards", {
        slug: "mine",
        title: "Mine",
      });
      expect(made.status).toBe(401);
    }
    const again = await worker
      .client(WORKER_TOKEN)
      .post("/boards", { slug: "alpha", title: "Alpha again" });
    expect(again.status).toBeGreaterThanOrEqual(400);
    // The board that was there is untouched by any of it.
    expect((await alpha.client.channel("dev")).messages).toHaveLength(1);
  });

  test("each board's inspector page proxies to its own board and no other", async () => {
    const worker = await stage.worker();
    const alpha = await openBoard(worker, "alpha");
    const beta = await openBoard(worker, "beta");
    await alpha.client.say("dev", "alpha only");
    await beta.client.say("dev", "beta only");

    const page = (slug: string): Client =>
      worker.client(WORKER_TOKEN, `/boards/${slug}/inspect`).with({
        "x-inspect-token": "page",
        "sec-fetch-site": "same-origin",
        origin: worker.url,
        "x-board-profile": "inspector",
      });
    for (const [slug, mine, theirs] of [
      ["alpha", "alpha only", "beta only"],
      ["beta", "beta only", "alpha only"],
    ] as const) {
      const shell = await worker
        .client(WORKER_TOKEN)
        .get(`/boards/${slug}/inspect`);
      expect(shell.status).toBe(200);
      expect(shell.headers.get("content-security-policy")).toContain(
        "default-src 'none'",
      );
      expect(shell.text).toContain(
        `<meta name="inspect-base" content="/boards/${slug}/inspect">`,
      );
      const listed = await page(slug).get("/board/messages", {
        channel: "dev",
      });
      expect(listed.status).toBe(200);
      expect(listed.text).toContain(mine);
      expect(listed.text).not.toContain(theirs);
    }

    // A write through alpha's page lands on alpha and wakes nobody on beta.
    const betaStart = await beta.client.head();
    const alphaStart = await alpha.client.head();
    const posted = await page("alpha").post("/board/messages", {
      channel: "dev",
      text: "from alpha's page",
    });
    expect(posted.status).toBe(201);
    const onAlpha = await alpha.client.drain(alphaStart);
    expect(onAlpha.events.map((event) => event.message?.text)).toEqual([
      "from alpha's page",
    ]);
    expect((await beta.client.drain(betaStart, { all: true })).events).toEqual(
      [],
    );
  });
});
