import { afterEach, describe, expect, test } from "bun:test";
import {
  codeOf,
  createStage,
  fingerprint,
  hold,
  isSettled,
  must,
  strictlyAscending,
  typesOf,
  within,
  type WireError,
  type WireEvent,
  type WireMessage,
} from "./harness.ts";

const stage = createStage();
afterEach(() => stage.cleanup());

describe("a client that loses its connection", () => {
  test("an aborted held poll releases its hold, and resuming from the last cursor delivers exactly what was missed, once, in order", async () => {
    const h = stage.board();
    const writer = h.client("token-ada");
    const reader = h.client("token-bo");
    await writer.say("dev", "old news");
    const cursor = await reader.head();

    const controller = stage.controller();
    const poll = hold(
      reader.events({ after: cursor, wait: 25 }, controller.signal),
    );
    await h.probe.held("events");
    expect(await isSettled(poll)).toBe(false);

    controller.abort();
    await expect(poll).rejects.toMatchObject({ name: "AbortError" });
    // The board stops holding for a client that went away.
    await h.probe.idle("events");

    const first = await writer.say("dev", "missed one");
    const second = await writer.reply(first.id, "missed two");
    await writer.write(`/messages/${first.id}/edit`, { text: "missed one!" });
    const third = await writer.say("ops", "missed three");

    const resumed = await reader.drain(cursor);
    expect(typesOf(resumed.events)).toEqual([
      "message.posted",
      "message.posted",
      "message.edited",
      "message.posted",
    ]);
    expect(resumed.events.map((event) => event.message?.id)).toEqual([
      first.id,
      second.id,
      first.id,
      third.id,
    ]);
    expect(strictlyAscending(resumed.events)).toBe(true);
    expect(resumed.pages).toBe(1);

    // Its place is kept: the next read from where it stopped is empty.
    const again = must(
      await reader.events({ after: resumed.cursor }),
      200,
      "GET /events",
    );
    expect(again).toEqual({ events: [], cursor: resumed.cursor });
    // And a second resume from the old cursor is the same history, not a longer one.
    expect(fingerprint((await reader.drain(cursor)).events)).toEqual(
      fingerprint(resumed.events),
    );
  });

  test("a client offline through hundreds of events pages through the backlog to caught-up without a gap or a repeat", async () => {
    const h = stage.board();
    const writer = h.client("token-ada");
    const offline = h.client("token-bo");
    const start = await offline.head();

    const posts = 230;
    const batch = 10;
    for (let from = 0; from < posts; from += batch) {
      await Promise.all(
        Array.from({ length: batch }, (_, index) =>
          writer.say("backlog", `backlog ${from + index}`),
        ),
      );
    }
    const tasks = 200;
    for (let from = 0; from < tasks; from += 100) {
      await writer.write(
        "/tasks/batch",
        {
          channel: "queue",
          tasks: Array.from({ length: 100 }, (_, index) => ({
            text: `job ${from + index}`,
          })),
        },
        201,
      );
    }

    const pages: WireEvent[][] = [];
    let cursor = start;
    for (;;) {
      const page = must(
        await offline.events({ after: cursor }),
        200,
        "GET /events",
      );
      if (page.events.length === 0 && page.cursor === cursor) break;
      if (page.events.length > 0) pages.push(page.events);
      cursor = page.cursor;
      expect(pages.length).toBeLessThan(50);
    }
    const history = pages.flat();

    // The backlog is longer than one read scans, so it took several pages.
    expect(pages.length).toBeGreaterThanOrEqual(3);
    for (const page of pages) expect(page.length).toBeLessThanOrEqual(200);

    expect(strictlyAscending(history)).toBe(true);
    const posted = history.filter((event) => event.type === "message.posted");
    const created = history.filter((event) => event.type === "task.created");
    expect(posted).toHaveLength(posts);
    expect(created).toHaveLength(tasks);
    expect(history).toHaveLength(posts + tasks);

    // The feed's events are the channels' own listings, in the same order.
    const backlog = await offline.channel("backlog");
    const queue = await offline.channel("queue");
    expect(posted.map((event) => event.message?.id)).toEqual(
      backlog.messages.map((one) => one.id),
    );
    expect(created.map((event) => event.message?.id)).toEqual(
      queue.messages.map((one) => one.id),
    );
    expect(new Set(history.map((event) => event.message?.id)).size).toBe(
      posts + tasks,
    );

    // Caught up means caught up: the head agrees, and so does another reader.
    expect(await offline.head()).toBe(cursor);
    const other = await h.client("token-cy").drain(start);
    expect(fingerprint(other.events)).toEqual(fingerprint(history));
    expect(other.cursor).toBe(cursor);

    // The newest few, read from the end, are the backlog's tail.
    const tail = must(await offline.events({ last: 5 }), 200, "GET /events");
    expect(tail.cursor).toBe(cursor);
    expect(tail.events.map((event) => event.cursor)).toEqual(
      history.slice(-5).map((event) => event.cursor),
    );
  });

  test("a cursor the board cannot read is refused as invalid_cursor, and one past the head never skips ahead", async () => {
    const h = stage.board();
    const writer = h.client("token-ada");
    const reader = h.client("token-bo");
    await writer.say("dev", "one");
    const head = await reader.head();

    for (const garbage of ["nope", "-1", "1.5", "0x10", "1e3", " 1", "١"]) {
      const refused = await reader.get<WireError>("/events", {
        after: garbage,
      });
      expect(refused.status).toBe(400);
      expect(codeOf(refused)).toBe("invalid_cursor");
      expect(refused.body.error.message).toContain(JSON.stringify(garbage));
      expect(refused.body.error.hint).toBeString();
    }
    // A held read refuses the same way, at once, instead of holding on garbage.
    const heldGarbage = await within(
      reader.get<WireError>("/events", { after: "garbage", wait: 25 }),
      5_000,
      "the refusal of a held read",
    );
    expect(heldGarbage.status).toBe(400);
    expect(codeOf(heldGarbage)).toBe("invalid_cursor");

    // The other lists refuse cursors they did not answer, too.
    const listing = await reader.get("/messages", {
      channel: "dev",
      after: "not-a-cursor",
    });
    expect(listing.status).toBe(400);
    expect(codeOf(listing)).toBe("invalid_cursor");
    const threads = await reader.get("/threads", { before: "not-a-cursor" });
    expect(threads.status).toBe(400);
    expect(codeOf(threads)).toBe("invalid_cursor");

    // `last` reads from the end: it takes no place to start from.
    const both = await reader.get("/events", { last: 3, after: head });
    expect(both.status).toBe(400);
    expect(codeOf(both)).toBe("invalid_request");

    // A cursor from the future is read as the head, so what comes next still arrives once.
    const future = must(
      await reader.events({ after: "999999999" }),
      200,
      "GET /events",
    );
    expect(future).toEqual({ events: [], cursor: head });
    const posted = await writer.say("dev", "two");
    const next = await reader.drain(future.cursor);
    expect(next.events.map((event) => event.message?.id)).toEqual([posted.id]);
  });

  // The board's contract is that any message id works as an events cursor.
  // Here message ids and journal cursors are two separate decimal counters, so
  // an id is read as an earlier place in the feed and the read repeats events.
  test.failing(
    "a message id passed as `after` starts the feed after that message",
    async () => {
      const h = stage.board();
      const writer = h.client("token-ada");
      const other = h.client("token-bo");

      // Reactions and labels move the feed on without making messages, so a
      // message's id and its place in the feed drift apart.
      const first = await writer.say("dev", "first");
      await other.write(`/messages/${first.id}/reactions`, { emoji: "eyes" });
      await other.write(`/messages/${first.id}/labels`, {
        set: { seen: "yes" },
      });
      const question = await writer.say("dev", "is DATABASE_URL set?");
      const answer = await other.reply(question.id, "it is");

      // What a script does after it posts: wait in the thread for what comes after its own message.
      const after = must(
        await writer.events({ after: question.id, re: question.id }),
        200,
        "GET /events",
      );
      expect(after.events.map((event) => event.message?.id)).toEqual([
        answer.id,
      ]);
    },
  );

  test("a restarted board on the same storage serves the same history from the same cursors", async () => {
    const h = stage.board({ durable: true });
    const writer = h.client("token-ada");
    const reader = h.client("token-bo");
    const start = await reader.head();

    const root = await writer.say("dev", "before the restart", { id: "k-1" });
    await writer.reply(root.id, "a reply");
    const mid = (await reader.drain(start)).cursor;
    await writer.write(`/messages/${root.id}/labels`, {
      set: { status: "open" },
    });
    const task = await writer.write<{ task: WireMessage }>(
      "/tasks",
      { channel: "work", text: "survive a restart" },
      201,
    );
    await writer.write(`/messages/${root.id}/edit`, { text: "edited before" });

    const whole = await reader.drain(start);
    const sinceMid = await reader.drain(mid);
    const thread = await reader.thread(root.id);
    const listing = await reader.channel("dev");
    expect(whole.events.length).toBeGreaterThan(sinceMid.events.length);
    expect(sinceMid.events.length).toBeGreaterThan(0);

    const oldUrl = h.url;
    await h.restart();
    expect(h.url).not.toBe(oldUrl);

    // The same cursors read the same events, byte for byte.
    const wholeAgain = await reader.drain(start);
    const sinceMidAgain = await reader.drain(mid);
    expect(wholeAgain.events).toEqual(whole.events);
    expect(wholeAgain.cursor).toBe(whole.cursor);
    expect(sinceMidAgain.events).toEqual(sinceMid.events);
    expect(await reader.thread(root.id)).toEqual(thread);
    expect(await reader.channel("dev")).toEqual(listing);
    expect(await reader.head()).toBe(whole.cursor);

    // A retry of a write that landed before the restart still lands once.
    const retried = await writer.post<{ message: WireMessage }>("/messages", {
      channel: "dev",
      text: "before the restart",
      id: "k-1",
    });
    expect([200, 201]).toContain(retried.status);
    expect(retried.body.message.id).toBe(root.id);
    expect((await reader.drain(whole.cursor)).events).toEqual([]);

    // The order goes on from where it was: a held poll from the old head wakes on the next write.
    const controller = stage.controller();
    const poll = hold(
      reader.events({ after: whole.cursor, wait: 25 }, controller.signal),
    );
    await h.probe.held("events");
    const claimed = await writer.write<{ task: WireMessage }>(
      `/tasks/${task.task.id}/claim`,
      {},
    );
    expect(claimed.task.task?.state).toBe("claimed");
    const woke = must(await within(poll, 10_000, "the held poll"), 200, "poll");
    expect(typesOf(woke.events)).toEqual(["task.claimed"]);
    expect(Number(woke.events[0]?.cursor)).toBeGreaterThan(
      Number(whole.cursor),
    );
    expect(strictlyAscending([...whole.events, ...woke.events])).toBe(true);
  });
});
