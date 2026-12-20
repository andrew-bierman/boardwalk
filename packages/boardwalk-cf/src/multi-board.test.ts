import { describe, expect, test } from "bun:test";
import { createBackend } from "./backend.ts";
import type { CfBinding, CfTransport } from "./cf.ts";
import { applyDirectoryMigrations } from "./directory/directory.ts";
import {
  handleBackendRequest,
  serializeCaller,
  type BackendAnswer,
  type BackendRequest,
} from "./do/core.ts";
import { createBoardWorker, type BoardWorkerEnv } from "./multi-board.ts";
import { ShimD1Database } from "./storage/d1-shim.ts";

function createInProcessCluster() {
  const backends = new Map<string, ReturnType<typeof createBackend>>();
  const binding: CfBinding = {
    idFromName(name: string) {
      return name;
    },
    get() {
      throw new Error("transportFor handles calls in-process");
    },
  };
  const transportFor = (name: string): CfTransport => {
    let backend = backends.get(name);
    if (!backend) {
      backend = createBackend();
      backends.set(name, backend);
    }
    const target = backend;
    return async (method, caller, input, signal) => {
      const request = JSON.parse(
        JSON.stringify({ method, caller: serializeCaller(caller), input }),
      ) as BackendRequest;
      const answer = await handleBackendRequest(target, request, signal);
      return JSON.parse(JSON.stringify(answer)) as BackendAnswer;
    };
  };
  return { binding, transportFor, backends };
}

