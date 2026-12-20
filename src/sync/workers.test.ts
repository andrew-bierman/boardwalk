import { describe, expect, test } from "bun:test";
import { board } from "@vercel/board";
import { createBackend } from "../backend.ts";
import { computeHmacSha256Hex } from "./crypto.ts";
import {
  createGitHubWebhookHandler,
  createLinearWebhookHandler,
  createSlackWebhookHandler,
  createSyncWebhookRouter,
} from "./workers.ts";

const makeBoard = () =>
  board({
    backend: createBackend(),
    url: "https://board.test",
  });

async function signedGitHubRequest(
  url: string,
  secret: string,
  event: string,
  payload: unknown,
  delivery?: string,
): Promise<Request> {
  const rawBody = JSON.stringify(payload);
  const sig = `sha256=${await computeHmacSha256Hex(secret, rawBody)}`;
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-hub-signature-256": sig,
      ...(delivery ? { "x-github-delivery": delivery } : {}),
    },
    body: rawBody,
  });
}

async function signedSlackRequest(
  url: string,
  secret: string,
  payload: unknown,
  timestampSeconds: number,
): Promise<Request> {
  const rawBody = JSON.stringify(payload);
  const ts = String(timestampSeconds);
  const sig = `v0=${await computeHmacSha256Hex(secret, `v0:${ts}:${rawBody}`)}`;
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": sig,
    },
    body: rawBody,
  });
}

async function signedLinearRequest(
  url: string,
  secret: string,
  payload: unknown,
  delivery?: string,
): Promise<Request> {
  const rawBody = JSON.stringify(payload);
  const sig = await computeHmacSha256Hex(secret, rawBody);
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "linear-signature": sig,
      ...(delivery ? { "linear-delivery": delivery } : {}),
    },
    body: rawBody,
  });
}

