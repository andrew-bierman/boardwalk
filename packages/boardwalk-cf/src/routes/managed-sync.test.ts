import { describe, expect, test } from "bun:test";
import { board, type VerifiedCaller } from "@vercel/board";
import { FULL_ACCESS, compileAccess } from "@vercel/board/access";
import { createBackend } from "../backend.ts";
import { handleBackendRequest } from "../do/core.ts";
import { ShimStorage } from "../storage/shim.ts";
import { computeHmacSha256Hex } from "../sync/crypto.ts";
import {
  createGitHubWebhookHandler,
  createLinearWebhookHandler,
  createSlackWebhookHandler,
} from "../sync/workers.ts";

const signal = (): AbortSignal => new AbortController().signal;

const adaCaller = (): VerifiedCaller => ({
  identity: {
    principal: {
      id: "prj_run",
      kind: "deployment",
      handle: "run",
      expiresAt: null,
      access: FULL_ACCESS,
    },
    author: { actor: "agent:ada", principal: "prj_run", profile: null },
    actor: {
      id: "agent:ada",
      kind: "agent",
      handle: "ada",
      name: "Ada",
      avatar: null,
    },
  },
  origin: {},
});

const readerCaller = (): VerifiedCaller => ({
  identity: {
    principal: {
      id: "prj_read",
      kind: "deployment",
      handle: "read",
      expiresAt: null,
      scope: "prs=read",
      access: FULL_ACCESS.narrow(compileAccess({ prs: ["read"] })),
    },
    author: { actor: "agent:reader", principal: "prj_read", profile: null },
    actor: {
      id: "agent:reader",
      kind: "agent",
      handle: "reader",
      name: "Reader",
      avatar: null,
    },
  },
  origin: {},
});

/** A person with full access, the only kind of caller allowed to rename a channel. */
const ownerCaller = (): VerifiedCaller => ({
  identity: {
    principal: {
      id: "vercel:user:owner",
      kind: "person",
      handle: "owner",
      expiresAt: null,
      access: compileAccess({ "*": "all" }),
      facts: { issuer: "host", iss: "", claims: {} },
    },
    author: {
      actor: "vercel:user:owner",
      principal: "vercel:user:owner",
      profile: null,
    },
    actor: {
      id: "vercel:user:owner",
      kind: "person",
      handle: "owner",
      name: "Owner",
      avatar: null,
    },
  },
  origin: {},
});

function harness() {
  const storage = new ShimStorage(":memory:");
  const backend = createBackend({
    storage,
    managed: {
      connectors: [
        { connector: "github/acme", service: "github" },
        { connector: "linear/acme", service: "linear" },
        { connector: "telegram/acme", service: "telegram" },
      ],
      slackApps: ["slack/boardwalk"],
    },
  });
  const caller = adaCaller();
  return { backend, caller, storage };
}

async function channel(
  backend: ReturnType<typeof createBackend>,
  path: string,
) {
  await backend.createChannel(adaCaller(), { path }, signal());
}

const GH_SECRET = "gh-secret";

async function postGitHubIssue(
  team: ReturnType<typeof board>,
  number: number,
  title: string,
): Promise<Response> {
  const handler = createGitHubWebhookHandler({
    secret: GH_SECRET,
    board: team,
    syncKey: "github/acme",
    mode: "import",
  });
  const rawBody = JSON.stringify({
    action: "opened",
    repository: { full_name: "acme/app" },
    sender: { id: 7, login: "octocat" },
    issue: {
      number,
      title,
      body: "body",
      state: "open",
      html_url: `https://github.com/acme/app/issues/${number}`,
      user: { id: 7, login: "octocat" },
    },
  });
  const sig = `sha256=${await computeHmacSha256Hex(GH_SECRET, rawBody)}`;
  return handler(
    new Request("https://worker.test/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issues",
        "x-hub-signature-256": sig,
      },
      body: rawBody,
    }),
  );
}

async function postLinearIssue(
  team: ReturnType<typeof board>,
  title: string,
): Promise<Response> {
  const secret = "linear-secret";
  const nowMs = Date.now();
  const handler = createLinearWebhookHandler({
    secret,
    board: team,
    syncKey: "linear/acme",
    mode: "import",
    now: () => nowMs,
  });
  const rawBody = JSON.stringify({
    type: "Issue",
    action: "create",
    webhookTimestamp: nowMs,
    url: "https://linear.app/acme/issue/ENG-1",
    actor: { id: "usr_1", name: "Ada", email: "ada@acme.dev" },
    data: {
      id: "iss_1",
      identifier: "ENG-1",
      title,
      description: "body",
      team: { key: "ENG" },
      state: { name: "Todo" },
    },
  });
  return handler(
    new Request("https://worker.test/webhooks/linear", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "linear-signature": await computeHmacSha256Hex(secret, rawBody),
      },
      body: rawBody,
    }),
  );
}

