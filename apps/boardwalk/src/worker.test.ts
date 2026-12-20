import { describe, expect, test } from "bun:test";
import { computeHmacSha256Hex } from "boardwalk-cf/sync";
import type {
  CloudflareSandboxInstance,
  CloudflareSandboxNamespace,
} from "./runners/sandbox.ts";
import {
  createAccessJwtFixture,
  createInProcessCluster,
} from "./test-helpers.ts";
import { createBoardwalkApp, type BoardwalkAppEnv } from "./worker.ts";

describe("apps/boardwalk flagship Worker (/swarm, /factory, /webhooks, /inspect, /admin)", () => {
  test("fails closed on all /swarm/* and /factory/* routes when unauthenticated", async () => {
    const cluster = createInProcessCluster();
    try {
      const app = createBoardwalkApp({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
      });
      const env: BoardwalkAppEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "top-secret",
        BOARD_URL: "https://boardwalk.example",
      };

      const routes: Array<[string, string]> = [
        ["GET", "/swarm/live"],
        ["GET", "/swarm/api/runs"],
        ["POST", "/swarm/api/runs"],
        ["POST", "/swarm/api/runs/r123/stop"],
        ["GET", "/swarm/api/live?once=1"],
        ["GET", "/swarm/join.md"],
        ["GET", "/factory"],
        ["GET", "/factory/index.md"],
        ["POST", "/factory/dispatch"],
      ];

      for (const [method, path] of routes) {
        const res = await app.fetch(
          new Request(`https://boardwalk.example${path}`, { method }),
          env,
        );
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toBe("Bearer");
      }
    } finally {
      cluster.closeAll();
    }
  });

  test("enforces same-origin CSRF guard on cookie-authenticated mutations and blocks narrowed x-board-can", async () => {
    const cluster = createInProcessCluster();
    try {
      const teamDomain = "myteam.cloudflareaccess.com";
      const aud = "boardwalk-aud-tag";
      const jwtFixture = await createAccessJwtFixture({ teamDomain, aud });
      const cookieJwt = await jwtFixture.signJwt({ email: "ada@example.com" });

      const app = createBoardwalkApp({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
        jwksFetch: jwtFixture.jwksFetch,
      });
      const env: BoardwalkAppEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "top-secret",
        BOARD_URL: "https://boardwalk.example",
        CF_ACCESS_TEAM_DOMAIN: teamDomain,
        CF_ACCESS_AUD: aud,
      };

      // Cookie mutation WITHOUT Origin -> 403
      const noOrigin = await app.fetch(
        new Request("https://boardwalk.example/swarm/api/runs", {
          method: "POST",
          headers: {
            cookie: `CF_Authorization=${cookieJwt}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ repo: "acme/app", goal: "test" }),
        }),
        env,
      );
      expect(noOrigin.status).toBe(403);

      // Cookie mutation with cross-site Origin -> 403
      const crossOrigin = await app.fetch(
        new Request("https://boardwalk.example/factory/dispatch", {
          method: "POST",
          headers: {
            cookie: `CF_Authorization=${cookieJwt}`,
            origin: "https://evil.example",
            "sec-fetch-site": "cross-site",
            "content-type": "application/json",
          },
          body: JSON.stringify({ repo: "acme/app", prompt: "do thing" }),
        }),
        env,
      );
      expect(crossOrigin.status).toBe(403);

      // Narrowed x-board-can header even with Bearer -> 403
      const narrowed = await app.fetch(
        new Request("https://boardwalk.example/swarm/api/runs", {
          method: "POST",
          headers: {
            authorization: "Bearer top-secret",
            "x-board-can": "swarm/=read",
            "content-type": "application/json",
          },
          body: JSON.stringify({ repo: "acme/app", goal: "test" }),
        }),
        env,
      );
      expect(narrowed.status).toBe(403);

      // Same-origin cookie mutation succeeds -> 201
      const sameOrigin = await app.fetch(
        new Request("https://boardwalk.example/swarm/api/runs", {
          method: "POST",
          headers: {
            cookie: `CF_Authorization=${cookieJwt}`,
            origin: "https://boardwalk.example",
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: JSON.stringify({ repo: "acme/app", goal: "same origin ok" }),
        }),
        env,
      );
      expect(sameOrigin.status).toBe(201);
    } finally {
      cluster.closeAll();
    }
  });

  test("launches, lists, streams SSE, reconciles, and stops swarm runs across pull and sandbox runners", async () => {
    const cluster = createInProcessCluster();
    let clockMs = 1_760_000_000_000;
    const sandboxDispatches: string[] = [];
    const sandboxStops: string[] = [];

    const sandboxNs: CloudflareSandboxNamespace = {
      idFromName(name: string) {
        return name;
      },
      get(id: unknown): CloudflareSandboxInstance {
        const name = String(id);
        return {
          async writeFile() {},
          async exec() {
            sandboxDispatches.push(name);
            return { stdout: "dispatched\n", stderr: "", exitCode: 0 };
          },
          async destroy() {
            sandboxStops.push(name);
          },
        };
      },
    };

    try {
      const app = createBoardwalkApp({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
        now: () => clockMs,
      });
      const env: BoardwalkAppEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "swarm-secret",
        BOARD_URL: "https://boardwalk.example",
        BOARD_NAME: "beach-hq",
        SANDBOX: sandboxNs,
      };
      const authHeaders = {
        authorization: "Bearer swarm-secret",
        "content-type": "application/json",
      };

      // Live HTML page + external script + join.md
      const livePage = await app.fetch(
        new Request("https://boardwalk.example/swarm/live", {
          headers: { authorization: "Bearer swarm-secret" },
        }),
        env,
      );
      expect(livePage.status).toBe(200);
      expect(livePage.headers.get("content-type")).toContain("text/html");
      const liveHtml = await livePage.text();
      expect(liveHtml).toContain("🏖️ Boardwalk Swarm 🌊");
      expect(liveHtml).toContain("beach-hq");

      const liveJs = await app.fetch(
        new Request("https://boardwalk.example/swarm/live.js", {
          headers: { authorization: "Bearer swarm-secret" },
        }),
        env,
      );
      expect(liveJs.status).toBe(200);
      expect(await liveJs.text()).toContain("EventSource");

      const joinMdRes = await app.fetch(
        new Request("https://boardwalk.example/swarm/join.md", {
          headers: { authorization: "Bearer swarm-secret" },
        }),
        env,
      );
      expect(joinMdRes.status).toBe(200);
      expect(joinMdRes.headers.get("content-type")).toContain("text/markdown");
      const joinMd = await joinMdRes.text();
      expect(joinMd).toContain("https://boardwalk.example");
      expect(joinMd).toContain("beach-hq");
      expect(joinMd).toContain("runner:local");

      // Launch 1: pipeline in local+pull mode (stays ready in DO queue)
      const launchPull = await app.fetch(
        new Request("https://boardwalk.example/swarm/api/runs", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            repo: "acme/core",
            goal: "Ship feature X",
            scenario: "pipeline",
            agents: 2,
            runner: "local",
            runnerMode: "pull",
            timeLimitMinutes: 10,
          }),
        }),
        env,
      );
      expect(launchPull.status).toBe(201);
      const pullRun = (await launchPull.json()) as {
        run: { slug: string; channel: string };
        tasks: Array<{ id: string; role: string }>;
        dispatches: unknown[];
      };
      expect(pullRun.tasks).toHaveLength(1);
      expect(pullRun.tasks[0]?.role).toBe("plan");
      expect(pullRun.dispatches).toHaveLength(0);

      // Launch 2: review in sandbox mode (dispatches ready `find` task immediately; `report` waits)
      const launchSbx = await app.fetch(
        new Request("https://boardwalk.example/swarm/api/runs", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            repo: "acme/web",
            goal: "Security review",
            scenario: "review",
            agents: 2,
            runner: "sandbox",
          }),
        }),
        env,
      );
      expect(launchSbx.status).toBe(201);
      const sbxRun = (await launchSbx.json()) as {
        run: { slug: string };
        tasks: Array<{ id: string; role: string; state: string }>;
        dispatches: Array<{ ok: boolean; runId: string }>;
      };
      expect(sbxRun.tasks).toHaveLength(2);
      expect(sbxRun.dispatches).toHaveLength(1);
      expect(sbxRun.dispatches[0]?.ok).toBe(true);
      expect(sandboxDispatches).toHaveLength(1);

      // List runs
      const listRes = await app.fetch(
        new Request("https://boardwalk.example/swarm/api/runs", {
          headers: { authorization: "Bearer swarm-secret" },
        }),
        env,
      );
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as {
        runs: Array<{
          slug: string;
          status: string;
          tasks: { ready: number; waiting: number };
        }>;
      };
      expect(listed.runs).toHaveLength(2);

      // SSE /swarm/api/live streams initial snapshot + live event and tears down cleanly
      const sseAbort = new AbortController();
      const sseRes = await app.fetch(
        new Request("https://boardwalk.example/swarm/api/live", {
          headers: { authorization: "Bearer swarm-secret" },
          signal: sseAbort.signal,
        }),
        env,
      );
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      const firstText = decoder.decode(firstChunk.value);
      expect(firstText).toContain("event: snapshot");
      expect(firstText).toContain(pullRun.run.slug);

      // Post a message under swarm/ while SSE is open and verify live event delivery
      const postMsg = await app.fetch(
        new Request("https://boardwalk.example/messages", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            channel: pullRun.run.channel,
            text: "SSE live ping 🌊",
          }),
        }),
        env,
      );
      expect(postMsg.status).toBe(201);

      const secondChunk = await reader.read();
      expect(secondChunk.done).toBe(false);
      const secondText = decoder.decode(secondChunk.value);
      expect(secondText).toContain("event: board");
      sseAbort.abort();
      await reader.cancel();

      // Stop sandbox run -> cancels open tasks and destroys sandbox
      const stopRes = await app.fetch(
        new Request(
          `https://boardwalk.example/swarm/api/runs/${sbxRun.run.slug}/stop`,
          { method: "POST", headers: authHeaders },
        ),
        env,
      );
      expect(stopRes.status).toBe(200);
      const stoppedBody = (await stopRes.json()) as {
        ok: boolean;
        status: string;
        canceledTasks: string[];
      };
      expect(stoppedBody.ok).toBe(true);
      expect(stoppedBody.status).toBe("stopped");
      expect(stoppedBody.canceledTasks).toHaveLength(2);
      expect(sandboxStops).toHaveLength(1);

      // Advance clock past pullRun's 10m time limit and invoke scheduled() -> reconciler stops it
      clockMs += 15 * 60_000;
      await app.scheduled({ cron: "*/5 * * * *" }, env);

      const afterSched = await app.fetch(
        new Request("https://boardwalk.example/swarm/api/runs", {
          headers: { authorization: "Bearer swarm-secret" },
        }),
        env,
      );
      const afterRuns = (await afterSched.json()) as {
        runs: Array<{
          slug: string;
          status: string;
          tasks: { canceled: number };
        }>;
      };
      const expiredPull = afterRuns.runs.find(
        (r) => r.slug === pullRun.run.slug,
      );
      expect(expiredPull?.status).toBe("stopped");
      expect(expiredPull?.tasks.canceled).toBe(1);
    } finally {
      cluster.closeAll();
    }
  });

  test("serves /factory HTML & markdown checklist, dispatches tasks, wires /webhooks/github, and serves /inspect + /admin/health", async () => {
    const cluster = createInProcessCluster();
    const d1 = await cluster.createD1();
    try {
      const app = createBoardwalkApp({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
      });
      const ghSecret = "gh-webhook-secret-xyz";
      const env: BoardwalkAppEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        ASSETS: cluster.assets,
        BOARD_TOKEN: "flagship-token",
        BOARD_URL: "https://boardwalk.example",
        GITHUB_WEBHOOK_SECRET: ghSecret,
        GITHUB_WEBHOOK_MODE: "import",
      };
      const authHeaders = {
        authorization: "Bearer flagship-token",
        "content-type": "application/json",
      };

      // GET /factory/index.md -> markdown checklist with live binding states
      const mdRes = await app.fetch(
        new Request("https://boardwalk.example/factory/index.md", {
          headers: { authorization: "Bearer flagship-token" },
        }),
        env,
      );
      expect(mdRes.status).toBe(200);
      expect(mdRes.headers.get("content-type")).toContain("text/markdown");
      const md = await mdRes.text();
      expect(md).toContain("🏖️ Boardwalk Factory 🌊");
      expect(md).toContain("[x] **D1 Multi-Board Directory (BOARDS_DB)**");
      expect(md).toContain("[x] **Workers Static Assets (ASSETS)**");
      expect(md).toContain("Enabled: GitHub");

      // GET /factory without Accept: text/html -> markdown
      const nonBrowser = await app.fetch(
        new Request("https://boardwalk.example/factory", {
          headers: {
            authorization: "Bearer flagship-token",
            accept: "*/*",
          },
        }),
        env,
      );
      expect(nonBrowser.status).toBe(200);
      expect(nonBrowser.headers.get("content-type")).toContain("text/markdown");

      // GET /factory with Accept: text/html -> HTML page
      const browser = await app.fetch(
        new Request("https://boardwalk.example/factory", {
          headers: {
            authorization: "Bearer flagship-token",
            accept: "text/html,application/xhtml+xml",
          },
        }),
        env,
      );
      expect(browser.status).toBe(200);
      expect(browser.headers.get("content-type")).toContain("text/html");
      expect(await browser.text()).toContain("🏖️ Boardwalk Factory 🌊");

      // POST /factory/dispatch in default local+pull mode
      const dispatchRes = await app.fetch(
        new Request("https://boardwalk.example/factory/dispatch", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            repo: "acme/factory",
            channel: "factory/acme",
            prompt: "Investigate flaky build",
          }),
        }),
        env,
      );
      expect(dispatchRes.status).toBe(201);
      const dispatched = (await dispatchRes.json()) as {
        ok: boolean;
        taskId: string;
        dispatch: { ok: boolean; runner: string; mode: string };
      };
      expect(dispatched.ok).toBe(true);
      expect(dispatched.dispatch.runner).toBe("local");
      expect(dispatched.dispatch.mode).toBe("pull");

      // /webhooks/slack unconfigured -> 404
      const unconfiguredWebhook = await app.fetch(
        new Request("https://boardwalk.example/webhooks/slack", {
          method: "POST",
          body: "{}",
        }),
        env,
      );
      expect(unconfiguredWebhook.status).toBe(404);

      // /webhooks/github with valid HMAC signature -> 200 pong & real issue import
      const pingBody = JSON.stringify({ zen: "Keep it coastal" });
      const pingSig = `sha256=${await computeHmacSha256Hex(ghSecret, pingBody)}`;
      const pingRes = await app.fetch(
        new Request("https://boardwalk.example/webhooks/github", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-github-event": "ping",
            "x-hub-signature-256": pingSig,
          },
          body: pingBody,
        }),
        env,
      );
      expect(pingRes.status).toBe(200);
      expect((await pingRes.json()) as { pong: boolean }).toMatchObject({
        ok: true,
        pong: true,
      });

      const issueBody = JSON.stringify({
        action: "opened",
        repository: { full_name: "acme/factory" },
        sender: { id: 7, login: "octocat" },
        issue: {
          number: 99,
          title: "Coastal bug",
          body: "Repro steps",
          state: "open",
          html_url: "https://github.com/acme/factory/issues/99",
          user: { id: 7, login: "octocat" },
        },
      });
      const issueSig = `sha256=${await computeHmacSha256Hex(ghSecret, issueBody)}`;
      const issueRes = await app.fetch(
        new Request("https://boardwalk.example/webhooks/github", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-github-event": "issues",
            "x-github-delivery": "delivery-99",
            "x-hub-signature-256": issueSig,
          },
          body: issueBody,
        }),
        env,
      );
      expect(issueRes.status).toBe(200);

      // /inspect + /inspect/app.js + /admin/health all work together on flagship app
      const inspectHtml = await app.fetch(
        new Request("https://boardwalk.example/inspect", {
          headers: { authorization: "Bearer flagship-token" },
        }),
        env,
      );
      expect(inspectHtml.status).toBe(200);
      expect(await inspectHtml.text()).toContain("🏖️ Boardwalk");

      const inspectJs = await app.fetch(
        new Request("https://boardwalk.example/inspect/app.js", {
          headers: { authorization: "Bearer flagship-token" },
        }),
        env,
      );
      expect(inspectJs.status).toBe(200);
      expect(inspectJs.headers.get("content-type")).toContain(
        "text/javascript",
      );

      const healthRes = await app.fetch(
        new Request("https://boardwalk.example/admin/health", {
          headers: { authorization: "Bearer flagship-token" },
        }),
        env,
      );
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as {
        ok: boolean;
        bindings: { d1: boolean; assets: boolean };
      };
      expect(health.ok).toBe(true);
      expect(health.bindings.d1).toBe(true);
      expect(health.bindings.assets).toBe(true);
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });
});