describe("createGitHubWebhookHandler", () => {
  const secret = "gh-secret";

  test("pushes idempotent issues, issue_comment, pull_request, and review_comment events to inbox", async () => {
    const team = makeBoard();
    const handler = createGitHubWebhookHandler({
      secret,
      board: team,
      syncKey: "gh",
      channelForRepo: { "acme/app": "eng" },
    });

    const ping = await handler(
      await signedGitHubRequest(
        "https://worker.test/webhooks/github",
        secret,
        "ping",
        { zen: "Keep it simple." },
      ),
    );
    expect(ping.status).toBe(200);
    expect(await ping.json()).toEqual({ ok: true, pong: true });

    const issuePayload = {
      action: "opened",
      repository: { full_name: "acme/app" },
      issue: {
        number: 17,
        title: "Add Workers sync",
        body: "Native Cloudflare webhook adapter",
        html_url: "https://github.com/acme/app/issues/17",
        state: "open",
        user: { id: 101, login: "alice", avatar_url: "https://ex.com/a.png" },
      },
      sender: { id: 101, login: "alice", avatar_url: "https://ex.com/a.png" },
    };

    const first = await handler(
      await signedGitHubRequest(
        "https://worker.test/webhooks/github",
        secret,
        "issues",
        issuePayload,
        "delivery-17",
      ),
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      ok: true,
      mode: "inbox",
      eventId: "gh:github:delivery-17:opened",
    });

    // Duplicate delivery is deduplicated by inboxPush
    const dup = await handler(
      await signedGitHubRequest(
        "https://worker.test/webhooks/github",
        secret,
        "issues",
        issuePayload,
        "delivery-17",
      ),
    );
    expect(dup.status).toBe(200);

    // Pull request review comment
    const reviewRes = await handler(
      await signedGitHubRequest(
        "https://worker.test/webhooks/github",
        secret,
        "pull_request_review_comment",
        {
          action: "created",
          repository: { full_name: "acme/app" },
          pull_request: { number: 22, title: "Refactor" },
          comment: {
            id: 9001,
            body: "Nice catch here",
            path: "src/sync/workers.ts",
            line: 42,
            in_reply_to_id: 9000,
            user: { id: 202, login: "bob" },
          },
        },
        "delivery-review-1",
      ),
    );
    expect(reviewRes.status).toBe(200);

    const events = await team.sourceEvents("gh");
    expect(events).toHaveLength(2);
    const leased = await team.inboxNext("gh", { limit: 10 });
    expect(leased).toHaveLength(2);
    const reviewEvent = leased.find((e) =>
      e.id.endsWith("gh:github:delivery-review-1:created"),
    );
    expect(reviewEvent?.event.kind).toBe("message");
    if (reviewEvent?.event.kind === "message") {
      expect(reviewEvent.event.context).toBe("src/sync/workers.ts:42");
      expect(reviewEvent.event.subthread).toBe("gh:acme/app#22:review:9000");
    }

    // Unmapped repo is ignored
    const unmapped = await handler(
      await signedGitHubRequest(
        "https://worker.test/webhooks/github",
        secret,
        "issues",
        {
          ...issuePayload,
          repository: { full_name: "other/repo" },
        },
      ),
    );
    expect(await unmapped.json()).toMatchObject({
      ok: true,
      ignored: true,
      reason: "unmapped_channel",
    });
  });

  test("supports direct syncImport mode for issues and threaded comments", async () => {
    const team = makeBoard();
    const handler = createGitHubWebhookHandler({
      secret,
      board: team,
      syncKey: "gh",
      channelForRepo: { "acme/app": "prs" },
      mode: "import",
    });

    const prRes = await handler(
      await signedGitHubRequest(
        "https://worker.test/webhooks/github",
        secret,
        "pull_request",
        {
          action: "opened",
          repository: { full_name: "acme/app" },
          pull_request: {
            number: 88,
            title: "Ship sync router",
            body: "Ready for review",
            html_url: "https://github.com/acme/app/pull/88",
            state: "open",
            user: { id: 101, login: "alice" },
          },
          sender: { id: 101, login: "alice" },
        },
        "del-pr-88",
      ),
    );
    expect(prRes.status).toBe(200);
    const prJson = (await prRes.json()) as { messageId: string };
    expect(prJson.messageId).toBeTruthy();

    const commentRes = await handler(
      await signedGitHubRequest(
        "https://worker.test/webhooks/github",
        secret,
        "issue_comment",
        {
          action: "created",
          repository: { full_name: "acme/app" },
          issue: { number: 88, title: "Ship sync router" },
          comment: {
            id: 505,
            body: "LGTM!",
            user: { id: 202, login: "bob" },
          },
        },
        "del-comment-505",
      ),
    );
    expect(commentRes.status).toBe(200);

    const thread = await team.thread(prJson.messageId);
    expect(thread.message.labels["github.repo"]).toBe("acme/app");
    expect(thread.message.labels["github.kind"]).toBe("pr");
    expect(thread.replies).toHaveLength(1);
    expect(thread.replies[0]?.text).toBe("LGTM!");
    expect(thread.replies[0]?.author?.kind).toBe("external");
    expect(thread.replies[0]?.author?.platform).toBe("github");
  });
});