async function postSlackMessage(
  team: ReturnType<typeof board>,
  syncKey: string,
  slackChannelId: string,
  text: string,
  eventId: string,
): Promise<Response> {
  const secret = "slack-secret";
  const nowSec = Math.floor(Date.now() / 1000);
  const rawBody = JSON.stringify({
    type: "event_callback",
    event_id: eventId,
    event: {
      type: "message",
      channel: slackChannelId,
      ts: "1700000500.100000",
      user: "U_ALICE",
      text,
    },
  });
  const ts = String(nowSec);
  const sig = `v0=${await computeHmacSha256Hex(secret, `v0:${ts}:${rawBody}`)}`;
  const handler = createSlackWebhookHandler({
    signingSecret: secret,
    board: team,
    syncKey,
    mode: "import",
    now: () => nowSec * 1000,
  });
  return handler(
    new Request("https://worker.test/webhooks/slack", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-request-timestamp": ts,
        "x-slack-signature": sig,
      },
      body: rawBody,
    }),
  );
}

async function messageTexts(
  backend: ReturnType<typeof createBackend>,
  path: string,
): Promise<string[]> {
  const page = await backend.channelMessages(
    adaCaller(),
    { channel: path },
    signal(),
  );
  return page.messages.map((message) => message.text);
}

async function channelPaths(
  backend: ReturnType<typeof createBackend>,
): Promise<string[]> {
  const page = await backend.channels(adaCaller(), {}, signal());
  return page.channels.map((entry) => entry.path);
}

