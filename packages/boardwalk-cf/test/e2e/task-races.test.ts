import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  codeOf,
  createStage,
  hold,
  must,
  typesOf,
  within,
  type BoardHarness,
  type Client,
  type Reply,
  type WireClaim,
  type WireMessage,
} from "./harness.ts";

const stage = createStage();
afterEach(async () => {
  setSystemTime();
  await stage.cleanup();
});

interface TaskAnswer {
  task: WireMessage & { task: { needs: string[] } };
}

interface ClaimAnswer extends TaskAnswer {
  claim: WireClaim;
}

interface TasksAnswer {
  tasks: { message: WireMessage }[];
  cursor: string;
}

interface ScheduleAnswer {
  schedule: {
    id: string;
    next: string | null;
    sent: number;
    state: string;
  };
}

interface InboxAnswer {
  items: {
    thread: string;
    unread: number;
    unreadFrom: string | null;
    unreadTask: string | null;
    reasons: string[];
  }[];
  unread: number;
  cursor: string;
}

const makeTask = async (
  client: Client,
  text: string,
  extra: Record<string, unknown> = {},
): Promise<string> =>
  (
    await client.write<TaskAnswer>(
      "/tasks",
      { channel: "work", text, ...extra },
      201,
    )
  ).task.id;

const claim = async (
  client: Client,
  id: string,
  body: Record<string, unknown> = {},
): Promise<WireClaim> =>
  (await client.write<ClaimAnswer>(`/tasks/${id}/claim`, body)).claim;

const complete = async (client: Client, id: string): Promise<void> => {
  const { epoch, token } = await claim(client, id);
  await client.write(`/tasks/${id}/complete`, { epoch, token });
};

const taskOf = async (client: Client, id: string): Promise<unknown> =>
  (await client.thread(id)).message.task;

const refused = (reply: Reply<unknown>): [number, string | null] => [
  reply.status,
  codeOf(reply),
];

/** Makes the database itself refuse a write, until the answer is called. */
const refuseInserts = (
  h: BoardHarness,
  table: string,
  when: string,
): (() => void) => {
  h.storage.sql.exec(
    `CREATE TRIGGER refuse_write BEFORE INSERT ON ${table} WHEN ${when}
     BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`,
  );
  return () => {
    h.storage.sql.exec("DROP TRIGGER refuse_write");
  };
};