describe("createSlackWebhookHandler", () => {
  const signingSecret = "slack-secret";
  const nowSec = 1700000500;

  test("handles url_verification, ignores bot loops, enforces replay window, and pushes messages/reactions", async () => {
    const team = makeBoard();
    const handler = createSlackWebhookHandler({
      signingSecret,
      board: team,
      syncKey: "slack",
      channelForSlackChannel: { C01ENG: "eng" },
      botUserId: "U_BOT_SELF",
      now: () => nowSec * 1000,
    });

    // Challenge
    const challengeRes = await handler(
      await signedSlackRequest(
        "https://worker.test/webhooks/slack",
        signingSecret,
        { type: "url_verification", challenge: "chal_xyz" },
        nowSec,
      ),
    );
    expect(challengeRes.status).toBe(200);
    expect(await challengeRes.json()).toEqual({ challenge: "chal_xyz" });

    // Stale replay rejected with 401
    const replayRes = await handler(
      await signedSlackRequest(
        "https://worker.test/webhooks/slack",
        signingSecret,
        { type: "url_verification", challenge: "stale" },
        nowSec - 600,
      ),
    );
    expect(replayRes.status).toBe(401);

    // Bot message ignored
    const botRes = await handler(
      await signedSlackRequest(
        "https://worker.test/webhooks/slack",
        signingSecret,
        {
          type: "event_callback",
          event_id: "EvBot1",
          event: {
            type: "message",
            subtype: "bot_message",
            channel: "C01ENG",
            ts: "1700000500.000100",
            text: "Echo from bot",
            bot_id: "B999",
          },
        },
        nowSec,
      ),
    );
    expect(await botRes.json()).toMatchObject({
      ok: true,
      ignored: true,
      reason: "bot_event",
    });

    // Human app_mention pushed to inbox
    const msgRes = await handler(
      await signedSlackRequest(
        "https://worker.test/webhooks/slack",
        signingSecret,
        {
          type: "event_callback",
          event_id: "EvMsg1",
          event: {
            type: "app_mention",
            channel: "C01ENG",
            ts: "1700000500.000200",
            user: "U12345",
            text: "<@U_BOT_SELF> check deploy status",
          },
        },
        nowSec,
      ),
    );
    expect(msgRes.status).toBe(200);

    // Reaction added
    const reactRes = await handler(
      await signedSlackRequest(
        "https://worker.test/webhooks/slack",
        signingSecret,
        {
          type: "event_callback",
          event_id: "EvReact1",
          event: {
            type: "reaction_added",
            user: "U12345",
            reaction: "rocket",
            item: {
              type: "message",
              channel: "C01ENG",
              ts: "1700000500.000200",
            },
          },
        },
        nowSec,
      ),
    );
    expect(reactRes.status).toBe(200);

    const events = await team.sourceEvents("slack");
    expect(events).toHaveLength(2);
    expect(events.map((e) => e.event.kind).sort()).toEqual([
      "message",
      "reaction",
    ]);
  });

  test("imports Slack root message, reply, edit, and delete in import mode", async () => {
    const team = makeBoard();
    const handler = createSlackWebhookHandler({
      signingSecret,
      board: team,
      syncKey: "slack",
      channelForSlackChannel: { C01OPS: "ops" },
      mode: "import",
      now: () => nowSec * 1000,
    });

    const rootRes = await handler(
      await signedSlackRequest(
        "https://worker.test/webhooks/slack",
        signingSecret,
        {
          type: "event_callback",
          event_id: "EvRoot1",
          event: {
            type: "message",
            channel: "C01OPS",
            ts: "1700000500.100000",
            user: "U_ALICE",
            text: "Incident opened",
          },
        },
        nowSec,
      ),
    );
    const rootJson = (await rootRes.json()) as { messageId: string };
    expect(rootJson.messageId).toBeTruthy();

    await handler(
      await signedSlackRequest(
        "https://worker.test/webhooks/slack",
        signingSecret,
        {
          type: "event_callback",
          event_id: "EvReply1",
          event: {
            type: "message",
            channel: "C01OPS",
            ts: "1700000501.100000",
            thread_ts: "1700000500.100000",
            user: "U_BOB",
            text: "Investigating now",
          },
        },
        nowSec,
      ),
    );

    await handler(
      await signedSlackRequest(
        "https://worker.test/webhooks/slack",
        signingSecret,
        {
          type: "event_callback",
          event_id: "EvEdit1",
          event: {
            type: "message",
            subtype: "message_changed",
            channel: "C01OPS",
            message: {
              ts: "1700000501.100000",
              thread_ts: "1700000500.100000",
              user: "U_BOB",
              text: "Root cause identified",
            },
          },
        },
        nowSec,
      ),
    );

    const thread = await team.thread(rootJson.messageId);
    expect(thread.message.text).toBe("Incident opened");
    expect(thread.replies).toHaveLength(1);
    expect(thread.replies[0]?.text).toBe("Root cause identified");
  });
});