describe("managed syncs", () => {
  test("lists nothing until a connector this board runs is synced", async () => {
    const { backend, caller } = harness();
    const answer = await handleBackendRequest(backend, {
      method: "syncs",
      caller,
      input: {},
    });
    expect(answer).toEqual({ ok: true, output: { syncs: [] } });
  });

  test("creates, lists, and removes a GitHub connector sync", async () => {
    const { backend, caller } = harness();
    await channel(backend, "prs");
    const created = await backend.createSync(
      caller,
      {
        channel: "prs",
        source: "connect",
        connect: { connector: "github/acme" },
      },
      signal(),
    );
    expect(created.sync.id).toMatch(/^syn_[0-9a-f]{8}$/);
    expect(created.sync).toMatchObject({
      channel: "prs",
      source: "connect",
      state: "active",
      by: "agent:ada",
      connect: { connector: "github/acme", service: "github" },
    });
    expect(created.sync.reason).toBeUndefined();
    expect(created.sync.connect?.raw).toBeUndefined();

    const listed = await backend.syncs(caller, { channel: "prs" }, signal());
    expect(listed.syncs.map((sync) => sync.id)).toEqual([created.sync.id]);
    const others = await backend.syncs(caller, { channel: "other" }, signal());
    expect(others.syncs).toEqual([]);

    const removed = await backend.removeSync(
      caller,
      { id: created.sync.id },
      signal(),
    );
    expect(removed.sync.id).toBe(created.sync.id);
    expect((await backend.syncs(caller, {}, signal())).syncs).toEqual([]);
    await expect(
      backend.removeSync(caller, { id: created.sync.id }, signal()),
    ).rejects.toMatchObject({ status: 404, code: "sync_not_found" });
  });

  test("a caller who can neither sync in a channel nor read it can't tell whether it exists", async () => {
    const { backend } = harness();
    await channel(backend, "prs");
    await channel(backend, "secret");
    const reader = readerCaller();
    const attempt = (path: string) =>
      backend.createSync(
        reader,
        {
          channel: path,
          source: "connect",
          connect: { connector: "github/acme" },
        },
        signal(),
      );

    // Out of the caller's sight, a channel that exists answers as one that doesn't.
    const there = await attempt("secret").catch((error: unknown) => error);
    const absent = await attempt("missing").catch((error: unknown) => error);
    expect(there).toMatchObject({ status: 404, code: "channel_not_found" });
    expect(absent).toMatchObject({ status: 404, code: "channel_not_found" });
    expect((there as Error).message.replace("secret", "missing")).toBe(
      (absent as Error).message,
    );

    // A channel the caller can read is no secret: there the refusal is the permission.
    await expect(attempt("prs")).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
    });
  });

  test("a caller who can neither sync in a sync's channel nor read it can't tell whether the sync exists", async () => {
    const { backend, caller } = harness();
    await channel(backend, "prs");
    await channel(backend, "secret");
    const hidden = await backend.createSync(
      caller,
      {
        channel: "secret",
        source: "connect",
        connect: { connector: "linear/acme" },
      },
      signal(),
    );
    const reader = readerCaller();

    const there = await backend
      .removeSync(reader, { id: hidden.sync.id }, signal())
      .catch((error: unknown) => error);
    const absent = await backend
      .removeSync(reader, { id: "syn_00000000" }, signal())
      .catch((error: unknown) => error);

    expect(there).toMatchObject({ status: 404, code: "sync_not_found" });
    expect(absent).toMatchObject({ status: 404, code: "sync_not_found" });
    // The refusal names neither the channel nor anything else the id would give away.
    expect((there as Error).message).not.toContain("secret");
    expect(
      (there as Error).message.replace(hidden.sync.id, "syn_00000000"),
    ).toBe((absent as Error).message);
    // The sync is still there: nothing was removed.
    expect((await backend.syncs(caller, {}, signal())).syncs).toHaveLength(1);
  });

  test("refuses a missing channel, a caller without sync, an unknown connector, and a service with no landing", async () => {
    const { backend, caller } = harness();
    await channel(backend, "prs");

    await expect(
      backend.createSync(
        caller,
        {
          channel: "missing",
          source: "connect",
          connect: { connector: "github/acme" },
        },
        signal(),
      ),
    ).rejects.toMatchObject({ status: 404, code: "channel_not_found" });

    await expect(
      backend.createSync(
        readerCaller(),
        {
          channel: "prs",
          source: "connect",
          connect: { connector: "github/acme" },
        },
        signal(),
      ),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });

    await expect(
      backend.createSync(
        caller,
        {
          channel: "prs",
          source: "connect",
          connect: { connector: "jira/acme" },
        },
        signal(),
      ),
    ).rejects.toMatchObject({ status: 404, code: "connector_not_found" });

    await expect(
      backend.createSync(
        caller,
        {
          channel: "prs",
          source: "connect",
          connect: { connector: "telegram/acme" },
        },
        signal(),
      ),
    ).rejects.toMatchObject({ status: 400, code: "connect_no_default" });

    await expect(
      backend.createSync(
        caller,
        {
          channel: "prs",
          source: "connect",
          connect: { connector: "telegram/acme", raw: true },
        },
        signal(),
      ),
    ).rejects.toMatchObject({ status: 400, code: "connect_no_default" });
  });

  test("refuses a second copy of a connector and stops at 100 syncs", async () => {
    const { backend, caller } = harness();
    await channel(backend, "prs");
    await backend.createSync(
      caller,
      {
        channel: "prs",
        source: "connect",
        connect: { connector: "github/acme" },
      },
      signal(),
    );
    await expect(
      backend.createSync(
        caller,
        {
          channel: "prs",
          source: "connect",
          connect: { connector: "github/acme" },
        },
        signal(),
      ),
    ).rejects.toMatchObject({ status: 409, code: "sync_exists" });

    const storage = new ShimStorage(":memory:");
    const connectors = Array.from({ length: 101 }, (_, index) => ({
      connector: `github/c${index}`,
      service: "github",
    }));
    const capped = createBackend({
      storage,
      managed: { connectors },
    });
    for (let index = 0; index < 100; index++) {
      const path = `c${index}`;
      await capped.createChannel(caller, { path }, signal());
      await capped.createSync(
        caller,
        {
          channel: path,
          source: "connect",
          connect: { connector: `github/c${index}` },
        },
        signal(),
      );
    }
    await capped.createChannel(caller, { path: "c100" }, signal());
    await expect(
      capped.createSync(
        caller,
        {
          channel: "c100",
          source: "connect",
          connect: { connector: "github/c100" },
        },
        signal(),
      ),
    ).rejects.toMatchObject({ status: 409, code: "too_many_syncs" });
  });

  test("starts a configured Slack app active and refuses one this board does not run", async () => {
    const { backend, caller } = harness();
    await channel(backend, "alerts");
    await expect(
      backend.createSync(
        caller,
        {
          channel: "alerts",
          source: "slack",
          slack: { app: "slack/vercel", channel: "C01ALERTS" },
        },
        signal(),
      ),
    ).rejects.toMatchObject({ status: 400, code: "slack_app_not_configured" });

    const created = await backend.createSync(
      caller,
      {
        channel: "alerts",
        source: "slack",
        slack: { app: "slack/boardwalk", channel: "C01ALERTS" },
      },
      signal(),
    );
    expect(created.sync.state).toBe("active");
    expect(created.sync.slack).toEqual({
      app: "slack/boardwalk",
      workspace: "default",
      channel: "C01ALERTS",
    });
  });

  test("a GitHub webhook with no channel map imports into the managed sync, and stops after remove", async () => {
    const { backend, caller } = harness();
    await channel(backend, "prs");
    await channel(backend, "from-map");
    const created = await backend.createSync(
      caller,
      {
        channel: "prs",
        source: "connect",
        connect: { connector: "github/acme" },
      },
      signal(),
    );
    const team = board({ backend, url: "https://board.test" });
    const secret = "gh-secret";
    const issue = (number: number, title: string) => ({
      action: "opened",
      repository: { full_name: "acme/app" },
      sender: { id: 7, login: "octocat" },
      issue: {
        number,
        title,
        body: "It should land here",
        state: "open",
        html_url: `https://github.com/acme/app/issues/${number}`,
        user: { id: 7, login: "octocat" },
      },
    });
    const post = async (
      handler: ReturnType<typeof createGitHubWebhookHandler>,
      payload: ReturnType<typeof issue>,
    ) => {
      const rawBody = JSON.stringify(payload);
      const sig = `sha256=${await computeHmacSha256Hex(secret, rawBody)}`;
      return handler(
        new Request("https://worker.test/webhooks/github", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-github-event": "issues",
            "x-hub-signature-256": sig,
          },
          body: rawBody,
        }),
      );
    };

    const mapped = createGitHubWebhookHandler({
      secret,
      board: team,
      syncKey: "github/acme",
      mode: "import",
      channelForRepo: { "acme/app": "from-map" },
    });
    expect((await post(mapped, issue(99, "Ship the sync"))).status).toBe(200);
    const mappedPage = await backend.channelMessages(
      caller,
      { channel: "from-map" },
      signal(),
    );
    expect(
      mappedPage.messages.some((message) =>
        message.text.includes("Ship the sync"),
      ),
    ).toBe(true);
    const untouched = await backend.channelMessages(
      caller,
      { channel: "prs" },
      signal(),
    );
    expect(untouched.messages).toEqual([]);

    const managed = createGitHubWebhookHandler({
      secret,
      board: team,
      syncKey: "github/acme",
      mode: "import",
    });
    const managedIssue = issue(100, "Land in prs");
    const imported = await post(managed, managedIssue);
    expect(imported.status).toBe(200);
    expect(await imported.json()).toMatchObject({ ok: true, mode: "import" });
    const landed = await backend.channelMessages(
      caller,
      { channel: "prs" },
      signal(),
    );
    expect(
      landed.messages.some((message) => message.text.includes("Land in prs")),
    ).toBe(true);

    await backend.removeSync(caller, { id: created.sync.id }, signal());
    const after = await post(managed, managedIssue);
    expect(await after.json()).toMatchObject({
      ok: true,
      ignored: true,
      reason: "unmapped_channel",
    });
    const kept = await backend.channelMessages(
      caller,
      { channel: "prs" },
      signal(),
    );
    expect(kept.messages).toHaveLength(landed.messages.length);
  });

  test("a Slack webhook with no channel map imports into the managed sync", async () => {
    const { backend, caller } = harness();
    await channel(backend, "alerts");
    await backend.createSync(
      caller,
      {
        channel: "alerts",
        source: "slack",
        slack: {
          app: "slack/boardwalk",
          channel: "C01ALERTS",
          workspace: "acme",
        },
      },
      signal(),
    );
    const team = board({ backend, url: "https://board.test" });
    const secret = "slack-secret";
    const nowSec = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      type: "event_callback",
      event_id: "EvManaged",
      event: {
        type: "message",
        channel: "C01ALERTS",
        ts: "1700000500.100000",
        user: "U_ALICE",
        text: "Incident opened",
      },
    });
    const ts = String(nowSec);
    const sig = `v0=${await computeHmacSha256Hex(secret, `v0:${ts}:${rawBody}`)}`;
    const handler = createSlackWebhookHandler({
      signingSecret: secret,
      board: team,
      syncKey: "slack/boardwalk",
      mode: "import",
      now: () => nowSec * 1000,
    });
    const response = await handler(
      new Request("https://worker.test/webhooks/slack", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-slack-request-timestamp": ts,
          "x-slack-signature": sig,
        },
        body: rawBody,
      }),
    );
    expect(response.status).toBe(200);
    const page = await backend.channelMessages(
      caller,
      { channel: "alerts" },
      signal(),
    );
    expect(
      page.messages.some((message) => message.text.includes("Incident opened")),
    ).toBe(true);
  });

  test("renaming a channel moves its managed syncs, so the next webhook lands in the new channel", async () => {
    const { backend, caller } = harness();
    await channel(backend, "prs");
    const created = await backend.createSync(
      caller,
      {
        channel: "prs",
        source: "connect",
        connect: { connector: "github/acme" },
      },
      signal(),
    );
    await backend.renameChannel(
      ownerCaller(),
      { from: "prs", to: "prs2" },
      signal(),
    );

    const listed = await backend.syncs(caller, {}, signal());
    expect(listed.syncs.map((sync) => [sync.id, sync.channel])).toEqual([
      [created.sync.id, "prs2"],
    ]);
    expect(
      (await backend.syncs(caller, { channel: "prs" }, signal())).syncs,
    ).toEqual([]);

    const team = board({ backend, url: "https://board.test" });
    const response = await postGitHubIssue(team, 1, "After the rename");
    expect(response.status).toBe(200);
    expect(await channelPaths(backend)).toEqual(["prs2"]);
    expect(
      (await messageTexts(backend, "prs2")).some((text) =>
        text.includes("After the rename"),
      ),
    ).toBe(true);
  });

  test("a Linear sync does not take a GitHub webhook", async () => {
    const { backend, caller } = harness();
    await channel(backend, "work");
    await backend.createSync(
      caller,
      {
        channel: "work",
        source: "connect",
        connect: { connector: "linear/acme" },
      },
      signal(),
    );
    const team = board({ backend, url: "https://board.test" });
    const response = await postGitHubIssue(team, 5, "Not for Linear");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      ignored: true,
      reason: "unmapped_channel",
    });
    expect(await messageTexts(backend, "work")).toEqual([]);
  });

  test("a GitHub sync does not take a Linear webhook", async () => {
    const { backend, caller } = harness();
    await channel(backend, "prs");
    await backend.createSync(
      caller,
      {
        channel: "prs",
        source: "connect",
        connect: { connector: "github/acme" },
      },
      signal(),
    );
    const team = board({ backend, url: "https://board.test" });
    const response = await postLinearIssue(team, "Not for GitHub");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      ignored: true,
      reason: "unmapped_channel",
    });
    expect(await messageTexts(backend, "prs")).toEqual([]);
  });

  test("a Slack webhook for another channel id or another app is ignored", async () => {
    const { backend, caller } = harness();
    await channel(backend, "alerts");
    await backend.createSync(
      caller,
      {
        channel: "alerts",
        source: "slack",
        slack: { app: "slack/boardwalk", channel: "C01ALERTS" },
      },
      signal(),
    );
    const team = board({ backend, url: "https://board.test" });

    const otherChannel = await postSlackMessage(
      team,
      "slack/boardwalk",
      "C99OTHER",
      "Wrong channel",
      "EvOtherChannel",
    );
    expect(await otherChannel.json()).toMatchObject({
      ok: true,
      ignored: true,
      reason: "unmapped_channel",
    });

    const otherApp = await postSlackMessage(
      team,
      "slack/other",
      "C01ALERTS",
      "Wrong app",
      "EvOtherApp",
    );
    expect(await otherApp.json()).toMatchObject({
      ok: true,
      ignored: true,
      reason: "unmapped_channel",
    });
    expect(await messageTexts(backend, "alerts")).toEqual([]);
  });

  test("a read-only caller sees no syncs in other channels and cannot remove one", async () => {
    const { backend, caller } = harness();
    await channel(backend, "prs");
    await channel(backend, "secret");
    const visible = await backend.createSync(
      caller,
      {
        channel: "prs",
        source: "connect",
        connect: { connector: "github/acme" },
      },
      signal(),
    );
    const hidden = await backend.createSync(
      caller,
      {
        channel: "secret",
        source: "connect",
        connect: { connector: "linear/acme" },
      },
      signal(),
    );
    const reader = readerCaller();

    const listed = await backend.syncs(reader, {}, signal());
    expect(listed.syncs.map((sync) => sync.id)).toEqual([visible.sync.id]);
    expect(
      (await backend.syncs(reader, { channel: "secret" }, signal())).syncs,
    ).toEqual([]);

    await expect(
      backend.removeSync(reader, { id: visible.sync.id }, signal()),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    await expect(
      backend.removeSync(reader, { id: hidden.sync.id }, signal()),
    ).rejects.toMatchObject({ status: 404, code: "sync_not_found" });
    expect(
      (await backend.syncs(caller, {}, signal())).syncs
        .map((sync) => sync.id)
        .sort(),
    ).toEqual([visible.sync.id, hidden.sync.id].sort());
  });
});
