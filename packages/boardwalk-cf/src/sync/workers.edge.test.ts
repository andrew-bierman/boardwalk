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

/** The longest text a board message holds. */
const TEXT_MAX = 10_000;

async function gitHubRequest(
  secret: string,
  event: string,
  rawBody: string,
  headers?: Record<string, string>,
): Promise<Request> {
  return new Request("https://worker.test/webhooks/github", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${await computeHmacSha256Hex(secret, rawBody)}`,
      ...headers,
    },
    body: rawBody,
  });
}

async function slackRequest(
  secret: string,
  payload: unknown,
  timestampSeconds: number,
): Promise<Request> {
  const rawBody = JSON.stringify(payload);
  const ts = String(timestampSeconds);
  return new Request("https://worker.test/webhooks/slack", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": `v0=${await computeHmacSha256Hex(secret, `v0:${ts}:${rawBody}`)}`,
    },
    body: rawBody,
  });
}

async function linearRequest(
  secret: string,
  payload: Record<string, unknown>,
): Promise<Request> {
  const rawBody = JSON.stringify(payload);
  return new Request("https://worker.test/webhooks/linear", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "linear-signature": await computeHmacSha256Hex(secret, rawBody),
    },
    body: rawBody,
  });
}

describe("GitHub webhook handler edge cases", () => {
  const secret = "gh-secret";

  test("imports an issue, a comment and an edit longer than a board message, cut to the board's limit", async () => {
    const team = makeBoard();
    const handler = createGitHubWebhookHandler({
      secret,
      board: team,
      syncKey: "gh",
      channelForRepo: { "acme/app": "eng" },
      mode: "import",
    });
    const send = async (event: string, payload: unknown) =>
      handler(await gitHubRequest(secret, event, JSON.stringify(payload)));

    // GitHub holds 65,536 characters in an issue body or a comment.
    const opened = await send("issues", {
      action: "opened",
      repository: { full_name: "acme/app" },
      issue: {
        number: 9,
        title: "Crash on start",
        html_url: "https://github.com/acme/app/issues/9",
        body: "log line\n".repeat(4_000),
        state: "open",
      },
      sender: { id: 101, login: "alice" },
    });
    expect(opened.status).toBe(200);
    const rootId = ((await opened.json()) as { messageId: string }).messageId;
    expect(rootId).toBeTruthy();
    const root = (await team.thread(rootId)).message;
    expect(root.text).toHaveLength(TEXT_MAX);
    expect(
      root.text.startsWith(
        "[#9: Crash on start](https://github.com/acme/app/issues/9)\n\nlog line\n",
      ),
    ).toBe(true);
    expect(root.text.endsWith("…")).toBe(true);

    const comment = (action: string, body: string, updatedAt: string) => ({
      action,
      repository: { full_name: "acme/app" },
      issue: { number: 9, title: "Crash on start" },
      comment: {
        id: 77,
        body,
        updated_at: updatedAt,
        user: { id: 101, login: "alice" },
      },
    });
    const created = await send(
      "issue_comment",
      comment("created", "a".repeat(20_000), "2026-03-01T10:00:00Z"),
    );
    expect(created.status).toBe(200);
    const commentId = ((await created.json()) as { messageId: string })
      .messageId;
    const commentText = async () =>
      (await team.thread(rootId)).replies.find((r) => r.id === commentId)?.text;
    expect(await commentText()).toBe(`${"a".repeat(TEXT_MAX - 1)}…`);

    const longEdit = comment(
      "edited",
      "b".repeat(20_000),
      "2026-03-01T10:05:00Z",
    );
    expect((await send("issue_comment", longEdit)).status).toBe(200);
    expect(await commentText()).toBe(`${"b".repeat(TEXT_MAX - 1)}…`);
    // The same over-long edit, redelivered, is a repeat and changes nothing.
    expect((await send("issue_comment", longEdit)).status).toBe(200);
    expect(await commentText()).toBe(`${"b".repeat(TEXT_MAX - 1)}…`);

    // A cut never leaves half of a surrogate pair behind.
    const astral = await send(
      "issue_comment",
      comment(
        "edited",
        `${"c".repeat(TEXT_MAX - 2)}😀😀`,
        "2026-03-01T10:06:00Z",
      ),
    );
    expect(astral.status).toBe(200);
    const cut = await commentText();
    expect(cut?.isWellFormed()).toBe(true);
    expect(cut?.length).toBeLessThanOrEqual(TEXT_MAX);
    expect(cut?.startsWith("c".repeat(TEXT_MAX - 2))).toBe(true);
  });

  test("applies an edit whose text the board can't hold as sent: a NUL, a lone surrogate, or nothing at all", async () => {
    const team = makeBoard();
    const handler = createGitHubWebhookHandler({
      secret,
      board: team,
      syncKey: "gh",
      channelForRepo: { "acme/app": "eng" },
      mode: "import",
    });
    const send = async (event: string, payload: unknown) =>
      handler(await gitHubRequest(secret, event, JSON.stringify(payload)));
    const opened = await send("issues", {
      action: "opened",
      repository: { full_name: "acme/app" },
      issue: { number: 3, title: "Odd text", state: "open" },
      sender: { id: 101, login: "alice" },
    });
    const rootId = ((await opened.json()) as { messageId: string }).messageId;
    const comment = (action: string, body: string) => ({
      action,
      repository: { full_name: "acme/app" },
      issue: { number: 3, title: "Odd text" },
      comment: { id: 5, body, user: { id: 101, login: "alice" } },
    });
    const created = await send("issue_comment", comment("created", "v1"));
    const commentId = ((await created.json()) as { messageId: string })
      .messageId;
    const commentText = async () =>
      (await team.thread(rootId)).replies.find((r) => r.id === commentId)?.text;

    const odd = await send(
      "issue_comment",
      comment("edited", "pasted\u0000 log \ud83d tail"),
    );
    expect(odd.status).toBe(200);
    expect(await commentText()).toBe("pasted log \ufffd tail");

    const blank = await send("issue_comment", comment("edited", "  \n"));
    expect(blank.status).toBe(200);
    expect(await commentText()).toBe("(no text)");
  });

  test("imports a review comment on a file whose path is longer than a message's context", async () => {
    const team = makeBoard();
    const handler = createGitHubWebhookHandler({
      secret,
      board: team,
      syncKey: "gh",
      channelForRepo: { "acme/app": "eng" },
      mode: "import",
    });
    const res = await handler(
      await gitHubRequest(
        secret,
        "pull_request_review_comment",
        JSON.stringify({
          action: "created",
          repository: { full_name: "acme/app" },
          pull_request: { number: 12, title: "Deep tree" },
          comment: {
            id: 900,
            body: "nit",
            path: `${"very/deep/".repeat(40)}File.java`,
            line: 7,
            user: { id: 101, login: "alice" },
          },
        }),
      ),
    );
    expect(res.status).toBe(200);
    expect(
      ((await res.json()) as { messageId: string }).messageId,
    ).toBeTruthy();
  });

  test("refuses a doubled, upper-cased or foreign-algorithm signature header, and a body signed before it was re-serialized", async () => {
    const team = makeBoard();
    const handler = createGitHubWebhookHandler({
      secret,
      board: team,
      syncKey: "gh",
    });
    const rawBody = JSON.stringify({ zen: "Keep it simple." });
    const hex = await computeHmacSha256Hex(secret, rawBody);
    const withSignature = (
      build: (headers: Headers) => void,
      body = rawBody,
    ) => {
      const headers = new Headers({ "x-github-event": "ping" });
      build(headers);
      return new Request("https://worker.test/webhooks/github", {
        method: "POST",
        headers,
        body,
      });
    };

    // Two signature headers reach the handler joined; neither is trusted.
    const doubled = await handler(
      withSignature((headers) => {
        headers.append("x-hub-signature-256", `sha256=${hex}`);
        headers.append("x-hub-signature-256", `sha256=${hex}`);
      }),
    );
    expect(doubled.status).toBe(401);
    for (const header of [
      `SHA256=${hex}`,
      `sha1=${hex.slice(0, 40)}`,
      `sha512=${hex}${hex}`,
      hex,
      `sha256=${hex} `.repeat(2).trim(),
      "",
    ]) {
      const res = await handler(
        withSignature((headers) => headers.set("x-hub-signature-256", header)),
      );
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({
        ok: false,
        error: "invalid_signature",
      });
    }
    const missing = await handler(withSignature(() => undefined));
    expect(missing.status).toBe(401);

    // The digest covers the bytes sent, not the JSON they parse to.
    const respaced = await handler(
      withSignature(
        (headers) => headers.set("x-hub-signature-256", `sha256=${hex}`),
        '{ "zen": "Keep it simple." }',
      ),
    );
    expect(respaced.status).toBe(401);
    // GitHub sends lowercase hex; the same digest upper-cased still verifies.
    const upper = await handler(
      withSignature((headers) =>
        headers.set("x-hub-signature-256", `sha256=${hex.toUpperCase()}`),
      ),
    );
    expect(upper.status).toBe(200);
  });

  test("answers a signed form-encoded delivery, a signed non-object body and a non-POST without touching the board", async () => {
    const team = makeBoard();
    const handler = createGitHubWebhookHandler({
      secret,
      board: team,
      syncKey: "gh",
    });
    // A hook left on GitHub's form content type signs `payload=<json>`.
    const form = await handler(
      await gitHubRequest(
        secret,
        "issues",
        `payload=${encodeURIComponent(JSON.stringify({ action: "opened" }))}`,
        { "content-type": "application/x-www-form-urlencoded" },
      ),
    );
    expect(form.status).toBe(400);
    expect(await form.json()).toEqual({ ok: false, error: "invalid_json" });
    for (const body of ["[]", "null", '"text"', "42", ""]) {
      const res = await handler(await gitHubRequest(secret, "issues", body));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: "invalid_json" });
    }
    for (const method of ["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]) {
      const res = await handler(
        new Request("https://worker.test/webhooks/github", { method }),
      );
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
    expect(await team.inboxNext("gh", { limit: 10 })).toHaveLength(0);
  });
});

describe("Slack webhook handler edge cases", () => {
  const signingSecret = "slack-secret";
  const nowSec = 1_700_000_500;

  const importHandler = (team: ReturnType<typeof makeBoard>) =>
    createSlackWebhookHandler({
      signingSecret,
      board: team,
      syncKey: "slack",
      channelForSlackChannel: { C01OPS: "ops" },
      mode: "import",
      now: () => nowSec * 1000,
    });

  test("imports a skin-toned reaction as its base emoji and leaves out one the board has no name for", async () => {
    const team = makeBoard();
    const handler = importHandler(team);
    const send = async (payload: unknown) =>
      handler(await slackRequest(signingSecret, payload, nowSec));
    const posted = await send({
      type: "event_callback",
      event_id: "EvRoot",
      event: {
        type: "message",
        channel: "C01OPS",
        ts: "1700000500.100000",
        user: "U_ALICE",
        text: "Deploy went out",
      },
    });
    const rootId = ((await posted.json()) as { messageId: string }).messageId;
    const reaction = (type: string, name: string, eventId: string) => ({
      type: "event_callback",
      event_id: eventId,
      event: {
        type,
        user: "U_BOB",
        reaction: name,
        item: { type: "message", channel: "C01OPS", ts: "1700000500.100000" },
      },
    });

    // Slack names a skin-toned reaction `<emoji>::skin-tone-<n>`.
    const toned = await send(
      reaction("reaction_added", "+1::skin-tone-4", "EvToneAdd"),
    );
    expect(toned.status).toBe(200);
    expect((await team.thread(rootId)).message.reactions?.["+1"]).toHaveLength(
      1,
    );
    const untoned = await send(
      reaction("reaction_removed", "+1::skin-tone-4", "EvToneRemove"),
    );
    expect(untoned.status).toBe(200);
    expect(
      (await team.thread(rootId)).message.reactions?.["+1"],
    ).toBeUndefined();

    // A workspace's custom emoji can carry a name no board emoji has.
    for (const [name, eventId] of [
      ["カスタム", "EvCustom"],
      ["constructor", "EvInherited"],
      [`party_${"y".repeat(80)}`, "EvLong"],
    ] as const) {
      const res = await send(reaction("reaction_added", name, eventId));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        ok: true,
        ignored: true,
        reason: "unsupported_reaction",
      });
    }
    expect((await team.thread(rootId)).message.reactions ?? {}).toEqual({});
  });

  test("imports a message longer than a board message and an edit that leaves only files", async () => {
    const team = makeBoard();
    const handler = importHandler(team);
    const send = async (payload: unknown) =>
      handler(await slackRequest(signingSecret, payload, nowSec));
    // Slack holds 40,000 characters in a message.
    const posted = await send({
      type: "event_callback",
      event_id: "EvLong",
      event: {
        type: "message",
        subtype: "file_share",
        channel: "C01OPS",
        ts: "1700000500.200000",
        user: "U_ALICE",
        text: "z".repeat(30_000),
      },
    });
    expect(posted.status).toBe(200);
    const rootId = ((await posted.json()) as { messageId: string }).messageId;
    expect((await team.thread(rootId)).message.text).toBe(
      `${"z".repeat(TEXT_MAX - 1)}…`,
    );

    const emptied = await send({
      type: "event_callback",
      event_id: "EvEmptied",
      event: {
        type: "message",
        subtype: "message_changed",
        channel: "C01OPS",
        message: {
          ts: "1700000500.200000",
          user: "U_ALICE",
          text: "",
          edited: { user: "U_ALICE", ts: "1700000510.000000" },
        },
      },
    });
    expect(emptied.status).toBe(200);
    expect((await team.thread(rootId)).message.text).toBe("(no text)");
  });

  test("holds the replay window at both edges of the clock and refuses a doubled or foreign-version signature", async () => {
    const team = makeBoard();
    const handler = createSlackWebhookHandler({
      signingSecret,
      board: team,
      syncKey: "slack",
      now: () => nowSec * 1000 + 999,
    });
    const verify = { type: "url_verification", challenge: "abc123" };
    // A sender's clock may run ahead as well as behind, by the tolerance at most.
    for (const [offset, status] of [
      [-300, 200],
      [300, 200],
      [-301, 401],
      [301, 401],
    ] as const) {
      const res = await handler(
        await slackRequest(signingSecret, verify, nowSec + offset),
      );
      expect(res.status).toBe(status);
    }

    const rawBody = JSON.stringify(verify);
    const ts = String(nowSec);
    const hex = await computeHmacSha256Hex(
      signingSecret,
      `v0:${ts}:${rawBody}`,
    );
    const withHeaders = (build: (headers: Headers) => void) => {
      const headers = new Headers();
      build(headers);
      return new Request("https://worker.test/webhooks/slack", {
        method: "POST",
        headers,
        body: rawBody,
      });
    };
    const good = await handler(
      withHeaders((headers) => {
        headers.set("x-slack-request-timestamp", ts);
        headers.set("x-slack-signature", `v0=${hex}`);
      }),
    );
    expect(await good.json()).toEqual({ challenge: "abc123" });
    const cases: ((headers: Headers) => void)[] = [
      (headers) => {
        headers.set("x-slack-request-timestamp", ts);
        headers.append("x-slack-signature", `v0=${hex}`);
        headers.append("x-slack-signature", `v0=${hex}`);
      },
      (headers) => {
        headers.append("x-slack-request-timestamp", ts);
        headers.append("x-slack-request-timestamp", ts);
        headers.set("x-slack-signature", `v0=${hex}`);
      },
      (headers) => {
        headers.set("x-slack-request-timestamp", ts);
        headers.set("x-slack-signature", `v1=${hex}`);
      },
      (headers) => {
        headers.set("x-slack-request-timestamp", `${ts}.0`);
        headers.set("x-slack-signature", `v0=${hex}`);
      },
      (headers) => {
        headers.set("x-slack-request-timestamp", `${nowSec * 1000}`);
        headers.set("x-slack-signature", `v0=${hex}`);
      },
      (headers) => {
        headers.set("x-slack-signature", `v0=${hex}`);
      },
    ];
    for (const build of cases) {
      const res = await handler(withHeaders(build));
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({
        ok: false,
        error: "invalid_signature",
      });
    }
    // A signature made for one timestamp does not carry to another in the window.
    const moved = await handler(
      withHeaders((headers) => {
        headers.set("x-slack-request-timestamp", String(nowSec + 1));
        headers.set("x-slack-signature", `v0=${hex}`);
      }),
    );
    expect(moved.status).toBe(401);
  });
});

describe("Linear webhook handler edge cases", () => {
  const secret = "linear-secret";
  const nowMs = 1_700_000_500_000;

  test("acknowledges a comment that hangs off a project update or a document instead of asking Linear to retry", async () => {
    const team = makeBoard();
    const handler = createLinearWebhookHandler({
      secret,
      board: team,
      syncKey: "linear",
      channelForTeam: { ENG: "linear-eng" },
      mode: "import",
      now: () => nowMs,
    });
    // Linear counts anything but a 200 as a failed delivery and sends it again.
    for (const parent of [
      { projectUpdateId: "pu_1" },
      { documentContentId: "doc_1" },
      { initiativeUpdateId: "iu_1" },
      {},
    ]) {
      const res = await handler(
        await linearRequest(secret, {
          type: "Comment",
          action: "create",
          webhookTimestamp: nowMs,
          actor: { id: "usr_1", name: "Ada Lovelace", type: "user" },
          data: { id: "cmt_1", body: "Looks on track", ...parent },
        }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        ok: true,
        ignored: true,
        reason: "unsupported_comment_parent",
      });
    }
    // A comment with no id of its own is still malformed.
    const malformed = await handler(
      await linearRequest(secret, {
        type: "Comment",
        action: "create",
        webhookTimestamp: nowMs,
        data: { body: "?", issueId: "iss_1" },
      }),
    );
    expect(malformed.status).toBe(400);
  });

  test("ignoreBots drops integration and OAuth-client actors however Linear cases their type", async () => {
    const team = makeBoard();
    const handler = createLinearWebhookHandler({
      secret,
      board: team,
      syncKey: "linear",
      ignoreBots: true,
      now: () => nowMs,
    });
    const issue = (actor: Record<string, unknown>, id: string) => ({
      type: "Issue",
      action: "create",
      webhookTimestamp: nowMs,
      actor,
      data: {
        id,
        identifier: "ENG-1",
        title: "From a bot",
        team: { key: "ENG" },
      },
    });
    for (const [index, type] of [
      "Integration",
      "integration",
      "OauthClient",
      "oauthClient",
      "application",
    ].entries()) {
      const res = await handler(
        await linearRequest(
          secret,
          issue({ id: `bot_${index}`, name: "Sync app", type }, `iss_${index}`),
        ),
      );
      expect(await res.json()).toMatchObject({
        ok: true,
        ignored: true,
        reason: "bot_event",
      });
    }
    const human = await handler(
      await linearRequest(
        secret,
        issue({ id: "usr_1", name: "Ada Lovelace", type: "user" }, "iss_h"),
      ),
    );
    expect(await human.json()).toMatchObject({ ok: true, mode: "inbox" });
    expect(await team.inboxNext("linear", { limit: 10 })).toHaveLength(1);
  });

  test("imports an issue whose description is longer than a board message, and refuses a timestamp that isn't a number or a reused signature", async () => {
    const team = makeBoard();
    const handler = createLinearWebhookHandler({
      secret,
      board: team,
      syncKey: "linear",
      channelForTeam: { ENG: "linear-eng" },
      mode: "import",
      now: () => nowMs,
    });
    const payload = {
      type: "Issue",
      action: "create",
      webhookTimestamp: nowMs,
      actor: { id: "usr_1", name: "Ada Lovelace", type: "user" },
      data: {
        id: "iss_long",
        identifier: "ENG-7",
        title: "Spec",
        description: "d".repeat(25_000),
        team: { key: "ENG" },
        state: { name: "Todo" },
      },
    };
    const created = await handler(await linearRequest(secret, payload));
    expect(created.status).toBe(200);
    const rootId = ((await created.json()) as { messageId: string }).messageId;
    const root = (await team.thread(rootId)).message;
    expect(root.text).toHaveLength(TEXT_MAX);
    expect(root.text.startsWith("ENG-7: Spec\n\nddd")).toBe(true);
    expect(root.text.endsWith("…")).toBe(true);

    for (const webhookTimestamp of [String(nowMs), null, Number.NaN, {}]) {
      const res = await handler(
        await linearRequest(secret, { ...payload, webhookTimestamp }),
      );
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({
        ok: false,
        error: "invalid_timestamp",
      });
    }

    // A digest signs one body: moved onto another, or re-cased into a prefix
    // form Linear never sends, it is refused.
    const rawBody = JSON.stringify(payload);
    const hex = await computeHmacSha256Hex(secret, rawBody);
    for (const [signature, body] of [
      [hex, JSON.stringify({ ...payload, action: "remove" })],
      [`sha256=${hex}`, rawBody],
      [hex.slice(0, 62), rawBody],
      [`${hex}, ${hex}`, rawBody],
    ] as const) {
      const res = await handler(
        new Request("https://worker.test/webhooks/linear", {
          method: "POST",
          headers: { "linear-signature": signature },
          body,
        }),
      );
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({
        ok: false,
        error: "invalid_signature",
      });
    }
  });
});

describe("createSyncWebhookRouter path matching", () => {
  test("matches a route exactly, with or without one trailing slash, and nothing that only looks like it", async () => {
    const router = createSyncWebhookRouter({
      github: async () => new Response("github"),
      githubProjects: async () => new Response("github-projects"),
      slack: async () => new Response("slack"),
    });
    const route = async (path: string): Promise<string | null> => {
      const res = await router(new Request(`https://worker.test${path}`));
      return res === null ? null : res.text();
    };

    expect(await route("/webhooks/github")).toBe("github");
    expect(await route("/webhooks/github/")).toBe("github");
    expect(await route("/webhooks/github?x=/webhooks/slack")).toBe("github");
    expect(await route("/webhooks/github-projects")).toBe("github-projects");
    expect(await route("/webhooks/github-projects/")).toBe("github-projects");
    // The URL parser folds dot segments before the router sees them.
    expect(await route("/webhooks/slack/../github")).toBe("github");

    for (const miss of [
      "/webhooks",
      "/webhooks/",
      "/webhooks/github//",
      "/webhooks//github",
      "/webhooks/github/extra",
      "/webhooks/githubx",
      "/webhooks/github-project",
      "/webhooks/GitHub",
      "/webhooks/%67ithub",
      "/webhooks/github%2Dprojects",
      "/webhooks/github%2F",
      "/webhooks/github;x=1",
      "/prefix/webhooks/github",
      "/github",
      // Configured on no route above.
      "/webhooks/linear",
    ]) {
      expect(await route(miss)).toBeNull();
    }
  });

  test("normalizes the base path it is given", async () => {
    for (const [basePath, hit] of [
      ["hooks", "/hooks/github"],
      ["/hooks/", "/hooks/github"],
      [" /hooks ", "/hooks/github"],
      ["/", "/github"],
      ["", "/github"],
    ] as const) {
      const router = createSyncWebhookRouter({
        basePath,
        github: async () => new Response("github"),
      });
      const res = await router(new Request(`https://worker.test${hit}`));
      expect(await res?.text()).toBe("github");
      expect(
        await router(new Request("https://worker.test/webhooks/github")),
      ).toBeNull();
    }
  });
});
