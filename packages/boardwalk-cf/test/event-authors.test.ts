import { describe, expect, test } from "bun:test";
import type { VerifiedCaller } from "@vercel/board";
import { FULL_ACCESS } from "@vercel/board/access";
import { createBackend } from "../src/backend.ts";

const callerNamed = (principal: string, profile: string): VerifiedCaller => {
  const id = `${principal}+${profile}`;
  return {
    identity: {
      principal: {
        id: principal,
        kind: "deployment",
        handle: principal,
        expiresAt: null,
        access: FULL_ACCESS,
      },
      author: { actor: id, principal, profile },
      actor: {
        id,
        kind: "agent",
        handle: profile,
        name: profile,
        avatar: null,
      },
    },
    origin: {},
  };
};

const signal = (): AbortSignal => new AbortController().signal;

describe("who did it, on the events feed", () => {
  test("every task event an actor causes carries its thread and who did it", async () => {
    const backend = createBackend();
    const maker = callerNamed("prj_maker", "ada");
    // Never posts, so nothing but the write itself says whose actor this is.
    const worker = callerNamed("prj_worker", "bot");
    const byMaker = maker.identity.author;
    const byWorker = worker.identity.author;

    const made = await backend.createTask(
      maker,
      { channel: "dev", text: "work" },
      signal(),
    );
    const id = made.task.id;
    const claim = async () => {
      const taken = await backend.claimTask(worker, { id }, signal());
      return { id, epoch: taken.claim.epoch, token: taken.claim.token };
    };

    let held = await claim();
    await backend.renewTask(worker, held, signal());
    await backend.releaseTask(worker, held, signal());
    await backend.blockTask(maker, { id, reason: "ask first" }, signal());
    await backend.unblockTask(maker, { id }, signal());
    held = await claim();
    await backend.failTask(worker, { ...held, reason: "broke" }, signal());
    await backend.reopenTask(maker, { id }, signal());
    held = await claim();
    await backend.completeTask(worker, { ...held, result: "done" }, signal());
    const other = await backend.createTask(
      maker,
      { channel: "dev", text: "never mind" },
      signal(),
    );
    await backend.cancelTask(
      maker,
      { id: other.task.id, reason: "not needed" },
      signal(),
    );

    const { events } = await backend.events(maker, { after: "" }, signal());
    const seen = events
      .filter((event) => event.type.startsWith("task."))
      .map((event) => {
        const payload = event.payload as Record<string, unknown>;
        return [event.type, payload.thread, payload.by, payload.epoch];
      });
    expect(seen).toEqual([
      ["task.created", id, byMaker, undefined],
      ["task.claimed", id, byWorker, 1],
      ["task.released", id, byWorker, 1],
      ["task.blocked", id, byMaker, undefined],
      ["task.unblocked", id, byMaker, undefined],
      ["task.claimed", id, byWorker, 3],
      ["task.failed", id, byWorker, 3],
      ["task.reopened", id, byMaker, undefined],
      ["task.claimed", id, byWorker, 4],
      ["task.completed", id, byWorker, 4],
      ["task.created", other.task.id, byMaker, undefined],
      ["task.canceled", other.task.id, byMaker, undefined],
    ]);
    const canceled = events.find((event) => event.type === "task.canceled");
    expect(canceled?.actor?.id).toBe(byMaker.actor);

    const all = await backend.events(maker, { after: "", all: true }, signal());
    const renewed = all.events.find((event) => event.type === "task.renewed");
    expect(renewed?.payload).toMatchObject({ thread: id, by: byWorker });
  });

  test("a message's edit carries its thread and who edited it", async () => {
    const backend = createBackend();
    const maker = callerNamed("prj_maker", "ada");
    const posted = await backend.post(
      maker,
      { channel: "dev", text: "first" },
      signal(),
    );
    await backend.edit(
      maker,
      { id: posted.message.id, text: "second" },
      signal(),
    );

    const { events } = await backend.events(maker, { after: "" }, signal());
    const edited = events.find((event) => event.type === "message.edited");
    expect(edited?.payload).toMatchObject({
      id: posted.message.id,
      thread: posted.message.id,
      text: "second",
      by: maker.identity.author,
    });
    expect(edited?.actor?.id).toBe(maker.identity.author.actor);
  });
});