describe("task states under a race", () => {
  test("new needs on a task whose lease ran out make it wait, and nobody claims it early", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const worker = h.client("token-bo");
    const need = await makeTask(owner, "the prerequisite");
    const id = await makeTask(owner, "the dependent");
    const start = await owner.head();
    const old = await claim(worker, id, { lease: 30 });

    // Held to the last millisecond, and over at the lease's very end.
    setSystemTime(new Date(Date.parse(old.until) - 1));
    expect(
      refused(await owner.post(`/tasks/${id}/needs`, { needs: [need] })),
    ).toEqual([409, "task_claimed"]);
    setSystemTime(new Date(Date.parse(old.until)));
    expect(
      refused(
        await worker.post(`/tasks/${id}/renew`, {
          epoch: old.epoch,
          token: old.token,
        }),
      ),
    ).toEqual([409, "claim_lost"]);

    const waiting = await owner.write<TaskAnswer>(`/tasks/${id}/needs`, {
      needs: [need],
    });
    expect(waiting.task.task).toMatchObject({ state: "waiting", claim: null });
    expect(waiting.task.labels["board.task"]).toBe("waiting");
    expect(refused(await worker.post(`/tasks/${id}/claim`, {}))).toEqual([
      409,
      "task_waiting",
    ]);

    await complete(owner, need);
    expect(await taskOf(owner, id)).toMatchObject({ state: "ready", epoch: 1 });
    expect((await claim(worker, id)).epoch).toBe(2);
    const { events } = await owner.drain(start);
    expect(typesOf(events.filter((event) => event.payload.id === id))).toEqual([
      "task.claimed",
      "task.expired",
      "task.needs_changed",
      "task.ready",
      "task.claimed",
    ]);
  });

  test("a failed task claims as finished, and its owner can call it off", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const worker = h.client("token-bo");
    const id = await makeTask(owner, "doomed");
    const held = await claim(worker, id);
    await worker.write(`/tasks/${id}/fail`, {
      epoch: held.epoch,
      token: held.token,
      reason: "no such host",
    });
    expect(refused(await worker.post(`/tasks/${id}/claim`, {}))).toEqual([
      409,
      "task_finished",
    ]);
    const canceled = await owner.write<TaskAnswer>(`/tasks/${id}/cancel`, {
      reason: "not worth it",
    });
    expect(canceled.task.task).toMatchObject({
      state: "canceled",
      reason: "not worth it",
    });
    expect(refused(await owner.post(`/tasks/${id}/reopen`, {}))).toEqual([
      409,
      "task_finished",
    ]);
  });

  test("calling off a held task ends its hold", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const id = await makeTask(owner, "held");
    await owner.write(`/tasks/${id}/block`, { reason: "ok?", kind: "ask" });
    const canceled = await owner.write<TaskAnswer>(`/tasks/${id}/cancel`, {
      reason: "no",
    });
    expect(canceled.task.task).toMatchObject({
      state: "canceled",
      blocked: null,
    });
  });

  test("an edit of a root already held keeps the question it is held for", async () => {
    const h = stage.board();
    const author = h.client("token-ada");
    const owner = h.client("token-bo");
    const root = await author.say("work", "the site is slow");
    await owner.write("/tasks", { re: root.id }, 201);
    await owner.write(`/tasks/${root.id}/block`, {
      reason: "approve the spend?",
      kind: "awaiting_approval",
    });
    await author.write(`/messages/${root.id}/edit`, {
      text: "the site is very slow",
    });
    expect(await taskOf(owner, root.id)).toMatchObject({
      state: "blocked",
      blocked: { kind: "awaiting_approval", reason: "approve the spend?" },
    });

    // One that nothing holds yet is held by the edit, which ends its claim.
    await owner.write(`/tasks/${root.id}/unblock`);
    const held = await claim(owner, root.id);
    await author.write(`/messages/${root.id}/edit`, { text: "all is well" });
    expect(await taskOf(owner, root.id)).toMatchObject({
      state: "blocked",
      claim: null,
      blocked: { kind: "edited" },
    });
    expect(
      refused(
        await owner.post(`/tasks/${root.id}/complete`, {
          epoch: held.epoch,
          token: held.token,
        }),
      ),
    ).toEqual([409, "claim_lost"]);
  });

  test("of a claim's settling writes that race, one lands", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const worker = h.client("token-bo");
    const id = await makeTask(owner, "settle me once");
    const { epoch, token } = await claim(worker, id);
    const start = await owner.head();
    const answers = await Promise.all([
      worker.post(`/tasks/${id}/complete`, { epoch, token, result: "done" }),
      worker.post(`/tasks/${id}/fail`, { epoch, token, reason: "gave up" }),
      worker.post(`/tasks/${id}/release`, { epoch, token }),
      worker.post(`/tasks/${id}/block`, { epoch, token, reason: "which?" }),
    ]);
    const lost = answers.filter((answer) => answer.status !== 200);
    expect(lost.map(refused)).toEqual(
      Array.from({ length: 3 }, () => [409, "claim_lost"]),
    );
    expect((await owner.drain(start)).events).toHaveLength(1);
  });

  test("a claim sent again with its token is the same claim, and a new one after its lease", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const worker = h.client("token-bo");
    const id = await makeTask(owner, "retry me");
    const token = "A".repeat(43);
    const twice = await Promise.all([
      claim(worker, id, { token, lease: 30 }),
      claim(worker, id, { token, lease: 30 }),
    ]);
    expect(twice[0]).toEqual(twice[1]);
    expect(twice[0].epoch).toBe(1);

    setSystemTime(new Date(Date.parse(twice[0].until)));
    expect((await claim(worker, id, { token, lease: 30 })).epoch).toBe(2);
    // The token fits, and the epoch says which claim it was for.
    expect(
      refused(await worker.post(`/tasks/${id}/complete`, { epoch: 1, token })),
    ).toEqual([409, "claim_lost"]);
  });

  test("deleting a claimed root ends the claim, and what waited on it stays waiting", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const worker = h.client("token-bo");
    const id = await makeTask(owner, "about to go");
    const after = await makeTask(owner, "waits", { needs: [id] });
    const { epoch, token } = await claim(worker, id);
    await owner.write(`/messages/${id}/delete`);
    const late = await worker.post(`/tasks/${id}/complete`, { epoch, token });
    expect(late.status).toBeGreaterThanOrEqual(400);
    expect(late.status).toBeLessThan(500);
    expect(await taskOf(owner, after)).toMatchObject({ state: "waiting" });
    const next = await worker.write<{ task: null }>("/tasks/claim", {
      channel: "work",
      from: [h.person("token-ada").id],
    });
    expect(next.task).toBeNull();
  });
});

