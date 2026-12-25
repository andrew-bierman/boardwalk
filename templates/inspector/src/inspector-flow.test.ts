import { describe, expect, test } from "bun:test";
import {
  applyDirectoryMigrations,
  createBoardWorker,
  handleAdminRequest,
  INSPECT_CSP,
  INSPECT_TOKEN,
  type BoardWorkerEnv,
  type CfBinding,
  type CfTransport,
} from "boardwalk-cf";
import { createBackend } from "../../../packages/boardwalk-cf/src/backend.ts";
import {
  handleBackendRequest,
  serializeCaller,
  type BackendAnswer,
  type BackendRequest,
} from "../../../packages/boardwalk-cf/src/do/core.ts";
import { MemoryBlobStore } from "../../../packages/boardwalk-cf/src/storage/blob.ts";
import { ShimD1Database } from "../../../packages/boardwalk-cf/src/storage/d1-shim.ts";
import { ShimStorage } from "../../../packages/boardwalk-cf/src/storage/shim.ts";
import { createInspectorWorker, type InspectorEnv } from "./worker.ts";

const INSPECTOR = "https://inspect.example";
const SWITCHER = '<details class="bw-switcher">';

function createInProcessCluster() {
  const boards = new Map<
    string,
    {
      storage: ShimStorage;
      blobs: MemoryBlobStore;
      backend: ReturnType<typeof createBackend>;
    }
  >();
  const getBoard = (name: string) => {
    let instance = boards.get(name);
    if (!instance) {
      const storage = new ShimStorage(":memory:");
      const blobs = new MemoryBlobStore();
      const backend = createBackend({ storage, blobs });
      instance = { storage, blobs, backend };
      boards.set(name, instance);
    }
    return instance;
  };
  const binding: CfBinding = {
    idFromName(name: string) {
      return name;
    },
    get() {
      throw new Error("transportFor/adminFor handle calls in-process");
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
  const blobsFor = (name: string) => getBoard(name).blobs;
  const adminFor = (name: string) => (request: Request) => {
    const instance = getBoard(name);
    return handleAdminRequest(instance.storage, request, {
      board: name,
      blobs: instance.blobs,
    });
  };
  const closeAll = () => {
    for (const instance of boards.values()) {
      instance.storage.close();
    }
  };
  return { binding, getBoard, transportFor, blobsFor, adminFor, closeAll };
}

function createStaticAssets(files: Record<string, string>) {
  return {
    async fetch(request: Request | string): Promise<Response> {
      const url = new URL(typeof request === "string" ? request : request.url);
      const body = files[url.pathname];
      if (body === undefined) {
        return new Response("not found", { status: 404 });
      }
      return new Response(body, {
        status: 200,
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          etag: '"v-inspector-flow"',
        },
      });
    },
  };
}

/** A real Boardwalk Worker the standalone inspector proxies to as its remote board. */
async function createUpstream() {
  const cluster = createInProcessCluster();
  const d1 = new ShimD1Database(":memory:");
  await applyDirectoryMigrations(d1);
  const worker = createBoardWorker({
    transportFor: cluster.transportFor,
    blobsFor: cluster.blobsFor,
    adminFor: cluster.adminFor,
  });
  const env: BoardWorkerEnv = {
    BOARD: cluster.binding,
    BOARDS_DB: d1,
    BOARD_TOKEN: "upstream-board-secret",
    BOARD_URL: "https://board.example",
  };
  const seen: Array<{ method: string; path: string; signal: AbortSignal }> = [];
  return {
    cluster,
    seen,
    fetch: (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      seen.push({
        method: request.method,
        path: `${url.pathname}${url.search}`,
        signal: request.signal,
      });
      return worker.fetch(request, env);
    },
    asOperator: (path: string, init: RequestInit = {}): Promise<Response> =>
      worker.fetch(
        new Request(`https://board.example${path}`, {
          ...init,
          headers: {
            authorization: "Bearer upstream-board-secret",
            "content-type": "application/json",
          },
        }),
        env,
      ),
    close: () => {
      d1.close();
      cluster.closeAll();
    },
  };
}

const remoteEnv: InspectorEnv = {
  BOARD_URL: "https://board.example",
  BOARD_TOKEN: "frontend-access-token",
  UPSTREAM_BOARD_TOKEN: "upstream-board-secret",
  BOARD_SLUGS: "engineering",
  ASSETS: createStaticAssets({
    "/inspect/app.js": "export const app = true;",
    "/inspect/engine.js": "export const engine = true;",
    "/inspect/sheet-presentation.js": "export const sheet = true;",
  }),
};
const page = {
  authorization: "Bearer frontend-access-token",
  "x-inspect-token": INSPECT_TOKEN,
  "sec-fetch-site": "same-origin",
};
const pageWrite = {
  ...page,
  origin: INSPECTOR,
  "x-board-profile": "ada",
  "content-type": "application/json",
};

/** A Cloudflare Access signing key, its JWKS endpoint, and a human session JWT. */
async function createAccessFixture(nowMs: number) {
  const encoder = new TextEncoder();
  const b64u = (bytes: Uint8Array): string => {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary)
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  };
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey(
    "jwk",
    pair.publicKey,
  )) as JsonWebKey;
  const h = b64u(encoder.encode(JSON.stringify({ alg: "RS256", kid: "k1" })));
  const payload = b64u(
    encoder.encode(
      JSON.stringify({
        iss: "https://acme.cloudflareaccess.com",
        aud: ["aud-inspector"],
        sub: "u-reader",
        email: "reader@acme.test",
        exp: Math.floor(nowMs / 1000) + 600,
      }),
    ),
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      pair.privateKey,
      encoder.encode(`${h}.${payload}`),
    ),
  );
  return {
    humanJwt: `${h}.${payload}.${b64u(sig)}`,
    jwksFetch: (async () =>
      Response.json({
        keys: [{ ...jwk, kid: "k1", use: "sig", alg: "RS256" }],
      })) as unknown as typeof globalThis.fetch,
  };
}

