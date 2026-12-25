import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  codeOf,
  createStage,
  fingerprint,
  hold,
  must,
  typesOf,
  within,
  type Client,
  type WireClaim,
  type WireEvent,
  type WireMessage,
} from "./harness.ts";

const stage = createStage();
afterEach(() => stage.cleanup());

interface TaskAnswer {
  task: WireMessage;
}

interface ClaimAnswer {
  task: WireMessage;
  claim: WireClaim;
}

const taskEvents = (events: readonly WireEvent[]): WireEvent[] =>
  events.filter((event) => event.type.startsWith("task."));

const stateOf = async (client: Client, id: string): Promise<string> =>
  (await client.thread(id)).message.task?.state ?? "not a task";

describe("tasks across clients", () => {
  test("a contended claim has exactly one winner, whose fenced writes renew and complete it while everyone watches", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const first = h.client("token-bo").as("worker-one");
    const second = h.client("token-cy").as("worker-two");
    const observer = h.client("token-dee");
    const start = await observer.head();

    const made = await owner.write<TaskAnswer>(
      "/tasks",
      { channel: "work", text: "ship the release" },
      201,
    );
    const id = made.task.id;
    expect(made.task.task?.state).toBe("ready");
    expect(made.task.task?.owner).toBe("vercel:user:ada");

    const race = await Promise.all([
      first.post<ClaimAnswer>(`/tasks/${id}/claim`, { lease: 120 }),
      second.post<ClaimAnswer>(`/tasks/${id}/claim`, { lease: 120 }),
    ]);
    expect(race.map((answer) => answer.status).sort()).toEqual([200, 409]);
    const won = race[0]?.status === 200 ? 0 : 1;
    const winner = won === 0 ? first : second;
    const loser = won === 0 ? second : first;
    const lost = race[1 - won]!;
    expect(codeOf(lost)).toBe("task_claimed");
    const { claim, task: claimed } = race[won]!.body;
    expect(claim.epoch).toBe(1);
    expect(claim.token.length).toBeGreaterThan(8);
    expect(Date.parse(claim.until)).toBeGreaterThan(Date.now());
    expect(claimed.task?.state).toBe("claimed");
    const winnerActor = (await winner.me()).actor;
    expect(claimed.task?.claim?.actor).toBe(winnerActor);

    // The loser holds nothing: no guess at the claim lets it write.
    const stolen = await loser.post(`/tasks/${id}/renew`, {
      epoch: claim.epoch,
      token: "not-the-token",
    });
    expect(stolen.status).toBe(409);
    expect(codeOf(stolen)).toBe("claim_lost");
    const stale = await winner.post(`/tasks/${id}/renew`, {
      epoch: claim.epoch + 1,
      token: claim.token,
    });
    expect(stale.status).toBe(409);
    expect(codeOf(stale)).toBe("claim_lost");

    const renewed = await winner.write<{ task: WireMessage; until: string }>(
      `/tasks/${id}/renew`,
      { epoch: claim.epoch, token: claim.token, lease: 600 },
    );
    expect(Date.parse(renewed.until)).toBeGreaterThan(Date.parse(claim.until));

    const forged = await loser.post(`/tasks/${id}/complete`, {
      epoch: claim.epoch,
      token: "not-the-token",
      result: "stolen",
    });
    expect(forged.status).toBe(409);
    expect(codeOf(forged)).toBe("claim_lost");

    const done = await winner.write<TaskAnswer>(`/tasks/${id}/complete`, {
      epoch: claim.epoch,
      token: claim.token,
      result: "shipped",
    });
    expect(done.task.task).toMatchObject({
      state: "completed",
      result: "shipped",
      claim: null,
    });
    const late = await loser.post(`/tasks/${id}/claim`, {});
    expect(late.status).toBe(409);
    expect(codeOf(late)).toBe("task_finished");

    // Every client reads the same task history; a renewal is bookkeeping, shown only on request.
    const seen = await observer.drain(start);
    expect(typesOf(seen.events)).toEqual([
      "task.created",
      "task.claimed",
      "task.completed",
    ]);
    expect(seen.events[1]?.payload).toMatchObject({ id, epoch: 1 });
    expect(seen.events[2]?.payload).toMatchObject({ id, result: "shipped" });
    const everything = await observer.drain(start, { all: true });
    expect(typesOf(taskEvents(everything.events))).toEqual([
      "task.created",
      "task.claimed",
      "task.renewed",
      "task.completed",
    ]);
    for (const client of [owner, first, second]) {
      expect(fingerprint((await client.drain(start)).events)).toEqual(
        fingerprint(seen.events),
      );
      expect(
        fingerprint((await client.drain(start, { all: true })).events),
      ).toEqual(fingerprint(everything.events));
    }
    // The claim's token is the claimant's alone: no feed carries it.
    expect(JSON.stringify(everything.events)).not.toContain(claim.token);
    expect(JSON.stringify(await observer.thread(id))).not.toContain(
      claim.token,
    );
  });

  test("fail, reopen, release, block, unblock and cancel move one task through its states for every client alike", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const first = h.client("token-bo").as("worker-one");
    const second = h.client("token-cy").as("worker-two");
    const observer = h.client("token-dee");
    const start = await observer.head();

    const made = await owner.write<TaskAnswer>(
      "/tasks",
      { channel: "work", text: "migrate the database" },
      201,
    );
    const id = made.task.id;

    const one = await first.write<ClaimAnswer>(`/tasks/${id}/claim`, {});
    const failed = await first.write<TaskAnswer>(`/tasks/${id}/fail`, {
      epoch: one.claim.epoch,
      token: one.claim.token,
      reason: "flaky network",
    });
    expect(failed.task.task).toMatchObject({
      state: "failed",
      reason: "flaky network",
    });
    expect(await stateOf(second, id)).toBe("failed");
    const failedClaim = await second.post(`/tasks/${id}/claim`, {});
    expect(failedClaim.status).toBe(409);

    // Only the task's owner, or someone who manages its channel, reopens it.
    const outsider = second.narrowed("work=read,post,react,label");
    const refused = await outsider.post(`/tasks/${id}/reopen`, {});
    expect(refused.status).toBe(403);
    expect(codeOf(refused)).toBe("task_not_owned");
    expect(await stateOf(observer, id)).toBe("failed");
    await owner.write<TaskAnswer>(`/tasks/${id}/reopen`, {});
    expect(await stateOf(second, id)).toBe("ready");

    const two = await second.write<ClaimAnswer>(`/tasks/${id}/claim`, {});
    expect(two.claim.epoch).toBe(2);
    // The first worker's old claim is over for good.
    const old = await first.post(`/tasks/${id}/complete`, {
      epoch: one.claim.epoch,
      token: one.claim.token,
    });
    expect(old.status).toBe(409);
    expect(codeOf(old)).toBe("claim_lost");
    const released = await second.write<TaskAnswer>(`/tasks/${id}/release`, {
      epoch: two.claim.epoch,
      token: two.claim.token,
    });
    expect(released.task.task).toMatchObject({ state: "ready", claim: null });

    const three = await first.write<ClaimAnswer>(`/tasks/${id}/claim`, {});
    expect(three.claim.epoch).toBe(3);
    const blocked = await first.write<TaskAnswer>(`/tasks/${id}/block`, {
      reason: "needs production credentials",
      kind: "credentials",
      epoch: three.claim.epoch,
      token: three.claim.token,
    });
    expect(blocked.task.task).toMatchObject({
      state: "blocked",
      blocked: { kind: "credentials", reason: "needs production credentials" },
    });
    // A hold ends the claim, and a held task takes no new one.
    const afterHold = await first.post(`/tasks/${id}/renew`, {
      epoch: three.claim.epoch,
      token: three.claim.token,
    });
    expect(afterHold.status).toBe(409);
    expect(codeOf(afterHold)).toBe("claim_lost");
    const heldClaim = await second.post(`/tasks/${id}/claim`, {});
    expect(heldClaim.status).toBe(409);
    expect(codeOf(heldClaim)).toBe("task_blocked");

    await owner.write<TaskAnswer>(`/tasks/${id}/unblock`, {});
    expect(await stateOf(first, id)).toBe("ready");
    const canceled = await owner.write<TaskAnswer>(`/tasks/${id}/cancel`, {
      reason: "superseded",
    });
    expect(canceled.task.task).toMatchObject({
      state: "canceled",
      reason: "superseded",
    });
    const finished = await second.post(`/tasks/${id}/claim`, {});
    expect(finished.status).toBe(409);
    expect(codeOf(finished)).toBe("task_finished");

    const open = await observer.read<{ tasks: TaskAnswer[] }>("/tasks", {
      channel: "work",
    });
    expect(open.tasks).toEqual([]);
    const all = await observer.read<{ tasks: { message: WireMessage }[] }>(
      "/tasks",
      { channel: "work", state: "all" },
    );
    expect(all.tasks.map((one) => one.message.id)).toEqual([id]);
    expect(all.tasks[0]?.message.task?.state).toBe("canceled");
    expect(all.tasks[0]?.message.labels["board.task"]).toBe("canceled");

    const seen = await observer.drain(start);
    const history = taskEvents(seen.events);
    expect(typesOf(history)).toEqual([
      "task.created",
      "task.claimed",
      "task.failed",
      "task.reopened",
      "task.claimed",
      "task.released",
      "task.claimed",
      "task.blocked",
      "task.unblocked",
      "task.canceled",
    ]);
    expect(
      history
        .filter((event) => event.type === "task.claimed")
        .map((event) => event.payload.epoch),
    ).toEqual([1, 2, 3]);
    for (const client of [owner, first, second]) {
      expect(fingerprint((await client.drain(start)).events)).toEqual(
        fingerprint(seen.events),
      );
    }
  });

  test("a lease that runs out hands the task to another client, and the lapsed claim can write nothing", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const first = h.client("token-bo").as("worker-one");
    const second = h.client("token-cy").as("worker-two");
    const observer = h.client("token-dee");
    const start = await observer.head();
    // The board's clock is the system's: restore it whatever happens below.
    stage.defer(() => {
      setSystemTime();
    });

    const made = await owner.write<TaskAnswer>(
      "/tasks",
      { channel: "work", text: "long job" },
      201,
    );
    const id = made.task.id;
    const one = await first.write<ClaimAnswer>(`/tasks/${id}/claim`, {
      lease: 30,
    });
    const busy = await second.post(`/tasks/${id}/claim`, {});
    expect(busy.status).toBe(409);
    expect(codeOf(busy)).toBe("task_claimed");
    const ready = (): Promise<{ tasks: { message: WireMessage }[] }> =>
      observer.read("/tasks", { channel: "work", state: "ready" });
    expect((await ready()).tasks).toEqual([]);

    // The lease's end passes with no renewal.
    setSystemTime(new Date(Date.parse(one.claim.until) + 1_000));

    expect((await ready()).tasks.map((task) => task.message.id)).toEqual([id]);
    const lapsed = await first.post(`/tasks/${id}/renew`, {
      epoch: one.claim.epoch,
      token: one.claim.token,
    });
    expect(lapsed.status).toBe(409);
    expect(codeOf(lapsed)).toBe("claim_lost");

    const two = await second.write<ClaimAnswer>(`/tasks/${id}/claim`, {
      lease: 60,
    });
    expect(two.claim.epoch).toBe(2);
    expect(two.task.task?.claim?.actor).toBe((await second.me()).actor);

    const zombie = await first.post(`/tasks/${id}/complete`, {
      epoch: one.claim.epoch,
      token: one.claim.token,
      result: "too late",
    });
    expect(zombie.status).toBe(409);
    expect(codeOf(zombie)).toBe("claim_lost");
    const done = await second.write<TaskAnswer>(`/tasks/${id}/complete`, {
      epoch: two.claim.epoch,
      token: two.claim.token,
      result: "done by the second worker",
    });
    expect(done.task.task).toMatchObject({
      state: "completed",
      result: "done by the second worker",
    });
    setSystemTime();

    const seen = await observer.drain(start);
    const history = taskEvents(seen.events);
    expect(typesOf(history)).toEqual([
      "task.created",
      "task.claimed",
      "task.expired",
      "task.claimed",
      "task.completed",
    ]);
    expect(history[2]?.payload).toMatchObject({ id, epoch: 1 });
    expect(history[3]?.payload).toMatchObject({ id, epoch: 2 });
    expect(history[4]?.payload).toMatchObject({
      id,
      result: "done by the second worker",
    });
    for (const client of [owner, first, second]) {
      expect(fingerprint((await client.drain(start)).events)).toEqual(
        fingerprint(seen.events),
      );
    }
  });

  test("held claims wake when work arrives, and two waiting workers each take a different task", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const workers = [
      h.client("token-bo").as("worker-one"),
      h.client("token-cy").as("worker-two"),
    ];
    const from = [h.person("token-ada").id];

    // With nothing ready, a claim that does not wait answers no task.
    const none = await workers[0]!.write<{ task: null }>("/tasks/claim", {
      channel: "work/",
      from,
    });
    expect(none.task).toBeNull();

    const controller = stage.controller();
    const waiting = workers.map((worker) =>
      hold(
        worker.request<ClaimAnswer>("POST", "/tasks/claim", {
          body: { channel: "work/", from, wait: 25, lease: 60 },
          signal: controller.signal,
        }),
      ),
    );
    await h.probe.held("claimReadyTask", workers.length);

    const batch = await owner.write<{ tasks: WireMessage[] }>(
      "/tasks/batch",
      {
        channel: "work/builds",
        tasks: [{ text: "build one" }, { text: "build two" }],
      },
      201,
    );
    const made = batch.tasks.map((task) => task.id);

    const answers = await within(
      Promise.all(waiting),
      10_000,
      "the held claims",
    );
    const claims = answers.map((answer) => must(answer, 200, "claim"));
    const taken = claims.map((answer) => answer.task.id);
    expect([...taken].sort()).toEqual([...made].sort());
    expect(new Set(taken).size).toBe(2);
    for (const [index, answer] of claims.entries()) {
      expect(answer.task.task?.state).toBe("claimed");
      expect(answer.task.task?.claim?.actor).toBe(
        (await workers[index]!.me()).actor,
      );
    }

    // Each claim is its holder's: the other worker's token does not fit it.
    const crossed = await workers[0]!.post(`/tasks/${taken[0]}/complete`, {
      epoch: claims[0]!.claim.epoch,
      token: claims[1]!.claim.token,
    });
    expect(crossed.status).toBe(409);
    expect(codeOf(crossed)).toBe("claim_lost");
    for (const [index, answer] of claims.entries()) {
      await workers[index]!.write(`/tasks/${answer.task.id}/complete`, {
        epoch: answer.claim.epoch,
        token: answer.claim.token,
      });
    }
    const left = await owner.read<{ tasks: unknown[] }>("/tasks", {
      channel: "work/",
    });
    expect(left.tasks).toEqual([]);
  });
});
