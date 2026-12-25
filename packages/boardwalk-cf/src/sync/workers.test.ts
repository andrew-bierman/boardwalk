import { describe, expect, test } from "bun:test";
import { board } from "@vercel/board";
import { createBackend } from "../backend.ts";
import { INBOX_UNACKED_MAX } from "../store/sync-store.ts";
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
  payload: Record<string, unknown>,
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

  test("pushes signed-dedupe events to inbox, rejects oversized bodies (413), guards swapped events and prototype keys", async () => {
    const team = makeBoard();
    const handler = createGitHubWebhookHandler({
      secret,
      board: team,
      syncKey: "gh",
      channelForRepo: { "acme/app": "eng" },
      maxBodyBytes: 2048,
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

    // Oversized body returns 413
    const tooLarge = await handler(
      await signedGitHubRequest(
        "https://worker.test/webhooks/github",
        secret,
        "issues",
        { pad: "x".repeat(3000) },
      ),
    );
    expect(tooLarge.status).toBe(413);

    // Swapped event header (comment payload sent with X-GitHub-Event: issues) is ignored
    const swapped = await handler(
      await signedGitHubRequest(
        "https://worker.test/webhooks/github",
        secret,
        "issues",
        {
          action: "created",
          repository: { full_name: "acme/app" },
          issue: { number: 17, title: "Spoofed" },
          comment: { id: 99, body: "Not an issue event" },
        },
      ),
    );
    expect(await swapped.json()).toMatchObject({
      ok: true,
      ignored: true,
      reason: "mismatched_payload",
    });

    // Prototype property key ("toString") does not match Object.prototype
    const protoRepo = await handler(
      await signedGitHubRequest(
        "https://worker.test/webhooks/github",
        secret,
        "issues",
        {
          action: "opened",
          repository: { full_name: "toString" },
          issue: { number: 1, title: "Proto test" },
        },
      ),
    );
    expect(await protoRepo.json()).toMatchObject({
      ok: true,
      ignored: true,
      reason: "unmapped_channel",
    });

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
        "unsigned-delivery-a",
      ),
    );
    expect(first.status).toBe(200);
    const firstJson = (await first.json()) as { eventId: string };
    expect(firstJson.eventId).toMatch(/^gh:github:issues:opened:[0-9a-f]{32}$/);

    // Identical signed payload with a DIFFERENT unsigned X-GitHub-Delivery still deduplicates
    const dup = await handler(
      await signedGitHubRequest(
        "https://worker.test/webhooks/github",
        secret,
        "issues",
        issuePayload,
        "unsigned-delivery-b",
      ),
    );
    expect(dup.status).toBe(200);
    expect(((await dup.json()) as { eventId: string }).eventId).toBe(
      firstJson.eventId,
    );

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
      ),
    );
    expect(reviewRes.status).toBe(200);
    const reviewJson = (await reviewRes.json()) as { eventId: string };

    const events = await team.sourceEvents("gh");
    expect(events).toHaveLength(2);
    const leased = await team.inboxNext("gh", { limit: 10 });
    expect(leased).toHaveLength(2);
    const reviewEvent = leased.find((e) => e.id.endsWith(reviewJson.eventId));
    expect(reviewEvent?.event.kind).toBe("message");
    if (reviewEvent?.event.kind === "message") {
      expect(reviewEvent.event.context).toBe("src/sync/workers.ts:42");
      expect(reviewEvent.event.subthread).toBe("gh:acme/app#22:review:9000");
    }
  });

  test("handles import mode: idempotent retries, collaborator edits, label reconciliation, and out-of-order comments", async () => {
    const team = makeBoard();
    const handler = createGitHubWebhookHandler({
      secret,
      board: team,
      syncKey: "gh",
      channelForRepo: { "acme/app": "prs" },
      mode: "import",
    });

    const prOpened = {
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
    };

    const prRes = await handler(
      await signedGitHubRequest(
        "https://worker.test/webhooks/github",
        secret,
        "pull_request",
        prOpened,
      ),
    );
    expect(prRes.status).toBe(200);
    const prJson = (await prRes.json()) as { messageId: string };
    expect(prJson.messageId).toBeTruthy();

    // Retry of `opened` is idempotent and does not edit or duplicate
    const retryRes = await handler(
      await signedGitHubRequest(
        "https://worker.test/webhooks/github",
        secret,
        "pull_request",
        prOpened,
      ),
    );
    expect(retryRes.status).toBe(200);
    expect(((await retryRes.json()) as { messageId: string }).messageId).toBe(
      prJson.messageId,
    );

    // Collaborator (bob) edits PR title/body -> edits root via origin.thread cleanly
    const editRes = await handler(
      await signedGitHubRequest(
        "https://worker.test/webhooks/github",
        secret,
        "pull_request",
        {
          ...prOpened,
          action: "edited",
          pull_request: {
            ...prOpened.pull_request,
            title: "Ship hardened sync router",
            body: "Updated body",
          },
          sender: { id: 202, login: "bob" },
        },
      ),
    );
    expect(editRes.status).toBe(200);

    // PR merged/closed -> reconciles github.state + github.merged labels and posts reply
    const closeRes = await handler(
      await signedGitHubRequest(
        "https://worker.test/webhooks/github",
        secret,
        "pull_request",
        {
          ...prOpened,
          action: "closed",
          pull_request: {
            ...prOpened.pull_request,
            state: "closed",
            merged: true,
          },
          sender: { id: 202, login: "bob" },
        },
      ),
    );
    expect(closeRes.status).toBe(200);

    const commentRes = await handler(
      await signedGitHubRequest(
        "https://worker.test/webhooks/github",
        secret,
        "issue_comment",
        {
          action: "created",
          repository: { full_name: "acme/app" },
          issue: { number: 88, title: "Ship hardened sync router" },
          comment: {
            id: 505,
            body: "LGTM!",
            user: { id: 202, login: "bob" },
          },
        },
      ),
    );
    expect(commentRes.status).toBe(200);

    const thread = await team.thread(prJson.messageId);
    expect(thread.message.text).toContain("Ship hardened sync router");
    expect(thread.message.labels["github.state"]).toBe("closed");
    expect(thread.message.labels["github.merged"]).toBe("true");
    expect(thread.replies).toHaveLength(2);
    expect(thread.replies[1]?.text).toBe("LGTM!");

    // Out-of-order: comment arrives BEFORE issue `opened` -> `opened` posts as reply without overwriting comment
    const oooComment = await handler(
      await signedGitHubRequest(
        "https://worker.test/webhooks/github",
        secret,
        "issue_comment",
        {
          action: "created",
          repository: { full_name: "acme/app" },
          issue: { number: 99, title: "Out of order" },
          comment: {
            id: 777,
            body: "First comment arrived early",
            user: { id: 202, login: "bob" },
          },
        },
      ),
    );
    const oooRootId = ((await oooComment.json()) as { messageId: string })
      .messageId;

    await handler(
      await signedGitHubRequest(
        "https://worker.test/webhooks/github",
        secret,
        "issues",
        {
          action: "opened",
          repository: { full_name: "acme/app" },
          issue: {
            number: 99,
            title: "Out of order",
            body: "Issue description",
            html_url: "https://github.com/acme/app/issues/99",
            state: "open",
            user: { id: 101, login: "alice" },
          },
          sender: { id: 101, login: "alice" },
        },
      ),
    );

    const oooThread = await team.thread(oooRootId);
    expect(oooThread.message.text).toBe("First comment arrived early");
    expect(oooThread.replies).toHaveLength(1);
    expect(oooThread.replies[0]?.text).toContain("Issue description");

    // A retitle edits the lifecycle reply, never the comment that is the thread's root
    const oooEdited = await handler(
      await signedGitHubRequest(
        "https://worker.test/webhooks/github",
        secret,
        "issues",
        {
          action: "edited",
          repository: { full_name: "acme/app" },
          issue: {
            number: 99,
            title: "Out of order, retitled",
            body: "Issue description",
            html_url: "https://github.com/acme/app/issues/99",
            state: "open",
            user: { id: 101, login: "alice" },
          },
          sender: { id: 101, login: "alice" },
        },
      ),
    );
    expect(oooEdited.status).toBe(200);
    const retitled = await team.thread(oooRootId);
    expect(retitled.message.text).toBe("First comment arrived early");
    expect(retitled.replies).toHaveLength(1);
    expect(retitled.replies[0]?.text).toContain("Out of order, retitled");
  });

  test("keeps events of a long sync key distinct, and answers a full inbox with a retryable 503", async () => {
    const team = makeBoard();
    const longKey = `gh-${"k".repeat(257)}`;
    expect(longKey).toHaveLength(260);
    const handler = createGitHubWebhookHandler({
      secret,
      board: team,
      syncKey: longKey,
    });
    const comment = (id: number, body: string) => ({
      action: "created",
      repository: { full_name: "acme/app" },
      issue: { number: 5, title: "Long key" },
      comment: { id, body, user: { id: 202, login: "bob" } },
    });
    const send = async (payload: unknown): Promise<Response> =>
      handler(
        await signedGitHubRequest(
          "https://worker.test/webhooks/github",
          secret,
          "issue_comment",
          payload,
        ),
      );

    const first = await send(comment(1, "first"));
    const second = await send(comment(2, "second"));
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const firstId = ((await first.json()) as { eventId: string }).eventId;
    const secondId = ((await second.json()) as { eventId: string }).eventId;
    expect(firstId).toHaveLength(300);
    expect(secondId).toHaveLength(300);
    expect(firstId).not.toBe(secondId);
    // A redelivery of the first still deduplicates.
    const again = await send(comment(1, "first"));
    expect(((await again.json()) as { eventId: string }).eventId).toBe(firstId);
    expect(await team.sourceEvents(longKey)).toHaveLength(2);

    // Fill the inbox to its cap through the board, then deliver one more.
    const filler = (n: number) => ({
      id: `fill-${n}`,
      event: {
        kind: "deleted" as const,
        channel: `${longKey}:acme/app`,
        thread: `${longKey}:acme/app#${n}`,
        subthread: null,
        message: `comment:${n}`,
      },
      raw: null,
    });
    const total = INBOX_UNACKED_MAX - 2;
    for (let at = 0; at < total; at += 50) {
      await team.inboxPush(
        longKey,
        Array.from({ length: Math.min(50, total - at) }, (_, i) =>
          filler(at + i),
        ),
      );
    }
    const refused = await send(comment(3, "third"));
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect(await refused.json()).toEqual({ ok: false, error: "inbox_full" });
    // What already landed is still accepted as a duplicate.
    expect((await send(comment(2, "second"))).status).toBe(200);
  }, 60_000);

  test("skips stale and repeated edits by the provider's update time, and never resurrects a comment deleted before it arrived", async () => {
    const team = makeBoard();
    const handler = createGitHubWebhookHandler({
      secret,
      board: team,
      syncKey: "gh",
      channelForRepo: { "acme/app": "prs" },
      mode: "import",
    });
    const send = async (event: string, payload: unknown): Promise<Response> =>
      handler(
        await signedGitHubRequest(
          "https://worker.test/webhooks/github",
          secret,
          event,
          payload,
        ),
      );
    const issue = (action: string, state: string, updated_at: string) => ({
      action,
      repository: { full_name: "acme/app" },
      issue: {
        number: 7,
        title: "Ordering",
        body: "Body",
        html_url: "https://github.com/acme/app/issues/7",
        state,
        updated_at,
        user: { id: 101, login: "alice" },
      },
      sender: { id: 101, login: "alice" },
    });
    const comment = (action: string, body: string, updated_at?: string) => ({
      action,
      repository: { full_name: "acme/app" },
      issue: { number: 7, title: "Ordering" },
      comment: {
        id: 31,
        body,
        ...(updated_at !== undefined ? { updated_at } : {}),
        user: { id: 202, login: "bob" },
      },
    });

    const opened = await send(
      "issues",
      issue("opened", "open", "2026-03-01T10:00:00Z"),
    );
    const rootId = ((await opened.json()) as { messageId: string }).messageId;
    const created = await send("issue_comment", comment("created", "v0"));
    const commentId = ((await created.json()) as { messageId: string })
      .messageId;
    const commentText = async (): Promise<string | undefined> =>
      (await team.thread(rootId)).replies.find((r) => r.id === commentId)?.text;

    const olderEdit = comment("edited", "v1", "2026-03-01T10:05:00Z");
    expect((await send("issue_comment", olderEdit)).status).toBe(200);
    expect(await commentText()).toBe("v1");
    expect(
      (
        await send(
          "issue_comment",
          comment("edited", "v2", "2026-03-01T10:09:00Z"),
        )
      ).status,
    ).toBe(200);
    expect(await commentText()).toBe("v2");

    // The older signed edit, redelivered, no longer reverts the newer text.
    const replayed = await send("issue_comment", olderEdit);
    expect(replayed.status).toBe(200);
    expect(await commentText()).toBe("v2");
    // An edit from the same second with different text still applies.
    await send(
      "issue_comment",
      comment("edited", "v3", "2026-03-01T10:09:00Z"),
    );
    expect(await commentText()).toBe("v3");
    // An edit that carries no time applies as it always did.
    await send("issue_comment", comment("edited", "v4"));
    expect(await commentText()).toBe("v4");
    const marked = (await team.thread(rootId)).replies.find(
      (r) => r.id === commentId,
    );
    expect(marked?.labels["github.updated_at"]).toBe("2026-03-01T10:09:00Z");

    // Lifecycle labels follow the newest event, whatever order they arrive in.
    await send("issues", issue("closed", "closed", "2026-03-01T11:00:00Z"));
    await send("issues", issue("reopened", "open", "2026-03-01T10:30:00Z"));
    const settled = await team.thread(rootId);
    expect(settled.message.labels["github.state"]).toBe("closed");
    expect(settled.message.labels["github.lifecycle_updated_at"]).toBe(
      "2026-03-01T11:00:00Z",
    );
    // The late event still leaves its line in the thread's history.
    expect(
      settled.replies.some((r) => r.text.includes("#7 reopened by @alice")),
    ).toBe(true);

    // A delete that outruns its comment's create keeps the comment off the board.
    const gone = {
      action: "deleted",
      repository: { full_name: "acme/app" },
      issue: { number: 7, title: "Ordering" },
      comment: { id: 44, body: "never seen", user: { id: 202, login: "bob" } },
    };
    const deleted = await send("issue_comment", gone);
    expect(
      ((await deleted.json()) as { messageId: unknown }).messageId,
    ).toBeNull();
    const late = await send("issue_comment", { ...gone, action: "created" });
    expect(late.status).toBe(200);
    expect(
      ((await late.json()) as { messageId: unknown }).messageId,
    ).toBeNull();
    expect(
      (await team.thread(rootId)).replies.some((r) => r.text === "never seen"),
    ).toBe(false);
  });

  test("still applies a provider edit to a message whose labels are full", async () => {
    const team = makeBoard();
    const handler = createGitHubWebhookHandler({
      secret,
      board: team,
      syncKey: "gh",
      channelForRepo: { "acme/app": "prs" },
      mode: "import",
    });
    const send = async (event: string, payload: unknown): Promise<Response> =>
      handler(
        await signedGitHubRequest(
          "https://worker.test/webhooks/github",
          secret,
          event,
          payload,
        ),
      );
    const comment = (action: string, body: string, updated_at?: string) => ({
      action,
      repository: { full_name: "acme/app" },
      issue: { number: 9, title: "Full labels" },
      comment: {
        id: 51,
        body,
        ...(updated_at !== undefined ? { updated_at } : {}),
        user: { id: 202, login: "bob" },
      },
    });
    const opened = await send("issues", {
      action: "opened",
      repository: { full_name: "acme/app" },
      issue: {
        number: 9,
        title: "Full labels",
        body: "Body",
        html_url: "https://github.com/acme/app/issues/9",
        state: "open",
        user: { id: 101, login: "alice" },
      },
      sender: { id: 101, login: "alice" },
    });
    const rootId = ((await opened.json()) as { messageId: string }).messageId;
    const created = await send("issue_comment", comment("created", "v0"));
    const commentId = ((await created.json()) as { messageId: string })
      .messageId;
    const read = async () =>
      (await team.thread(rootId)).replies.find((r) => r.id === commentId);

    const fill: Record<string, string> = {};
    const held = Object.keys((await read())?.labels ?? {}).length;
    for (let i = 0; held + i < 64; i++) fill[`fill${i}`] = "x";
    await team.label(commentId, { set: fill });
    // The message has no room left for the ordering mark.
    await expect(
      team.label(commentId, { set: { "github.updated_at": "x" } }),
    ).rejects.toMatchObject({ status: 400, code: "too_many_labels" });

    const edited = await send(
      "issue_comment",
      comment("edited", "v1", "2026-03-01T10:05:00Z"),
    );
    expect(edited.status).toBe(200);
    const after = await read();
    expect(after?.text).toBe("v1");
    expect(after?.labels["github.updated_at"]).toBeUndefined();
  });
});

