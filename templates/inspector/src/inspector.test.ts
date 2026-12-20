import { describe, expect, test } from "bun:test";
import {
  applyDirectoryMigrations,
  createBoardWorker,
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
  const blobsFor = (name: string) => getBoard(name).blobs;
  const closeAll = () => {
    for (const instance of boards.values()) {
      instance.storage.close();
    }
  };
  return { binding, getBoard, transportFor, blobsFor, closeAll };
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
          etag: '"v-inspector-test"',
        },
      });
    },
  };
}

describe("@boardwalk/template-inspector", () => {
  test("fails closed when unauthenticated or unconfigured across all routes", async () => {
    const inspector = createInspectorWorker();
    const env: InspectorEnv = {
      BOARD_URL: "https://board.example",
      BOARD_TOKEN: "inspector-secret",
      BOARD_SLUGS: "general,ops",
      ASSETS: createStaticAssets({
        "/inspect/app.js": "export const app = true;",
      }),
    };

    for (const path of [
      "/",
      "/inspect",
      "/inspect/app.js",
      "/inspect/board/channels",
      "/boards/ops/inspect",
      "/admin/health",
    ]) {
      const res = await inspector.fetch(
        new Request(`https://inspect.example${path}`),
        env,
      );
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
    }

    // No credentials configured at all -> still fails closed (401)
    const emptyRes = await inspector.fetch(
      new Request("https://inspect.example/inspect", {
        headers: { authorization: "Bearer anything" },
      }),
      {},
    );
    expect(emptyRes.status).toBe(401);
  });

  test("serves Boardwalk HTML shell with strict CSP, static assets, and BOARD_SLUGS switcher", async () => {
    const inspector = createInspectorWorker();
    const env: InspectorEnv = {
      BOARD_URL: "https://board.example",
      BOARD_TOKEN: "inspector-secret",
      BOARD_NAME: "beach",
      BOARD_SLUGS: "beach,surf",
      ASSETS: createStaticAssets({
        "/inspect/app.js": "export const ui = 'boardwalk-app';",
        "/inspect/engine.js": "export const engine = true;",
        "/inspect/sheet-presentation.js": "export const sheet = true;",
      }),
    };
    const auth = { authorization: "Bearer inspector-secret" };

    // Root redirects to /inspect
    const rootRes = await inspector.fetch(
      new Request("https://inspect.example/", { headers: auth }),
      env,
    );
    expect(rootRes.status).toBe(302);
    expect(rootRes.headers.get("location")).toBe("/inspect");

    // HTML shell + CSP + switcher links
    const shellRes = await inspector.fetch(
      new Request("https://inspect.example/inspect", { headers: auth }),
      env,
    );
    expect(shellRes.status).toBe(200);
    expect(shellRes.headers.get("content-security-policy")).toBe(INSPECT_CSP);
    expect(shellRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(shellRes.headers.get("cache-control")).toBe("no-store");
    const html = await shellRes.text();
    expect(html).toContain("Boardwalk");
    expect(html).toContain('meta name="inspect-base" content="/inspect"');
    expect(html).toContain(
      `meta name="inspect-token" content="${INSPECT_TOKEN}"`,
    );
    expect(html).toContain('data-board="beach"');
    expect(html).toContain("/boards/surf/inspect");

    // Static assets served from env.ASSETS
    for (const asset of [
      "/inspect/app.js",
      "/inspect/engine.js",
      "/inspect/sheet-presentation.js",
    ]) {
      const assetRes = await inspector.fetch(
        new Request(`https://inspect.example${asset}`, { headers: auth }),
        env,
      );
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("content-type")).toContain("text/javascript");
    }

    // Unstaged asset returns 503
    const unstagedRes = await inspector.fetch(
      new Request("https://inspect.example/inspect/app.js", { headers: auth }),
      { ...env, ASSETS: createStaticAssets({}) },
    );
    expect(unstagedRes.status).toBe(503);
  });

  test("enforces same-origin CSRF and proxies reads/writes to a real in-process Boardwalk server without leaking tokens or cookies", async () => {
    const cluster = createInProcessCluster();
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      const upstreamBoard = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
      });
      const upstreamEnv: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "upstream-board-secret",
        BOARD_URL: "https://board.example",
      };

      const seenUpstreamHeaders: Headers[] = [];
      const inspector = createInspectorWorker({
        upstreamFetch: async (req) => {
          seenUpstreamHeaders.push(new Headers(req.headers));
          return upstreamBoard.fetch(req, upstreamEnv);
        },
      });

      const inspectorEnv: InspectorEnv = {
        BOARD_URL: "https://board.example",
        BOARD_TOKEN: "frontend-access-token",
        UPSTREAM_BOARD_TOKEN: "upstream-board-secret",
        BOARD_SLUGS: "general,engineering",
        ASSETS: createStaticAssets({
          "/inspect/app.js": "console.log('ok');",
        }),
      };

      // Create an isolated remote board in the upstream D1 directory
      const createBoardRes = await upstreamBoard.fetch(
        new Request("https://board.example/boards", {
          method: "POST",
          headers: {
            authorization: "Bearer upstream-board-secret",
            "content-type": "application/json",
          },
          body: JSON.stringify({ slug: "engineering", title: "Engineering" }),
        }),
        upstreamEnv,
      );
      expect(createBoardRes.status).toBe(201);

      // Missing x-inspect-token is rejected with 403
      const missingToken = await inspector.fetch(
        new Request("https://inspect.example/inspect/board/channels", {
          headers: { authorization: "Bearer frontend-access-token" },
        }),
        inspectorEnv,
      );
      expect(missingToken.status).toBe(403);

      // Cross-origin POST is rejected with 403
      const crossOrigin = await inspector.fetch(
        new Request("https://inspect.example/inspect/board/messages", {
          method: "POST",
          headers: {
            authorization: "Bearer frontend-access-token",
            "x-inspect-token": INSPECT_TOKEN,
            "x-board-profile": "ada",
            origin: "https://evil.example",
            "sec-fetch-site": "cross-site",
            "content-type": "application/json",
          },
          body: JSON.stringify({ channel: "general", text: "blocked" }),
        }),
        inspectorEnv,
      );
      expect(crossOrigin.status).toBe(403);

      // Same-origin POST succeeds against real Boardwalk server with server-side secret injected
      const postRes = await inspector.fetch(
        new Request(
          "https://inspect.example/boards/engineering/inspect/board/messages",
          {
            method: "POST",
            headers: {
              authorization: "Bearer frontend-access-token",
              cookie: "CF_Authorization=browser-session-cookie",
              "x-inspect-token": INSPECT_TOKEN,
              "x-board-profile": "ada",
              origin: "https://inspect.example",
              "sec-fetch-site": "same-origin",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              channel: "triage",
              text: "hello from standalone inspector",
            }),
          },
        ),
        inspectorEnv,
      );
      expect(postRes.status).toBe(201);

      // Verify upstream received server-side UPSTREAM_BOARD_TOKEN and NO browser cookie
      expect(seenUpstreamHeaders.length).toBe(1);
      expect(seenUpstreamHeaders[0]?.get("authorization")).toBe(
        "Bearer upstream-board-secret",
      );
      expect(seenUpstreamHeaders[0]?.get("cookie")).toBeNull();
      expect(seenUpstreamHeaders[0]?.get("x-board-profile")).toBe("ada");

      // Read back from the proxied board to prove real SQLite persistence
      const channelsRes = await inspector.fetch(
        new Request(
          "https://inspect.example/boards/engineering/inspect/board/channels",
          {
            headers: {
              authorization: "Bearer frontend-access-token",
              "x-inspect-token": INSPECT_TOKEN,
              "sec-fetch-site": "same-origin",
            },
          },
        ),
        inspectorEnv,
      );
      expect(channelsRes.status).toBe(200);
      const channelsBody = (await channelsRes.json()) as {
        channels: Array<{ path: string }>;
      };
      expect(channelsBody.channels.map((c) => c.path)).toContain("triage");
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });

  test("supports local bound BOARD Durable Object + BOARDS_DB multi-board switcher", async () => {
    const cluster = createInProcessCluster();
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      const inspector = createInspectorWorker({
        transportFor: cluster.transportFor,
      });
      const env: InspectorEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "local-do-secret",
        BOARD_NAME: "general",
        ASSETS: createStaticAssets({
          "/inspect/app.js": "export const local = true;",
        }),
      };

      const postRes = await inspector.fetch(
        new Request("https://inspect.example/inspect/board/messages", {
          method: "POST",
          headers: {
            authorization: "Bearer local-do-secret",
            "x-inspect-token": INSPECT_TOKEN,
            "x-board-profile": "operator",
            origin: "https://inspect.example",
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            channel: "beachfront",
            text: "local DO inspector write",
          }),
        }),
        env,
      );
      expect(postRes.status).toBe(201);

      const healthRes = await inspector.fetch(
        new Request("https://inspect.example/admin/health", {
          headers: { authorization: "Bearer local-do-secret" },
        }),
        env,
      );
      expect(healthRes.status).toBe(200);
      const healthBody = (await healthRes.json()) as {
        ok: boolean;
        mode: string;
        board: string;
      };
      expect(healthBody).toEqual({
        ok: true,
        mode: "durable-object",
        board: "general",
      });
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });
});
