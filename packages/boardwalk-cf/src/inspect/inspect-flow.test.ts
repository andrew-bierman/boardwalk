import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { board } from "@vercel/board";
import { createLayeredAuthenticator } from "../auth/layered.ts";
import { createBackend } from "../backend.ts";
import { cf, type CfBinding, type CfTransport } from "../cf.ts";
import {
  handleBackendRequest,
  serializeCaller,
  type BackendAnswer,
  type BackendRequest,
} from "../do/core.ts";
import { createBoardWorker, type BoardWorkerEnv } from "../multi-board.ts";
import { MemoryBlobStore } from "../storage/blob.ts";
import { ShimStorage } from "../storage/shim.ts";
import {
  createInspectHandler,
  INSPECT_BODY_MAX,
  INSPECT_CSP,
  INSPECT_TOKEN,
  renderInspectHtml,
  type InspectAssetsFetcher,
} from "./inspect.ts";

const ORIGIN = "https://boards.example";
const SECRET = "flow-secret";

/** The inspector bundles `@vercel/board` ships: the files the stage script copies. */
const BUNDLE_DIR = join(
  dirname(Bun.resolveSync("@vercel/board/package.json", import.meta.dir)),
  "dist/inspect",
);

function createInProcessBoard() {
  const storage = new ShimStorage(":memory:");
  const blobs = new MemoryBlobStore();
  const backend = createBackend({ storage, blobs });
  const binding: CfBinding = {
    idFromName(name: string) {
      return name;
    },
    get() {
      throw new Error("transportFor handles calls in-process");
    },
  };
  const transport: CfTransport = async (method, caller, input, signal) => {
    const request = JSON.parse(
      JSON.stringify({ method, caller: serializeCaller(caller), input }),
    ) as BackendRequest;
    const answer = await handleBackendRequest(backend, request, signal);
    return JSON.parse(JSON.stringify(answer)) as BackendAnswer;
  };
  return {
    binding,
    transportFor: () => transport,
    blobsFor: () => blobs,
    close: () => storage.close(),
  };
}

/** Serves the real staged bundles the way Workers Static Assets does: bytes plus an etag. */
function createBundleAssets(): InspectAssetsFetcher {
  return {
    async fetch(request: Request | string): Promise<Response> {
      const url = new URL(typeof request === "string" ? request : request.url);
      const match = /^\/inspect\/([a-z-]+\.js)$/.exec(url.pathname);
      if (match === null) return new Response("not found", { status: 404 });
      let bytes: Uint8Array;
      try {
        bytes = readFileSync(join(BUNDLE_DIR, match[1]!));
      } catch {
        return new Response("not found", { status: 404 });
      }
      return new Response(bytes, {
        status: 200,
        headers: {
          "content-type": "text/javascript",
          etag: `"${match[1]}-${bytes.byteLength}"`,
        },
      });
    },
  };
}