describe("a write that fails partway", () => {
  test("a completion that cannot ready its dependents completes nothing", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const need = await makeTask(owner, "first");
    const next = await makeTask(owner, "second", { needs: [need] });
    const { epoch, token } = await claim(owner, need);
    const start = await owner.head();
    const allow = refuseInserts(h, "journal", "NEW.type = 'task.ready'");
    const failed = await owner.post(`/tasks/${need}/complete`, {
      epoch,
      token,
    });
    expect(failed.status).toBe(500);
    expect(await taskOf(owner, need)).toMatchObject({
      state: "claimed",
      epoch,
    });
    expect(await taskOf(owner, next)).toMatchObject({ state: "waiting" });
    expect((await owner.drain(start)).events).toEqual([]);

    // The claim is still good, so the same write lands once it can.
    allow();
    await owner.write(`/tasks/${need}/complete`, { epoch, token });
    expect(await taskOf(owner, next)).toMatchObject({ state: "ready" });
  });

  test("a task made with a claim that cannot land is not made at all", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const root = await owner.say("work", "already here");
    const start = await owner.head();
    const allow = refuseInserts(h, "journal", "NEW.type = 'task.claimed'");
    const made = await owner.post("/tasks", {
      channel: "work",
      text: "mine",
      claim: true,
    });
    const adopted = await owner.post("/tasks", { re: root.id, claim: true });
    expect([made.status, adopted.status]).toEqual([500, 500]);
    const all = await owner.read<TasksAnswer>("/tasks", { state: "all" });
    expect(all.tasks).toEqual([]);
    expect((await owner.drain(start)).events).toEqual([]);

    allow();
    const landed = must(
      await owner.post<ClaimAnswer>("/tasks", {
        re: root.id,
        claim: true,
        lease: 60,
      }),
      201,
      "POST /tasks",
    );
    expect(landed.claim.epoch).toBe(1);
    expect(landed.task.task).toMatchObject({ state: "claimed", epoch: 1 });
    expect(typesOf((await owner.drain(start)).events)).toEqual([
      "task.created",
      "task.claimed",
    ]);
  });

  test("a batch that fails on its last task makes none, and its id is free again", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const batch = {
      id: "nightly",
      channel: "work",
      tasks: [{ text: "one" }, { text: "two" }, { text: "poison" }],
    };
    const allow = refuseInserts(h, "messages", "NEW.text = 'poison'");
    expect((await owner.post("/tasks/batch", batch)).status).toBe(500);
    expect((await owner.channel("work")).messages).toEqual([]);
    expect(refused(await owner.get("/tasks/batch/nightly"))).toEqual([
      404,
      "batch_not_found",
    ]);
    allow();
    const made = await owner.write<{ tasks: WireMessage[] }>(
      "/tasks/batch",
      batch,
      201,
    );
    expect(made.tasks.map((task) => task.text)).toEqual([
      "one",
      "two",
      "poison",
    ]);
  });
});

