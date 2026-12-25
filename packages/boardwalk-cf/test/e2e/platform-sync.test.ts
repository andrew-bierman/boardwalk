import { afterEach, describe, expect, test } from "bun:test";
import type { Board } from "@vercel/board";
import { createSyncWebhookRouter } from "../../src/sync/index.ts";
import {
  codeOf,
  createStage,
  deliverGitHub,
  deliverLinear,
  deliverSlack,
  fingerprint,
  hold,
  must,
  typesOf,
  within,
  type BoardHarness,
  type Client,
} from "./harness.ts";

const stage = createStage();
afterEach(() => stage.cleanup());

const GITHUB_SECRET = "github-webhook-secret";
const SLACK_SECRET = "slack-signing-secret";
const LINEAR_SECRET = "linear-webhook-secret";

/** Every platform importing straight onto the board, each into its own channel. */
const importing = (team: Board) =>
  createSyncWebhookRouter({
    github: {
      secret: GITHUB_SECRET,
      board: team,
      syncKey: "gh",
      mode: "import",
      channelForRepo: { "acme/app": "eng/github" },
    },
    slack: {
      signingSecret: SLACK_SECRET,
      board: team,
      syncKey: "sl",
      mode: "import",
      channelForSlackChannel: { C01OPS: "ops/slack" },
    },
    linear: {
      secret: LINEAR_SECRET,
      board: team,
      syncKey: "ln",
      mode: "import",
      channelForTeam: { ENG: "eng/linear" },
    },
  });

/** GitHub queued in the board's inbox for a sync worker, instead of imported. */
const queueing = (team: Board) =>
  createSyncWebhookRouter({
    github: {
      secret: GITHUB_SECRET,
      board: team,
      syncKey: "gh-queue",
      channelForRepo: { "acme/app": "eng/github" },
    },
  });

const issue = (
  number: number,
  action: string,
  title: string,
  updatedAt: string,
): Record<string, unknown> => ({
  action,
  repository: { full_name: "acme/app" },
  issue: {
    number,
    title,
    body: `Body of ${title}`,
    html_url: `https://github.com/acme/app/issues/${number}`,
    state: "open",
    updated_at: updatedAt,
    user: { id: 101, login: "alice" },
  },
  sender: { id: 101, login: "alice" },
});

const comment = (
  number: number,
  id: number,
  action: string,
  body: string,
  updatedAt?: string,
): Record<string, unknown> => ({
  action,
  repository: { full_name: "acme/app" },
  issue: { number, title: "whatever" },
  comment: {
    id,
    body,
    ...(updatedAt !== undefined ? { updated_at: updatedAt } : {}),
    user: { id: 202, login: "bob" },
  },
});

const slackMessage = (
  eventId: string,
  ts: string,
  text: string,
  threadTs?: string,
): Record<string, unknown> => ({
  type: "event_callback",
  event_id: eventId,
  event: {
    type: "message",
    channel: "C01OPS",
    ts,
    ...(threadTs !== undefined ? { thread_ts: threadTs } : {}),
    user: "U_ALICE",
    text,
  },
});

const messageIdOf = (delivery: { body: Record<string, unknown> }): string => {
  const id = delivery.body.messageId;
  if (typeof id !== "string" || id === "") {
    throw new Error(`no messageId in ${JSON.stringify(delivery.body)}`);
  }
  return id;
};

const hook = (h: BoardHarness, platform: string): string =>
  `${h.url}/webhooks/${platform}`;

