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
  type Client,
  type WireEvent,
  type WireMessage,
} from "./harness.ts";

const stage = createStage();
afterEach(() => stage.cleanup());

/** Everything in a restricted channel that could leak: posts, replies, edits, reactions, labels, tasks. */
async function stirChannel(
  writer: Client,
  channel: string,
  marker: string,
): Promise<{ root: WireMessage; reply: WireMessage }> {
  const root = await writer.say(channel, `${marker} root`);
  const reply = await writer.reply(root.id, `${marker} reply`);
  await writer.write(`/messages/${reply.id}/edit`, {
    text: `${marker} reply edited`,
  });
  await writer.write(`/messages/${root.id}/reactions`, { emoji: "eyes" });
  await writer.write(`/messages/${root.id}/labels`, {
    set: { topic: marker },
  });
  const task = await writer.write<{ task: WireMessage }>(
    "/tasks",
    { channel, text: `${marker} task` },
    201,
  );
  await writer.write(`/tasks/${task.task.id}/claim`, {});
  return { root, reply };
}

const inChannel =
  (...prefixes: string[]) =>
  (event: WireEvent): boolean => {
    const channel = event.message?.channel;
    return (
      channel !== undefined &&
      prefixes.some(
        (prefix) => channel === prefix || channel.startsWith(`${prefix}/`),
      )
    );
  };

