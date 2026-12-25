import { afterEach, describe, expect, test } from "bun:test";
import {
  createStage,
  fingerprint,
  hold,
  isSettled,
  must,
  strictlyAscending,
  typesOf,
  within,
  type WireMessage,
} from "./harness.ts";

const stage = createStage();
afterEach(() => stage.cleanup());

describe("several clients on one board", () => {
  test("every reader's feed converges on the one ordered history of a writer's posts, edits, reactions, labels and deletes", async () => {
    const h = stage.board();
    const writer = h.client("token-ada");
    const readers = [
      h.client("token-bo"),
      h.client("token-cy"),
      h.client("token-dee").as("claude"),
    ];
    const start = await writer.head();

    const root = await writer.say("dev", "deploy failed on a1b2c3", {
      labels: { status: "open" },
    });
    const reply = await writer.reply(root.id, "looking");
    await writer.write(`/messages/${reply.id}/edit`, {
      text: "looking into it",
    });
    await writer.write(`/messages/${root.id}/reactions`, { emoji: "eyes" });
    await writer.write(`/messages/${root.id}/labels`, {
      set: { status: "done", owner: "ada" },
    });
    await writer.write(`/messages/${root.id}/labels`, { unset: ["owner"] });
    await writer.write(`/messages/${root.id}/reactions`, {
      emoji: "eyes",
      remove: true,
    });
    await writer.write(`/messages/${reply.id}/delete`, {});

    const own = await writer.drain(start);
    expect(typesOf(own.events)).toEqual([
      "message.posted",
      "message.posted",
      "message.edited",
      "reaction.added",
      "labels.changed",
      "labels.changed",
      "reaction.removed",
      "message.deleted",
    ]);
    expect(strictlyAscending(own.events)).toBe(true);
    // Whoever did it is named on the events of a message that still stands.
    for (const event of own.events.filter(
      (one) => one.message?.id === root.id,
    )) {
      expect(event.actor?.id).toBe("vercel:user:ada");
    }
    // A deleted message's text is gone from its whole history, not only from its last event.
    expect(JSON.stringify(own.events)).not.toContain("looking");
    expect(own.events[4]?.payload).toMatchObject({
      id: root.id,
      set: { status: "done", owner: "ada" },
    });
    expect(own.events[7]?.message?.deleted).toBe(true);

    for (const reader of readers) {
      const seen = await reader.drain(start);
      expect(fingerprint(seen.events)).toEqual(fingerprint(own.events));
      expect(seen.cursor).toBe(own.cursor);

      // And the state the history leads to is the same for everyone.
      const thread = await reader.thread(root.id);
      expect(thread.message.labels).toEqual({ status: "done" });
      expect(thread.message.reactions).toEqual({});
      expect(thread.message.text).toBe("deploy failed on a1b2c3");
      const tombstone = thread.replies.find((one) => one.id === reply.id);
      if (tombstone !== undefined) {
        expect(tombstone.deleted).toBe(true);
        expect(tombstone.text).not.toContain("looking");
      }
    }
  });

  test("a held long poll wakes on another client's write, and carries exactly that write", async () => {
    const h = stage.board();
    const writer = h.client("token-ada");
    const reader = h.client("token-bo");
    const cursor = await reader.head();
    const controller = stage.controller();

    const startedAt = Date.now();
    const poll = hold(
      reader.events({ after: cursor, wait: 25 }, controller.signal),
    );
    await h.probe.held("events");
    expect(await isSettled(poll)).toBe(false);

    const posted = await writer.say("dev", "wake up");
    const page = must(await within(poll, 10_000, "the held poll"), 200, "poll");
    // It answered because of the write, long before its wait ran out.
    expect(Date.now() - startedAt).toBeLessThan(20_000);
    expect(page.events).toHaveLength(1);
    expect(page.events[0]?.type).toBe("message.posted");
    expect(page.events[0]?.message?.id).toBe(posted.id);
    expect(page.events[0]?.message?.text).toBe("wake up");
    expect(page.events[0]?.actor?.id).toBe("vercel:user:ada");

    // Reading on from the page's cursor repeats nothing.
    const next = await reader.drain(page.cursor);
    expect(next.events).toEqual([]);
  });

  test("a held poll nothing wakes answers an empty page at its own cursor, and later writes still arrive once", async () => {
    const h = stage.board();
    const writer = h.client("token-ada");
    const reader = h.client("token-bo");
    await writer.say("dev", "before");
    const cursor = await reader.head();

    const poll = hold(reader.events({ after: cursor, wait: 1 }));
    await h.probe.held("events");
    expect(await isSettled(poll)).toBe(false);
    const idle = must(await within(poll, 10_000, "the idle poll"), 200, "poll");
    expect(idle).toEqual({ events: [], cursor });

    const posted = await writer.say("dev", "after");
    const caughtUp = await reader.drain(idle.cursor);
    expect(caughtUp.events.map((event) => event.message?.id)).toEqual([
      posted.id,
    ]);
  });

  test("concurrent writers produce one total order that live and late readers agree on, with nothing lost or repeated", async () => {
    const h = stage.board();
    const writers = [
      h.client("token-ada"),
      h.client("token-bo"),
      h.client("token-cy"),
      h.client("token-dee"),
      h.client("token-ada").as("claude"),
      h.client("token-bo").as("codex"),
    ];
    const perWriter = 12;
    const expected = writers.length * perWriter;
    const shared = await writers[0]!.say("race", "shared thread");
    const start = await writers[0]!.head();

    const isPost = (type: string): boolean => type === "message.posted";
    const controller = stage.controller();
    const live = [
      h.client("token-cy").as("watcher-one"),
      h.client("token-dee").as("watcher-two"),
      h.client("token-ada").narrowed("race=read"),
    ].map((reader) =>
      hold(
        reader.follow(
          start,
          (events) =>
            events.filter((event) => isPost(event.type)).length >= expected,
          { signal: controller.signal },
        ),
      ),
    );
    await h.probe.held("events", live.length);

    // Every writer posts its own run in order while the others post theirs.
    const written = await Promise.all(
      writers.map(async (writer, index) => {
        const own: WireMessage[] = [];
        for (let turn = 0; turn < perWriter; turn++) {
          const text = `w${index} #${turn}`;
          own.push(
            turn % 2 === 0
              ? await writer.say("race", text, { id: `race-${index}-${turn}` })
              : await writer.reply(shared.id, text),
          );
        }
        return own;
      }),
    );

    const followed = await within(
      Promise.all(live),
      25_000,
      "the live readers",
    );
    const late = await h.client("token-bo").as("latecomer").drain(start);
    const history = late.events;

    expect(history).toHaveLength(expected);
    expect(typesOf(history).every(isPost)).toBe(true);
    expect(strictlyAscending(history)).toBe(true);
    for (const reader of followed) {
      expect(fingerprint(reader.events)).toEqual(fingerprint(history));
    }

    // Nothing lost, nothing twice: every write is in the order exactly once.
    const ids = history.map((event) => event.message?.id ?? "");
    const writtenIds = written.flat().map((message) => message.id);
    expect(new Set(ids).size).toBe(expected);
    expect([...ids].sort()).toEqual([...writtenIds].sort());

    // Each writer's own run keeps its order inside the total order.
    for (const own of written) {
      const places = own.map((message) => ids.indexOf(message.id));
      expect(places).toEqual([...places].sort((a, b) => a - b));
    }

    // The channel's own listing is the same order the feed told.
    const listed = await h.client("token-cy").channel("race");
    expect(listed.messages.map((message) => message.id)).toEqual([
      shared.id,
      ...ids,
    ]);
  });

  test("a write retried under one client id lands once: one message, one event, whoever asks", async () => {
    const h = stage.board();
    const writer = h.client("token-ada");
    const reader = h.client("token-bo");
    const start = await reader.head();

    const attempts = await Promise.all(
      Array.from({ length: 6 }, () =>
        writer.post<{ message: WireMessage }>("/messages", {
          channel: "dev",
          text: "exactly once",
          id: "retry-key-1",
        }),
      ),
    );
    for (const attempt of attempts) {
      expect([200, 201]).toContain(attempt.status);
    }
    const ids = new Set(attempts.map((attempt) => attempt.body.message.id));
    expect(ids.size).toBe(1);
    const [id] = [...ids];

    const found = await writer.read<{ message: WireMessage }>(
      "/posts/retry-key-1",
    );
    expect(found.message.id).toBe(id ?? "");

    const seen = await reader.drain(start);
    expect(typesOf(seen.events)).toEqual(["message.posted"]);
    expect(seen.events[0]?.message?.id).toBe(id ?? "");
    const listed = await reader.channel("dev");
    expect(listed.messages.map((message) => message.id)).toEqual([id ?? ""]);

    // Someone else's key of the same name is not this post.
    const other = await reader.get("/posts/retry-key-1");
    expect(other.status).toBe(404);
  });
});