describe("sending the same request again", () => {
  test("a task's retry gets the task, though what it needs was called off since", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const need = await makeTask(owner, "a need");
    const body = { id: "retry-1", needs: [need] };
    const first = await makeTask(owner, "depends", body);
    await owner.write(`/tasks/${need}/cancel`, { reason: "no longer" });
    expect(await makeTask(owner, "depends", body)).toBe(first);
    // A new task still can't wait for it, and the id is no one else's.
    expect(
      refused(
        await owner.post("/tasks", {
          channel: "work",
          text: "depends",
          needs: [need],
        }),
      ),
    ).toEqual([400, "invalid_needs"]);
    expect(
      refused(
        await h.client("token-bo").post("/tasks", {
          id: "retry-1",
          channel: "work",
          text: "depends",
        }),
      ),
    ).toEqual([409, "duplicate_id"]);
  });

  test("one batch sent twice at once is made once, and another under its id is refused", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const batch = {
      id: "plan",
      channel: "work",
      tasks: [
        { key: "a", text: "a" },
        { text: "b", needs: [{ key: "a" }] },
      ],
    };
    const send = (body: unknown): Promise<Reply<{ tasks: WireMessage[] }>> =>
      owner.post<{ tasks: WireMessage[] }>("/tasks/batch", body);
    const [one, two] = await Promise.all([send(batch), send(batch)]);
    const ids = one.body.tasks.map((task) => task.id);
    expect(ids).toHaveLength(2);
    expect(two.body.tasks.map((task) => task.id)).toEqual(ids);

    // The same request is the same batch, whatever became of its tasks.
    await complete(owner, ids[0]!);
    await owner.write(`/messages/${ids[1]}/delete`);
    expect((await send(batch)).body.tasks.map((task) => task.id)).toEqual(ids);
    const other = await send({ ...batch, tasks: [{ text: "something else" }] });
    expect(refused(other)).toEqual([409, "duplicate_id"]);
    expect((await owner.channel("work")).messages).toHaveLength(2);
  });

  test("a batch reads back only to its maker, where that caller may read", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const batch = {
      id: "secret-plan",
      channel: "work",
      tasks: [{ text: "rotate the keys" }],
    };
    const fixer = owner.as("fixer");
    await fixer.write("/tasks/batch", batch, 201);
    const missing = [404, "batch_not_found"];
    const read = async (client: Client): Promise<unknown> =>
      refused(await client.get("/tasks/batch/secret-plan"));
    expect(await read(fixer)).toEqual([200, null]);
    expect(await read(owner)).toEqual([200, null]);
    expect(await read(h.client("token-bo"))).toEqual(missing);
    expect(await read(fixer.narrowed("other=read"))).toEqual(missing);
    expect(await read(owner.as("triage"))).toEqual(missing);
    expect(
      refused(await owner.as("triage").post("/tasks/batch", batch)),
    ).toEqual([409, "duplicate_id"]);
  });
});