describe("@boardwalk/template-inspector page flows", () => {
  test("a remote page session loads the shell and bundles, reads, writes, and sees the write on a held long poll", async () => {
    const upstream = await createUpstream();
    try {
      // The deadline for an unanswered upstream is far shorter than the polls held below.
      const inspector = createInspectorWorker({
        upstreamFetch: upstream.fetch,
        outboundTimeoutMs: 750,
      });
      const call = (path: string, init: RequestInit = {}): Promise<Response> =>
        inspector.fetch(new Request(`${INSPECTOR}${path}`, init), remoteEnv);

      const shell = await call("/inspect", {
        headers: { authorization: "Bearer frontend-access-token" },
      });
      expect(shell.status).toBe(200);
      expect(shell.headers.get("content-security-policy")).toBe(INSPECT_CSP);
      const html = await shell.text();
      expect(html).toContain('<script type="module" src="/inspect/app.js">');
      // Neither token is ever written into the page.
      expect(html).not.toContain("frontend-access-token");
      expect(html).not.toContain("upstream-board-secret");
      for (const asset of ["app.js", "engine.js", "sheet-presentation.js"]) {
        const response = await call(`/inspect/${asset}`, {
          headers: { authorization: "Bearer frontend-access-token" },
        });
        expect(`${asset} ${response.status}`).toBe(`${asset} 200`);
        expect(response.headers.get("content-type")).toBe(
          "text/javascript; charset=utf-8",
        );
        await response.body?.cancel();
      }
      expect(upstream.seen).toHaveLength(0);

      const baseline = await call("/inspect/board/events", { headers: page });
      expect(baseline.status).toBe(200);
      const cursor = ((await baseline.json()) as { cursor: string }).cursor;

      // An idle long poll outlives the plain deadline: the board holds it on purpose.
      const idleStartedAt = Date.now();
      const idle = await call(
        `/inspect/board/events?after=${encodeURIComponent(cursor)}&wait=1`,
        { headers: page },
      );
      expect(idle.status).toBe(200);
      expect(Date.now() - idleStartedAt).toBeGreaterThanOrEqual(900);
      expect(((await idle.json()) as { events: unknown[] }).events).toEqual([]);

      // A write through the proxy wakes a poll that is still being held.
      const held = call(
        `/inspect/board/events?after=${encodeURIComponent(cursor)}&wait=20`,
        { headers: page },
      );
      await new Promise((resolve) => setTimeout(resolve, 900));
      const write = await call("/inspect/board/messages", {
        method: "POST",
        headers: pageWrite,
        body: JSON.stringify({ channel: "general", text: "over the wire" }),
      });
      expect(write.status).toBe(201);
      const woken = await held;
      expect(woken.status).toBe(200);
      const events = (
        (await woken.json()) as {
          events: Array<{ type: string; payload: { text: string } }>;
        }
      ).events;
      expect(events.map((event) => event.type)).toEqual(["message.posted"]);
      expect(events[0]?.payload.text).toBe("over the wire");

      // The board's refusals come back with their own status, not a gateway error.
      const badCursor = await call(
        "/inspect/board/events?after=not-a-cursor&wait=20",
        { headers: page },
      );
      expect(badCursor.status).toBe(400);
      expect(
        ((await badCursor.json()) as { error: { code: string } }).error.code,
      ).toBe("invalid_cursor");
    } finally {
      upstream.close();
    }
  });

  test("an upstream that never answers is cut off at the deadline, and a dropped page request is dropped upstream", async () => {
    const signals: AbortSignal[] = [];
    // A board that accepts the request and never answers it, until the request is aborted.
    const inspector = createInspectorWorker({
      outboundTimeoutMs: 150,
      upstreamFetch: (request) => {
        signals.push(request.signal);
        return new Promise<Response>((_, reject) => {
          request.signal.addEventListener("abort", () =>
            reject(request.signal.reason),
          );
        });
      },
    });
    const call = (path: string, init: RequestInit = {}): Promise<Response> =>
      inspector.fetch(new Request(`${INSPECTOR}${path}`, init), remoteEnv);

    for (const [path, init] of [
      ["/inspect/board/channels", { headers: page }],
      // `wait` extends the deadline for a long poll only: a number, on a GET.
      ["/inspect/board/events?wait=forever", { headers: page }],
      ["/inspect/board/events?wait=-300", { headers: page }],
      [
        "/inspect/board/messages?wait=300",
        { method: "POST", headers: pageWrite, body: "{}" },
      ],
    ] as Array<[string, RequestInit]>) {
      const startedAt = Date.now();
      const response = await call(path, init);
      expect(`${path} ${response.status}`).toBe(`${path} 502`);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(
        ((await response.json()) as { error: { code: string } }).error.code,
      ).toBe("unreachable");
    }
    expect(signals).toHaveLength(4);
    expect(signals.every((signal) => signal.aborted)).toBe(true);

    // A long poll's own hold is added to the deadline, so the board gets to finish it.
    const pollStartedAt = Date.now();
    const poll = await call("/inspect/board/events?wait=1", { headers: page });
    expect(poll.status).toBe(502);
    await poll.body?.cancel();
    expect(Date.now() - pollStartedAt).toBeGreaterThanOrEqual(1_000);
    expect(Date.now() - pollStartedAt).toBeLessThan(5_000);

    // The page reconnecting aborts its held poll, which must not stay open upstream.
    const controller = new AbortController();
    const startedAt = Date.now();
    const dropped = call("/inspect/board/events?wait=300", {
      headers: page,
      signal: controller.signal,
    }).then(
      (response) => response.body?.cancel(),
      () => undefined,
    );
    setTimeout(() => controller.abort(), 50);
    await dropped;
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(signals).toHaveLength(6);
    expect(signals[5]?.aborted).toBe(true);
  });

  test("a live event feed the board has started answering outlives the deadline, and closes upstream with the page", async () => {
    const upstream = await createUpstream();
    const outboundTimeoutMs = 1_000;
    const controller = new AbortController();
    try {
      const inspector = createInspectorWorker({
        outboundTimeoutMs,
        upstreamFetch: upstream.fetch,
      });
      const feed = await inspector.fetch(
        new Request(`${INSPECTOR}/inspect/board/events?after=0`, {
          headers: { ...page, accept: "text/event-stream" },
          signal: controller.signal,
        }),
        remoteEnv,
      );
      expect(feed.status).toBe(200);
      expect(feed.headers.get("content-type")).toContain("text/event-stream");

      // Armed after the proxy's own deadline and for longer, so that one is past.
      await new Promise((resolve) =>
        setTimeout(resolve, outboundTimeoutMs + 100),
      );
      expect(upstream.seen[0]?.signal.aborted).toBe(false);
      const posted = await upstream.asOperator("/messages", {
        method: "POST",
        body: JSON.stringify({ channel: "general", text: "still-following" }),
      });
      expect(posted.status).toBe(201);

      const reader = feed
        .body!.pipeThrough(new TextDecoderStream())
        .getReader();
      let text = "";
      while (!text.includes("still-following")) {
        const { done, value } = await reader.read();
        if (done) break;
        text += value;
      }
      expect(text).toContain("still-following");

      controller.abort();
      expect(upstream.seen[0]?.signal.aborted).toBe(true);
      await reader.cancel().catch(() => {});
    } finally {
      controller.abort();
      upstream.close();
    }
  });

  test("the remote proxy carries the server-side token to the board's protocol routes only", async () => {
    const upstream = await createUpstream();
    try {
      for (const slug of ["engineering", "finance"]) {
        expect(
          (
            await upstream.asOperator("/boards", {
              method: "POST",
              body: JSON.stringify({ slug, title: slug }),
            })
          ).status,
        ).toBe(201);
      }
      // A message in a board the inspector is not configured to show.
      expect(
        (
          await upstream.asOperator("/boards/finance/messages", {
            method: "POST",
            body: JSON.stringify({ channel: "general", text: "payroll" }),
          })
        ).status,
      ).toBe(201);
      // The upstream really does answer these to its operator token.
      expect((await upstream.asOperator("/admin/export")).status).toBe(200);
      expect((await upstream.asOperator("/boards")).status).toBe(200);

      const inspector = createInspectorWorker({
        upstreamFetch: upstream.fetch,
      });
      const call = (path: string, init: RequestInit = {}): Promise<Response> =>
        inspector.fetch(new Request(`${INSPECTOR}${path}`, init), remoteEnv);

      for (const [path, init] of [
        ["/inspect/board/admin/export", { headers: page }],
        ["/inspect/board/admin/health", { headers: page }],
        ["/inspect/board/admin", { headers: page }],
        ["/inspect/board/Admin/export", { headers: page }],
        ["/inspect/board/%61dmin/export", { headers: page }],
        [
          "/inspect/board/admin/import?replaceGrants=1",
          { method: "POST", headers: pageWrite, body: "{}" },
        ],
        [
          "/inspect/board/admin/messages/1/redact",
          { method: "POST", headers: pageWrite, body: "{}" },
        ],
        ["/inspect/board/boards", { headers: page }],
        [
          "/inspect/board/boards",
          {
            method: "POST",
            headers: pageWrite,
            body: JSON.stringify({ slug: "made-by-the-page" }),
          },
        ],
        [
          "/inspect/board/boards/finance/messages?channel=general",
          { headers: page },
        ],
        [
          "/inspect/board/boards/engineering",
          { method: "DELETE", headers: pageWrite },
        ],
        ["/inspect/board/inspect", { headers: page }],
        ["/inspect/board/inspect/board/me", { headers: page }],
        ["/inspect/board/swarm/runs", { headers: page }],
        [
          "/inspect/board/factory/dispatch",
          { method: "POST", headers: pageWrite, body: "{}" },
        ],
        [
          "/inspect/board/uploads/some-ticket",
          { method: "PUT", headers: pageWrite, body: "x" },
        ],
        ["/boards/engineering/inspect/board/admin/export", { headers: page }],
        [
          "/boards/engineering/inspect/board/boards/finance/me",
          { headers: page },
        ],
      ] as Array<[string, RequestInit]>) {
        const label = `${init.method ?? "GET"} ${path}`;
        const response = await call(path, init);
        expect(`${label} ${response.status}`).toBe(`${label} 404`);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        const text = await response.text();
        expect(text).toContain("not_found");
        expect(text).not.toContain("payroll");
      }
      // None of them left the inspector with the upstream token attached.
      expect(upstream.seen).toEqual([]);
      const boards = (await (await upstream.asOperator("/boards")).json()) as {
        boards: Array<{ slug: string }>;
      };
      expect(boards.boards.map((entry) => entry.slug).sort()).toEqual([
        "engineering",
        "finance",
      ]);

      // A slug outside BOARD_SLUGS has no inspector mount at all.
      const unlisted = await call("/boards/finance/inspect/board/me", {
        headers: page,
      });
      expect(unlisted.status).toBe(404);
      expect(upstream.seen).toEqual([]);

      // The protocol itself still flows, for the default board and a configured slug.
      const me = await call("/inspect/board/me", { headers: page });
      expect(me.status).toBe(200);
      await me.body?.cancel();
      const slugMe = await call("/boards/engineering/inspect/board/me", {
        headers: page,
      });
      expect(slugMe.status).toBe(200);
      await slugMe.body?.cancel();
      expect(upstream.seen.map((entry) => entry.path)).toEqual([
        "/me",
        "/boards/engineering/me",
      ]);
    } finally {
      upstream.close();
    }
  });

  test("the board switcher is shown only to a caller who may list boards, and a failing directory never breaks the page", async () => {
    const nowMs = Date.now();
    const access = await createAccessFixture(nowMs);
    const cluster = createInProcessCluster();
    const d1 = new ShimD1Database(":memory:");
    let d1Open = true;
    try {
      await applyDirectoryMigrations(d1);
      // The directory is seeded by a real Boardwalk Worker sharing the same D1 and boards.
      const boardWorker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
      });
      for (const slug of ["alpha", "secret-project"]) {
        const created = await boardWorker.fetch(
          new Request("https://inspect.example/boards", {
            method: "POST",
            headers: {
              authorization: "Bearer local-do-secret",
              "content-type": "application/json",
            },
            body: JSON.stringify({ slug, title: slug }),
          }),
          {
            BOARD: cluster.binding,
            BOARDS_DB: d1,
            BOARD_TOKEN: "local-do-secret",
            BOARD_URL: INSPECTOR,
          },
        );
        expect(created.status).toBe(201);
      }

      const inspector = createInspectorWorker({
        transportFor: cluster.transportFor,
        jwksFetch: access.jwksFetch,
        now: () => nowMs,
      });
      const env: InspectorEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "local-do-secret",
        CF_ACCESS_TEAM_DOMAIN: "acme.cloudflareaccess.com",
        CF_ACCESS_AUD: "aud-inspector",
        ASSETS: createStaticAssets({
          "/inspect/app.js": "export const app = true;",
        }),
      };
      const operator = { authorization: "Bearer local-do-secret" };
      const person = { cookie: `CF_Authorization=${access.humanJwt}` };
      const shell = async (
        path: string,
        headers: Record<string, string>,
      ): Promise<string> => {
        const response = await inspector.fetch(
          new Request(`${INSPECTOR}${path}`, { headers }),
          env,
        );
        expect(`${path} ${response.status}`).toBe(`${path} 200`);
        expect(response.headers.get("content-security-policy")).toBe(
          INSPECT_CSP,
        );
        return response.text();
      };
      const paths = ["/inspect", "/boards/alpha/inspect"];

      // Under the default grants the person manages the default board, so may list boards.
      for (const path of paths) {
        const html = await shell(path, person);
        expect(html).toContain(SWITCHER);
        expect(html).toContain("/boards/secret-project/inspect");
      }

      // Read-only on the default board: the page still loads, without the directory in it.
      cluster
        .getBoard("general")
        .storage.sql.exec(
          "UPDATE grants SET can = ? WHERE id = 1",
          JSON.stringify({ "*": ["read"] }),
        );
      for (const path of paths) {
        const html = await shell(path, person);
        expect(html).not.toContain(SWITCHER);
        expect(html).not.toContain("secret-project");
      }

      // A narrowed bearer does not see it either; the plain operator bearer does.
      for (const path of paths) {
        const narrowed = await shell(path, {
          ...operator,
          "x-board-can": "*=read",
        });
        expect(narrowed).not.toContain(SWITCHER);
        expect(narrowed).not.toContain("secret-project");
        const full = await shell(path, operator);
        expect(full).toContain(SWITCHER);
        expect(full).toContain("/boards/secret-project/inspect");
      }

      // With the directory unreadable, the default page loads without a switcher,
      // and a slug that can no longer be resolved is a 503, not a thrown error.
      d1.close();
      d1Open = false;
      const degraded = await shell("/inspect", operator);
      expect(degraded).not.toContain(SWITCHER);
      for (const path of [
        "/boards/alpha/inspect",
        "/boards/alpha/inspect/board/me",
        "/boards/alpha/admin/health",
      ]) {
        const response = await inspector.fetch(
          new Request(`${INSPECTOR}${path}`, {
            headers: { ...operator, "x-inspect-token": INSPECT_TOKEN },
          }),
          env,
        );
        expect(`${path} ${response.status}`).toBe(`${path} 503`);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(
          ((await response.json()) as { error: { code: string } }).error.code,
        ).toBe("directory_unavailable");
      }
    } finally {
      if (d1Open) d1.close();
      cluster.closeAll();
    }
  });
});