describe("platform sync, from a signed webhook to every client's feed", () => {
  test("a GitHub issue and its comment arrive as a thread that clients read and hear about on a held poll", async () => {
    const h = stage.board({ webhooks: importing });
    const ada = h.client("token-ada");
    const bo = h.client("token-bo");
    const start = await ada.head();

    const controller = stage.controller();
    const poll = hold(
      bo.events(
        { after: start, wait: 25, channel: "eng/github" },
        controller.signal,
      ),
    );
    await h.probe.held("events");

    const opened = await deliverGitHub(
      hook(h, "github"),
      GITHUB_SECRET,
      "issues",
      issue(7, "opened", "Login is broken", "2026-03-01T10:00:00Z"),
    );
    expect(opened.status).toBe(200);
    const rootId = messageIdOf(opened);

    const woke = must(await within(poll, 10_000, "the held poll"), 200, "poll");
    expect(woke.events[0]?.type).toBe("message.posted");
    expect(woke.events[0]?.message?.id).toBe(rootId);

    const commented = await deliverGitHub(
      hook(h, "github"),
      GITHUB_SECRET,
      "issue_comment",
      comment(7, 31, "created", "I can reproduce this"),
    );
    expect(commented.status).toBe(200);
    const replyId = messageIdOf(commented);

    for (const client of [ada, bo]) {
      const thread = await client.thread(rootId);
      expect(thread.message.channel).toBe("eng/github");
      expect(thread.message.text).toContain("Login is broken");
      expect(thread.message.text).toContain(
        "https://github.com/acme/app/issues/7",
      );
      expect(thread.message.from).toBe("gh");
      expect(thread.message.origin?.thread).toContain("acme/app");
      expect(thread.message.author?.handle).toContain("alice");
      expect(thread.replies.map((reply) => reply.id)).toEqual([replyId]);
      expect(thread.replies[0]?.text).toBe("I can reproduce this");
      expect(thread.replies[0]?.author?.handle).toContain("bob");
    }
    const listed = await bo.channel("eng/github");
    expect(listed.messages.map((message) => message.id)).toEqual([
      rootId,
      replyId,
    ]);

    // The feed tells it the same way to both, and a person can answer in the thread.
    const posted = (client: Client) =>
      client
        .drain(start, { channel: "eng/github" })
        .then((page) =>
          page.events.filter((event) => event.type === "message.posted"),
        );
    const seen = await posted(ada);
    expect(seen.map((event) => event.message?.id)).toEqual([rootId, replyId]);
    expect(fingerprint(await posted(bo))).toEqual(fingerprint(seen));
    const answer = await bo.reply(rootId, "on it");
    expect((await ada.thread(rootId)).replies.map((reply) => reply.id)).toEqual(
      [replyId, answer.id],
    );
  });

  test("a delivery with a wrong or missing signature changes nothing, on any platform", async () => {
    const h = stage.board({ webhooks: importing });
    const ada = h.client("token-ada");
    const before = await ada.head({ all: true });
    const now = Date.now();

    const refusals = await Promise.all([
      deliverGitHub(
        hook(h, "github"),
        "not-the-secret",
        "issues",
        issue(1, "opened", "Forged", "2026-03-01T10:00:00Z"),
      ),
      deliverSlack(
        hook(h, "slack"),
        "not-the-secret",
        slackMessage("EvForged", "1700000000.000100", "forged"),
      ),
      // A true signature over a stale timestamp is a replay, not a delivery.
      deliverSlack(
        hook(h, "slack"),
        SLACK_SECRET,
        slackMessage("EvStale", "1700000000.000200", "stale"),
        Math.floor(now / 1000) - 3_600,
      ),
      deliverLinear(hook(h, "linear"), "not-the-secret", {
        type: "Issue",
        action: "create",
        webhookTimestamp: now,
        data: { id: "iss_forged", title: "Forged", team: { key: "ENG" } },
      }),
      deliverLinear(hook(h, "linear"), LINEAR_SECRET, {
        type: "Issue",
        action: "create",
        webhookTimestamp: now - 3_600_000,
        data: { id: "iss_stale", title: "Stale", team: { key: "ENG" } },
      }),
    ]);
    expect(refusals.map((refusal) => refusal.status)).toEqual([
      401, 401, 401, 401, 401,
    ]);
    const unsigned = await fetch(hook(h, "github"), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issues",
      },
      body: JSON.stringify(
        issue(2, "opened", "Unsigned", "2026-03-01T10:00:00Z"),
      ),
    });
    expect(unsigned.status).toBe(401);
    await unsigned.text();

    const after = await ada.drain(before, { all: true });
    expect(after.events.filter((event) => event.message !== undefined)).toEqual(
      [],
    );
    const channels = await ada.get("/channels");
    expect(channels.text).not.toContain("Forged");
    for (const channel of ["eng/github", "ops/slack", "eng/linear"]) {
      expect((await ada.channel(channel)).messages).toEqual([]);
    }
  });

  test("replayed deliveries land once, and an older edit delivered late never overwrites a newer one", async () => {
    const h = stage.board({ webhooks: importing });
    const ada = h.client("token-ada");
    const bo = h.client("token-bo");
    const start = await ada.head();
    const send = (event: string, payload: Record<string, unknown>) =>
      deliverGitHub(hook(h, "github"), GITHUB_SECRET, event, payload);

    const openedPayload = issue(
      9,
      "opened",
      "Ordering",
      "2026-03-01T10:00:00Z",
    );
    const opened = await send("issues", openedPayload);
    const rootId = messageIdOf(opened);
    const createdPayload = comment(9, 41, "created", "v0");
    const created = await send("issue_comment", createdPayload);
    const replyId = messageIdOf(created);

    // The same deliveries again, some at once: GitHub redelivers what it thinks was lost.
    const replays = await Promise.all([
      send("issues", openedPayload),
      send("issues", openedPayload),
      send("issue_comment", createdPayload),
      send("issue_comment", createdPayload),
    ]);
    for (const replay of replays) expect(replay.status).toBe(200);
    expect(messageIdOf(replays[0]!)).toBe(rootId);
    expect(messageIdOf(replays[2]!)).toBe(replyId);

    const text = async (client: Client): Promise<string | undefined> =>
      (await client.thread(rootId)).replies.find((one) => one.id === replyId)
        ?.text;
    const newer = comment(9, 41, "edited", "v2", "2026-03-01T10:09:00Z");
    const older = comment(9, 41, "edited", "v1", "2026-03-01T10:05:00Z");
    expect((await send("issue_comment", newer)).status).toBe(200);
    expect(await text(ada)).toBe("v2");
    // The edit made before it arrives after it, and then arrives again.
    expect((await send("issue_comment", older)).status).toBe(200);
    expect((await send("issue_comment", older)).status).toBe(200);
    expect((await send("issue_comment", newer)).status).toBe(200);
    expect(await text(ada)).toBe("v2");
    expect(await text(bo)).toBe("v2");

    // One issue, one comment, one edit: that is all any reader's feed holds.
    const listed = await bo.channel("eng/github");
    expect(listed.messages.map((message) => message.id)).toEqual([
      rootId,
      replyId,
    ]);
    const seen = await ada.drain(start, { channel: "eng/github" });
    const count = (type: string): number =>
      seen.events.filter((event) => event.type === type).length;
    expect(count("message.posted")).toBe(2);
    expect(count("message.edited")).toBe(1);
    expect(JSON.stringify(seen.events)).not.toContain('"v1"');
    expect(
      fingerprint((await bo.drain(start, { channel: "eng/github" })).events),
    ).toEqual(fingerprint(seen.events));
  });

  test("Slack messages, thread replies, edits and reactions reach the board's clients, each event once", async () => {
    const h = stage.board({ webhooks: importing });
    const ada = h.client("token-ada");
    const bo = h.client("token-bo").narrowed("ops/=read");
    const start = await ada.head();
    const send = (payload: Record<string, unknown>) =>
      deliverSlack(hook(h, "slack"), SLACK_SECRET, payload);

    const rootPayload = slackMessage(
      "EvRoot",
      "1700000500.100000",
      "Incident opened",
    );
    const root = await send(rootPayload);
    expect(root.status).toBe(200);
    const rootId = messageIdOf(root);
    expect(messageIdOf(await send(rootPayload))).toBe(rootId);

    const replyPayload = slackMessage(
      "EvReply",
      "1700000501.100000",
      "Investigating now",
      "1700000500.100000",
    );
    const replyId = messageIdOf(await send(replyPayload));
    expect(messageIdOf(await send(replyPayload))).toBe(replyId);

    const edited = await send({
      type: "event_callback",
      event_id: "EvEdit",
      event: {
        type: "message",
        subtype: "message_changed",
        channel: "C01OPS",
        message: {
          ts: "1700000501.100000",
          thread_ts: "1700000500.100000",
          user: "U_ALICE",
          text: "Root cause identified",
          edited: { user: "U_ALICE", ts: "1700000600.000000" },
        },
      },
    });
    expect(edited.status).toBe(200);
    const reaction = {
      type: "event_callback",
      event_id: "EvReact",
      event: {
        type: "reaction_added",
        user: "U_BOB",
        reaction: "eyes",
        item: { type: "message", channel: "C01OPS", ts: "1700000501.100000" },
      },
    };
    expect((await send(reaction)).status).toBe(200);
    expect((await send(reaction)).status).toBe(200);
    // A channel nobody mapped is not the board's business.
    const elsewhere = await send({
      type: "event_callback",
      event_id: "EvElsewhere",
      event: {
        type: "message",
        channel: "C99OTHER",
        ts: "1700000700.100000",
        user: "U_ALICE",
        text: "not for the board",
      },
    });
    expect(elsewhere.status).toBe(200);

    for (const client of [ada, bo]) {
      const thread = await client.thread(rootId);
      expect(thread.message.channel).toBe("ops/slack");
      expect(thread.message.text).toBe("Incident opened");
      expect(thread.replies.map((reply) => reply.id)).toEqual([replyId]);
      expect(thread.replies[0]?.text).toBe("Root cause identified");
      expect(thread.replies[0]?.reactions.eyes).toHaveLength(1);
    }
    const seen = await ada.drain(start);
    const count = (type: string): number =>
      seen.events.filter((event) => event.type === type).length;
    expect(count("message.posted")).toBe(2);
    expect(count("message.edited")).toBe(1);
    expect(count("reaction.added")).toBeGreaterThanOrEqual(1);
    expect(typesOf(seen.events).slice(0, 2)).toEqual([
      "message.posted",
      "message.posted",
    ]);
    expect(JSON.stringify(seen.events)).not.toContain("not for the board");
    expect(fingerprint((await bo.drain(start)).events)).toEqual(
      fingerprint(seen.events),
    );
  });

  test("a Linear issue and its comments arrive in order whatever order Linear delivers them in", async () => {
    const h = stage.board({ webhooks: importing });
    const ada = h.client("token-ada");
    const bo = h.client("token-bo");
    const start = await ada.head();
    const now = Date.now();
    const send = (payload: Record<string, unknown>) =>
      deliverLinear(hook(h, "linear"), LINEAR_SECRET, payload);

    const create = {
      type: "Issue",
      action: "create",
      webhookId: "wh-1",
      webhookTimestamp: now - 4_000,
      url: "https://linear.app/acme/issue/ENG-42",
      actor: { id: "usr_1", name: "Ada Lovelace" },
      data: {
        id: "iss_42",
        identifier: "ENG-42",
        title: "Build the adapter",
        description: "Workers native",
        team: { key: "ENG" },
        state: { name: "Todo" },
      },
    };
    const created = await send(create);
    expect(created.status).toBe(200);
    const rootId = messageIdOf(created);
    expect(messageIdOf(await send(create))).toBe(rootId);

    // Linear retries a failed delivery later, so the request is recent while
    // the change it tells of, stamped in `updatedAt`, may be older than the last.
    const retitle = (title: string, at: number): Record<string, unknown> => ({
      type: "Issue",
      action: "update",
      webhookId: "wh-1",
      webhookTimestamp: now,
      actor: { id: "usr_2", name: "Grace Hopper" },
      updatedFrom: { title: "whatever it was" },
      data: {
        id: "iss_42",
        identifier: "ENG-42",
        title,
        description: "Workers native",
        team: { key: "ENG" },
        state: { name: "Todo" },
        updatedAt: new Date(at).toISOString(),
      },
    });
    const newer = retitle("Build the hardened adapter", now - 1_000);
    const older = retitle("Build the adapter, maybe", now - 3_000);
    expect((await send(newer)).status).toBe(200);
    expect((await send(older)).status).toBe(200);
    expect((await send(newer)).status).toBe(200);

    const commentPayload = {
      type: "Comment",
      action: "create",
      webhookTimestamp: now - 500,
      actor: { id: "usr_2", name: "Grace Hopper" },
      data: {
        id: "cmt_1",
        body: "First draft ready",
        issueId: "iss_42",
        issue: { id: "iss_42", identifier: "ENG-42", team: { key: "ENG" } },
      },
    };
    const commented = await send(commentPayload);
    expect(commented.status).toBe(200);
    const replyId = messageIdOf(commented);
    expect(messageIdOf(await send(commentPayload))).toBe(replyId);

    for (const client of [ada, bo]) {
      const thread = await client.thread(rootId);
      expect(thread.message.channel).toBe("eng/linear");
      expect(thread.message.text).toContain("Build the hardened adapter");
      expect(thread.message.text).not.toContain("maybe");
      expect(thread.replies.map((reply) => reply.id)).toEqual([replyId]);
      expect(thread.replies[0]?.text).toBe("First draft ready");
    }
    const seen = await ada.drain(start, { channel: "eng/linear" });
    const posts = seen.events.filter(
      (event) => event.type === "message.posted",
    );
    expect(posts.map((event) => event.message?.id)).toEqual([rootId, replyId]);
    expect(JSON.stringify(seen.events)).not.toContain("maybe");
    expect(
      fingerprint((await bo.drain(start, { channel: "eng/linear" })).events),
    ).toEqual(fingerprint(seen.events));
  });

  // A redelivered issue update whose change the board already holds must not
  // be applied again as an edit to the same text: every reader's feed would get
  // a second `message.edited` that changed nothing.
  test("a redelivered Linear issue update tells the feed nothing new", async () => {
    const h = stage.board({ webhooks: importing });
    const ada = h.client("token-ada");
    const now = Date.now();
    const send = (payload: Record<string, unknown>) =>
      deliverLinear(hook(h, "linear"), LINEAR_SECRET, payload);
    const data = {
      id: "iss_7",
      identifier: "ENG-7",
      description: "Workers native",
      team: { key: "ENG" },
      state: { name: "Todo" },
    };
    const created = await send({
      type: "Issue",
      action: "create",
      webhookTimestamp: now,
      url: "https://linear.app/acme/issue/ENG-7",
      actor: { id: "usr_1", name: "Ada Lovelace" },
      data: { ...data, title: "First title" },
    });
    const rootId = messageIdOf(created);
    const update = {
      type: "Issue",
      action: "update",
      webhookTimestamp: now,
      url: "https://linear.app/acme/issue/ENG-7",
      actor: { id: "usr_1", name: "Ada Lovelace" },
      updatedFrom: { title: "First title" },
      data: {
        ...data,
        title: "Second title",
        updatedAt: new Date(now - 1_000).toISOString(),
      },
    };
    expect((await send(update)).status).toBe(200);
    const once = await ada.head();
    expect((await ada.thread(rootId)).message.text).toContain("Second title");

    expect((await send(update)).status).toBe(200);
    expect((await ada.thread(rootId)).message.text).toContain("Second title");
    expect((await ada.drain(once)).events).toEqual([]);
  });

  test("a webhook queued for a sync worker is leased to one of two competing workers, never both", async () => {
    const h = stage.board({ webhooks: queueing });
    const ada = h.client("token-ada");
    const start = await ada.head();
    const send = (event: string, payload: Record<string, unknown>) =>
      deliverGitHub(hook(h, "github"), GITHUB_SECRET, event, payload);

    const openedPayload = issue(5, "opened", "Queued", "2026-03-01T10:00:00Z");
    const first = await send("issues", openedPayload);
    expect(first.status).toBe(200);
    expect((await send("issues", openedPayload)).status).toBe(200);
    expect(
      (await send("issue_comment", comment(5, 51, "created", "first"))).status,
    ).toBe(200);
    expect(
      (await send("issue_comment", comment(5, 52, "created", "second"))).status,
    ).toBe(200);

    // Queued is not posted: no client sees a message until a worker imports it.
    expect((await ada.channel("eng/github")).messages).toEqual([]);
    expect((await ada.drain(start)).events).toEqual([]);

    // The board's own two workers ask at once. The thread's head goes to one of them.
    const texts: string[] = [];
    for (let round = 0; round < 3; round++) {
      const [one, two] = await Promise.all([
        h.team.inboxNext("gh-queue"),
        h.team.inboxNext("gh-queue"),
      ]);
      const leased = [...one, ...two];
      expect(leased).toHaveLength(1);
      const item = leased[0]!;
      texts.push(JSON.stringify(item.event));
      // Until it is acked, nobody is handed the events behind it.
      expect(await h.team.inboxNext("gh-queue")).toEqual([]);
      await h.team.inboxAck("gh-queue", item.id, { lease: item.lease });
    }
    expect(texts[0]).toContain("Queued");
    expect(texts[1]).toContain('"first"');
    expect(texts[2]).toContain('"second"');
    expect(await h.team.inboxNext("gh-queue")).toEqual([]);

    // The inbox is its owner's: another principal's key of the same name holds nothing.
    const other = await ada.get("/inbox/gh-queue/next");
    expect(other.text).not.toContain("Queued");
  });
});

