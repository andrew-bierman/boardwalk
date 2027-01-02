import { describe, expect, test } from "bun:test";
import { computeHmacSha256Hex } from "boardwalk-cf/sync";
import type {
  CloudflareSandboxExecOptions,
  CloudflareSandboxInstance,
  CloudflareSandboxNamespace,
} from "./runners/sandbox.ts";
import {
  createAccessJwtFixture,
  createInProcessCluster,
} from "./test-helpers.ts";
import { buildFactoryChecklist } from "./factory.ts";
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

  test("reports R2 attachments disabled (501 no_files) when BOARD_BLOBS is unbound", async () => {
    const items = buildFactoryChecklist({
      durableObject: true,
      d1Directory: false,
      r2Blobs: false,
      staticAssets: false,
      boardTokenAuth: true,
      cfAccessAuth: false,
      runnerKind: "local",
      runnerMode: "pull",
      sandboxBinding: false,
      pushConfigured: false,
      githubWebhook: false,
      githubProjectsWebhook: false,
      slackWebhook: false,
      linearWebhook: false,
    });
    const r2 = items.find((item) => item.key === "r2");
    expect(r2?.configured).toBe(false);
    expect(r2?.detail).toContain("disabled");
    expect(r2?.detail).toContain("no_files");
    expect(r2?.detail).not.toContain("inline");

    const cluster = createInProcessCluster();
    try {
      const app = createBoardwalkApp({
        transportFor: cluster.transportFor,
        adminFor: cluster.adminFor,
      });
      const env: BoardwalkAppEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "flagship-token",
        BOARD_URL: "https://boardwalk.example",
      };
      const res = await app.fetch(
        new Request("https://boardwalk.example/factory/index.md", {
          headers: { authorization: "Bearer flagship-token" },
        }),
        env,
      );
      expect(res.status).toBe(200);
      const md = await res.text();
      expect(md).toContain("[ ] **R2 Attachment Blobs (BOARD_BLOBS)**");
      expect(md).toContain("disabled");
      expect(md).toContain("no_files");
      expect(md).not.toContain("inline SQLite storage");
    } finally {
      cluster.closeAll();
    }
  });

  test("in production, refuses every route without BOARD_URL, naming the var", async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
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
      };
      for (const path of [
        "/swarm/live",
        "/factory",
        "/webhooks/github",
        "/me",
      ]) {
        const res = await app.fetch(
          new Request(`https://boardwalk.example${path}`, {
            headers: { authorization: "Bearer top-secret" },
          }),
          env,
        );
        expect(res.status).toBe(500);
        const body = (await res.json()) as { error: { code: string } };
        expect(body.error.code).toBe("board_url_required");
      }
    } finally {
      cluster.closeAll();
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
  });

  test("in production, scheduled() without BOARD_URL skips runner dispatch without throwing", async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    const cluster = createInProcessCluster();
    const errors: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      const app = createBoardwalkApp({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
      });
      const env: BoardwalkAppEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "top-secret",
      };
      await app.scheduled({ cron: "*/5 * * * *" }, env);
      expect(errors.map((args) => String(args[0])).join("\n")).toContain(
        "BOARD_URL is not set",
      );
    } finally {
      console.error = originalError;
      cluster.closeAll();
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
  });

  test("enforces same-origin CSRF (even with bogus Bearer header), rejects x-board-can on GET/HEAD, and enforces manage at * grants", async () => {
    const cluster = createInProcessCluster();
    try {
      const teamDomain = "myteam.cloudflareaccess.com";
      const aud = "boardwalk-aud-tag";
      const jwtFixture = await createAccessJwtFixture({ teamDomain, aud });
      const cookieJwt = await jwtFixture.signJwt({
        email: "ada@example.com",
        sub: "user-ada",
      });
      const restrictedJwt = await jwtFixture.signJwt({
        email: "viewer@example.com",
        sub: "user-viewer",
      });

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

      // x-board-can / x-board-scope rejected on GET and HEAD too -> 403
      for (const [method, path, header] of [
        ["GET", "/swarm/live", "x-board-can"],
        ["HEAD", "/swarm/api/runs", "x-board-scope"],
        ["GET", "/factory/index.md", "x-board-can"],
      ] as const) {
        const denied = await app.fetch(
          new Request(`https://boardwalk.example${path}`, {
            method,
            headers: {
              authorization: "Bearer top-secret",
              [header]: "swarm/=read",
            },
          }),
          env,
        );
        expect(denied.status).toBe(403);
      }

      // Bogus Authorization: Bearer header + valid CF_Authorization cookie MUST NOT bypass CSRF!
      const spoofedBearerCsrf = await app.fetch(
        new Request("https://boardwalk.example/swarm/api/runs", {
          method: "POST",
          headers: {
            authorization: "Bearer wrong-token",
            cookie: `CF_Authorization=${cookieJwt}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ repo: "acme/app", goal: "csrf bypass test" }),
        }),
        env,
      );
      expect(spoofedBearerCsrf.status).toBe(403);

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

      // Same-origin cookie mutation succeeds for full-access user -> 201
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

      // Restrict board grants so users only have read+post (no manage on *) -> denied 403 on /swarm and /factory!
      const restrictedStorage = cluster.getBoard("general").storage;
      restrictedStorage.sql.exec(
        "UPDATE grants SET can = ? WHERE id = 1",
        JSON.stringify({ "*": ["read", "post"] }),
      );

      const restrictedSwarmGet = await app.fetch(
        new Request("https://boardwalk.example/swarm/api/runs", {
          headers: { cookie: `CF_Authorization=${restrictedJwt}` },
        }),
        env,
      );
      expect(restrictedSwarmGet.status).toBe(403);

      const restrictedFactoryPost = await app.fetch(
        new Request("https://boardwalk.example/factory/dispatch", {
          method: "POST",
          headers: {
            cookie: `CF_Authorization=${restrictedJwt}`,
            origin: "https://boardwalk.example",
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: JSON.stringify({ repo: "acme/app", prompt: "escalate" }),
        }),
        env,
      );
      expect(restrictedFactoryPost.status).toBe(403);
    } finally {
      cluster.closeAll();
    }
  });

  test("an Access service token mutates app routes without an Origin, while a person's session still needs one", async () => {
    const cluster = createInProcessCluster();
    try {
      const teamDomain = "myteam.cloudflareaccess.com";
      const aud = "boardwalk-aud-tag";
      const jwtFixture = await createAccessJwtFixture({ teamDomain, aud });
      const serviceJwt = await jwtFixture.signJwt({
        commonName: "ci-runner.access",
      });
      const personJwt = await jwtFixture.signJwt({
        email: "ada@example.com",
        sub: "user-ada",
      });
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
      const launch = (headers: Record<string, string>): Promise<Response> =>
        app.fetch(
          new Request("https://boardwalk.example/swarm/api/runs", {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body: JSON.stringify({ repo: "acme/app", goal: "nightly sweep" }),
          }),
          env,
        );

      // A machine client sends the service token itself, and no Origin: there is
      // no browser session for another site to ride on.
      const service = await launch({ "cf-access-jwt-assertion": serviceJwt });
      expect(service.status).toBe(201);
      const dispatch = await app.fetch(
        new Request("https://boardwalk.example/factory/dispatch", {
          method: "POST",
          headers: {
            "cf-access-jwt-assertion": serviceJwt,
            "content-type": "application/json",
          },
          body: JSON.stringify({ repo: "acme/app", prompt: "do thing" }),
        }),
        env,
      );
      expect(dispatch.status).toBe(201);

      // A narrowed service token is refused like any other narrowed caller.
      const narrowed = await launch({
        "cf-access-jwt-assertion": serviceJwt,
        "x-board-can": "*=all",
      });
      expect(narrowed.status).toBe(403);

      // A person's session is still a browser session, however the JWT arrives.
      for (const headers of [
        { cookie: `CF_Authorization=${personJwt}` },
        { "cf-access-jwt-assertion": personJwt },
        {
          "cf-access-jwt-assertion": personJwt,
          origin: "https://evil.example",
        },
      ] as Array<Record<string, string>>) {
        const refused = await launch(headers);
        expect(refused.status).toBe(403);
        expect(refused.headers.get("cache-control")).toBe("no-store");
        expect(
          ((await refused.json()) as { error: { code: string } }).error.code,
        ).toBe("forbidden");
      }
    } finally {
      cluster.closeAll();
    }
  });

  test("launches, lists, streams SSE, recovers stuck dispatches, reconciles, and stops swarm runs across pull and sandbox runners", async () => {
    const cluster = createInProcessCluster();
    let clockMs = 1_760_000_000_000;
    const sandboxDispatches: string[] = [];
    const sandboxTokens: Array<string | undefined> = [];
    const sandboxStops: string[] = [];
    const sandboxStatuses = new Map<string, string>();

    const sandboxNs: CloudflareSandboxNamespace = {
      idFromName(name: string) {
        return name;
      },
      get(id: unknown): CloudflareSandboxInstance {
        const name = String(id);
        return {
          async writeFile(path: string, content: string) {
            if (path.endsWith("status.json")) {
              sandboxStatuses.set(name, content);
            }
          },
          async readFile(path: string) {
            if (path.endsWith("status.json")) {
              const stored = sandboxStatuses.get(name);
              if (stored !== undefined) return { content: stored };
            }
            throw new Error("ENOENT");
          },
          async exec(_cmd: string, options?: CloudflareSandboxExecOptions) {
            sandboxDispatches.push(name);
            sandboxTokens.push(options?.env?.BOARD_TOKEN);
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
        SANDBOX_BOARD_TOKEN: "scoped-sandbox-token",
        BOARD_URL: "https://boardwalk.example",
        BOARD_NAME: "beach-hq",
        SANDBOX: sandboxNs,
      };
      const authHeaders = {
        authorization: "Bearer swarm-secret",
        "content-type": "application/json",
      };

      // Rejects traversal/malformed repo identifiers and malformed percent-encoded slugs cleanly with 400
      for (const badRepo of ["../evil", "acme/..", ".dot/repo", "acme/-bad"]) {
        const badRes = await app.fetch(
          new Request("https://boardwalk.example/swarm/api/runs", {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ repo: badRepo, goal: "nope" }),
          }),
          env,
        );
        expect(badRes.status).toBe(400);
      }
      const badEncodedStop = await app.fetch(
        new Request("https://boardwalk.example/swarm/api/runs/%E0%A4%A/stop", {
          method: "POST",
          headers: authHeaders,
        }),
        env,
      );
      expect(badEncodedStop.status).toBe(400);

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
      const jsText = await liveJs.text();
      expect(jsText).toContain("EventSource");
      expect(jsText).toContain("MAX_FEED_ITEMS");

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

      // Launch 1: pipeline in local+pull mode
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

      // Launch 2: review in sandbox mode (verifies SANDBOX_BOARD_TOKEN isolation)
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
      expect(sandboxTokens[0]).toBe("scoped-sandbox-token");

      // Simulate a wedged/failed sandbox dispatch on a still-ready task: reconcileSwarm recovers & re-dispatches!
      const sbxRunId = sbxRun.dispatches[0]!.runId;
      sandboxStatuses.set(
        sbxRunId,
        JSON.stringify({ runId: sbxRunId, status: "failed", detail: "OOM" }),
      );
      await app.scheduled({ cron: "*/5 * * * *" }, env);
      expect(sandboxDispatches).toHaveLength(2);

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
      expect(decoder.decode(secondChunk.value)).toContain("event: board");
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

  test("dispatching an existing task to the pull queue tells its runner which repo to work in", async () => {
    const cluster = createInProcessCluster();
    try {
      const app = createBoardwalkApp({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
      });
      const env: BoardwalkAppEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "pull-token",
        BOARD_URL: "https://boardwalk.example",
      };
      const send = (path: string, body: unknown): Promise<Response> =>
        app.fetch(
          new Request(`https://boardwalk.example${path}`, {
            method: "POST",
            headers: {
              authorization: "Bearer pull-token",
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          }),
          env,
        );
      type Claimed = { task: { id: string; labels: Record<string, string> } };

      const made = (await (
        await send("/tasks", {
          channel: "factory",
          text: "fix the flaky spec",
          labels: { "factory.role": "review" },
        })
      ).json()) as Claimed;

      const dispatched = await send("/factory/dispatch", {
        taskId: made.task.id,
        repo: "acme/app",
      });
      expect(dispatched.status).toBe(201);

      // A pull runner knows only what the claimed task says.
      const claimed = (await (
        await send("/tasks/claim", { channel: "factory" })
      ).json()) as Claimed;
      expect(claimed.task.id).toBe(made.task.id);
      expect(claimed.task.labels["factory.repo"]).toBe("acme/app");
      // The role it had stands when the dispatch names none.
      expect(claimed.task.labels["factory.role"]).toBe("review");

      const renamed = await send("/factory/dispatch", {
        taskId: made.task.id,
        repo: "acme/other",
        role: "build",
      });
      expect(renamed.status).toBe(201);
      const listed = (await (
        await app.fetch(
          new Request(`https://boardwalk.example/messages/${made.task.id}`, {
            headers: { authorization: "Bearer pull-token" },
          }),
          env,
        )
      ).json()) as { message: { labels: Record<string, string> } };
      expect(listed.message.labels).toMatchObject({
        "factory.repo": "acme/other",
        "factory.role": "build",
      });
    } finally {
      cluster.closeAll();
    }
  });

  test("handles invalid RUNNER_PUSH_URL cleanly without crashing launch/scheduled, and validates /factory/dispatch errors", async () => {
    const cluster = createInProcessCluster();
    try {
      const app = createBoardwalkApp({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
      });
      const env: BoardwalkAppEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "err-token",
        BOARD_URL: "https://boardwalk.example",
        RUNNER_KIND: "local",
        RUNNER_MODE: "push",
        RUNNER_PUSH_URL: "http://insecure.example.com",
        RUNNER_PUSH_SECRET: "secret",
      };
      const authHeaders = {
        authorization: "Bearer err-token",
        "content-type": "application/json",
      };

      // Invalid pushUrl returns structured failure (502 on /factory/dispatch, never uncaught 500)
      const badPushDispatch = await app.fetch(
        new Request("https://boardwalk.example/factory/dispatch", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            repo: "acme/app",
            prompt: "Run via invalid push URL",
          }),
        }),
        env,
      );
      expect(badPushDispatch.status).toBe(502);
      const badPushBody = (await badPushDispatch.json()) as {
        ok: boolean;
        dispatch: { detail?: string };
      };
      expect(badPushBody.ok).toBe(false);
      expect(badPushBody.dispatch.detail).toContain("https://");

      // scheduled() also succeeds without throwing when pushUrl is invalid
      await app.scheduled({ cron: "*/5 * * * *" }, env);

      // /factory/dispatch with nonexistent taskId -> 404 (not 500)
      const missingTask = await app.fetch(
        new Request("https://boardwalk.example/factory/dispatch", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            repo: "acme/app",
            taskId: "999999",
            runnerMode: "pull",
          }),
        }),
        env,
      );
      expect(missingTask.status).toBe(404);

      // /factory/dispatch on a non-task message -> 400
      const msgRes = await app.fetch(
        new Request("https://boardwalk.example/messages", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ channel: "factory", text: "plain note" }),
        }),
        env,
      );
      const plainMsg = (await msgRes.json()) as { id: string };
      const notATask = await app.fetch(
        new Request("https://boardwalk.example/factory/dispatch", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            repo: "acme/app",
            taskId: plainMsg.id,
            runnerMode: "pull",
          }),
        }),
        env,
      );
      expect(notATask.status).toBe(400);

      // /factory/dispatch on a canceled task -> 409 task_not_open
      const taskRes = await app.fetch(
        new Request("https://boardwalk.example/tasks", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ channel: "factory", text: "close me" }),
        }),
        env,
      );
      const createdTask = (await taskRes.json()) as { task: { id: string } };
      await app.fetch(
        new Request(
          `https://boardwalk.example/tasks/${createdTask.task.id}/cancel`,
          {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ reason: "done" }),
          },
        ),
        env,
      );
      const closedDispatch = await app.fetch(
        new Request("https://boardwalk.example/factory/dispatch", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            repo: "acme/app",
            taskId: createdTask.task.id,
            runnerMode: "pull",
          }),
        }),
        env,
      );
      expect(closedDispatch.status).toBe(409);

      // Oversized prompt (> 4000 chars) rejected unconditionally even with taskId
      const hugePrompt = await app.fetch(
        new Request("https://boardwalk.example/factory/dispatch", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            repo: "acme/app",
            taskId: createdTask.task.id,
            prompt: "x".repeat(4001),
            runnerMode: "pull",
          }),
        }),
        env,
      );
      expect(hugePrompt.status).toBe(400);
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

      const unconfiguredWebhook = await app.fetch(
        new Request("https://boardwalk.example/webhooks/slack", {
          method: "POST",
          body: "{}",
        }),
        env,
      );
      expect(unconfiguredWebhook.status).toBe(404);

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

  test("keeps one sync webhook router per board and configuration, so import keys register once and not per request", async () => {
    const cluster = createInProcessCluster();
    try {
      // Every call the app's board makes on the real in-process backend.
      const calls: string[] = [];
      const app = createBoardwalkApp({
        transportFor: (name) => {
          const transport = cluster.transportFor(name);
          return (method, caller, input, signal) => {
            calls.push(`${name}:${method}`);
            return transport(method, caller, input, signal);
          };
        },
        blobsFor: cluster.blobsFor,
      });
      const count = (call: string): number =>
        calls.filter((entry) => entry === call).length;
      const ghSecret = "gh-webhook-secret-one";
      const env: BoardwalkAppEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "flagship-token",
        BOARD_URL: "https://boardwalk.example",
        GITHUB_WEBHOOK_SECRET: ghSecret,
        GITHUB_WEBHOOK_MODE: "import",
      };
      const pingBody = JSON.stringify({ zen: "Keep it coastal" });
      const ping = async (
        target: BoardwalkAppEnv,
        secret: string,
      ): Promise<Response> =>
        app.fetch(
          new Request("https://boardwalk.example/webhooks/github", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-github-event": "ping",
              "x-hub-signature-256": `sha256=${await computeHmacSha256Hex(secret, pingBody)}`,
            },
            body: pingBody,
          }),
          target,
        );
      const unsigned = (target: BoardwalkAppEnv): Promise<Response> =>
        app.fetch(
          new Request("https://boardwalk.example/webhooks/github", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-github-event": "ping",
            },
            body: pingBody,
          }),
          target,
        );

      expect((await ping(env, ghSecret)).status).toBe(200);
      expect(count("general:register")).toBe(1);
      const settled = calls.length;

      // Later requests to the webhook path, signed or not, ask the board nothing.
      for (let i = 0; i < 3; i++) {
        expect((await unsigned(env)).status).toBe(401);
        const get = await app.fetch(
          new Request("https://boardwalk.example/webhooks/github"),
          env,
        );
        expect(get.status).not.toBe(200);
        expect((await ping(env, ghSecret)).status).toBe(200);
      }
      expect(calls.slice(settled)).toEqual([]);

      // A rotated secret is not served by the router built for the old one.
      const rotated: BoardwalkAppEnv = {
        ...env,
        GITHUB_WEBHOOK_SECRET: "gh-webhook-secret-two",
      };
      expect((await ping(rotated, ghSecret)).status).toBe(401);
      expect((await ping(rotated, "gh-webhook-secret-two")).status).toBe(200);
      expect((await ping(env, ghSecret)).status).toBe(200);

      // Another board is registered on its own, never through the first one's router.
      const other: BoardwalkAppEnv = { ...env, BOARD_NAME: "other" };
      expect((await ping(other, ghSecret)).status).toBe(200);
      expect(count("other:register")).toBe(1);
      expect(count("general:register")).toBe(1);
    } finally {
      cluster.closeAll();
    }
  });

  test("stopping a finished run changes nothing, and a task that settled before the stop is not reported canceled", async () => {
    const cluster = createInProcessCluster();
    try {
      let beforeCancel: (() => Promise<void>) | null = null;
      const app = createBoardwalkApp({
        transportFor: (name) => {
          const transport = cluster.transportFor(name);
          return async (method, caller, input, signal) => {
            if (method === "cancelTask" && beforeCancel !== null) {
              const hook = beforeCancel;
              beforeCancel = null;
              await hook();
            }
            return transport(method, caller, input, signal);
          };
        },
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
      });
      const env: BoardwalkAppEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "stop-secret",
        BOARD_URL: "https://boardwalk.example",
      };
      const call = async <T>(path: string, body?: unknown): Promise<T> => {
        const res = await app.fetch(
          new Request(`https://boardwalk.example${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
              authorization: "Bearer stop-secret",
              "content-type": "application/json",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
          env,
        );
        expect(res.ok).toBe(true);
        return (await res.json()) as T;
      };
      const launch = () =>
        call<{ run: { slug: string }; tasks: Array<{ id: string }> }>(
          "/swarm/api/runs",
          { repo: "acme/core", goal: "Ship it", runnerMode: "pull" },
        );
      const complete = async (id: string) => {
        const { claim } = await call<{
          claim: { epoch: number; token: string };
        }>(`/tasks/${id}/claim`, {});
        await call(`/tasks/${id}/complete`, {
          epoch: claim.epoch,
          token: claim.token,
        });
      };
      const statusOf = async (slug: string) =>
        (
          await call<{ runs: Array<{ slug: string; status: string }> }>(
            "/swarm/api/runs",
          )
        ).runs.find((run) => run.slug === slug)?.status;

      const finished = await launch();
      await complete(finished.tasks[0]!.id);
      await app.scheduled({ cron: "*/5 * * * *" }, env);
      expect(await statusOf(finished.run.slug)).toBe("completed");
      const late = await call(`/swarm/api/runs/${finished.run.slug}/stop`, {});
      expect(late).toEqual({
        ok: true,
        slug: finished.run.slug,
        status: "completed",
        canceledTasks: [],
      });
      expect(await statusOf(finished.run.slug)).toBe("completed");

      const racing = await launch();
      beforeCancel = () => complete(racing.tasks[0]!.id);
      const raced = await call<{ canceledTasks: string[] }>(
        `/swarm/api/runs/${racing.run.slug}/stop`,
        {},
      );
      expect(raced.canceledTasks).toEqual([]);
    } finally {
      cluster.closeAll();
    }
  });

  test("a stop or a time limit that cannot cancel a task leaves the run running, so the next try finishes it", async () => {
    const cluster = createInProcessCluster();
    let clockMs = 1_760_000_000_000;
    let boardDown = false;
    try {
      const app = createBoardwalkApp({
        transportFor: (name) => {
          const transport = cluster.transportFor(name);
          return async (method, caller, input, signal) => {
            if (boardDown && method === "cancelTask") {
              throw new Error("Durable Object reset");
            }
            return transport(method, caller, input, signal);
          };
        },
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
        now: () => clockMs,
      });
      const env: BoardwalkAppEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "stop-secret",
        BOARD_URL: "https://boardwalk.example",
      };
      const call = (path: string, body?: unknown) =>
        app.fetch(
          new Request(`https://boardwalk.example${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
              authorization: "Bearer stop-secret",
              "content-type": "application/json",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
          env,
        );
      const theRun = async (slug: string) =>
        (
          (await (await call("/swarm/api/runs")).json()) as {
            runs: Array<{
              slug: string;
              status: string;
              tasks: { ready: number; canceled: number };
            }>;
          }
        ).runs.find((run) => run.slug === slug);

      for (const how of ["stop", "time limit"]) {
        const launched = (await (
          await call("/swarm/api/runs", {
            repo: "acme/core",
            goal: "Ship it",
            runnerMode: "pull",
            timeLimitMinutes: 10,
          })
        ).json()) as { run: { slug: string } };
        const slug = launched.run.slug;
        if (how === "time limit") clockMs += 11 * 60_000;
        const end = async (): Promise<void> => {
          if (how === "stop") await call(`/swarm/api/runs/${slug}/stop`, {});
          else await app.scheduled({ cron: "*/5 * * * *" }, env);
        };

        boardDown = true;
        await end();
        expect(await theRun(slug)).toMatchObject({
          status: "running",
          tasks: { ready: 1 },
        });
        boardDown = false;
        await end();
        expect(await theRun(slug)).toMatchObject({
          status: "stopped",
          tasks: { ready: 0, canceled: 1 },
        });
      }
    } finally {
      cluster.closeAll();
    }
  });

  test("a goal the board cannot hold is refused before a run is recorded", async () => {
    const cluster = createInProcessCluster();
    try {
      const app = createBoardwalkApp({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
      });
      const env: BoardwalkAppEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "goal-secret",
        BOARD_URL: "https://boardwalk.example",
      };
      const headers = {
        authorization: "Bearer goal-secret",
        "content-type": "application/json",
      };
      for (const goal of ["nul \0 inside", "lone \ud83d surrogate"]) {
        const res = await app.fetch(
          new Request("https://boardwalk.example/swarm/api/runs", {
            method: "POST",
            headers,
            body: JSON.stringify({ repo: "acme/core", goal }),
          }),
          env,
        );
        expect(res.status).toBe(400);
      }
      const list = await app.fetch(
        new Request("https://boardwalk.example/swarm/api/runs", { headers }),
        env,
      );
      expect(await list.json()).toEqual({ runs: [] });
    } finally {
      cluster.closeAll();
    }
  });

  test("the live dashboard's script names each event it shows, from the snapshot and from the stream", async () => {
    const cluster = createInProcessCluster();
    try {
      const app = createBoardwalkApp({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
      });
      const env: BoardwalkAppEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "live-secret",
        BOARD_URL: "https://boardwalk.example",
      };
      const headers = {
        authorization: "Bearer live-secret",
        "content-type": "application/json",
      };
      const posted = await app.fetch(
        new Request("https://boardwalk.example/messages", {
          method: "POST",
          headers,
          body: JSON.stringify({ channel: "swarm/r1", text: "hello" }),
        }),
        env,
      );
      expect(posted.status).toBe(201);
      const stream = await (
        await app.fetch(
          new Request("https://boardwalk.example/swarm/api/live?once=1", {
            headers,
          }),
          env,
        )
      ).text();
      const snapshot = stream.slice(stream.indexOf("data: ") + 6).trim();
      const event = (
        JSON.parse(snapshot) as {
          recentEvents: Array<{ type: string; createdAt: string }>;
        }
      ).recentEvents.at(-1)!;
      const script = await (
        await app.fetch(
          new Request("https://boardwalk.example/swarm/live.js", { headers }),
          env,
        )
      ).text();

      // Just enough page for the script to run in: one feed, one event source.
      const shown: string[] = [];
      const listeners = new Map<string, (ev: { data: string }) => void>();
      const feed = {
        innerHTML: "",
        children: [],
        prepend: (item: { textContent: string }) =>
          void shown.push(item.textContent),
      };
      const page = {
        getElementById: (id: string) => (id === "event-feed" ? feed : null),
        createElement: () => ({ className: "", textContent: "" }),
      };
      class Source {
        addEventListener(name: string, run: (ev: { data: string }) => void) {
          listeners.set(name, run);
        }
      }
      new Function("document", "EventSource", script)(page, Source);
      listeners.get("snapshot")!({ data: snapshot });
      listeners.get("board")!({ data: JSON.stringify(event) });

      const line = `${event.type} · swarm/r1 · ${event.createdAt}`;
      expect(feed.innerHTML).toContain(line);
      expect(shown).toEqual([line]);
    } finally {
      cluster.closeAll();
    }
  });

  test("the live dashboard's script refreshes stats on board events and surfaces stop errors", async () => {
    const cluster = createInProcessCluster();
    try {
      const app = createBoardwalkApp({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
      });
      const env: BoardwalkAppEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "live-secret",
        BOARD_URL: "https://boardwalk.example",
      };
      const headers = { authorization: "Bearer live-secret" };
      const script = await (
        await app.fetch(
          new Request("https://boardwalk.example/swarm/live.js", { headers }),
          env,
        )
      ).text();

      const fetchedUrls: string[] = [];
      const listeners = new Map<string, (ev: { data: string }) => void>();
      const runsListeners = new Map<
        string,
        (ev: unknown) => Promise<void> | void
      >();
      const feed = {
        innerHTML: "",
        children: [],
        prepend: () => {},
      };
      const stats = { innerHTML: "" };
      const feedback = { textContent: "" };
      const runsEl = {
        innerHTML: "",
        addEventListener: (
          name: string,
          cb: (ev: unknown) => Promise<void> | void,
        ) => {
          runsListeners.set(name, cb);
        },
      };
      const page = {
        getElementById: (id: string) => {
          if (id === "event-feed") return feed;
          if (id === "task-stats") return stats;
          if (id === "runs-body") return runsEl;
          if (id === "launch-feedback") return feedback;
          return null;
        },
        createElement: () => ({ className: "", textContent: "" }),
      };
      class Source {
        addEventListener(name: string, run: (ev: { data: string }) => void) {
          listeners.set(name, run);
        }
      }
      class FakeButton {
        disabled = false;
        dataset: Record<string, string> = { stop: "run-1" };
      }
      const mockFetch = async (url: string) => {
        fetchedUrls.push(url);
        if (url === "/swarm/api/live?once=1") {
          return new Response(
            'event: snapshot\ndata: {"tasksByState":{"ready":[{"id":"t1"}]},"runs":[],"recentEvents":[]}\n\n',
            { status: 200 },
          );
        }
        return Response.json(
          { error: { message: "permission denied" } },
          { status: 403 },
        );
      };

      new Function(
        "document",
        "EventSource",
        "fetch",
        "HTMLButtonElement",
        script,
      )(page, Source, mockFetch, FakeButton);

      listeners.get("board")!({
        data: JSON.stringify({
          type: "task.created",
          createdAt: "2026-12-29T00:00:00Z",
        }),
      });
      await Bun.sleep(220);
      expect(fetchedUrls).toContain("/swarm/api/live?once=1");
      expect(stats.innerHTML).toContain("ready");

      const btn = new FakeButton();
      await runsListeners.get("click")!({ target: btn });
      expect(btn.disabled).toBe(false);
      expect(feedback.textContent).toBe("Stop failed: permission denied");
    } finally {
      cluster.closeAll();
    }
  });

  test("serves /factory interactive dispatch form, /factory/factory.js, and POST /factory/sync-project", async () => {
    const cluster = createInProcessCluster();
    try {
      const graphqlCalls: Array<{ query: string; variables: unknown }> = [];
      const mockGithubFetch = (async (
        _input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const payload = JSON.parse(String(init?.body ?? "{}")) as {
          query: string;
          variables: unknown;
        };
        graphqlCalls.push(payload);
        if (payload.query.includes("fields(")) {
          return Response.json({
            data: {
              node: {
                id: "PVT_123",
                fields: {
                  nodes: [
                    {
                      __typename: "ProjectV2SingleSelectField",
                      id: "FLD_1",
                      name: "Status",
                      options: [
                        { id: "OPT_TODO", name: "Todo" },
                        { id: "OPT_DONE", name: "Done" },
                      ],
                    },
                  ],
                },
              },
            },
          });
        }
        return Response.json({
          data: {
            updateProjectV2ItemFieldValue: {
              projectV2Item: { id: "PVTI_1" },
            },
          },
        });
      }) as typeof globalThis.fetch;

      const app = createBoardwalkApp({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
        pushFetch: mockGithubFetch,
      });
      const baseEnv: BoardwalkAppEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "factory-sync-secret",
        BOARD_URL: "https://boardwalk.example",
      };
      const authHeaders = {
        authorization: "Bearer factory-sync-secret",
      };

      const htmlRes = await app.fetch(
        new Request("https://boardwalk.example/factory", {
          headers: { ...authHeaders, accept: "text/html" },
        }),
        baseEnv,
      );
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain('id="factory-dispatch-form"');
      expect(html).toContain('src="/factory/factory.js"');

      const jsRes = await app.fetch(
        new Request("https://boardwalk.example/factory/factory.js", {
          headers: authHeaders,
        }),
        baseEnv,
      );
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("content-type")).toContain("text/javascript");
      expect(jsRes.headers.get("content-security-policy")).toContain(
        "script-src 'self'",
      );
      expect(await jsRes.text()).toContain("/factory/dispatch");

      // Unconfigured GITHUB_TOKEN -> 501
      const unconfiguredRes = await app.fetch(
        new Request("https://boardwalk.example/factory/sync-project", {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ taskId: "m1", projectId: "PVT_123" }),
        }),
        baseEnv,
      );
      expect(unconfiguredRes.status).toBe(501);

      // Create a factory task and sync it outbound to GitHub Projects v2
      const dispatchRes = await app.fetch(
        new Request("https://boardwalk.example/factory/dispatch", {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({
            repo: "acme/app",
            prompt: "Sync me",
          }),
        }),
        baseEnv,
      );
      expect(dispatchRes.status).toBe(201);
      const { taskId } = (await dispatchRes.json()) as { taskId: string };

      const syncEnv: BoardwalkAppEnv = {
        ...baseEnv,
        GITHUB_TOKEN: "ghp_test_token",
        GITHUB_PROJECTS_ID: "PVT_123",
      };
      // No itemId/contentId and no stored label -> 400 before any GitHub call
      const missingItemRes = await app.fetch(
        new Request("https://boardwalk.example/factory/sync-project", {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ taskId }),
        }),
        syncEnv,
      );
      expect(missingItemRes.status).toBe(400);

      const syncRes = await app.fetch(
        new Request("https://boardwalk.example/factory/sync-project", {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ taskId, itemId: "PVTI_1" }),
        }),
        syncEnv,
      );
      expect(syncRes.status).toBe(200);
      const syncJson = (await syncRes.json()) as {
        ok: boolean;
        taskId: string;
        state: string;
        result: { updated: boolean; statusName: string };
      };
      expect(syncJson.ok).toBe(true);
      expect(syncJson.taskId).toBe(taskId);
      expect(syncJson.state).toBe("ready");
      expect(syncJson.result.updated).toBe(true);
      expect(syncJson.result.statusName).toBe("Todo");
      expect(graphqlCalls.length).toBe(2);
    } finally {
      cluster.closeAll();
    }
  });
});