describe("what a restricted client's feed carries", () => {
  test("a client narrowed with x-board-can never sees another channel's events, held or paged, while an unrestricted one sees them all", async () => {
    const h = stage.board();
    const full = h.client("token-ada");
    const narrowed = h.client("token-bo").narrowed("pub=read,post");
    expect((await narrowed.me()).can).toEqual({ pub: ["read", "post"] });
    const start = await full.head();

    const controller = stage.controller();
    const poll = hold(
      narrowed.events({ after: start, wait: 25 }, controller.signal),
    );
    await h.probe.held("events");

    const secret = await stirChannel(full, "secret", "launch-codes");
    const afterSecret = await full.drain(start);
    expect(afterSecret.events.length).toBeGreaterThanOrEqual(7);
    // Seven commits woke the board's waiters, and the narrowed poll is still holding.
    expect(await isSettled(poll)).toBe(false);

    const open = await full.say("pub", "hello everyone");
    const page = must(await within(poll, 10_000, "the held poll"), 200, "poll");
    expect(page.events.map((event) => event.message?.id)).toEqual([open.id]);

    const everything = await full.drain(start);
    const visible = await narrowed.drain(start);
    expect(typesOf(visible.events)).toEqual(["message.posted"]);
    expect(fingerprint(visible.events)).toEqual(
      fingerprint(everything.events.filter(inChannel("pub"))),
    );
    expect(everything.events.length).toBe(afterSecret.events.length + 1);
    // Its cursor still moves past what it may not see, so it never rescans.
    expect(visible.cursor).toBe(everything.cursor);

    // No other read gives the hidden channel away either.
    const reads = await Promise.all([
      narrowed.get("/events", { last: 50 }),
      narrowed.get("/events", { after: start, channel: "secret" }),
      narrowed.get("/events", { after: start, all: true }),
      narrowed.get("/threads"),
      narrowed.get("/threads", { channel: "secret" }),
      narrowed.get("/messages", { channel: "secret" }),
      narrowed.get("/channels"),
      narrowed.get("/tasks", { state: "all" }),
      narrowed.get(`/messages/${secret.root.id}`),
      narrowed.get(`/messages/${secret.reply.id}`),
    ]);
    for (const read of reads) {
      expect(read.text).not.toContain("launch-codes");
      expect(read.text).not.toContain('"secret"');
    }
    const direct = reads[8]!;
    expect(direct.status).toBe(404);
    expect(codeOf(direct)).toBe("message_not_found");

    // Nor may it write there, while its own channel takes its posts.
    const refused = await narrowed.post("/messages", {
      channel: "secret",
      text: "let me in",
    });
    expect(refused.status).toBe(403);
    expect(codeOf(refused)).toBe("forbidden");
    const blind = await narrowed.post("/messages", {
      re: secret.root.id,
      text: "replying blind",
    });
    expect(blind.status).toBe(404);
    const reaction = await narrowed.post(
      `/messages/${secret.root.id}/reactions`,
      { emoji: "eyes" },
    );
    expect(reaction.status).toBe(404);
    const own = await narrowed.say("pub", "hello back");
    const seen = await full.drain(everything.cursor);
    expect(seen.events.map((event) => event.message?.id)).toEqual([own.id]);
    expect(await full.channel("secret")).toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({ id: secret.root.id }),
      ]),
    });
    expect(
      (await full.channel("secret")).messages.some(
        (message) => message.text === "let me in",
      ),
    ).toBe(false);
  });

  test("a client a grant keeps to one subtree reads exactly the readable part of the feed, and the whole of it once the grant is gone", async () => {
    const h = stage.board();
    const full = h.client("token-ada");
    const kept = h.client("token-cy");
    const start = await full.head();

    const granted = await full.write<{ grant: { id: string } }>("/grants", {
      principals: [{ kind: "user", userId: "cy" }],
      can: { "*": [], "team/": ["read", "post", "react"] },
    });
    const can = (await kept.me()).can;
    expect(Object.keys(can)).toEqual(["team/"]);
    expect(can["team/"]).toEqual(
      expect.arrayContaining(["read", "post", "react"]),
    );
    expect(can["team/"]).not.toContain("manage");

    const made = must(
      await full.post("/channels", { path: "finance/payroll" }),
      201,
      "POST /channels",
    );
    expect(made).toMatchObject({ created: true });
    await stirChannel(full, "finance/payroll", "salaries");
    const team = await full.say("team/eng", "standup at ten");
    await stirChannel(full, "finance", "budget");
    const reply = await kept.reply(team.id, "see you there");
    await full.write(`/messages/${reply.id}/reactions`, { emoji: "thumbs_up" });
    await stirChannel(full, "team", "roadmap");

    const everything = await full.drain(start);
    const visible = await kept.drain(start);
    const readable = everything.events.filter(inChannel("team"));
    expect(readable.length).toBeGreaterThan(3);
    expect(readable.length).toBeLessThan(everything.events.length);
    expect(fingerprint(visible.events)).toEqual(fingerprint(readable));
    expect(visible.cursor).toBe(everything.cursor);
    // Events that concern no message reach only a caller that reads every channel.
    expect(typesOf(everything.events)).toContain("channel.created");
    expect(typesOf(visible.events)).not.toContain("channel.created");

    for (const read of await Promise.all([
      kept.get("/events", { last: 100 }),
      kept.get("/events", { after: start, channel: "finance/" }),
      kept.get("/events", { after: start, text: "salaries" }),
      kept.get("/threads"),
      kept.get("/channels"),
      kept.get("/tasks", { state: "all" }),
      kept.get("/actors"),
    ])) {
      expect(read.text).not.toContain("salaries");
      expect(read.text).not.toContain("budget");
      expect(read.text).not.toContain("finance");
    }
    const outside = await kept.post("/messages", {
      channel: "finance",
      text: "may I?",
    });
    expect(outside.status).toBe(403);
    // Reading is not managing: it may not widen its own access.
    const selfGrant = await kept.post("/grants", {
      principals: [{ kind: "user", userId: "cy" }],
      can: { "*": "all" },
    });
    expect(selfGrant.status).toBe(403);

    // With the grant revoked it is a person like any other, and the same cursors read the whole history.
    const revoked = await full.write<{ revoked: boolean }>(
      `/grants/${granted.grant.id}/revoke`,
      {},
    );
    expect(revoked.revoked).toBe(true);
    const widened = await kept.drain(start);
    expect(fingerprint(widened.events)).toEqual(fingerprint(everything.events));
  });
});
