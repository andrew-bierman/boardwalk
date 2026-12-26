import { describe, expect, test } from "bun:test";
import {
  createBoardWorker,
  type BoardWorkerEnv,
  type CfBinding,
  type CfTransport,
} from "boardwalk-cf";
import { verifyHmacSha256Hex } from "boardwalk-cf/sync";
import { createBackend } from "../../../packages/boardwalk-cf/src/backend.ts";
import {
  handleBackendRequest,
  serializeCaller,
  type BackendAnswer,
  type BackendRequest,
} from "../../../packages/boardwalk-cf/src/do/core.ts";
import { ShimStorage } from "../../../packages/boardwalk-cf/src/storage/shim.ts";
import {
  createSwarmWorker,
  type SandboxNamespaceLike,
  type SwarmEnv,
} from "./worker.ts";

/** Mints real RS256 Cloudflare Access JWTs (Web Crypto) plus the matching JWKS fetch. */
async function createAccessFixture(aud: string) {
  const keyPair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const b64url = (data: Uint8Array | string) => {
    const bytes =
      typeof data === "string" ? new TextEncoder().encode(data) : data;
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  const signJwt = async (
    claims: { sub: string; email: string } | { common_name: string },
  ) => {
    const header = b64url(
      JSON.stringify({ alg: "RS256", kid: "authz-k1", typ: "JWT" }),
    );
    const payload = b64url(
      JSON.stringify({
        iss: "https://team.cloudflareaccess.com",
        aud: [aud],
        ...claims,
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    );
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        keyPair.privateKey,
        new TextEncoder().encode(`${header}.${payload}`),
      ),
    );
    return `${header}.${payload}.${b64url(sig)}`;
  };
  const jwksFetch = (async () =>
    Response.json({
      keys: [{ ...publicJwk, kid: "authz-k1", use: "sig", alg: "RS256" }],
    })) as unknown as typeof globalThis.fetch;
  return { signJwt, jwksFetch };
}

function createInProcessCluster() {
  const boards = new Map<
    string,
    {
      storage: ShimStorage;
      backend: ReturnType<typeof createBackend>;
    }
  >();
  const getBoard = (name: string) => {
    let instance = boards.get(name);
    if (!instance) {
      const storage = new ShimStorage(":memory:");
      const backend = createBackend({ storage });
      instance = { storage, backend };
      boards.set(name, instance);
    }
    return instance;
  };
  const binding: CfBinding = {
    idFromName(name: string) {
      return name;
    },
    get() {
      throw new Error("transportFor handles calls in-process");
    },
  };
  const transportFor = (name: string): CfTransport => {
    const target = getBoard(name).backend;
    return async (method, caller, input, signal) => {
      const request = JSON.parse(
        JSON.stringify({ method, caller: serializeCaller(caller), input }),
      ) as BackendRequest;
      const answer = await handleBackendRequest(target, request, signal);
      return JSON.parse(JSON.stringify(answer)) as BackendAnswer;
    };
  };
  const closeAll = () => {
    for (const instance of boards.values()) {
      instance.storage.close();
    }
  };
  return { binding, getBoard, transportFor, closeAll };
}

describe("@boardwalk/template-swarm", () => {
  test("in production, refuses requests without BOARD_URL, naming the var", async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    const cluster = createInProcessCluster();
    try {
      const worker = createSwarmWorker({ transportFor: cluster.transportFor });
      const env: SwarmEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "swarm-secret",
      };
      const res = await worker.fetch(
        new Request("https://swarm.example/", {
          headers: { authorization: "Bearer swarm-secret" },
        }),
        env,
      );
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("board_url_required");
    } finally {
      cluster.closeAll();
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
  });

  test("in production, scheduled() without BOARD_URL reconciles nothing", async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    const cluster = createInProcessCluster();
    const errors: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      const swarm = createSwarmWorker({ transportFor: cluster.transportFor });
      const summary = await swarm.scheduled(
        { cron: "*/5 * * * *", scheduledTime: 1_750_000_000_000 },
        { BOARD: cluster.binding, BOARD_TOKEN: "swarm-secret" },
      );
      expect(summary).toEqual({
        checkedRuns: 0,
        completedRuns: [],
        timedOutRuns: [],
        dispatchedRuns: [],
      });
      expect(String(errors[0]?.[0])).toContain("BOARD_URL");
    } finally {
      console.error = originalError;
      cluster.closeAll();
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
  });

  test("fails closed when unauthenticated across all routes", async () => {
    const cluster = createInProcessCluster();
    try {
      const swarm = createSwarmWorker({ transportFor: cluster.transportFor });
      const env: SwarmEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "swarm-secret",
      };

      for (const path of ["/", "/live", "/join.md", "/api/runs", "/api/live"]) {
        const res = await swarm.fetch(
          new Request(`https://swarm.example${path}`),
          env,
        );
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toBe("Bearer");
      }
    } finally {
      cluster.closeAll();
    }
  });

  test("launches pipeline and review runs on a real Boardwalk DO, streams SSE via /api/live, and stops runs", async () => {
    const cluster = createInProcessCluster();
    try {
      const swarm = createSwarmWorker({ transportFor: cluster.transportFor });
      const env: SwarmEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "swarm-secret",
        SWARM_NAME: "tidepool",
        SWARM_CHANNEL: "swarm",
        RUNNER_KIND: "local",
        RUNNER_MODE: "pull",
      };
      const auth = {
        authorization: "Bearer swarm-secret",
        "content-type": "application/json",
      };

      // Launch a pipeline run
      const pipeRes = await swarm.fetch(
        new Request("https://swarm.example/api/runs", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            repo: "acme/web",
            goal: "Ship dark mode toggle",
            scenario: "pipeline",
            agents: 3,
          }),
        }),
        env,
      );
      expect(pipeRes.status).toBe(201);
      const pipeBody = (await pipeRes.json()) as {
        ok: boolean;
        run: { slug: string; channel: string; taskIds: string[] };
        dispatch: { kind: string; mode: string; dispatched: boolean };
      };
      expect(pipeBody.ok).toBe(true);
      expect(pipeBody.run.taskIds.length).toBe(1);
      expect(pipeBody.dispatch.kind).toBe("local");
      expect(pipeBody.dispatch.mode).toBe("pull");
      expect(pipeBody.dispatch.dispatched).toBe(false);

      // Launch a review run with 2 areas -> 2 find + 2 verify + 1 report = 5 tasks (2 ready, 3 waiting)
      const reviewRes = await swarm.fetch(
        new Request("https://swarm.example/api/runs", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            repo: "acme/api",
            goal: "Audit auth middleware",
            scenario: "review",
            areas: ["src/auth", "src/routes"],
          }),
        }),
        env,
      );
      expect(reviewRes.status).toBe(201);
      const reviewBody = (await reviewRes.json()) as {
        run: { slug: string; taskIds: string[] };
      };
      expect(reviewBody.run.taskIds.length).toBe(5);

      // GET /api/runs reports live task state counts from SQLite
      const listRes = await swarm.fetch(
        new Request("https://swarm.example/api/runs", { headers: auth }),
        env,
      );
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        runs: Array<{
          slug: string;
          status: string;
          tasks: { ready: number; waiting: number; total: number };
        }>;
      };
      const reviewSummary = listBody.runs.find(
        (r) => r.slug === reviewBody.run.slug,
      );
      expect(reviewSummary?.status).toBe("running");
      expect(reviewSummary?.tasks.ready).toBe(2);
      expect(reviewSummary?.tasks.waiting).toBe(3);
      expect(reviewSummary?.tasks.total).toBe(5);

      // HTML status page & /join.md
      const htmlRes = await swarm.fetch(
        new Request("https://swarm.example/live", { headers: auth }),
        env,
      );
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("content-security-policy")).toContain(
        "default-src 'none'",
      );
      const html = await htmlRes.text();
      expect(html).toContain("Boardwalk Swarm");
      expect(html).toContain(reviewBody.run.slug);

      const joinRes = await swarm.fetch(
        new Request("https://swarm.example/join.md", { headers: auth }),
        env,
      );
      expect(joinRes.status).toBe(200);
      expect(joinRes.headers.get("content-type")).toContain("text/markdown");
      const joinMd = await joinRes.text();
      expect(joinMd).toContain("vb tasks claim --channel swarm/ --ready");

      // SSE stream via /api/live?once=1 emits snapshot + real board events
      const sseRes = await swarm.fetch(
        new Request("https://swarm.example/api/live?once=1", { headers: auth }),
        env,
      );
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const sseText = await sseRes.text();
      expect(sseText).toContain("event: snapshot");
      expect(sseText).toContain("event: board");
      expect(sseText).toContain(pipeBody.run.slug);

      // Stop the review run -> cancels all 5 open tasks
      const stopRes = await swarm.fetch(
        new Request(
          `https://swarm.example/api/runs/${reviewBody.run.slug}/stop`,
          {
            method: "POST",
            headers: auth,
            body: JSON.stringify({ reason: "superseded" }),
          },
        ),
        env,
      );
      expect(stopRes.status).toBe(200);
      const stopBody = (await stopRes.json()) as {
        ok: boolean;
        status: string;
        canceledTasks: number;
      };
      expect(stopBody).toMatchObject({
        ok: true,
        status: "stopped",
        canceledTasks: 5,
      });
    } finally {
      cluster.closeAll();
    }
  });

  test("dispatches signed HMAC-SHA256 webhooks in local/push mode, rejects HTTP push URLs, and supports sandbox bindings", async () => {
    const cluster = createInProcessCluster();
    try {
      const pushDeliveries: Array<{
        url: string;
        headers: Headers;
        body: string;
      }> = [];
      const swarm = createSwarmWorker({
        transportFor: cluster.transportFor,
        now: () => 1_750_000_000_000,
        fetch: async (input, init) => {
          const url = typeof input === "string" ? input : input.toString();
          pushDeliveries.push({
            url,
            headers: new Headers(init?.headers),
            body: typeof init?.body === "string" ? init.body : "",
          });
          return Response.json({ accepted: true }, { status: 202 });
        },
      });

      // Local push with HTTPS + CF Access Service Token headers succeeds with valid HMAC-SHA256
      const pushEnv: SwarmEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "swarm-secret",
        RUNNER_KIND: "local",
        RUNNER_MODE: "push",
        RUNNER_PUSH_URL: "https://runner.example.com/hook",
        RUNNER_PUSH_SECRET: "hmac-top-secret",
        RUNNER_CF_ACCESS_CLIENT_ID: "cf-client-id.access",
        RUNNER_CF_ACCESS_CLIENT_SECRET: "cf-client-secret",
      };
      const auth = {
        authorization: "Bearer swarm-secret",
        "content-type": "application/json",
      };

      const pushRes = await swarm.fetch(
        new Request("https://swarm.example/api/runs", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            repo: "acme/web",
            goal: "Run push dispatch",
            scenario: "pipeline",
          }),
        }),
        pushEnv,
      );
      expect(pushRes.status).toBe(201);
      expect(pushDeliveries.length).toBe(1);
      const delivery = pushDeliveries[0]!;
      expect(delivery.url).toBe("https://runner.example.com/hook");
      expect(delivery.headers.get("cf-access-client-id")).toBe(
        "cf-client-id.access",
      );
      expect(delivery.headers.get("cf-access-client-secret")).toBe(
        "cf-client-secret",
      );
      const sigHeader = delivery.headers.get("x-boardwalk-signature-256") ?? "";
      const tsHeader = delivery.headers.get("x-boardwalk-timestamp") ?? "";
      expect(sigHeader.startsWith("sha256=")).toBe(true);
      const valid = await verifyHmacSha256Hex(
        "hmac-top-secret",
        `${tsHeader}.${delivery.body}`,
        sigHeader.slice("sha256=".length),
      );
      expect(valid).toBe(true);

      // Non-HTTPS, IP literal, and internal push URLs are rejected fail-closed (503) BEFORE creating any board state
      const beforeRunsRes = await swarm.fetch(
        new Request("https://swarm.example/api/runs", { headers: auth }),
        pushEnv,
      );
      const beforeCount = ((await beforeRunsRes.json()) as { runs: unknown[] })
        .runs.length;

      for (const badPushUrl of [
        "http://runner.example.com/hook",
        "https://127.0.0.1/hook",
        "https://169.254.169.254/latest/meta-data",
        "https://runner.internal/hook",
        "https://runner.example.com/hook?x=1",
        "https://runner.example.com/hook#frag",
      ]) {
        const badPushRes = await swarm.fetch(
          new Request("https://swarm.example/api/runs", {
            method: "POST",
            headers: auth,
            body: JSON.stringify({
              repo: "acme/web",
              goal: "Insecure push should fail before writing",
              scenario: "pipeline",
            }),
          }),
          { ...pushEnv, RUNNER_PUSH_URL: badPushUrl },
        );
        expect(badPushRes.status).toBe(503);
      }

      const afterRunsRes = await swarm.fetch(
        new Request("https://swarm.example/api/runs", { headers: auth }),
        pushEnv,
      );
      const afterCount = ((await afterRunsRes.json()) as { runs: unknown[] })
        .runs.length;
      expect(afterCount).toBe(beforeCount);

      // Sandbox runner binding adapter
      const sandboxCalls: string[] = [];
      const sandboxBinding: SandboxNamespaceLike = {
        idFromName(name: string) {
          return name;
        },
        get(id: unknown) {
          return {
            async fetch(_input, init) {
              sandboxCalls.push(`${String(id)}:${String(init?.body ?? "")}`);
              return Response.json({ started: true }, { status: 200 });
            },
          };
        },
      };
      const sandboxRes = await swarm.fetch(
        new Request("https://swarm.example/api/runs", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            repo: "acme/cloud",
            goal: "Burst run in sandbox",
            scenario: "pipeline",
          }),
        }),
        {
          BOARD: cluster.binding,
          BOARD_TOKEN: "swarm-secret",
          RUNNER_KIND: "sandbox",
          SANDBOX: sandboxBinding,
        },
      );
      expect(sandboxRes.status).toBe(201);
      expect(sandboxCalls.length).toBe(1);
    } finally {
      cluster.closeAll();
    }
  });

  test("scheduled reconciler enforces time limits and works against remote BOARD_URL", async () => {
    const cluster = createInProcessCluster();
    try {
      let currentTime = 1_750_000_000_000;
      const upstream = createBoardWorker({
        transportFor: cluster.transportFor,
      });
      const upstreamEnv: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "remote-secret",
        BOARD_URL: "https://remote-board.example",
      };

      const swarm = createSwarmWorker({
        now: () => currentTime,
        fetch: async (input, init) => {
          const req =
            input instanceof Request ? input : new Request(input, init);
          return upstream.fetch(req, upstreamEnv);
        },
      });

      const remoteSwarmEnv: SwarmEnv = {
        BOARD_URL: "https://remote-board.example",
        BOARD_TOKEN: "remote-secret",
        RUNNER_KIND: "local",
        RUNNER_MODE: "pull",
      };

      const launchRes = await swarm.fetch(
        new Request("https://swarm.example/api/runs", {
          method: "POST",
          headers: {
            authorization: "Bearer remote-secret",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            repo: "acme/remote",
            goal: "Test cron timeout over remote BOARD_URL",
            scenario: "pipeline",
            timeLimitMinutes: 10,
          }),
        }),
        remoteSwarmEnv,
      );
      expect(launchRes.status).toBe(201);
      const launchBody = (await launchRes.json()) as {
        run: { slug: string };
      };

      // Advance clock 15 minutes past the 10-minute time limit and run cron reconciler
      currentTime += 15 * 60_000;
      const summary = await swarm.scheduled(
        { cron: "*/5 * * * *", scheduledTime: currentTime },
        remoteSwarmEnv,
      );
      expect(summary.timedOutRuns).toContain(launchBody.run.slug);

      // Verify run status updated to timed_out on the real remote Boardwalk server
      const listRes = await swarm.fetch(
        new Request("https://swarm.example/api/runs", {
          headers: { authorization: "Bearer remote-secret" },
        }),
        remoteSwarmEnv,
      );
      const listBody = (await listRes.json()) as {
        runs: Array<{
          slug: string;
          status: string;
          tasks: { canceled: number };
        }>;
      };
      const updated = listBody.runs.find((r) => r.slug === launchBody.run.slug);
      expect(updated?.status).toBe("timed_out");
      expect(updated?.tasks.canceled).toBe(1);

      // Stopping an already-terminal run is an idempotent no-op
      const repeatStop = await swarm.fetch(
        new Request(
          `https://swarm.example/api/runs/${launchBody.run.slug}/stop`,
          {
            method: "POST",
            headers: { authorization: "Bearer remote-secret" },
          },
        ),
        remoteSwarmEnv,
      );
      expect(repeatStop.status).toBe(200);
      const repeatBody = (await repeatStop.json()) as {
        alreadyTerminal: boolean;
        canceledTasks: number;
      };
      expect(repeatBody.alreadyTerminal).toBe(true);
      expect(repeatBody.canceledTasks).toBe(0);

      // Remote /api/live emits id: <cursor> frames and honors Last-Event-ID
      const remoteSse = await swarm.fetch(
        new Request("https://swarm.example/api/live?once=1", {
          headers: { authorization: "Bearer remote-secret" },
        }),
        remoteSwarmEnv,
      );
      expect(remoteSse.status).toBe(200);
      const remoteSseText = await remoteSse.text();
      expect(remoteSseText).toContain("event: snapshot");
      expect(remoteSseText).toContain("id: ");
      expect(remoteSseText).toContain("event: board");
    } finally {
      cluster.closeAll();
    }
  });

  test("scheduled reconciler keeps reconciling other runs when one run's cancel fails, and retries it next pass", async () => {
    const cluster = createInProcessCluster();
    const errors: unknown[][] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      let currentTime = 1_750_000_000_000;
      const upstream = createBoardWorker({
        transportFor: cluster.transportFor,
      });
      const upstreamEnv: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "remote-secret",
        BOARD_URL: "https://remote-board.example",
      };
      let failCancels = 1;
      const swarm = createSwarmWorker({
        now: () => currentTime,
        fetch: async (input, init) => {
          const req =
            input instanceof Request ? input : new Request(input, init);
          if (failCancels > 0 && /\/tasks\/[^/]+\/cancel$/.test(req.url)) {
            failCancels -= 1;
            return Response.json(
              { error: { code: "internal", message: "cancel blew up" } },
              { status: 500 },
            );
          }
          return upstream.fetch(req, upstreamEnv);
        },
      });
      const env: SwarmEnv = {
        BOARD_URL: "https://remote-board.example",
        BOARD_TOKEN: "remote-secret",
        RUNNER_KIND: "local",
        RUNNER_MODE: "pull",
      };
      const slugs: string[] = [];
      for (const repo of ["acme/one", "acme/two"]) {
        const res = await swarm.fetch(
          new Request("https://swarm.example/api/runs", {
            method: "POST",
            headers: {
              authorization: "Bearer remote-secret",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              repo,
              goal: "time out",
              scenario: "pipeline",
              timeLimitMinutes: 10,
            }),
          }),
          env,
        );
        expect(res.status).toBe(201);
        slugs.push(((await res.json()) as { run: { slug: string } }).run.slug);
      }

      currentTime += 15 * 60_000;
      const first = await swarm.scheduled(
        { cron: "*/5 * * * *", scheduledTime: currentTime },
        env,
      );
      expect(first.checkedRuns).toBe(2);
      expect(first.timedOutRuns).toHaveLength(1);

      const second = await swarm.scheduled(
        { cron: "*/5 * * * *", scheduledTime: currentTime },
        env,
      );
      expect(second.timedOutRuns).toHaveLength(1);
      expect([...first.timedOutRuns, ...second.timedOutRuns].sort()).toEqual(
        [...slugs].sort(),
      );
    } finally {
      console.error = realError;
      cluster.closeAll();
    }
  });

  test("enforces verified-principal CSRF on /board/* and /api/* even with spoofed Bearer header, and rejects oversized bodies", async () => {
    const cluster = createInProcessCluster();
    try {
      // Mint a real RS256 Cloudflare Access JWT with Web Crypto for cookie-auth CSRF testing
      const keyPair = (await crypto.subtle.generateKey(
        {
          name: "RSASSA-PKCS1-v1_5",
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        },
        true,
        ["sign", "verify"],
      )) as CryptoKeyPair;
      const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
      const b64url = (data: Uint8Array | string) => {
        const bytes =
          typeof data === "string" ? new TextEncoder().encode(data) : data;
        let bin = "";
        for (const b of bytes) bin += String.fromCharCode(b);
        return btoa(bin)
          .replace(/\+/g, "-")
          .replace(/\//g, "_")
          .replace(/=+$/, "");
      };
      const nowSec = Math.floor(Date.now() / 1000);
      const header = b64url(
        JSON.stringify({ alg: "RS256", kid: "swarm-k1", typ: "JWT" }),
      );
      const payload = b64url(
        JSON.stringify({
          iss: "https://team.cloudflareaccess.com",
          aud: ["swarm-aud"],
          sub: "user-123",
          email: "ada@example.com",
          exp: nowSec + 3600,
        }),
      );
      const sig = new Uint8Array(
        await crypto.subtle.sign(
          "RSASSA-PKCS1-v1_5",
          keyPair.privateKey,
          new TextEncoder().encode(`${header}.${payload}`),
        ),
      );
      const jwt = `${header}.${payload}.${b64url(sig)}`;

      const swarm = createSwarmWorker({
        transportFor: cluster.transportFor,
        jwksFetch: (async () =>
          Response.json({
            keys: [{ ...publicJwk, kid: "swarm-k1", use: "sig", alg: "RS256" }],
          })) as unknown as typeof globalThis.fetch,
      });
      const env: SwarmEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "real-bearer-token",
        CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
        CF_ACCESS_AUD: "swarm-aud",
      };

      // Cross-origin cookie POST to /board/messages with spoofed Bearer header MUST be rejected (403)
      const spoofedBoardPost = await swarm.fetch(
        new Request("https://swarm.example/board/messages", {
          method: "POST",
          headers: {
            cookie: `CF_Authorization=${jwt}`,
            authorization: "Bearer bogus-not-the-real-token",
            origin: "https://evil.example",
            "sec-fetch-site": "cross-site",
            "content-type": "application/json",
          },
          body: JSON.stringify({ channel: "general", text: "csrf attempt" }),
        }),
        env,
      );
      expect(spoofedBoardPost.status).toBe(403);

      // Same-origin cookie POST to /board/messages succeeds
      const okBoardPost = await swarm.fetch(
        new Request("https://swarm.example/board/messages", {
          method: "POST",
          headers: {
            cookie: `CF_Authorization=${jwt}`,
            origin: "https://swarm.example",
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: JSON.stringify({ channel: "general", text: "same-origin ok" }),
        }),
        env,
      );
      expect(okBoardPost.status).toBe(201);

      // Oversized body on POST /api/runs returns 413
      const huge = "x".repeat(70_000);
      const oversized = await swarm.fetch(
        new Request("https://swarm.example/api/runs", {
          method: "POST",
          headers: {
            authorization: "Bearer real-bearer-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({ repo: "acme/web", goal: huge }),
        }),
        env,
      );
      expect(oversized.status).toBe(413);
    } finally {
      cluster.closeAll();
    }
  });

  test("requires manage on * for every control route: restricted cookie principals and x-board-can bearers get 403, the operator bearer still works", async () => {
    const cluster = createInProcessCluster();
    try {
      const access = await createAccessFixture("swarm-aud");
      const managerJwt = await access.signJwt({
        sub: "user-ada",
        email: "ada@example.com",
      });
      const viewerJwt = await access.signJwt({
        sub: "user-viewer",
        email: "viewer@example.com",
      });
      const swarm = createSwarmWorker({
        transportFor: cluster.transportFor,
        jwksFetch: access.jwksFetch,
      });
      const env: SwarmEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "swarm-operator-token",
        CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
        CF_ACCESS_AUD: "swarm-aud",
      };
      const origin = "https://swarm.example";
      const cookiePost = (jwt: string, path: string, body: unknown) =>
        swarm.fetch(
          new Request(`${origin}${path}`, {
            method: "POST",
            headers: {
              cookie: `CF_Authorization=${jwt}`,
              origin,
              "sec-fetch-site": "same-origin",
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          }),
          env,
        );
      const operatorRuns = async () => {
        const res = await swarm.fetch(
          new Request(`${origin}/api/runs`, {
            headers: { authorization: "Bearer swarm-operator-token" },
          }),
          env,
        );
        expect(res.status).toBe(200);
        return (
          (await res.json()) as { runs: { slug: string; status: string }[] }
        ).runs;
      };

      // A cookie principal holding manage on * launches a run.
      const launched = await cookiePost(managerJwt, "/api/runs", {
        repo: "acme/web",
        goal: "manager launch",
      });
      expect(launched.status).toBe(201);
      const launchedSlug = (
        (await launched.json()) as { run: { slug: string } }
      ).run.slug;
      expect((await operatorRuns()).map((run) => run.slug)).toEqual([
        launchedSlug,
      ]);

      // Narrow the board's grant to read+post: no manage on * any more.
      const storage = cluster.getBoard("swarm").storage;
      const originalCan = String(
        storage.sql.exec("SELECT can FROM grants WHERE id = 1").toArray()[0]
          ?.can,
      );
      storage.sql.exec(
        "UPDATE grants SET can = ? WHERE id = 1",
        JSON.stringify({ "*": ["read", "post"] }),
      );
      const messageCount = () =>
        Number(
          storage.sql.exec("SELECT COUNT(*) AS n FROM messages").toArray()[0]
            ?.n,
        );
      const messagesBefore = messageCount();

      // Restricted cookie principal: every control route is refused, reads included.
      for (const path of ["/", "/live", "/join.md", "/api/runs", "/api/live"]) {
        const res = await swarm.fetch(
          new Request(`${origin}${path}`, {
            headers: { cookie: `CF_Authorization=${viewerJwt}` },
          }),
          env,
        );
        expect(res.status).toBe(403);
        expect(
          ((await res.json()) as { error: { code: string } }).error.code,
        ).toBe("forbidden");
      }
      const restrictedLaunch = await cookiePost(viewerJwt, "/api/runs", {
        repo: "acme/web",
        goal: "escalate",
      });
      expect(restrictedLaunch.status).toBe(403);
      const restrictedStop = await cookiePost(
        viewerJwt,
        `/api/runs/${launchedSlug}/stop`,
        { reason: "escalate" },
      );
      expect(restrictedStop.status).toBe(403);

      // The board passthrough still serves the restricted principal under its own grants.
      const restrictedMe = await swarm.fetch(
        new Request(`${origin}/board/me`, {
          headers: { cookie: `CF_Authorization=${viewerJwt}` },
        }),
        env,
      );
      expect(restrictedMe.status).toBe(200);

      // A bearer narrowed with x-board-can / x-board-scope is refused on reads and writes.
      for (const [method, path, header] of [
        ["GET", "/api/runs", "x-board-can"],
        ["HEAD", "/", "x-board-scope"],
        ["POST", "/api/runs", "x-board-can"],
        ["POST", `/api/runs/${launchedSlug}/stop`, "x-board-can"],
      ] as const) {
        const res = await swarm.fetch(
          new Request(`${origin}${path}`, {
            method,
            headers: {
              authorization: "Bearer swarm-operator-token",
              "content-type": "application/json",
              [header]: "swarm/=read",
            },
            ...(method === "POST"
              ? { body: JSON.stringify({ repo: "acme/web", goal: "narrowed" }) }
              : {}),
          }),
          env,
        );
        expect(res.status).toBe(403);
      }

      // Nothing was created or stopped by any refused request.
      expect(messageCount()).toBe(messagesBefore);

      // Grants bind the operator bearer too; restore manage on * before
      // checking that it still reaches control routes.
      storage.sql.exec("UPDATE grants SET can = ? WHERE id = 1", originalCan);
      expect(await operatorRuns()).toEqual([
        expect.objectContaining({ slug: launchedSlug, status: "running" }),
      ]);

      // The operator bearer still launches; the time limit is bounded.
      const tooLong = await swarm.fetch(
        new Request(`${origin}/api/runs`, {
          method: "POST",
          headers: {
            authorization: "Bearer swarm-operator-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            repo: "acme/web",
            goal: "too long",
            timeLimitMinutes: 1_441,
          }),
        }),
        env,
      );
      expect(tooLong.status).toBe(400);
      expect(
        ((await tooLong.json()) as { error: { code: string } }).error.code,
      ).toBe("invalid_time_limit");
      expect(messageCount()).toBe(messagesBefore);

      const operatorLaunch = await swarm.fetch(
        new Request(`${origin}/api/runs`, {
          method: "POST",
          headers: {
            authorization: "Bearer swarm-operator-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            repo: "acme/web",
            goal: "operator launch",
            timeLimitMinutes: 1_440,
          }),
        }),
        env,
      );
      expect(operatorLaunch.status).toBe(201);
      expect(
        ((await operatorLaunch.json()) as { run: { timeLimitMinutes: number } })
          .run.timeLimitMinutes,
      ).toBe(1_440);
      expect((await operatorRuns()).length).toBe(2);

      // Against a remote board the Worker cannot see the caller's grants, so
      // only the operator bearer reaches control routes.
      let upstreamCalls = 0;
      const remoteSwarm = createSwarmWorker({
        jwksFetch: access.jwksFetch,
        fetch: async () => {
          upstreamCalls += 1;
          return Response.json({ threads: [], next: null });
        },
      });
      const remoteEnv: SwarmEnv = {
        BOARD_URL: "https://remote-board.example",
        BOARD_TOKEN: "swarm-operator-token",
        CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
        CF_ACCESS_AUD: "swarm-aud",
      };
      const remoteCookie = await remoteSwarm.fetch(
        new Request("https://remote-board.example/api/runs", {
          method: "POST",
          headers: {
            cookie: `CF_Authorization=${managerJwt}`,
            origin: "https://remote-board.example",
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: JSON.stringify({ repo: "acme/web", goal: "remote escalate" }),
        }),
        remoteEnv,
      );
      expect(remoteCookie.status).toBe(403);
      expect(upstreamCalls).toBe(0);
    } finally {
      cluster.closeAll();
    }
  });

  test("an Access service token launches work without an Origin, while a person's session still needs one", async () => {
    const cluster = createInProcessCluster();
    try {
      const access = await createAccessFixture("swarm-aud");
      const worker = createSwarmWorker({
        transportFor: cluster.transportFor,
        jwksFetch: access.jwksFetch,
      });
      const env: SwarmEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "swarm-operator-token",
        CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
        CF_ACCESS_AUD: "swarm-aud",
      };
      const post = async (jwt: string) =>
        (
          await worker.fetch(
            new Request("https://swarm.example/api/runs", {
              method: "POST",
              headers: {
                "cf-access-jwt-assertion": jwt,
                "content-type": "application/json",
              },
              body: JSON.stringify({ repo: "acme/web", goal: "ship" }),
            }),
            env,
          )
        ).status;
      expect(
        await post(await access.signJwt({ common_name: "ci.access" })),
      ).toBe(201);
      expect(
        await post(
          await access.signJwt({ sub: "user-ada", email: "ada@example.com" }),
        ),
      ).toBe(403);
    } finally {
      cluster.closeAll();
    }
  });

  test("answers what the board refuses instead of throwing, and records no run for text it cannot hold", async () => {
    const cluster = createInProcessCluster();
    try {
      const swarm = createSwarmWorker({ transportFor: cluster.transportFor });
      const env: SwarmEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "swarm-secret",
      };
      const headers = {
        authorization: "Bearer swarm-secret",
        "content-type": "application/json",
      };
      const launch = (body: Record<string, unknown>) =>
        swarm.fetch(
          new Request("https://swarm.example/api/runs", {
            method: "POST",
            headers,
            body: JSON.stringify({ repo: "acme/web", goal: "ship", ...body }),
          }),
          env,
        );
      for (const refused of [
        { goal: "nul \0 inside" },
        { goal: "lone \ud83d surrogate" },
        // An area becomes a label value, which holds no control character.
        { scenario: "review", areas: ["src/a", "src/b\nsrc/c"] },
        // Escaped into the run's thread, this outgrows a message.
        { goal: "\u0001".repeat(4_000) },
      ]) {
        const res = await launch(refused);
        expect(res.status).toBe(400);
      }
      const list = await swarm.fetch(
        new Request("https://swarm.example/api/runs", { headers }),
        env,
      );
      expect(((await list.json()) as { runs: unknown[] }).runs).toEqual([]);
    } finally {
      cluster.closeAll();
    }
  });
});