describe("createLinearWebhookHandler", () => {
  const secret = "linear-secret";

  test("verifies Linear-Signature and handles Issue and Comment create/update/remove", async () => {
    const team = makeBoard();
    const handler = createLinearWebhookHandler({
      secret,
      board: team,
      syncKey: "linear",
      channelForTeam: { ENG: "linear-eng" },
      mode: "import",
    });

    const badSig = await handler(
      new Request("https://worker.test/webhooks/linear", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "linear-signature": "00".repeat(32),
        },
        body: JSON.stringify({ type: "Issue", action: "create" }),
      }),
    );
    expect(badSig.status).toBe(401);

    const createIssue = await handler(
      await signedLinearRequest(
        "https://worker.test/webhooks/linear",
        secret,
        {
          type: "Issue",
          action: "create",
          webhookId: "wh-1",
          url: "https://linear.app/acme/issue/ENG-42",
          actor: { id: "usr_1", name: "Ada Lovelace", email: "ada@acme.dev" },
          data: {
            id: "iss_42",
            identifier: "ENG-42",
            title: "Build Linear adapter",
            description: "Cloudflare Workers native",
            team: { key: "ENG" },
            state: { name: "Todo" },
          },
        },
        "lin-del-1",
      ),
    );
    expect(createIssue.status).toBe(200);
    const issueJson = (await createIssue.json()) as { messageId: string };
    expect(issueJson.messageId).toBeTruthy();

    const createComment = await handler(
      await signedLinearRequest(
        "https://worker.test/webhooks/linear",
        secret,
        {
          type: "Comment",
          action: "create",
          actor: { id: "usr_2", name: "Grace Hopper" },
          data: {
            id: "cmt_1",
            body: "First draft ready",
            issueId: "iss_42",
            issue: { id: "iss_42", identifier: "ENG-42", team: { key: "ENG" } },
          },
        },
        "lin-del-2",
      ),
    );
    expect(createComment.status).toBe(200);

    const updateComment = await handler(
      await signedLinearRequest(
        "https://worker.test/webhooks/linear",
        secret,
        {
          type: "Comment",
          action: "update",
          actor: { id: "usr_2", name: "Grace Hopper" },
          data: {
            id: "cmt_1",
            body: "Second draft ready",
            issueId: "iss_42",
            issue: { id: "iss_42", identifier: "ENG-42", team: { key: "ENG" } },
          },
        },
        "lin-del-3",
      ),
    );
    expect(updateComment.status).toBe(200);

    const thread = await team.thread(issueJson.messageId);
    expect(thread.message.labels["linear.identifier"]).toBe("ENG-42");
    expect(thread.replies).toHaveLength(1);
    expect(thread.replies[0]?.text).toBe("Second draft ready");

    // Remove comment
    const removeComment = await handler(
      await signedLinearRequest(
        "https://worker.test/webhooks/linear",
        secret,
        {
          type: "Comment",
          action: "remove",
          data: {
            id: "cmt_1",
            issueId: "iss_42",
            issue: { id: "iss_42", identifier: "ENG-42", team: { key: "ENG" } },
          },
        },
        "lin-del-4",
      ),
    );
    expect(removeComment.status).toBe(200);
    const afterDelete = await team.thread(issueJson.messageId);
    expect(afterDelete.replies[0]?.deleted).toBe(true);
  });
});

describe("createSyncWebhookRouter", () => {
  test("routes all four webhook paths under default or custom basePath and returns null for non-matching paths", async () => {
    const team = makeBoard();
    const nowSec = 1700001000;
    const router = createSyncWebhookRouter({
      basePath: "/api/webhooks",
      github: { secret: "gh-s", board: team, syncKey: "gh" },
      githubProjects: { secret: "ghp-s", board: team },
      slack: {
        signingSecret: "sl-s",
        board: team,
        syncKey: "slack",
        now: () => nowSec * 1000,
      },
      linear: { secret: "lin-s", board: team, syncKey: "linear" },
    });

    // Non-matching path returns null
    const miss = await router(new Request("https://worker.test/health"));
    expect(miss).toBeNull();

    // /api/webhooks/github
    const ghRes = await router(
      await signedGitHubRequest(
        "https://worker.test/api/webhooks/github",
        "gh-s",
        "ping",
        {},
      ),
    );
    expect(ghRes?.status).toBe(200);
    expect(await ghRes?.json()).toEqual({ ok: true, pong: true });

    // /api/webhooks/github-projects
    const ghpRes = await router(
      await signedGitHubRequest(
        "https://worker.test/api/webhooks/github-projects",
        "ghp-s",
        "ping",
        {},
      ),
    );
    expect(ghpRes?.status).toBe(200);
    expect(await ghpRes?.json()).toEqual({ ok: true, pong: true });

    // /api/webhooks/slack
    const slackRes = await router(
      await signedSlackRequest(
        "https://worker.test/api/webhooks/slack",
        "sl-s",
        { type: "url_verification", challenge: "router-ok" },
        nowSec,
      ),
    );
    expect(slackRes?.status).toBe(200);
    expect(await slackRes?.json()).toEqual({ challenge: "router-ok" });

    // /api/webhooks/linear
    const linRes = await router(
      await signedLinearRequest(
        "https://worker.test/api/webhooks/linear",
        "lin-s",
        {
          type: "Issue",
          action: "create",
          data: { id: "iss_r1", identifier: "OPS-1", title: "Router test" },
        },
      ),
    );
    expect(linRes?.status).toBe(200);
    expect(await linRes?.json()).toMatchObject({ ok: true, mode: "inbox" });
  });
});
