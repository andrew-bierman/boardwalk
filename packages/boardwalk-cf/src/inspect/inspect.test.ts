import { describe, expect, test } from "bun:test";
import { createBackend } from "../backend.ts";
import type { CfBinding, CfTransport } from "../cf.ts";
import { applyDirectoryMigrations } from "../directory/directory.ts";
import {
  handleBackendRequest,
  serializeCaller,
  type BackendAnswer,
  type BackendRequest,
} from "../do/core.ts";
import { createBoardWorker, type BoardWorkerEnv } from "../multi-board.ts";
import { MemoryBlobStore } from "../storage/blob.ts";
import { ShimD1Database } from "../storage/d1-shim.ts";
import { ShimStorage } from "../storage/shim.ts";
import {
  createInspectHandler,
  INSPECT_BODY_MAX,
  INSPECT_CSP,
  INSPECT_TOKEN,
  parseProfileHeader,
  renderInspectHtml,
} from "./inspect.ts";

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
          etag: '"v-test-etag"',
        },
      });
    },
  };
}

describe("built-in /inspect UI and hardened in-process proxy", () => {
  test("fails closed when unauthenticated on HTML shell, static assets, proxy, and standalone handler", async () => {
    const cluster = createInProcessCluster();
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        ASSETS: createStaticAssets({
          "/inspect/app.js": "console.log('inspector');",
        }),
        BOARD_TOKEN: "inspect-secret",
        BOARD_URL: "https://boards.example",
      };

      for (const path of [
        "/inspect",
        "/inspect/app.js",
        "/inspect/board/channels",
        "/boards/alpha/inspect",
        "/boards/alpha/inspect/app.js",
        "/boards/alpha/inspect/board/channels",
      ]) {
        const res = await worker.fetch(
          new Request(`https://boards.example${path}`),
          env,
        );
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toBe("Bearer");
      }

      // Standalone createInspectHandler without authenticate or principal also fails closed
      const standalone = createInspectHandler({
        basePath: "/inspect",
        board: "general",
        boardUrl: "https://boards.example",
        teamFetch: async () => new Response("{}"),
      });
      const denied = await standalone(
        new Request("https://boards.example/inspect"),
      );
      expect(denied.status).toBe(401);
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });

  test("serves Boardwalk-branded HTML shell with exact @vercel/board meta contract, strict CSP, switcher, and static assets", async () => {
    const cluster = createInProcessCluster();
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
      });
      const assets = createStaticAssets({
        "/inspect/app.js": "export const ui = 'app';",
        "/inspect/engine.js": "export const engine = true;",
        "/inspect/sheet-presentation.js": "export const sheet = true;",
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        ASSETS: assets,
        BOARD_TOKEN: "inspect-secret",
        BOARD_URL: "https://boards.example",
      };
      const auth = {
        authorization: "Bearer inspect-secret",
        "content-type": "application/json",
      };

      // Create two multi-board tenants
      expect(
        (
          await worker.fetch(
            new Request("https://boards.example/boards", {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ slug: "alpha", title: "Alpha Crew" }),
            }),
            env,
          )
        ).status,
      ).toBe(201);
      expect(
        (
          await worker.fetch(
            new Request("https://boards.example/boards", {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ slug: "beta", title: "Beta Crew" }),
            }),
            env,
          )
        ).status,
      ).toBe(201);

      // Single-board HTML shell (including SPA subpath)
      const rootShell = await worker.fetch(
        new Request("https://boards.example/inspect/c/general", {
          headers: { authorization: "Bearer inspect-secret" },
        }),
        env,
      );
      expect(rootShell.status).toBe(200);
      expect(rootShell.headers.get("content-type")).toBe(
        "text/html; charset=utf-8",
      );
      expect(rootShell.headers.get("content-security-policy")).toBe(
        INSPECT_CSP,
      );
      expect(rootShell.headers.get("cache-control")).toBe("no-store");
      expect(rootShell.headers.get("x-content-type-options")).toBe("nosniff");
      const rootHtml = await rootShell.text();
      expect(rootHtml).toContain("<title>🏖️ Boardwalk — Inspector</title>");
      expect(rootHtml).toContain("🏖️ Boardwalk 🌊");
      expect(rootHtml).toContain(
        `<meta name="inspect-token" content="${INSPECT_TOKEN}">`,
      );
      expect(rootHtml).toContain(
        '<meta name="inspect-profile" content="null">',
      );
      expect(rootHtml).toContain(
        '<meta name="inspect-base" content="/inspect">',
      );
      expect(rootHtml).toContain('<meta name="inspect-named" content="1">');
      expect(rootHtml).toContain('href="/admin/health"');
      expect(rootHtml).toContain('href="/boards/alpha/inspect"');
      expect(rootHtml).toContain('href="/boards/beta/inspect"');
      expect(rootHtml).toContain(
        '<script type="module" src="/inspect/app.js">',
      );

      // Multi-board HTML shell
      const alphaShell = await worker.fetch(
        new Request("https://boards.example/boards/alpha/inspect", {
          headers: { authorization: "Bearer inspect-secret" },
        }),
        env,
      );
      expect(alphaShell.status).toBe(200);
      const alphaHtml = await alphaShell.text();
      expect(alphaHtml).toContain(
        '<meta name="inspect-base" content="/boards/alpha/inspect">',
      );
      expect(alphaHtml).toContain('href="/boards/alpha/admin/health"');
      expect(alphaHtml).toContain(
        '<script type="module" src="/boards/alpha/inspect/app.js">',
      );

      // Serves app.js, engine.js, sheet-presentation.js from ASSETS under both single and multi-board mounts
      for (const assetUrl of [
        "https://boards.example/inspect/app.js",
        "https://boards.example/inspect/engine.js",
        "https://boards.example/inspect/sheet-presentation.js",
        "https://boards.example/boards/alpha/inspect/app.js",
        "https://boards.example/boards/alpha/inspect/engine.js",
      ]) {
        const res = await worker.fetch(
          new Request(assetUrl, {
            headers: { authorization: "Bearer inspect-secret" },
          }),
          env,
        );
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toBe(
          "text/javascript; charset=utf-8",
        );
        expect(await res.text()).toContain("export const");
      }

      // Missing ASSETS binding returns clear 503 hint
      const noAssetsEnv: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "inspect-secret",
        BOARD_URL: "https://boards.example",
      };
      const noAssetsRes = await worker.fetch(
        new Request("https://boards.example/inspect/app.js", {
          headers: { authorization: "Bearer inspect-secret" },
        }),
        noAssetsEnv,
      );
      expect(noAssetsRes.status).toBe(503);
      expect(await noAssetsRes.text()).toContain("ASSETS");

      // Unstaged asset returns clear 503 hint
      const missingAssetEnv: BoardWorkerEnv = {
        ...noAssetsEnv,
        ASSETS: createStaticAssets({}),
      };
      const missingAssetRes = await worker.fetch(
        new Request("https://boards.example/inspect/app.js", {
          headers: { authorization: "Bearer inspect-secret" },
        }),
        missingAssetEnv,
      );
      expect(missingAssetRes.status).toBe(503);
      expect(await missingAssetRes.text()).toContain("/inspect/app.js");
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });

  test("hardens /inspect/board/* proxy against missing token, cross-site, CSRF origin, traversal, invalid profiles, and oversized bodies", async () => {
    const cluster = createInProcessCluster();
    try {
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "proxy-secret",
        BOARD_URL: "https://boards.example",
      };

      // Missing x-inspect-token -> 403
      const noToken = await worker.fetch(
        new Request("https://boards.example/inspect/board/channels", {
          headers: { authorization: "Bearer proxy-secret" },
        }),
        env,
      );
      expect(noToken.status).toBe(403);

      // Cross-site Sec-Fetch-Site -> 403
      const crossSite = await worker.fetch(
        new Request("https://boards.example/inspect/board/channels", {
          headers: {
            authorization: "Bearer proxy-secret",
            "x-inspect-token": INSPECT_TOKEN,
            "sec-fetch-site": "cross-site",
          },
        }),
        env,
      );
      expect(crossSite.status).toBe(403);

      // Valid GET succeeds with no-store & nosniff
      const validGet = await worker.fetch(
        new Request("https://boards.example/inspect/board/channels", {
          headers: {
            authorization: "Bearer proxy-secret",
            "x-inspect-token": INSPECT_TOKEN,
            "sec-fetch-site": "same-origin",
          },
        }),
        env,
      );
      expect(validGet.status).toBe(200);
      expect(validGet.headers.get("cache-control")).toBe("no-store");
      expect(validGet.headers.get("x-content-type-options")).toBe("nosniff");

      // Path traversal rejected with 400 bad_path
      for (const badPath of [
        "/inspect/board/..%2fadmin/health",
        "/inspect/board/%2e%2e%2fadmin/health",
        "/inspect/board/channels/%5csecret",
        "/inspect/board/channels/%ZZbad",
      ]) {
        const res = await worker.fetch(
          new Request(`https://boards.example${badPath}`, {
            headers: {
              authorization: "Bearer proxy-secret",
              "x-inspect-token": INSPECT_TOKEN,
            },
          }),
          env,
        );
        expect(res.status).toBe(400);
        expect(
          ((await res.json()) as { error: { code: string } }).error.code,
        ).toBe("bad_path");
      }

      // Write without Origin -> 403
      const missingOrigin = await worker.fetch(
        new Request("https://boards.example/inspect/board/messages", {
          method: "POST",
          headers: {
            authorization: "Bearer proxy-secret",
            "x-inspect-token": INSPECT_TOKEN,
            "x-board-profile": "fixer",
            "content-type": "application/json",
          },
          body: JSON.stringify({ channel: "general", text: "hi" }),
        }),
        env,
      );
      expect(missingOrigin.status).toBe(403);

      // Write with wrong Origin -> 403
      const wrongOrigin = await worker.fetch(
        new Request("https://boards.example/inspect/board/messages", {
          method: "POST",
          headers: {
            authorization: "Bearer proxy-secret",
            "x-inspect-token": INSPECT_TOKEN,
            origin: "https://evil.example",
            "x-board-profile": "fixer",
            "content-type": "application/json",
          },
          body: JSON.stringify({ channel: "general", text: "hi" }),
        }),
        env,
      );
      expect(wrongOrigin.status).toBe(403);

      // Write with BOARD_TOKEN and no x-board-profile -> 401 profile_required
      const noProfile = await worker.fetch(
        new Request("https://boards.example/inspect/board/messages", {
          method: "POST",
          headers: {
            authorization: "Bearer proxy-secret",
            "x-inspect-token": INSPECT_TOKEN,
            origin: "https://boards.example",
            "content-type": "application/json",
          },
          body: JSON.stringify({ channel: "general", text: "hi" }),
        }),
        env,
      );
      expect(noProfile.status).toBe(401);
      expect(
        ((await noProfile.json()) as { error: { code: string } }).error.code,
      ).toBe("profile_required");

      // Write with blank or invalid x-board-profile -> 400 invalid_profile
      for (const badProfile of ["", "   ", "123", "fixer;avatar=unquoted"]) {
        const res = await worker.fetch(
          new Request("https://boards.example/inspect/board/messages", {
            method: "POST",
            headers: {
              authorization: "Bearer proxy-secret",
              "x-inspect-token": INSPECT_TOKEN,
              origin: "https://boards.example",
              "x-board-profile": badProfile,
              "content-type": "application/json",
            },
            body: JSON.stringify({ channel: "general", text: "hi" }),
          }),
          env,
        );
        expect(res.status).toBe(400);
        expect(
          ((await res.json()) as { error: { code: string } }).error.code,
        ).toBe("invalid_profile");
      }

      // Oversized non-attachment write (> 1 MB) -> 413 too_large
      const oversized = await worker.fetch(
        new Request("https://boards.example/inspect/board/messages", {
          method: "POST",
          headers: {
            authorization: "Bearer proxy-secret",
            "x-inspect-token": INSPECT_TOKEN,
            origin: "https://boards.example",
            "x-board-profile": "fixer",
            "content-type": "application/json",
          },
          body: "x".repeat(INSPECT_BODY_MAX + 1),
        }),
        env,
      );
      expect(oversized.status).toBe(413);
      expect(
        ((await oversized.json()) as { error: { code: string } }).error.code,
      ).toBe("too_large");

      // Attachment > 1 MB and <= 4 MB succeeds through proxy, while > 4 MB fails with 413
      const midAttachment = new Uint8Array(INSPECT_BODY_MAX + 1024);
      midAttachment.fill(65);
      const okUpload = await worker.fetch(
        new Request("https://boards.example/inspect/board/attachments", {
          method: "POST",
          headers: {
            authorization: "Bearer proxy-secret",
            "x-inspect-token": INSPECT_TOKEN,
            origin: "https://boards.example",
            "x-board-profile": "fixer",
            "content-type": "application/octet-stream",
            "x-board-filename": "big.bin",
          },
          body: midAttachment,
        }),
        env,
      );
      expect(okUpload.status).toBe(201);

      const hugeUpload = await worker.fetch(
        new Request("https://boards.example/inspect/board/attachments", {
          method: "POST",
          headers: {
            authorization: "Bearer proxy-secret",
            "x-inspect-token": INSPECT_TOKEN,
            origin: "https://boards.example",
            "x-board-profile": "fixer",
            "content-type": "application/octet-stream",
            "content-length": String(4 * 1024 * 1024 + 1),
          },
          body: "",
        }),
        env,
      );
      expect(hugeUpload.status).toBe(413);

      // Valid proxied write posts message cleanly into real board storage
      const validPost = await worker.fetch(
        new Request("https://boards.example/inspect/board/messages", {
          method: "POST",
          headers: {
            authorization: "Bearer proxy-secret",
            "x-inspect-token": INSPECT_TOKEN,
            origin: "https://boards.example",
            "x-board-profile": 'fixer;avatar="https://boards.example/a.png"',
            "content-type": "application/json",
          },
          body: JSON.stringify({ channel: "general", text: "from inspector" }),
        }),
        env,
      );
      expect(validPost.status).toBe(201);
      const posted = (await validPost.json()) as {
        message: { text: string; author: { handle: string } };
      };
      expect(posted.message.text).toBe("from inspector");
      expect(posted.message.author.handle).toContain("fixer");
    } finally {
      cluster.closeAll();
    }
  });

  test("authenticates Cloudflare Access human cookie on /inspect and derives default write profile from Access user", async () => {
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
    const sign = async (payload: Record<string, unknown>): Promise<string> => {
      const h = b64u(
        encoder.encode(JSON.stringify({ alg: "RS256", kid: "k-inspect" })),
      );
      const p = b64u(encoder.encode(JSON.stringify(payload)));
      const sig = new Uint8Array(
        await crypto.subtle.sign(
          "RSASSA-PKCS1-v1_5",
          pair.privateKey,
          encoder.encode(`${h}.${p}`),
        ),
      );
      return `${h}.${p}.${b64u(sig)}`;
    };

    const nowMs = Date.now();
    const humanJwt = await sign({
      iss: "https://acme.cloudflareaccess.com",
      aud: ["aud-inspect"],
      sub: "u-ada",
      email: "ada@acme.test",
      exp: Math.floor(nowMs / 1000) + 600,
    });

    const cluster = createInProcessCluster();
    try {
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        jwksFetch: (async () =>
          Response.json({
            keys: [{ ...jwk, kid: "k-inspect", use: "sig", alg: "RS256" }],
          })) as unknown as typeof globalThis.fetch,
        now: () => nowMs,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARD_URL: "https://boards.example",
        CF_ACCESS_TEAM_DOMAIN: "acme.cloudflareaccess.com",
        CF_ACCESS_AUD: "aud-inspect",
      };

      // HTML shell pre-populates inspect-profile with "ada" from CF Access cookie
      const shellRes = await worker.fetch(
        new Request("https://boards.example/inspect", {
          headers: { cookie: `CF_Authorization=${humanJwt}` },
        }),
        env,
      );
      expect(shellRes.status).toBe(200);
      const html = await shellRes.text();
      expect(html).toContain(
        '<meta name="inspect-profile" content="&#34;ada&#34;">',
      );

      // Proxied write without explicit x-board-profile derives "ada" automatically
      const writeRes = await worker.fetch(
        new Request("https://boards.example/inspect/board/messages", {
          method: "POST",
          headers: {
            cookie: `CF_Authorization=${humanJwt}`,
            "x-inspect-token": INSPECT_TOKEN,
            origin: "https://boards.example",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            channel: "general",
            text: "posted via CF Access cookie",
          }),
        }),
        env,
      );
      expect(writeRes.status).toBe(201);
      const body = (await writeRes.json()) as {
        message: { text: string; author: { handle: string } };
      };
      expect(body.message.text).toBe("posted via CF Access cookie");
      expect(body.message.author.handle).toContain("ada");
    } finally {
      cluster.closeAll();
    }
  });

  test("isolates multi-board /boards/:slug/inspect/board/* proxy traffic and preserves x-board-can", async () => {
    const cluster = createInProcessCluster();
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "iso-secret",
        BOARD_URL: "https://boards.example",
      };
      const auth = {
        authorization: "Bearer iso-secret",
        "content-type": "application/json",
      };

      expect(
        (
          await worker.fetch(
            new Request("https://boards.example/boards", {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ slug: "alpha", title: "Alpha" }),
            }),
            env,
          )
        ).status,
      ).toBe(201);
      expect(
        (
          await worker.fetch(
            new Request("https://boards.example/boards", {
              method: "POST",
              headers: auth,
              body: JSON.stringify({ slug: "beta", title: "Beta" }),
            }),
            env,
          )
        ).status,
      ).toBe(201);

      // Post into alpha via /boards/alpha/inspect/board/messages
      const postAlpha = await worker.fetch(
        new Request(
          "https://boards.example/boards/alpha/inspect/board/messages",
          {
            method: "POST",
            headers: {
              authorization: "Bearer iso-secret",
              "x-inspect-token": INSPECT_TOKEN,
              origin: "https://boards.example",
              "x-board-profile": "alice",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              channel: "general",
              text: "alpha inspector post",
            }),
          },
        ),
        env,
      );
      expect(postAlpha.status).toBe(201);

      // Beta inspector sees zero messages in general
      const betaRead = await worker.fetch(
        new Request(
          "https://boards.example/boards/beta/inspect/board/messages?channel=general",
          {
            headers: {
              authorization: "Bearer iso-secret",
              "x-inspect-token": INSPECT_TOKEN,
            },
          },
        ),
        env,
      );
      expect(betaRead.status).toBe(200);
      expect(
        ((await betaRead.json()) as { messages: unknown[] }).messages,
      ).toEqual([]);

      // Narrowed x-board-can is preserved through the proxy and refuses writes
      const narrowedWrite = await worker.fetch(
        new Request(
          "https://boards.example/boards/alpha/inspect/board/messages",
          {
            method: "POST",
            headers: {
              authorization: "Bearer iso-secret",
              "x-inspect-token": INSPECT_TOKEN,
              origin: "https://boards.example",
              "x-board-profile": "alice",
              "x-board-can": "*=read",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              channel: "general",
              text: "should fail narrowed",
            }),
          },
        ),
        env,
      );
      expect(narrowedWrite.status).toBe(403);
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });

  test("blocks protocol-relative //host proxy override, forwards x-board-scope, uses no-cache + etag for unversioned assets, classifies malformed content-length as 400, and validates local HTML paths", async () => {
    const cluster = createInProcessCluster();
    try {
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        ASSETS: createStaticAssets({
          "/inspect/app.js": "export const app = 1;",
        }),
        BOARD_TOKEN: "sec-secret",
        BOARD_URL: "https://boards.example",
      };

      // Protocol-relative //host paths (raw and percent-encoded) -> 400 bad_path
      for (const path of [
        "/inspect/board//evil.example/channels",
        "/inspect/board/%2f%2fevil.example/channels",
      ]) {
        const res = await worker.fetch(
          new Request(`https://boards.example${path}`, {
            headers: {
              authorization: "Bearer sec-secret",
              "x-inspect-token": INSPECT_TOKEN,
            },
          }),
          env,
        );
        expect(res.status).toBe(400);
        expect(
          ((await res.json()) as { error: { code: string } }).error.code,
        ).toBe("bad_path");
      }

      // Legacy x-board-scope is forwarded to team.fetch (not stripped) and refused with 400 invalid_scope
      const scopedRes = await worker.fetch(
        new Request("https://boards.example/inspect/board/channels", {
          headers: {
            authorization: "Bearer sec-secret",
            "x-inspect-token": INSPECT_TOKEN,
            "x-board-scope": "general=read",
          },
        }),
        env,
      );
      expect(scopedRes.status).toBe(400);

      // Unversioned JS assets use private, no-cache and forward etag (never immutable)
      const assetRes = await worker.fetch(
        new Request("https://boards.example/inspect/app.js", {
          headers: { authorization: "Bearer sec-secret" },
        }),
        env,
      );
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("cache-control")).toBe("private, no-cache");
      expect(assetRes.headers.get("etag")).toBe('"v-test-etag"');

      // Malformed content-length returns 400 invalid_request (not 413 too_large)
      const badLength = await worker.fetch(
        new Request("https://boards.example/inspect/board/messages", {
          method: "POST",
          headers: {
            authorization: "Bearer sec-secret",
            "x-inspect-token": INSPECT_TOKEN,
            origin: "https://boards.example",
            "x-board-profile": "fixer",
            "content-type": "application/json",
            "content-length": "not-a-number",
          },
          body: JSON.stringify({ channel: "general", text: "hi" }),
        }),
        env,
      );
      expect(badLength.status).toBe(400);
      expect(
        ((await badLength.json()) as { error: { code: string } }).error.code,
      ).toBe("invalid_request");

      // renderInspectHtml rejects non-same-origin paths
      expect(() =>
        renderInspectHtml({
          basePath: "https://evil.example/inspect",
          board: "general",
          adminHealthPath: "/admin/health",
          profile: null,
        }),
      ).toThrow();
      expect(() =>
        renderInspectHtml({
          basePath: "/inspect",
          board: "general",
          adminHealthPath: "//evil.example/admin/health",
          profile: null,
        }),
      ).toThrow();
      expect(() =>
        renderInspectHtml({
          basePath: "/inspect",
          board: "general",
          adminHealthPath: "/admin/health",
          profile: null,
          boards: [{ slug: "x", inspectPath: "javascript:alert(1)" }],
        }),
      ).toThrow();
    } finally {
      cluster.closeAll();
    }
  });

  test("parseProfileHeader validates structured x-board-profile syntax", () => {
    expect(parseProfileHeader("fixer")).toEqual({
      name: "fixer",
      avatar: null,
    });
    expect(
      parseProfileHeader('fixer/42;avatar="https://example.com/a.png"'),
    ).toEqual({
      name: "fixer/42",
      avatar: "https://example.com/a.png",
    });
    expect(() => parseProfileHeader("   ")).toThrow();
    expect(() => parseProfileHeader("123")).toThrow();
    expect(() => parseProfileHeader("fixer;avatar=nope")).toThrow();
  });

  test("renderInspectHtml marks active board with aria-current and includes focus-visible styles", () => {
    const html = renderInspectHtml({
      basePath: "/boards/alpha/inspect",
      board: "alpha",
      adminHealthPath: "/boards/alpha/admin/health",
      profile: null,
      boards: [
        { slug: "alpha", title: "Alpha", inspectPath: "/boards/alpha/inspect" },
        { slug: "beta", title: "Beta", inspectPath: "/boards/beta/inspect" },
      ],
    });
    expect(html).toContain(
      '<a href="/boards/alpha/inspect" class="bw-active" aria-current="page">alpha — Alpha</a>',
    );
    expect(html).toContain('<a href="/boards/beta/inspect">beta — Beta</a>');
    expect(html).toContain(":focus-visible");
  });
});