describe("multi-board router (DO SQLite + thin D1 directory)", () => {
  test("preserves single-board mode with no BOARDS_DB binding and returns 501 on /boards", async () => {
    const cluster = createInProcessCluster();
    const worker = createBoardWorker({ transportFor: cluster.transportFor });
    const env: BoardWorkerEnv = {
      BOARD: cluster.binding,
      BOARD_TOKEN: "top-secret",
      BOARD_URL: "https://board.example",
    };

    const disc = await worker.fetch(new Request("https://board.example/"), env);
    expect(disc.status).toBe(200);

    const post = await worker.fetch(
      new Request("https://board.example/messages", {
        method: "POST",
        headers: {
          authorization: "Bearer top-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({ channel: "general", text: "single board ok" }),
      }),
      env,
    );
    expect(post.status).toBe(201);

    const noDir = await worker.fetch(
      new Request("https://board.example/boards", {
        headers: { authorization: "Bearer top-secret" },
      }),
      env,
    );
    expect(noDir.status).toBe(501);
  });

  test("in production, names the missing BOARD_URL instead of failing inside Board, and authenticates once it is set", async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const cluster = createInProcessCluster();
      const worker = createBoardWorker({ transportFor: cluster.transportFor });
      const unset: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "top-secret",
      };
      for (const path of ["/", "/me", "/inspect/"]) {
        const res = await worker.fetch(
          new Request(`https://board.example${path}`, {
            headers: { authorization: "Bearer top-secret" },
          }),
          unset,
        );
        expect(res.status).toBe(500);
        const body = (await res.json()) as { error: { code: string } };
        expect(body.error.code).toBe("board_url_required");
      }

      const env: BoardWorkerEnv = {
        ...unset,
        BOARD_URL: "https://board.example",
      };
      const bad = await worker.fetch(
        new Request("https://board.example/me", {
          headers: { authorization: "Bearer nope" },
        }),
        env,
      );
      expect(bad.status).toBe(401);
      const good = await worker.fetch(
        new Request("https://board.example/me", {
          headers: { authorization: "Bearer top-secret" },
        }),
        env,
      );
      expect(good.status).toBe(200);
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
  });

  test("creates, lists, updates, isolates, and deletes multiple boards via D1 directory", async () => {
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      const cluster = createInProcessCluster();
      const worker = createBoardWorker({ transportFor: cluster.transportFor });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "multi-secret",
        BOARD_URL: "https://boards.example",
      };
      const authHeaders = {
        authorization: "Bearer multi-secret",
        "content-type": "application/json",
      };

      // Unauthenticated /boards fails closed
      const unauth = await worker.fetch(
        new Request("https://boards.example/boards"),
        env,
      );
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get("www-authenticate")).toBe("Bearer");

      // Create two boards in D1
      const createAlpha = await worker.fetch(
        new Request("https://boards.example/boards", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            slug: "alpha",
            title: "Alpha Team",
            metadata: { tier: "core" },
          }),
        }),
        env,
      );
      expect(createAlpha.status).toBe(201);
      const alphaBody = (await createAlpha.json()) as {
        board: { id: string; slug: string; url: string };
      };
      expect(alphaBody.board.slug).toBe("alpha");
      expect(alphaBody.board.url).toBe("https://boards.example/boards/alpha");

      const createBeta = await worker.fetch(
        new Request("https://boards.example/boards", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ slug: "beta", title: "Beta Team" }),
        }),
        env,
      );
      expect(createBeta.status).toBe(201);

      // List boards
      const listed = await worker.fetch(
        new Request("https://boards.example/boards", { headers: authHeaders }),
        env,
      );
      expect(listed.status).toBe(200);
      const listBody = (await listed.json()) as {
        boards: Array<{ slug: string; url: string }>;
      };
      expect(listBody.boards.map((b) => b.slug)).toEqual(["alpha", "beta"]);

      // Board discovery advertises the per-board URL
      const alphaDisc = await worker.fetch(
        new Request("https://boards.example/boards/alpha"),
        env,
      );
      expect(alphaDisc.status).toBe(200);
      expect((await alphaDisc.json()) as { url: string }).toMatchObject({
        url: "https://boards.example/boards/alpha",
      });

      // Unauthenticated /boards/:slug/tasks fails closed with 401 before D1 lookup (no slug enumeration)
      const unauthMissing = await worker.fetch(
        new Request("https://boards.example/boards/nonexistent-slug/tasks"),
        env,
      );
      expect(unauthMissing.status).toBe(401);
      const unauthExisting = await worker.fetch(
        new Request("https://boards.example/boards/alpha/tasks"),
        env,
      );
      expect(unauthExisting.status).toBe(401);

      // Unknown board returns 404 board_not_found when authenticated
      const missing = await worker.fetch(
        new Request("https://boards.example/boards/unknown/tasks", {
          headers: authHeaders,
        }),
        env,
      );
      expect(missing.status).toBe(404);

      // Write isolated messages to alpha and beta
      const alphaPost = await worker.fetch(
        new Request("https://boards.example/boards/alpha/messages", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ channel: "general", text: "alpha-only" }),
        }),
        env,
      );
      expect(alphaPost.status).toBe(201);

      const betaPost = await worker.fetch(
        new Request("https://boards.example/boards/beta/messages", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ channel: "general", text: "beta-only" }),
        }),
        env,
      );
      expect(betaPost.status).toBe(201);

      // Verify strict isolation between alpha, beta, and root default board
      const alphaMsgs = (await (
        await worker.fetch(
          new Request(
            "https://boards.example/boards/alpha/messages?channel=general",
            { headers: authHeaders },
          ),
          env,
        )
      ).json()) as { messages: Array<{ text: string }> };
      expect(alphaMsgs.messages.map((m) => m.text)).toEqual(["alpha-only"]);

      const betaMsgs = (await (
        await worker.fetch(
          new Request(
            "https://boards.example/boards/beta/messages?channel=general",
            { headers: authHeaders },
          ),
          env,
        )
      ).json()) as { messages: Array<{ text: string }> };
      expect(betaMsgs.messages.map((m) => m.text)).toEqual(["beta-only"]);

      const rootMsgs = (await (
        await worker.fetch(
          new Request("https://boards.example/messages?channel=general", {
            headers: authHeaders,
          }),
          env,
        )
      ).json()) as { messages: Array<{ text: string }> };
      expect(rootMsgs.messages).toEqual([]);

      // Update alpha metadata
      const patched = await worker.fetch(
        new Request("https://boards.example/boards/alpha", {
          method: "PATCH",
          headers: authHeaders,
          body: JSON.stringify({ title: "Alpha Core", metadata: { v: 2 } }),
        }),
        env,
      );
      expect(patched.status).toBe(200);
      expect(
        ((await patched.json()) as { board: { title: string } }).board.title,
      ).toBe("Alpha Core");

      // Delete beta -> subsequent access returns 404 while alpha remains intact
      const delBeta = await worker.fetch(
        new Request("https://boards.example/boards/beta", {
          method: "DELETE",
          headers: authHeaders,
        }),
        env,
      );
      expect(delBeta.status).toBe(200);

      const betaAfter = await worker.fetch(
        new Request("https://boards.example/boards/beta/tasks", {
          headers: authHeaders,
        }),
        env,
      );
      expect(betaAfter.status).toBe(404);
    } finally {
      d1.close();
    }
  });

  test("authenticates both human and service token Cloudflare Access JWTs end-to-end through board()", async () => {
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
        encoder.encode(JSON.stringify({ alg: "RS256", kid: "k1" })),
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
    const exp = Math.floor(nowMs / 1000) + 600;
    const humanJwt = await sign({
      iss: "https://acme.cloudflareaccess.com",
      aud: ["aud-e2e"],
      sub: "u-1",
      email: "ada@acme.test",
      exp,
    });
    const serviceJwt = await sign({
      iss: "https://acme.cloudflareaccess.com",
      aud: "aud-e2e",
      common_name: "deploy-bot.access",
      exp,
    });

    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      const cluster = createInProcessCluster();
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        jwksFetch: (async () =>
          Response.json({
            keys: [{ ...jwk, kid: "k1", use: "sig", alg: "RS256" }],
          })) as unknown as typeof globalThis.fetch,
        now: () => nowMs,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_URL: "https://boards.example",
        CF_ACCESS_TEAM_DOMAIN: "acme.cloudflareaccess.com",
        CF_ACCESS_AUD: "aud-e2e",
      };

      const created = await worker.fetch(
        new Request("https://boards.example/boards", {
          method: "POST",
          headers: {
            "cf-access-jwt-assertion": serviceJwt,
            "content-type": "application/json",
          },
          body: JSON.stringify({ slug: "ops", title: "Ops" }),
        }),
        env,
      );
      expect(created.status).toBe(201);

      const servicePost = await worker.fetch(
        new Request("https://boards.example/boards/ops/messages", {
          method: "POST",
          headers: {
            "cf-access-jwt-assertion": serviceJwt,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            channel: "general",
            text: "posted by service token",
          }),
        }),
        env,
      );
      expect(servicePost.status).toBe(201);

      const humanRead = await worker.fetch(
        new Request(
          "https://boards.example/boards/ops/messages?channel=general",
          {
            headers: { cookie: `CF_Authorization="${humanJwt}"` },
          },
        ),
        env,
      );
      expect(humanRead.status).toBe(200);
      const body = (await humanRead.json()) as {
        messages: Array<{ text: string }>;
      };
      expect(body.messages.map((m) => m.text)).toEqual([
        "posted by service token",
      ]);
    } finally {
      d1.close();
    }
  });
});