/** Relative module specifiers a bundle imports, statically or dynamically. */
function relativeImports(source: string): string[] {
  const found = new Set<string>();
  for (const match of source.matchAll(
    /(?:from\s*|import\s*\(\s*)["'`](\.\/[^"'`]+)["'`]/g,
  )) {
    found.add(match[1]!);
  }
  return [...found];
}

function expectNoStore(response: Response): void {
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("access-control-allow-origin")).toBeNull();
}

describe("inspector page flows through the built-in handler", () => {
  test("a page session loads the shell and every bundle it imports, reads, writes, and sees the write on a held long poll", async () => {
    const cluster = createInProcessBoard();
    try {
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        ASSETS: createBundleAssets(),
        BOARD_TOKEN: SECRET,
        BOARD_URL: ORIGIN,
      };
      const session = { authorization: `Bearer ${SECRET}` };
      const call = (path: string, init: RequestInit = {}): Promise<Response> =>
        worker.fetch(
          new Request(`${ORIGIN}${path}`, {
            ...init,
            headers: {
              ...session,
              ...(init.headers as Record<string, string> | undefined),
            },
          }),
          env,
        );

      // 1. The shell names where the page finds its bundle, its proxy, and its token.
      const shell = await call("/inspect", {
        headers: { "sec-fetch-site": "none", "sec-fetch-mode": "navigate" },
      });
      expect(shell.status).toBe(200);
      expect(shell.headers.get("content-security-policy")).toBe(INSPECT_CSP);
      expectNoStore(shell);
      const html = await shell.text();
      const base = /<meta name="inspect-base" content="([^"]*)">/.exec(
        html,
      )?.[1];
      const token = /<meta name="inspect-token" content="([^"]*)">/.exec(
        html,
      )?.[1];
      const entry = /<script type="module" src="([^"]*)">/.exec(html)?.[1];
      expect(base).toBe("/inspect");
      expect(token).toBe(INSPECT_TOKEN);
      expect(entry).toBe("/inspect/app.js");
      // The CSP allows no inline script, so the shell must not carry one.
      expect(html.match(/<script/g)?.length).toBe(1);

      // 2. Every module the bundle imports is one the handler serves as script.
      const pending = [entry!];
      const served = new Map<string, string>();
      while (pending.length > 0) {
        const path = pending.pop()!;
        if (served.has(path)) continue;
        const asset = await call(path, {
          headers: { "sec-fetch-site": "same-origin" },
        });
        expect(`${path} ${asset.status}`).toBe(`${path} 200`);
        expect(asset.headers.get("content-type")).toBe(
          "text/javascript; charset=utf-8",
        );
        expect(asset.headers.get("x-content-type-options")).toBe("nosniff");
        expect(asset.headers.get("cache-control")).toBe("private, no-cache");
        const source = await asset.text();
        expect(source.length).toBe(
          readFileSync(join(BUNDLE_DIR, path.slice("/inspect/".length)), "utf8")
            .length,
        );
        served.set(path, asset.headers.get("etag") ?? "");
        for (const specifier of relativeImports(source)) {
          pending.push(new URL(specifier, `${ORIGIN}${path}`).pathname);
        }
      }
      expect([...served.keys()].sort()).toEqual([
        "/inspect/app.js",
        "/inspect/engine.js",
        "/inspect/sheet-presentation.js",
      ]);

      // 3. A reload revalidates: the copy the browser holds is answered with 304, no body.
      for (const [path, etag] of served) {
        expect(etag).not.toBe("");
        for (const ifNoneMatch of [etag, `W/${etag}`, `"stale", ${etag}`]) {
          const revalidated = await call(path, {
            headers: { "if-none-match": ifNoneMatch },
          });
          expect(`${path} ${revalidated.status}`).toBe(`${path} 304`);
          expect(revalidated.headers.get("etag")).toBe(etag);
          expect(revalidated.headers.get("cache-control")).toBe(
            "private, no-cache",
          );
          expect(await revalidated.text()).toBe("");
        }
        const changed = await call(path, {
          headers: { "if-none-match": '"an-older-build"' },
        });
        expect(changed.status).toBe(200);
        await changed.body?.cancel();
      }

      // 4. Reads go through the proxy under the page's token.
      const page = {
        "x-inspect-token": token!,
        "sec-fetch-site": "same-origin",
      };
      const me = await call(`${base}/board/me`, { headers: page });
      expect(me.status).toBe(200);
      expectNoStore(me);
      expect(((await me.json()) as { handle: string }).handle).toBe("operator");

      const baseline = await call(`${base}/board/events`, { headers: page });
      expect(baseline.status).toBe(200);
      const cursor = ((await baseline.json()) as { cursor: string }).cursor;

      // 5. A long poll is held open, and a write through the proxy wakes it.
      const startedAt = Date.now();
      const held = call(
        `${base}/board/events?after=${encodeURIComponent(cursor)}&wait=20`,
        { headers: page },
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      const write = await call(`${base}/board/messages`, {
        method: "POST",
        headers: {
          ...page,
          origin: ORIGIN,
          "x-board-profile": "ada",
          "content-type": "application/json",
        },
        body: JSON.stringify({ channel: "general", text: "seen on the poll" }),
      });
      expect(write.status).toBe(201);
      expectNoStore(write);
      const written = (await write.json()) as { message: { id: string } };

      const woken = await held;
      expect(woken.status).toBe(200);
      expect(Date.now() - startedAt).toBeLessThan(10_000);
      const page1 = (await woken.json()) as {
        events: Array<{ type: string; payload: { id: string; text: string } }>;
        cursor: string;
      };
      expect(page1.events.map((event) => event.type)).toEqual([
        "message.posted",
      ]);
      expect(page1.events[0]?.payload.id).toBe(written.message.id);
      expect(page1.events[0]?.payload.text).toBe("seen on the poll");

      // 6. Reconnecting: when the page drops a held poll, the board stops holding it.
      const controller = new AbortController();
      const abortedAt = Date.now();
      const dropped = call(
        `${base}/board/events?after=${encodeURIComponent(page1.cursor)}&wait=20`,
        { headers: page, signal: controller.signal },
      ).then(
        (response) => response.body?.cancel(),
        () => undefined,
      );
      setTimeout(() => controller.abort(), 50);
      await dropped;
      expect(Date.now() - abortedAt).toBeLessThan(5_000);

      // 7. The board's own refusals reach the page with their exact status and body.
      const badCursor = await call(
        `${base}/board/events?after=not-a-cursor&wait=20`,
        { headers: page },
      );
      expect(badCursor.status).toBe(400);
      expectNoStore(badCursor);
      expect(
        ((await badCursor.json()) as { error: { code: string } }).error.code,
      ).toBe("invalid_cursor");

      const noRoute = await call(`${base}/board/channels`, {
        method: "DELETE",
        headers: { ...page, origin: ORIGIN, "x-board-profile": "ada" },
      });
      expect(noRoute.status).toBe(404);
      expect(
        ((await noRoute.json()) as { error: { code: string } }).error.code,
      ).toBe("not_found");

      const narrowed = await call(`${base}/board/messages`, {
        method: "POST",
        headers: {
          ...page,
          origin: ORIGIN,
          "x-board-profile": "ada",
          "x-board-can": "*=read",
          "content-type": "application/json",
        },
        body: JSON.stringify({ channel: "general", text: "refused" }),
      });
      expect(narrowed.status).toBe(403);
      expect(
        ((await narrowed.json()) as { error: { code: string } }).error.code,
      ).toBe("forbidden");

      // 8. The proxy speaks the Board protocol only: the Worker's admin surface is not behind it.
      const adminThroughProxy = await call(`${base}/board/admin/export`, {
        headers: page,
      });
      expect(adminThroughProxy.headers.get("content-type")).not.toContain(
        "ndjson",
      );
      await adminThroughProxy.body?.cancel();
    } finally {
      cluster.close();
    }
  });

  test("the proxy forwards an allowlist of headers and caps streamed bodies before the board sees them", async () => {
    const cluster = createInProcessBoard();
    try {
      const authenticate = createLayeredAuthenticator({ boardToken: SECRET });
      const team = board({
        backend: cf(cluster.binding, {
          name: "general",
          transport: cluster.transportFor(),
        }),
        authenticate,
        url: ORIGIN,
      });
      const seen: Array<{ method: string; path: string; headers: Headers }> =
        [];
      const inspect = createInspectHandler({
        basePath: "/inspect",
        board: "general",
        boardUrl: ORIGIN,
        authenticate,
        teamFetch: (request) => {
          const url = new URL(request.url);
          seen.push({
            method: request.method,
            path: `${url.pathname}${url.search}`,
            headers: new Headers(request.headers),
          });
          return team.fetch(request);
        },
      });

      const write = await inspect(
        new Request(`${ORIGIN}/inspect/board/messages?x=1`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${SECRET}`,
            "x-inspect-token": INSPECT_TOKEN,
            origin: ORIGIN,
            "sec-fetch-site": "same-origin",
            "x-board-profile": "  ada  ",
            "content-type": "application/json",
            accept: "application/json",
            // None of these are the page's to set on the board's request.
            "x-boardwalk-actor": "vercel:user:root",
            "x-boardwalk-board": "other",
            "x-forwarded-for": "203.0.113.9",
            "x-forwarded-host": "evil.example",
            forwarded: "host=evil.example",
            "proxy-authorization": "Basic Zm9vOmJhcg==",
            "x-http-method-override": "DELETE",
            te: "trailers",
            upgrade: "websocket",
            "if-none-match": "*",
            range: "bytes=0-1",
          },
          body: JSON.stringify({ channel: "general", text: "allowlisted" }),
        }),
      );
      expect(write.status).toBe(201);
      expect([...write.headers.keys()].sort()).toEqual([
        "cache-control",
        "content-type",
        "referrer-policy",
        "x-content-type-options",
      ]);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.method).toBe("POST");
      expect(seen[0]?.path).toBe("/messages?x=1");
      expect([...seen[0]!.headers.keys()].sort()).toEqual([
        "accept",
        "authorization",
        "content-type",
        "x-board-profile",
      ]);
      expect(seen[0]?.headers.get("x-board-profile")).toBe("ada");
      const posted = (await write.json()) as {
        message: { by: { actor: string; profile: string } };
      };
      expect(posted.message.by.actor).toBe("vercel:user:operator+ada");

      // A body streamed without content-length is cut off at the cap, unread past it.
      const writeHeaders = {
        authorization: `Bearer ${SECRET}`,
        "x-inspect-token": INSPECT_TOKEN,
        origin: ORIGIN,
        "x-board-profile": "ada",
        "content-type": "application/json",
      };
      for (const path of [
        "/inspect/board/messages",
        // Only the upload itself gets the attachment cap, not the routes beneath it.
        "/inspect/board/attachments/uploads",
        "/inspect/board/attachments/",
      ]) {
        let chunks = 0;
        const endless = new ReadableStream<Uint8Array>({
          pull(controller) {
            chunks += 1;
            controller.enqueue(new Uint8Array(64 * 1024));
          },
        });
        const before = seen.length;
        const refused = await inspect(
          new Request(`${ORIGIN}${path}`, {
            method: "POST",
            headers: writeHeaders,
            body: endless,
            duplex: "half",
          } as RequestInit),
        );
        expect(`${path} ${refused.status}`).toBe(`${path} 413`);
        expectNoStore(refused);
        expect(
          ((await refused.json()) as { error: { code: string } }).error.code,
        ).toBe("too_large");
        expect(chunks * 64 * 1024).toBeLessThan(INSPECT_BODY_MAX * 2);
        expect(seen.length).toBe(before);
      }

      // A board that cannot be reached is a 502 from the proxy, not a thrown error.
      const unreachable = createInspectHandler({
        basePath: "/inspect",
        board: "general",
        boardUrl: ORIGIN,
        authenticate,
        teamFetch: () => {
          throw new Error("durable object reset");
        },
      });
      const gateway = await unreachable(
        new Request(`${ORIGIN}/inspect/board/me`, {
          headers: {
            authorization: `Bearer ${SECRET}`,
            "x-inspect-token": INSPECT_TOKEN,
          },
        }),
      );
      expect(gateway.status).toBe(502);
      expectNoStore(gateway);
      const gatewayBody = await gateway.text();
      expect(gatewayBody).toContain("unreachable");
      expect(gatewayBody).not.toContain("durable object reset");
    } finally {
      cluster.close();
    }
  });

  test("the page token is honoured only for same-origin requests, on every method, with no CORS grant", async () => {
    const cluster = createInProcessBoard();
    try {
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: SECRET,
        BOARD_URL: ORIGIN,
      };
      const call = (
        path: string,
        method: string,
        headers: Record<string, string>,
        body?: string,
      ): Promise<Response> =>
        worker.fetch(
          new Request(`${ORIGIN}${path}`, {
            method,
            headers: { authorization: `Bearer ${SECRET}`, ...headers },
            ...(body !== undefined ? { body } : {}),
          }),
          env,
        );
      const refused = async (response: Response): Promise<void> => {
        expect(response.status).toBe(403);
        expectNoStore(response);
        expect(response.headers.get("access-control-allow-headers")).toBeNull();
        expect(
          ((await response.json()) as { error: { code: string } }).error.code,
        ).toBe("forbidden");
      };

      // Reads: the token must be exact, and a browser must say the page asked.
      for (const headers of [
        {},
        { "x-inspect-token": "" },
        { "x-inspect-token": "Page" },
        { "x-inspect-token": `${INSPECT_TOKEN}, ${INSPECT_TOKEN}` },
        { "x-inspect-token": INSPECT_TOKEN, "sec-fetch-site": "cross-site" },
        { "x-inspect-token": INSPECT_TOKEN, "sec-fetch-site": "same-site" },
        { "x-inspect-token": INSPECT_TOKEN, "sec-fetch-site": "none" },
      ] as Array<Record<string, string>>) {
        await refused(await call("/inspect/board/me", "GET", headers));
      }

      // A cross-origin page's preflight for the token header gets no permission to send it.
      await refused(
        await call("/inspect/board/me", "OPTIONS", {
          origin: "https://evil.example",
          "access-control-request-method": "GET",
          "access-control-request-headers": "x-inspect-token",
        }),
      );

      // Writes of every method need this origin, whatever else they carry.
      const write = {
        "x-inspect-token": INSPECT_TOKEN,
        "x-board-profile": "ada",
        "content-type": "application/json",
      };
      const body = JSON.stringify({ channel: "general", text: "csrf" });
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        for (const origin of [
          undefined,
          "null",
          "https://evil.example",
          "https://boards.example.evil.example",
          "http://boards.example",
          "https://boards.example:8443",
          "not a url",
        ]) {
          await refused(
            await call(
              "/inspect/board/messages",
              method,
              origin === undefined ? write : { ...write, origin },
              body,
            ),
          );
        }
        // The right origin does not outweigh a browser saying the request is cross-site.
        await refused(
          await call(
            "/inspect/board/messages",
            method,
            { ...write, origin: ORIGIN, "sec-fetch-site": "cross-site" },
            body,
          ),
        );
      }

      // Nothing above reached the board.
      const messages = await call(
        "/inspect/board/messages?channel=general",
        "GET",
        { "x-inspect-token": INSPECT_TOKEN },
      );
      expect(messages.status).toBe(200);
      expect(
        ((await messages.json()) as { messages: unknown[] }).messages,
      ).toEqual([]);

      // The shell and its bundles are read-only, and say so with the same headers.
      for (const path of [
        "/inspect",
        "/inspect/app.js",
        "/inspect/c/general",
      ]) {
        const response = await call(path, "POST", { origin: ORIGIN }, "{}");
        expect(`${path} ${response.status}`).toBe(`${path} 405`);
        expectNoStore(response);
      }

      // Only the three exact bundle paths are scripts; near misses are the shell, under its CSP.
      for (const path of [
        "/inspect/APP.JS",
        "/inspect/app.js/",
        "/inspect//app.js",
        "/inspect/app.js%2f",
        "/inspect/%61pp.js",
        "/inspect/app.js.map",
        "/inspect/index.html",
        "/inspect/board.js",
      ]) {
        const response = await call(path, "GET", {});
        expect(`${path} ${response.status}`).toBe(`${path} 200`);
        expect(response.headers.get("content-type")).toBe(
          "text/html; charset=utf-8",
        );
        expect(response.headers.get("content-security-policy")).toBe(
          INSPECT_CSP,
        );
        expectNoStore(response);
        await response.body?.cancel();
      }
    } finally {
      cluster.close();
    }
  });

  test("the shell escapes everything it interpolates and refuses links a browser would resolve off-origin", () => {
    const hostile = `"><script>alert(1)</script><img src=x onerror='alert(2)'>&`;
    const html = renderInspectHtml({
      basePath: "/boards/a%22b/inspect/",
      board: hostile,
      adminHealthPath: `/boards/a"b/admin/health?x=<y>`,
      profile: `</title><script>alert(3)</script>`,
      boards: [
        { slug: hostile, title: hostile, inspectPath: `/boards/"x"/inspect` },
        { slug: "plain", title: "   ", inspectPath: "/boards/plain/inspect" },
      ],
    });
    expect(html.match(/<script/g)?.length).toBe(1);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("onerror='");
    expect(html).not.toContain(`a"b`);
    expect(html).toContain(
      '<script type="module" src="/boards/a%22b/inspect/app.js"></script>',
    );
    expect(html).toContain(
      '<meta name="inspect-base" content="/boards/a%22b/inspect">',
    );
    expect(html).toContain('href="/boards/a&#34;b/admin/health?x=&#60;y&#62;"');
    expect(html).toContain('<a href="/boards/&#34;x&#34;/inspect"');
    // A blank title falls back to the slug alone.
    expect(html).toContain('<a href="/boards/plain/inspect">plain</a>');

    const render = (overrides: {
      basePath?: string;
      adminHealthPath?: string;
      inspectPath?: string;
    }): string =>
      renderInspectHtml({
        basePath: overrides.basePath ?? "/inspect",
        board: "general",
        adminHealthPath: overrides.adminHealthPath ?? "/admin/health",
        profile: null,
        ...(overrides.inspectPath !== undefined
          ? { boards: [{ slug: "x", inspectPath: overrides.inspectPath }] }
          : {}),
      });
    // Each of these resolves to another origin in a browser: `\` reads as `/`,
    // and tabs and newlines are dropped before the URL is parsed.
    for (const offOrigin of [
      "/\\evil.example/inspect",
      "/\t/evil.example/inspect",
      "/\n/evil.example/inspect",
      "/\r/evil.example/inspect",
      "\\\\evil.example/inspect",
      "//evil.example/inspect",
      "https://evil.example/inspect",
      "javascript:alert(1)",
      "inspect",
      "",
    ]) {
      expect(new URL(offOrigin, `${ORIGIN}/inspect`).origin === ORIGIN).toBe(
        offOrigin === "inspect" || offOrigin === "",
      );
      expect(() => render({ inspectPath: offOrigin })).toThrow(RangeError);
      expect(() => render({ adminHealthPath: offOrigin })).toThrow(RangeError);
      expect(() => render({ basePath: offOrigin })).toThrow(RangeError);
    }
    // A backslash or control character anywhere in the path is refused, not escaped.
    for (const odd of ["/boards/a\\b/inspect", "/boards/a\u0000b/inspect"]) {
      expect(() => render({ inspectPath: odd })).toThrow(RangeError);
    }
    // Ordinary local paths, including encoded and spaced ones, still render.
    for (const local of [
      "/inspect",
      "/boards/alpha/inspect",
      "/boards/a%20b/inspect",
      "/boards/ünï/inspect?tab=1#top",
    ]) {
      expect(render({ inspectPath: local })).toContain("bw-switcher");
    }
  });
});