describe("createSlackWebhookHandler", () => {
  const signingSecret = "slack-secret";
  const nowSec = 1700000500;

  test("handles url_verification, replay guard, reachable botId filter, and inbox delete/reactions", async () => {
    const team = makeBoard();
    const handler = createSlackWebhookHandler({
      signingSecret,
      board: team,
      syncKey: "slack",
      channelForSlackChannel: { C01ENG: "eng" },
      botId: "B_SELF",
      now: () => nowSec * 1000,
    });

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

    // Stale replay rejected with 401 before reading body
    const replayRes = await handler(
      await signedSlackRequest(
        "https://worker.test/webhooks/slack",
        signingSecret,
        { type: "url_verification", challenge: "stale" },
        nowSec - 600,
      ),
    );
    expect(replayRes.status).toBe(401);

    // Self bot_id ignored, including on message_deleted.previous_message
    const selfBot = await handler(
      await signedSlackRequest(
        "https://worker.test/webhooks/slack",
        signingSecret,
        {
          type: "event_callback",
          event_id: "EvBotSelf",
          event: {
            type: "message",
            subtype: "bot_message",
            channel: "C01ENG",
            ts: "1700000500.000100",
            text: "Self echo",
            bot_id: "B_SELF",
          },
        },
        nowSec,
      ),
    );
    expect(await selfBot.json()).toMatchObject({
      ok: true,
      ignored: true,
      reason: "bot_event",
    });

    const selfBotDelete = await handler(
      await signedSlackRequest(
        "https://worker.test/webhooks/slack",
        signingSecret,
        {
          type: "event_callback",
          event_id: "EvBotDelSelf",
          event: {
            type: "message",
            subtype: "message_deleted",
            channel: "C01ENG",
            deleted_ts: "1700000500.000100",
            previous_message: {
              ts: "1700000500.000100",
              bot_id: "B_SELF",
            },
          },
        },
        nowSec,
      ),
    );
    expect(await selfBotDelete.json()).toMatchObject({
      ok: true,
      ignored: true,
      reason: "bot_event",
    });

    // External bot (e.g., alerting bot) passes when only botId: "B_SELF" is configured
    const otherBot = await handler(
      await signedSlackRequest(
        "https://worker.test/webhooks/slack",
        signingSecret,
        {
          type: "event_callback",
          event_id: "EvBotAlert",
          event: {
            type: "message",
            subtype: "bot_message",
            channel: "C01ENG",
            ts: "1700000500.000150",
            text: "Deploy alert",
            bot_id: "B_DATADOG",
          },
        },
        nowSec,
      ),
    );
    expect(otherBot.status).toBe(200);

    // Human app_mention + inbox delete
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

    const delRes = await handler(
      await signedSlackRequest(
        "https://worker.test/webhooks/slack",
        signingSecret,
        {
          type: "event_callback",
          event_id: "EvDel1",
          event: {
            type: "message",
            subtype: "message_deleted",
            channel: "C01ENG",
            deleted_ts: "1700000500.000200",
            previous_message: {
              ts: "1700000500.000200",
              user: "U12345",
            },
          },
        },
        nowSec,
      ),
    );
    expect(delRes.status).toBe(200);

    const events = await team.sourceEvents("slack");
    expect(events).toHaveLength(3);
    expect(events.map((e) => e.event.kind).sort()).toEqual([
      "deleted",
      "message",
      "message",
    ]);
  });

  test("imports Slack root, dual message+app_mention dedupe, reply, edit, reactions on replies, and message_deleted", async () => {
    const team = makeBoard();
    const handler = createSlackWebhookHandler({
      signingSecret,
      board: team,
      syncKey: "slack",
      channelForSlackChannel: { C01OPS: "ops" },
      mode: "import",
      now: () => nowSec * 1000,
    });

    // Dual delivery: `message` and `app_mention` with different event_ids for the exact same ts
    const [rootRes, mentionDupRes] = await Promise.all([
      handler(
        await signedSlackRequest(
          "https://worker.test/webhooks/slack",
          signingSecret,
          {
            type: "event_callback",
            event_id: "EvMsgRoot",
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
      ),
      handler(
        await signedSlackRequest(
          "https://worker.test/webhooks/slack",
          signingSecret,
          {
            type: "event_callback",
            event_id: "EvAppMentionRoot",
            event: {
              type: "app_mention",
              channel: "C01OPS",
              ts: "1700000500.100000",
              user: "U_ALICE",
              text: "Incident opened",
            },
          },
          nowSec,
        ),
      ),
    ]);
    const rootJson = (await rootRes.json()) as { messageId: string };
    const dupJson = (await mentionDupRes.json()) as { messageId: string };
    expect(rootJson.messageId).toBeTruthy();
    expect(dupJson.messageId).toBe(rootJson.messageId);

    // Threaded reply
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

    // Edit reply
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

    // Reaction added & removed on the THREADED REPLY (Slack reaction payload has no thread_ts!)
    const reactAdd = await handler(
      await signedSlackRequest(
        "https://worker.test/webhooks/slack",
        signingSecret,
        {
          type: "event_callback",
          event_id: "EvReactAdd",
          event: {
            type: "reaction_added",
            user: "U_ALICE",
            reaction: "eyes",
            item: {
              type: "message",
              channel: "C01OPS",
              ts: "1700000501.100000",
            },
          },
        },
        nowSec,
      ),
    );
    expect(reactAdd.status).toBe(200);
    const afterReactAdd = await team.thread(rootJson.messageId);
    expect(afterReactAdd.replies[0]?.text).toBe("Root cause identified");
    expect(afterReactAdd.replies[0]?.reactions?.eyes).toHaveLength(1);

    await handler(
      await signedSlackRequest(
        "https://worker.test/webhooks/slack",
        signingSecret,
        {
          type: "event_callback",
          event_id: "EvReactRemove",
          event: {
            type: "reaction_removed",
            user: "U_ALICE",
            reaction: "eyes",
            item: {
              type: "message",
              channel: "C01OPS",
              ts: "1700000501.100000",
            },
          },
        },
        nowSec,
      ),
    );
    const afterReactRemove = await team.thread(rootJson.messageId);
    expect(afterReactRemove.replies[0]?.reactions?.eyes).toBeUndefined();

    // Delete reply via message_deleted
    const delReply = await handler(
      await signedSlackRequest(
        "https://worker.test/webhooks/slack",
        signingSecret,
        {
          type: "event_callback",
          event_id: "EvDeleteReply",
          event: {
            type: "message",
            subtype: "message_deleted",
            channel: "C01OPS",
            deleted_ts: "1700000501.100000",
            previous_message: {
              ts: "1700000501.100000",
              thread_ts: "1700000500.100000",
              user: "U_BOB",
            },
          },
        },
        nowSec,
      ),
    );
    expect(delReply.status).toBe(200);

    const afterDelete = await team.thread(rootJson.messageId);
    expect(afterDelete.replies[0]?.deleted).toBe(true);
  });
});

describe("createLinearWebhookHandler", () => {
  const secret = "linear-secret";
  const nowMs = 1_700_000_500_000;

  test("enforces replay window, signed eventId, Issue update/remove, team moves, and Comment CRUD", async () => {
    const team = makeBoard();
    const handler = createLinearWebhookHandler({
      secret,
      board: team,
      syncKey: "linear",
      channelForTeam: { ENG: "linear-eng" },
      mode: "import",
      now: () => nowMs,
    });

    // Missing or stale/future webhookTimestamp rejected with 401
    for (const badTs of [undefined, nowMs - 301_000, nowMs + 301_000]) {
      const payload: Record<string, unknown> = {
        type: "Issue",
        action: "create",
        data: { id: "iss_bad", title: "Bad ts" },
      };
      if (badTs !== undefined) payload.webhookTimestamp = badTs;
      const res = await handler(
        await signedLinearRequest(
          "https://worker.test/webhooks/linear",
          secret,
          payload,
        ),
      );
      expect(res.status).toBe(401);
    }

    // Create Issue
    const createIssue = await handler(
      await signedLinearRequest("https://worker.test/webhooks/linear", secret, {
        type: "Issue",
        action: "create",
        webhookId: "static-webhook-id",
        webhookTimestamp: nowMs,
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
      }),
    );
    expect(createIssue.status).toBe(200);
    const issueJson = (await createIssue.json()) as {
      messageId: string;
      eventId: string;
    };
    expect(issueJson.messageId).toBeTruthy();

    // Update Issue title/description (edits root text cleanly, no spurious state reply)
    const editTitle = await handler(
      await signedLinearRequest("https://worker.test/webhooks/linear", secret, {
        type: "Issue",
        action: "update",
        webhookId: "static-webhook-id",
        webhookTimestamp: nowMs + 1000,
        actor: { id: "usr_2", name: "Grace Hopper" },
        updatedFrom: { title: "Build Linear adapter" },
        data: {
          id: "iss_42",
          identifier: "ENG-42",
          title: "Build hardened Linear adapter",
          description: "Cloudflare Workers native v2",
          team: { key: "ENG" },
          state: { name: "Todo" },
        },
      }),
    );
    expect(editTitle.status).toBe(200);
    const afterTitleEdit = await team.thread(issueJson.messageId);
    expect(afterTitleEdit.message.text).toContain(
      "Build hardened Linear adapter",
    );
    expect(afterTitleEdit.replies).toHaveLength(0);

    // Update Issue state AND move to an unmapped team ("PLAT") -> still lands on synced thread & reconciles label
    const stateChange = await handler(
      await signedLinearRequest("https://worker.test/webhooks/linear", secret, {
        type: "Issue",
        action: "update",
        webhookId: "static-webhook-id",
        webhookTimestamp: nowMs + 2000,
        actor: { id: "usr_2", name: "Grace Hopper" },
        updatedFrom: { stateId: "st_todo" },
        data: {
          id: "iss_42",
          identifier: "PLAT-9",
          title: "Build hardened Linear adapter",
          team: { key: "PLAT" },
          state: { name: "In Progress" },
        },
      }),
    );
    expect(stateChange.status).toBe(200);
    const afterState = await team.thread(issueJson.messageId);
    expect(afterState.message.labels["linear.state"]).toBe("In Progress");
    expect(afterState.replies).toHaveLength(1);
    expect(afterState.replies[0]?.text).toContain("In Progress");

    // Comment create -> update -> remove
    const createComment = await handler(
      await signedLinearRequest("https://worker.test/webhooks/linear", secret, {
        type: "Comment",
        action: "create",
        webhookTimestamp: nowMs + 3000,
        actor: { id: "usr_2", name: "Grace Hopper" },
        data: {
          id: "cmt_1",
          body: "First draft ready",
          issueId: "iss_42",
          issue: { id: "iss_42", identifier: "PLAT-9", team: { key: "PLAT" } },
        },
      }),
    );
    expect(createComment.status).toBe(200);

    const updateComment = await handler(
      await signedLinearRequest("https://worker.test/webhooks/linear", secret, {
        type: "Comment",
        action: "update",
        webhookTimestamp: nowMs + 4000,
        actor: { id: "usr_2", name: "Grace Hopper" },
        data: {
          id: "cmt_1",
          body: "Second draft ready",
          issueId: "iss_42",
          issue: { id: "iss_42", identifier: "PLAT-9", team: { key: "PLAT" } },
        },
      }),
    );
    expect(updateComment.status).toBe(200);

    const threadWithComment = await team.thread(issueJson.messageId);
    expect(threadWithComment.replies[1]?.text).toBe("Second draft ready");

    await handler(
      await signedLinearRequest("https://worker.test/webhooks/linear", secret, {
        type: "Comment",
        action: "remove",
        webhookTimestamp: nowMs + 5000,
        data: {
          id: "cmt_1",
          issueId: "iss_42",
          issue: { id: "iss_42", identifier: "PLAT-9", team: { key: "PLAT" } },
        },
      }),
    );
    expect((await team.thread(issueJson.messageId)).replies[1]?.deleted).toBe(
      true,
    );

    // Issue `remove` deletes the thread root cleanly via matching `root:${externalThread}` origin
    const removeIssue = await handler(
      await signedLinearRequest("https://worker.test/webhooks/linear", secret, {
        type: "Issue",
        action: "remove",
        webhookTimestamp: nowMs + 6000,
        data: {
          id: "iss_42",
          identifier: "PLAT-9",
          team: { key: "PLAT" },
        },
      }),
    );
    expect(removeIssue.status).toBe(200);
    expect((await team.thread(issueJson.messageId)).message.deleted).toBe(true);
  });

  test("an Issue removed before it was imported still opens its thread later, while a comment deleted before its create stays off", async () => {
    const team = makeBoard();
    const handler = createLinearWebhookHandler({
      secret,
      board: team,
      syncKey: "linear",
      channelForTeam: { ENG: "linear-eng" },
      mode: "import",
      now: () => nowMs,
    });
    let sent = 0;
    const send = async (
      payload: Record<string, unknown>,
    ): Promise<{ status: number; messageId: string | null }> => {
      const res = await handler(
        await signedLinearRequest(
          "https://worker.test/webhooks/linear",
          secret,
          { webhookTimestamp: nowMs + sent++, ...payload },
        ),
      );
      const json = (await res.json()) as { messageId?: string | null };
      return { status: res.status, messageId: json.messageId ?? null };
    };
    const issue = (action: string, id: string) => ({
      type: "Issue",
      action,
      actor: { id: "usr_1", name: "Ada Lovelace" },
      data: {
        id,
        identifier: `ENG-${id}`,
        title: `Issue ${id}`,
        team: { key: "ENG" },
        state: { name: "Todo" },
      },
    });
    const comment = (action: string, id: string, issueId: string) => ({
      type: "Comment",
      action,
      actor: { id: "usr_2", name: "Grace Hopper" },
      data: {
        id,
        body: `comment ${id}`,
        issueId,
        issue: { id: issueId, team: { key: "ENG" } },
      },
    });

    // Removed before the board ever saw it, then restored: the next lifecycle
    // event opens the thread.
    const removed = await send(issue("remove", "iss_gone"));
    expect(removed.status).toBe(200);
    expect(removed.messageId).toBeNull();
    const restored = await send(issue("create", "iss_gone"));
    expect(restored.messageId).toBeTruthy();
    expect((await team.thread(restored.messageId!)).message.text).toContain(
      "Issue iss_gone",
    );

    // A comment opened the thread first, then the issue was removed and
    // restored: its lifecycle root still lands, as a reply.
    const first = await send(comment("create", "cmt_first", "iss_late"));
    expect(first.messageId).toBeTruthy();
    expect((await send(issue("remove", "iss_late"))).messageId).toBeNull();
    const root = await send(issue("create", "iss_late"));
    expect(root.messageId).toBeTruthy();
    expect(
      (await team.thread(first.messageId!)).replies.some((r) =>
        r.text.includes("Issue iss_late"),
      ),
    ).toBe(true);

    // A comment deleted before its create arrived stays off the board.
    expect(
      (await send(comment("remove", "cmt_early", "iss_gone"))).messageId,
    ).toBeNull();
    const late = await send(comment("create", "cmt_early", "iss_gone"));
    expect(late.status).toBe(200);
    expect(late.messageId).toBeNull();
    expect(
      (await team.thread(restored.messageId!)).replies.some(
        (r) => r.text === "comment cmt_early",
      ),
    ).toBe(false);
  });
});

describe("createSyncWebhookRouter", () => {
  test("routes all four paths, batch-registers import keys while preserving existing watchers, and returns null on misses", async () => {
    const team = makeBoard();
    // Register an existing watcher beforehand to verify router preserves it
    await team.register({
      watch: { triage: { tail: "eng" } },
      sync: [],
    });

    const nowSec = 1700001000;
    const router = createSyncWebhookRouter({
      basePath: "/api/webhooks",
      github: {
        secret: "gh-s",
        board: team,
        syncKey: "gh",
        channelForRepo: { "acme/app": "eng" },
        mode: "import",
      },
      githubProjects: { secret: "ghp-s", board: team },
      slack: {
        signingSecret: "sl-s",
        board: team,
        syncKey: "slack",
        channelForSlackChannel: { C1: "eng" },
        mode: "import",
        now: () => nowSec * 1000,
      },
      linear: {
        secret: "lin-s",
        board: team,
        syncKey: "linear",
        now: () => nowSec * 1000,
      },
    });

    expect(await router(new Request("https://worker.test/health"))).toBeNull();

    const [ghRes, ghpRes, slackRes, linRes] = await Promise.all([
      router(
        await signedGitHubRequest(
          "https://worker.test/api/webhooks/github",
          "gh-s",
          "ping",
          {},
        ),
      ),
      router(
        await signedGitHubRequest(
          "https://worker.test/api/webhooks/github-projects",
          "ghp-s",
          "ping",
          {},
        ),
      ),
      router(
        await signedSlackRequest(
          "https://worker.test/api/webhooks/slack",
          "sl-s",
          { type: "url_verification", challenge: "router-ok" },
          nowSec,
        ),
      ),
      router(
        await signedLinearRequest(
          "https://worker.test/api/webhooks/linear",
          "lin-s",
          {
            type: "Issue",
            action: "create",
            webhookTimestamp: nowSec * 1000,
            data: { id: "iss_r1", identifier: "OPS-1", title: "Router test" },
          },
        ),
      ),
    ]);

    expect(ghRes?.status).toBe(200);
    expect(ghpRes?.status).toBe(200);
    expect(slackRes?.status).toBe(200);
    expect(linRes?.status).toBe(200);

    // Existing watcher is preserved and both import-mode sync keys were batch-registered
    const regs = await team.watchers();
    expect(regs[0]?.watch).toEqual({ triage: { tail: "eng" } });
    expect(regs[0]?.sync.map((s) => s.key).sort()).toEqual(["gh", "slack"]);
  });
});