interface Leased {
  id: string;
  thread: string;
  lease: string;
  attempt: number;
  event: { message: string; text: string };
}

const inboxEvent = (
  thread: string,
  index: number,
): Record<string, unknown> => ({
  id: `${thread}-${index}`,
  event: {
    channel: "ext:C1",
    thread: `ext:C1:${thread}`,
    subthread: null,
    kind: "message",
    message: `${thread}-${index}`,
    isRoot: index === 0,
    text: `${thread} #${index}`,
    context: null,
    author: {
      id: "ext:user:U1",
      handle: "una",
      name: "Una",
      avatar: null,
      isBot: false,
    },
  },
  raw: { thread, index },
});

describe("the sync inbox over HTTP", () => {
  test("two workers competing for one inbox each event exactly once, and each thread in order", async () => {
    const h = stage.board();
    // Two processes of one sync worker: the same credentials, separate connections.
    const pusher = h.client("token-bo");
    const workers = [h.client("token-bo"), h.client("token-bo")];
    await pusher.write("/watchers", {
      watch: {},
      sync: [{ key: "ext", platform: "slack" }],
    });

    const threads = ["t1", "t2", "t3"];
    const perThread = 5;
    for (let index = 0; index < perThread; index++) {
      await pusher.write("/inbox/ext", {
        events: threads.map((thread) => inboxEvent(thread, index)),
      });
    }
    // A redelivered batch is the same events, not more of them.
    await pusher.write("/inbox/ext", {
      events: threads.map((thread) => inboxEvent(thread, 0)),
    });

    const next = async (worker: Client): Promise<Leased[]> =>
      (await worker.read<{ items: Leased[] }>("/inbox/ext/next")).items;
    const ack = (worker: Client, item: Leased, lease = item.lease) =>
      worker.post(`/inbox/ext/${encodeURIComponent(item.id)}/ack`, { lease });

    // One worker holds every thread's head; the other is handed nothing.
    const heads = await next(workers[0]!);
    expect(heads.map((item) => item.event.message).sort()).toEqual([
      "t1-0",
      "t2-0",
      "t3-0",
    ]);
    expect(await next(workers[1]!)).toEqual([]);
    // A lease that is not the holder's acks nothing.
    const head = heads[0]!;
    const forged = await ack(workers[1]!, head, "not-the-lease");
    expect(forged.status).toBe(409);
    expect(codeOf(forged)).toBe("stale_lease");
    expect(await next(workers[1]!)).toEqual([]);
    // Acked, the thread moves on by one, and only that thread.
    expect((await ack(workers[0]!, head)).status).toBe(200);
    const after = await next(workers[1]!);
    expect(after.map((item) => item.event.message)).toEqual([
      `${head.thread.split(":").at(-1)}-1`,
    ]);

    // Both workers now drain the inbox at once.
    const handled: { worker: number; message: string }[] = heads
      .concat(after)
      .map((item) => ({
        worker: after.includes(item) ? 1 : 0,
        message: item.event.message,
      }));
    const pending: Leased[][] = [heads.slice(1), after];
    const total = threads.length * perThread;
    const work = async (index: number): Promise<void> => {
      const worker = workers[index]!;
      let mine = pending[index]!;
      for (let turn = 0; turn < 200; turn++) {
        for (const item of mine) {
          expect((await ack(worker, item)).status).toBe(200);
        }
        mine = await next(worker);
        for (const item of mine) {
          handled.push({ worker: index, message: item.event.message });
        }
        // Nothing for this worker and nothing left to hand out: the inbox is drained.
        if (mine.length === 0 && handled.length >= total) return;
      }
    };
    await within(
      Promise.all([work(0), work(1)]),
      20_000,
      "the workers to drain the inbox",
    );

    // Every event was handed out once, to one worker.
    const messages = handled.map((one) => one.message);
    expect(messages).toHaveLength(total);
    expect(new Set(messages).size).toBe(total);
    // And each thread was handed out in the order it arrived.
    for (const thread of threads) {
      expect(
        messages.filter((message) => message.startsWith(`${thread}-`)),
      ).toEqual(
        Array.from({ length: perThread }, (_, index) => `${thread}-${index}`),
      );
    }
    expect(await next(workers[0]!)).toEqual([]);
    // The inbox's record holds each event once, redelivered or not.
    const record = await workers[1]!.read<{ events: { id: string }[] }>(
      "/inbox/ext",
    );
    expect(record.events).toHaveLength(total);
    expect(new Set(record.events.map((event) => event.id)).size).toBe(total);
    // What was handled stays handled when the platform delivers it again.
    await pusher.write("/inbox/ext", {
      events: threads.map((thread) => inboxEvent(thread, perThread - 1)),
    });
    expect(await next(workers[1]!)).toEqual([]);
  });

  test("a caller narrowed with x-board-can is refused every sync record, and what it asked for never happens", async () => {
    const h = stage.board();
    const full = h.client("token-bo");
    const start = await full.head();
    await full.write("/watchers", {
      watch: {},
      sync: [{ key: "ext", platform: "slack" }],
    });
    await full.write("/inbox/ext", { events: [inboxEvent("t1", 0)] });
    const imported = await full.write<{ message: string }>("/sync/imports", {
      op: "post",
      from: "ext",
      channel: "dev",
      text: "imported by the full caller",
      id: "ext-1",
      author: {
        id: "ext:user:U1",
        handle: "una",
        name: "Una",
        avatar: null,
        isBot: false,
      },
      origin: {
        channel: "ext:C1",
        thread: "ext:C1:1",
        subthread: null,
        message: "1",
        context: null,
      },
    });

    const leased = (await full.read<{ items: Leased[] }>("/inbox/ext/next"))
      .items;
    expect(leased.map((item) => item.event.message)).toEqual(["t1-0"]);
    const held = leased[0]!;

    // Even every permission on every channel, once narrowed, is not the principal's own sync.
    for (const narrowed of [
      full.narrowed("*=all"),
      full.narrowed("dev=read,post,sync"),
    ]) {
      const refusals = await Promise.all([
        narrowed.post("/inbox/ext", { events: [inboxEvent("t9", 0)] }),
        narrowed.get("/inbox/ext"),
        narrowed.get("/inbox/ext/next"),
        narrowed.post(`/inbox/ext/${encodeURIComponent(held.id)}/ack`, {
          lease: held.lease,
        }),
        narrowed.post("/watchers", {
          watch: {},
          sync: [{ key: "mine", platform: "slack" }],
        }),
      ]);
      for (const refusal of refusals) {
        expect(refusal.status).toBe(403);
        expect(codeOf(refusal)).toBe("forbidden");
        expect(refusal.text).not.toContain("t1 #0");
      }
    }
    // And a caller narrowed to less than sync imports nothing at all.
    const unsynced = await full
      .narrowed("dev=read,post")
      .post("/sync/imports", {
        op: "post",
        from: "ext",
        channel: "dev",
        text: "imported by the narrowed caller",
        id: "ext-2",
        author: {
          id: "ext:user:U1",
          handle: "una",
          name: "Una",
          avatar: null,
          isBot: false,
        },
        origin: {
          channel: "ext:C1",
          thread: "ext:C1:2",
          subthread: null,
          message: "2",
          context: null,
        },
      });
    expect(unsynced.status).toBe(403);
    expect(codeOf(unsynced)).toBe("forbidden");

    // Nothing the narrowed caller asked for happened.
    const dev = await full.channel("dev");
    expect(dev.messages.map((message) => message.id)).toEqual([
      imported.message,
    ]);
    const seen = await full.drain(start);
    expect(JSON.stringify(seen.events)).not.toContain("narrowed caller");
    // The lease the full caller holds is still its own, and still the only event queued.
    const queued = await full.read<{ events: unknown[] }>("/inbox/ext");
    expect(queued.events).toHaveLength(1);
    expect(JSON.stringify(queued.events)).not.toContain("t9");
    const acked = await full.post(
      `/inbox/ext/${encodeURIComponent(held.id)}/ack`,
      { lease: held.lease },
    );
    expect(acked.status).toBe(200);
  });
});