describe("finding tasks and threads", () => {
  test("owner names a principal by handle, whichever profile made the task", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const root = await h.client("token-bo").say("work", "someone's thread");
    await owner.say("general", "hello");
    const made = await makeTask(owner.as("fixer"), "by a profile");
    await owner.write("/tasks", { re: root.id }, 201);
    const listed = async (name: string): Promise<string[]> =>
      (await owner.read<TasksAnswer>("/tasks", { owner: name })).tasks
        .map((entry) => entry.message.id)
        .sort();
    const both = [root.id, made].sort();
    expect(await listed(h.person("token-ada").id)).toEqual(both);
    expect(await listed("ada")).toEqual(both);
    expect(await listed("bo")).toEqual([]);
  });

  test("a claim that names an owner by handle is refused, not left waiting", async () => {
    const h = stage.board();
    await makeTask(h.client("token-ada"), "for whoever asks properly");
    const answer = await h
      .client("token-bo")
      .post("/tasks/claim", { channel: "work", from: ["ada"] });
    expect(refused(answer)).toEqual([400, "invalid_from"]);
  });

  test("tasks page in order with nothing skipped or repeated while they change", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const ids: string[] = [];
    for (let at = 0; at < 7; at++) ids.push(await makeTask(owner, `t${at}`));
    const seen: string[] = [];
    let after: string | undefined;
    for (let page = 0; page < 10; page++) {
      const read = await owner.read<TasksAnswer>("/tasks", {
        limit: 2,
        ...(after === undefined ? {} : { after }),
      });
      if (read.tasks.length === 0) break;
      seen.push(...read.tasks.map((entry) => entry.message.id));
      // One already listed finishes: the pages after it must not shift.
      await complete(owner, read.tasks[0]!.message.id);
      after = read.cursor;
    }
    expect(seen).toEqual(ids);
  });

  test("a thread read without a limit is the whole thread", async () => {
    const h = stage.board();
    const ada = h.client("token-ada");
    const root = await ada.say("work", "long talk");
    const ids: string[] = [];
    for (let at = 0; at < 60; at++) {
      ids.push((await ada.reply(root.id, `reply ${at}`)).id);
    }
    const whole = await ada.thread(root.id);
    expect(whole.replies.map((reply) => reply.id)).toEqual(ids);
    expect(whole.cursor).toBe(ids[59]!);
    const read = async (
      query: Record<string, string | number>,
    ): Promise<string[]> =>
      (
        await ada.read<{ replies: WireMessage[] }>(
          `/messages/${root.id}`,
          query,
        )
      ).replies.map((reply) => reply.id);
    expect(await read({ after: ids[4]! })).toEqual(ids.slice(5));
    expect(await read({ after: ids[4]!, limit: 3 })).toEqual(ids.slice(5, 8));
    expect(await read({ limit: 3 })).toEqual(ids.slice(-3));
  });
});

describe("a thread whose root was deleted", () => {
  test("takes replies still, in place and fenced, and nothing brings the root back", async () => {
    const h = stage.board();
    const ada = h.client("token-ada");
    const bo = h.client("token-bo");
    const root = await ada.say("work", "the secret plan", {
      labels: { pr: "acme/web#1" },
    });
    const early = await bo.reply(root.id, "on it");
    await ada.write(`/messages/${root.id}/delete`);
    const start = await ada.head();

    // One names the root, one a reply, and one the message it must follow.
    const late = await bo.reply(root.id, "a late word");
    const under = await bo.reply(late.id, "and another");
    const fenced = await bo.post(`/messages`, {
      re: root.id,
      text: "too late",
      after: early.id,
    });
    expect(refused(fenced)).toEqual([409, "newer_message"]);

    const thread = await ada.thread(root.id);
    expect(thread.message).toMatchObject({
      deleted: true,
      text: "",
      labels: {},
    });
    expect(thread.replies.map((reply) => reply.id)).toEqual([
      early.id,
      late.id,
      under.id,
    ]);
    expect((await ada.channel("work")).messages.map((m) => m.text)).toEqual([
      "",
      "on it",
      "a late word",
      "and another",
    ]);

    // Search finds the reply, and never the root by what it said or carried.
    const found = async (query: Record<string, string>): Promise<string[]> =>
      (
        await ada.read<{ threads: { message: WireMessage }[] }>("/threads", {
          channel: "work",
          ...query,
        })
      ).threads.map((entry) => entry.message.id);
    expect(await found({ text: "late word" })).toEqual([root.id]);
    expect(await found({ text: "secret plan" })).toEqual([]);
    expect(await found({ label: "pr=acme/web#1" })).toEqual([]);

    // Its author hears of the replies alone, and nothing says what was deleted.
    const inbox = await ada.read<InboxAnswer>("/me/inbox");
    expect(inbox.items).toMatchObject([{ thread: root.id, unread: 3 }]);
    const { events } = await ada.drain(start);
    expect(typesOf(events)).toEqual(["message.posted", "message.posted"]);
    for (const answer of [thread, inbox, events]) {
      expect(JSON.stringify(answer)).not.toContain("secret plan");
    }
  });

  test("a task's thread takes replies too, and the task stays canceled", async () => {
    const h = stage.board();
    const ada = h.client("token-ada");
    const bo = h.client("token-bo");
    const id = await makeTask(ada, "the secret task");
    const { epoch, token } = await claim(bo, id);
    await ada.write(`/messages/${id}/delete`);
    const late = await bo.reply(id, "I had half of it done");
    const thread = await ada.thread(id);
    expect(thread.replies.map((reply) => reply.id)).toEqual([late.id]);
    expect(thread.message.deleted).toBe(true);
    for (const reply of [
      await bo.post(`/tasks/${id}/complete`, { epoch, token }),
      await bo.post(`/tasks/${id}/claim`, {}),
    ]) {
      expect(reply.status).toBeGreaterThanOrEqual(400);
      expect(reply.status).toBeLessThan(500);
    }
    expect((await ada.read<TasksAnswer>("/tasks")).tasks).toEqual([]);
  });
});

describe("the inbox around tasks", () => {
  test("a task's root arrives as it was written: a later edit neither adds nor drops a mention", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const reader = h.client("token-bo");
    const mention = `@[${h.person("token-bo").id}]`;
    const plain = await makeTask(owner, "nobody in particular");
    const named = await makeTask(owner, `${mention} please look`);
    await owner.write(`/messages/${plain}/edit`, { text: `${mention} hey` });
    await owner.write(`/messages/${named}/edit`, { text: "never mind" });
    const inbox = await reader.read<InboxAnswer>("/me/inbox");
    expect(inbox.items.map((item) => item.thread)).toEqual([named]);
  });

  test("a mark reads what had arrived, and only what comes after is new", async () => {
    const h = stage.board();
    const ada = h.client("token-ada");
    const bo = h.client("token-bo");
    const need = await makeTask(ada, "first");
    const profile = `${h.person("token-ada").id}+helper`;
    const id = await makeTask(ada, "then this", {
      needs: [need],
      for: profile,
    });
    const helper = ada.as("helper");
    const only = async (): Promise<InboxAnswer["items"][number]> => {
      const page = await helper.read<InboxAnswer>("/me/inbox");
      expect(page.items).toHaveLength(1);
      expect(page.unread).toBe(
        page.items[0]!.unread > 0 || page.items[0]!.unreadTask !== null ? 1 : 0,
      );
      return page.items[0]!;
    };
    expect(await only()).toMatchObject({
      thread: id,
      unread: 0,
      unreadTask: "assigned",
    });
    await helper.write("/me/inbox/read", { id });
    expect(await only()).toMatchObject({ unread: 0, unreadTask: null });
    await helper.write("/me/inbox/follow", { thread: id });

    const first = await bo.reply(id, "one");
    const second = await bo.reply(id, "two");
    expect(await only()).toMatchObject({ unread: 2, unreadFrom: first.id });
    await helper.write("/me/inbox/read", { id: first.id });
    expect(await only()).toMatchObject({ unread: 1, unreadFrom: second.id });
    await complete(ada, need);
    expect(await only()).toMatchObject({ unread: 1, unreadTask: "ready" });
    await helper.reply(id, "on it");
    expect(await only()).toMatchObject({ unread: 0, unreadTask: null });
  });
});

describe("schedules under failure", () => {
  const minute = 60_000;

  test("a send that fails once lands once, and the ones after keep their times", async () => {
    const h = stage.board();
    const ada = h.client("token-ada");
    const start = Date.parse("2030-01-01T09:00:00.000Z");
    setSystemTime(new Date(start - minute));
    const { schedule } = await ada.write<ScheduleAnswer>(
      "/schedules",
      {
        channel: "standup",
        text: "what's on today?",
        at: new Date(start).toISOString(),
        every: "1h",
      },
      201,
    );
    const nextOf = async (): Promise<ScheduleAnswer["schedule"]> => {
      const page = await ada.read<{ schedules: ScheduleAnswer["schedule"][] }>(
        "/schedules",
      );
      const found = page.schedules.find((entry) => entry.id === schedule.id);
      if (found === undefined) throw new Error("the schedule is gone");
      return found;
    };

    const allow = refuseInserts(h, "messages", "NEW.channel = 'standup'");
    setSystemTime(new Date(start));
    expect(await nextOf()).toMatchObject({ sent: 0 });
    allow();
    setSystemTime(new Date(start + 5 * minute));
    // Two readers at once catch up on the one send between them.
    const [caught] = await Promise.all([nextOf(), nextOf()]);
    expect(caught).toMatchObject({
      sent: 1,
      next: new Date(start + 60 * minute).toISOString(),
    });
    expect((await ada.channel("standup")).messages).toHaveLength(1);

    // Down for hours: one send for the slots missed, then back on the hour.
    setSystemTime(new Date(start + 200 * minute));
    expect(await nextOf()).toMatchObject({
      sent: 2,
      next: new Date(start + 240 * minute).toISOString(),
    });
    expect((await ada.channel("standup")).messages).toHaveLength(2);
  });

  test("a send that landed but was not recorded is not sent again", async () => {
    const h = stage.board();
    const ada = h.client("token-ada");
    const start = Date.parse("2030-01-01T09:00:00.000Z");
    setSystemTime(new Date(start - minute));
    await ada.write(
      "/schedules",
      { channel: "once", text: "ping", at: new Date(start).toISOString() },
      201,
    );
    h.storage.sql.exec(
      `CREATE TRIGGER refuse_record BEFORE UPDATE OF sent ON schedules
       BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`,
    );
    setSystemTime(new Date(start));
    await ada.read("/schedules");
    expect((await ada.channel("once")).messages).toHaveLength(1);
    h.storage.sql.exec("DROP TRIGGER refuse_record");
    setSystemTime(new Date(start + 5 * minute));
    const page = await ada.read<{ schedules: ScheduleAnswer["schedule"][] }>(
      "/schedules",
      { all: true },
    );
    expect(page.schedules).toMatchObject([{ sent: 1, state: "done" }]);
    expect((await ada.channel("once")).messages).toHaveLength(1);
  });

  test("a schedule canceled just before it is due never sends, however often it is canceled", async () => {
    const h = stage.board();
    const ada = h.client("token-ada");
    const start = Date.parse("2030-01-01T09:00:00.000Z");
    setSystemTime(new Date(start - minute));
    const { schedule } = await ada.write<ScheduleAnswer>(
      "/schedules",
      { channel: "off", text: "ping", at: new Date(start).toISOString() },
      201,
    );
    const cancel = (): Promise<{ canceled: boolean }> =>
      ada.write<{ canceled: boolean }>(`/schedules/${schedule.id}/cancel`);
    const answers = await Promise.all([cancel(), cancel()]);
    expect(answers.map((answer) => answer.canceled).sort()).toEqual([
      false,
      true,
    ]);
    setSystemTime(new Date(start + minute));
    await ada.read("/schedules");
    expect((await ada.channel("off")).messages).toEqual([]);
  });
});

describe("held claims", () => {
  test("a completed prerequisite wakes a held claim, and an aborted one takes nothing", async () => {
    const h = stage.board();
    const owner = h.client("token-ada");
    const need = await makeTask(owner, "first", { labels: { step: "one" } });
    const next = await makeTask(owner, "second", {
      needs: [need],
      labels: { step: "two" },
    });
    const gone = stage.controller();
    const body = { channel: "work", label: { step: "two" }, wait: 25 };
    const aborted = hold(
      owner.request("POST", "/tasks/claim", { body, signal: gone.signal }),
    );
    await h.probe.held("claimReadyTask");
    gone.abort();
    await expect(aborted).rejects.toThrow();
    await h.probe.idle("claimReadyTask");

    const waiting = hold(
      owner.request<ClaimAnswer>("POST", "/tasks/claim", {
        body,
        signal: stage.controller().signal,
      }),
    );
    await h.probe.held("claimReadyTask");
    await complete(owner, need);
    const answer = must(
      await within(waiting, 10_000, "the held claim"),
      200,
      "POST /tasks/claim",
    );
    expect(answer.task.id).toBe(next);
    expect(answer.claim.epoch).toBe(1);
  });
});
