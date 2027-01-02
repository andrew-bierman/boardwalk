import { describe, expect, test } from "bun:test";
import { createBackend } from "./backend.ts";
import type { CfBinding, CfTransport } from "./cf.ts";
import {
  applyDirectoryMigrations,
  createBoardDirectory,
} from "./directory/directory.ts";
import {
  handleBackendRequest,
  handleUploadTicketRequest,
  serializeCaller,
  type BackendAnswer,
  type BackendRequest,
} from "./do/core.ts";
import { createBoardWorker, type BoardWorkerEnv } from "./multi-board.ts";
import { dataKey, MemoryBlobStore, readAllBytes } from "./storage/blob.ts";
import { ShimD1Database } from "./storage/d1-shim.ts";
import { ShimStorage } from "./storage/shim.ts";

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

/** A real in-memory bucket whose sweep can be made to fail, like an R2 outage. */
class OutageBlobStore extends MemoryBlobStore {
  sweepFails = false;

  override async deleteAll(): Promise<void> {
    if (this.sweepFails) throw new Error("bucket unavailable");
    await super.deleteAll();
  }
}

interface BoardInstance {
  storage: ShimStorage;
  blobs: OutageBlobStore;
  backend: ReturnType<typeof createBackend>;
}

/** Boards over real shim storage, so a test can reach each board's grants and blobs. */
function createStorageCluster() {
  const boards = new Map<string, BoardInstance>();
  // Files live in a bucket outside the Durable Object, so they outlast a purge of its rows.
  const buckets = new Map<string, OutageBlobStore>();
  const blobsFor = (name: string): OutageBlobStore => {
    let blobs = buckets.get(name);
    if (!blobs) {
      blobs = new OutageBlobStore();
      buckets.set(name, blobs);
    }
    return blobs;
  };
  const binding: CfBinding = {
    idFromName(name: string) {
      return name;
    },
    get() {
      throw new Error("transportFor handles calls in-process");
    },
  };
  const getBoard = (name: string): BoardInstance => {
    let instance = boards.get(name);
    if (!instance) {
      const storage = new ShimStorage(":memory:");
      const blobs = blobsFor(name);
      instance = {
        storage,
        blobs,
        backend: createBackend({ storage, blobs }),
      };
      boards.set(name, instance);
    }
    return instance;
  };
  const transportFor = (name: string): CfTransport => {
    return async (method, caller, input, signal) => {
      const request = JSON.parse(
        JSON.stringify({ method, caller: serializeCaller(caller), input }),
      ) as BackendRequest;
      const answer = await handleBackendRequest(
        getBoard(name).backend,
        request,
        signal,
      );
      return JSON.parse(JSON.stringify(answer)) as BackendAnswer;
    };
  };
  /** What the board's Durable Object does on a purge: every row goes. */
  const purge = (name: string): void => {
    const instance = boards.get(name);
    if (!instance) return;
    instance.storage.close();
    boards.delete(name);
  };
  const closeAll = (): void => {
    for (const instance of boards.values()) instance.storage.close();
    boards.clear();
  };
  return {
    binding,
    transportFor,
    blobsFor,
    getBoard,
    purge,
    closeAll,
  };
}

/** Leaves every user with `read` only, and gives the operator bearer its own full grant. */
function restrictUsersToRead(storage: ShimStorage): void {
  storage.sql.exec(
    "UPDATE grants SET can = ? WHERE id = 1",
    JSON.stringify({ "*": ["read"] }),
  );
  storage.sql.exec(
    "INSERT INTO grants (id, principals, can, by, at) VALUES (?, ?, ?, NULL, NULL)",
    900,
    JSON.stringify([{ kind: "user", userId: "operator" }]),
    JSON.stringify({ "*": "all" }),
  );
}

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
        aud: ["aud-e2e"],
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

  test("POST /boards with an Idempotency-Key makes one board however often it is retried", async () => {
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
      const create = async (title: string, key = "retry-1") => {
        const response = await worker.fetch(
          new Request("https://boards.example/boards", {
            method: "POST",
            headers: {
              authorization: "Bearer multi-secret",
              "content-type": "application/json",
              "idempotency-key": key,
            },
            body: JSON.stringify({ slug: "alpha", title }),
          }),
          env,
        );
        return { status: response.status, body: await response.json() };
      };

      // Concurrent retries settle on one board, and so does a later one.
      const replies = await Promise.all(
        Array.from({ length: 5 }, () => create("Alpha")),
      );
      replies.push(await create("Alpha"));
      expect(replies[0]).toMatchObject({
        status: 201,
        body: { board: { slug: "alpha" } },
      });
      for (const reply of replies) expect(reply).toEqual(replies[0]!);
      expect((await createBoardDirectory(d1).list()).boards).toHaveLength(1);

      expect(await create("Other")).toMatchObject({
        status: 409,
        body: { error: { code: "idempotency_conflict" } },
      });
      expect(await create("Alpha", "")).toMatchObject({
        status: 400,
        body: { error: { code: "invalid_idempotency_key" } },
      });
    } finally {
      d1.close();
    }
  });

  test("refuses reserved slugs and unsafe metadata over HTTP, and keeps serving a board that already has a reserved slug", async () => {
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      await d1.exec(
        "INSERT INTO boards (id, slug, title, created_at, updated_at) VALUES ('old-id', 'admin', 'Old', 't0', 't0')",
      );
      const cluster = createInProcessCluster();
      const worker = createBoardWorker({ transportFor: cluster.transportFor });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "multi-secret",
        BOARD_URL: "https://boards.example",
      };
      const call = async (method: string, path: string, body?: string) => {
        const response = await worker.fetch(
          new Request(`https://boards.example${path}`, {
            method,
            headers: {
              authorization: "Bearer multi-secret",
              "content-type": "application/json",
            },
            ...(body !== undefined ? { body } : {}),
          }),
          env,
        );
        return { status: response.status, body: await response.json() };
      };

      for (const slug of ["admin", "boards", "inspect", "uploads"]) {
        expect(
          await call("POST", "/boards", JSON.stringify({ slug })),
        ).toMatchObject({
          status: 400,
          body: { error: { code: "reserved_slug" } },
        });
      }
      const unsafe = '"metadata":{"__proto__":{"admin":true}}';
      for (const refused of [
        await call("POST", "/boards", `{"slug":"alpha",${unsafe}}`),
        await call("PATCH", "/boards/admin", `{${unsafe}}`),
      ]) {
        expect(refused).toMatchObject({
          status: 400,
          body: { error: { code: "unsafe_metadata_key" } },
        });
      }

      expect((await call("GET", "/boards/admin/me")).status).toBe(200);
      expect(
        await call("PATCH", "/boards/admin", '{"title":"Renamed"}'),
      ).toMatchObject({
        status: 200,
        body: { board: { id: "old-id", slug: "admin", title: "Renamed" } },
      });
      expect((await call("DELETE", "/boards/admin")).status).toBe(200);
    } finally {
      d1.close();
    }
  });

  test("GET /boards pages by sort, order, and status, and the scheduled GC and the switcher still reach archived boards", async () => {
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      let nextId = 0;
      const directory = createBoardDirectory(d1, {
        now: () => "2026-12-20T00:00:00.000Z",
        id: () => `id-${nextId++}`,
      });
      // More than one page of the GC loop, all created at the same instant.
      for (let i = 0; i < 130; i += 1) {
        await directory.create({ slug: `b-${String(i).padStart(3, "0")}` });
      }
      await d1
        .prepare(
          "UPDATE boards SET archived_at = 't' WHERE slug IN ('b-001', 'b-099', 'b-100', 'b-129')",
        )
        .run();

      const { binding, transportFor } = createInProcessCluster();
      const collected: string[] = [];
      const worker = createBoardWorker({
        transportFor,
        adminFor: (name) => async () => {
          collected.push(name);
          return Response.json({ ok: true });
        },
      });
      const env: BoardWorkerEnv = {
        BOARD: binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "secret-token",
        BOARD_URL: "https://boards.example",
      };
      const get = (path: string) =>
        worker.fetch(
          new Request(`https://boards.example${path}`, {
            headers: { authorization: "Bearer secret-token" },
          }),
          env,
        );
      const list = async (query: string) =>
        (await (await get(`/boards?${query}`)).json()) as {
          boards: Array<{ slug: string }>;
          next: string | null;
        };

      const query = "sort=createdAt&order=desc&status=archived&limit=3";
      const first = await list(query);
      expect(first.boards.map((b) => b.slug)).toEqual([
        "b-129",
        "b-100",
        "b-099",
      ]);
      const second = await list(`${query}&after=${first.next}`);
      expect(second.boards.map((b) => b.slug)).toEqual(["b-001"]);
      expect(second.next).toBeNull();

      for (const [bad, code] of [
        [`limit=3&after=${first.next}`, "invalid_cursor"],
        ["after=b-001", "invalid_cursor"],
        ["sort=title", "invalid_request"],
        ["order=up", "invalid_request"],
        ["status=deleted", "invalid_request"],
      ]) {
        const response = await get(`/boards?${bad}`);
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code } });
      }

      expect(await (await get("/inspect")).text()).toContain(
        "/boards/b-001/inspect",
      );

      await worker.scheduled({ cron: "0 3 * * *" }, env);
      expect(collected.sort()).toEqual(
        ["general", ...Array.from({ length: 130 }, (_, i) => `id-${i}`)].sort(),
      );
    } finally {
      d1.close();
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

  test("directory routes need manage: a read-only principal and a narrowed bearer are refused, the operator bearer is not", async () => {
    const nowMs = Date.now();
    const access = await createAccessFixture(nowMs);
    const d1 = new ShimD1Database(":memory:");
    const cluster = createStorageCluster();
    try {
      await applyDirectoryMigrations(d1);
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        jwksFetch: access.jwksFetch,
        now: () => nowMs,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "multi-secret",
        BOARD_URL: "https://boards.example",
        CF_ACCESS_TEAM_DOMAIN: "acme.cloudflareaccess.com",
        CF_ACCESS_AUD: "aud-e2e",
      };
      const operator = {
        authorization: "Bearer multi-secret",
        "content-type": "application/json",
      };
      // Same-origin, so only the missing permission can refuse this caller.
      const reader = {
        cookie: `CF_Authorization=${access.humanJwt}`,
        origin: "https://boards.example",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      };
      const call = (
        path: string,
        method: string,
        headers: Record<string, string>,
        body?: unknown,
      ): Promise<Response> =>
        worker.fetch(
          new Request(`https://boards.example${path}`, {
            method,
            headers,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          }),
          env,
        );

      const created = await call("/boards", "POST", operator, {
        slug: "alpha",
        title: "Alpha Team",
      });
      expect(created.status).toBe(201);
      const alphaId = ((await created.json()) as { board: { id: string } })
        .board.id;
      expect(
        (
          await call("/boards/alpha/messages", "POST", operator, {
            channel: "general",
            text: "keep me",
          })
        ).status,
      ).toBe(201);
      // Touch the root board so its grants exist, then narrow both boards.
      expect((await call("/me", "GET", operator)).status).toBe(200);
      restrictUsersToRead(cluster.getBoard("general").storage);
      restrictUsersToRead(cluster.getBoard(alphaId).storage);

      // The reader really is authenticated and can read the board it may not manage.
      const readerRead = await call(
        "/boards/alpha/messages?channel=general",
        "GET",
        reader,
      );
      expect(readerRead.status).toBe(200);

      const refusals: Array<[string, string, unknown]> = [
        ["/boards", "GET", undefined],
        ["/boards", "POST", { slug: "sneaky", title: "Sneaky" }],
        ["/boards/alpha/admin/entry", "GET", undefined],
        ["/boards/alpha", "PATCH", { title: "Defaced" }],
        ["/boards/alpha", "DELETE", undefined],
      ];
      for (const [path, method, body] of refusals) {
        const refused = await call(path, method, reader, body);
        expect(`${method} ${path} ${refused.status}`).toBe(
          `${method} ${path} 403`,
        );
        const refusal = (await refused.json()) as {
          error: { code: string; message: string };
        };
        expect(refusal.error.code).toBe("forbidden");
        expect(refusal.error.message).toContain("manage permission");
        expect(refused.headers.get("cache-control")).toBe("no-store");
      }

      // A bearer narrowed with x-board-can is refused even when it claims everything.
      for (const can of ["*=read", "*=all"]) {
        for (const [path, method, body] of refusals) {
          const narrowed = await call(
            path,
            method,
            { ...operator, "x-board-can": can },
            body,
          );
          expect(`${method} ${path} ${narrowed.status}`).toBe(
            `${method} ${path} 403`,
          );
        }
      }

      // Nothing was created, retitled, or destroyed.
      const listed = await call("/boards", "GET", operator);
      expect(listed.status).toBe(200);
      const listBody = (await listed.json()) as {
        boards: Array<{ slug: string; title: string }>;
      };
      expect(listBody.boards.map((b) => [b.slug, b.title])).toEqual([
        ["alpha", "Alpha Team"],
      ]);
      const survived = (await (
        await call("/boards/alpha/messages?channel=general", "GET", operator)
      ).json()) as { messages: Array<{ text: string }> };
      expect(survived.messages.map((m) => m.text)).toEqual(["keep me"]);

      // Unauthenticated discovery of a board root is unchanged.
      const discovery = await worker.fetch(
        new Request("https://boards.example/boards/alpha"),
        env,
      );
      expect(discovery.status).toBe(200);

      // An unknown board is a 404 for a caller allowed to ask.
      expect((await call("/boards/nope", "DELETE", operator)).status).toBe(404);

      // The operator bearer still manages the directory.
      const patched = await call("/boards/alpha", "PATCH", operator, {
        title: "Alpha Core",
      });
      expect(patched.status).toBe(200);
      const deleted = await call("/boards/alpha", "DELETE", operator);
      expect(deleted.status).toBe(200);
      expect(
        (await call("/boards/alpha/messages", "GET", operator)).status,
      ).toBe(404);
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });

  test("reads, merge-patches, and renames an entry, and the renamed board keeps its messages and files", async () => {
    const d1 = new ShimD1Database(":memory:");
    const cluster = createStorageCluster();
    try {
      await applyDirectoryMigrations(d1);
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "multi-secret",
        BOARD_URL: "https://boards.example",
      };
      const fetchBoard = (
        method: string,
        path: string,
        body?: string,
        headers: Record<string, string> = {},
      ): Promise<Response> =>
        worker.fetch(
          new Request(`https://boards.example${path}`, {
            method,
            headers: {
              authorization: "Bearer multi-secret",
              "content-type": "application/json",
              ...headers,
            },
            ...(body !== undefined ? { body } : {}),
          }),
          env,
        );
      const call = async (...args: Parameters<typeof fetchBoard>) => {
        const response = await fetchBoard(...args);
        return { status: response.status, body: await response.json() };
      };
      const merge = (body: unknown) =>
        call("PATCH", "/boards/alpha", JSON.stringify(body), {
          "content-type": "Application/Merge-Patch+JSON; charset=utf-8",
        });

      const created = (await call(
        "POST",
        "/boards",
        '{"slug":"alpha","title":"Alpha","metadata":{"tier":"core","seats":5}}',
      )) as { status: number; body: { board: { id: string } } };
      expect(created.status).toBe(201);
      await call("POST", "/boards", '{"slug":"beta"}');

      // The entry has its own path, so the board root still answers discovery to everyone.
      expect(await call("GET", "/boards/alpha/admin/entry")).toEqual({
        status: 200,
        body: created.body,
      });
      expect(
        (await fetchBoard("HEAD", "/boards/alpha/admin/entry")).status,
      ).toBe(200);
      const post = await fetchBoard("POST", "/boards/alpha/admin/entry", "{}");
      expect([post.status, post.headers.get("allow")]).toEqual([
        405,
        "GET, HEAD",
      ]);
      expect(await call("GET", "/boards/nope/admin/entry")).toMatchObject({
        status: 404,
        body: { error: { code: "board_not_found" } },
      });
      const anonymous = { authorization: "" };
      expect(
        (
          await fetchBoard(
            "GET",
            "/boards/alpha/admin/entry",
            undefined,
            anonymous,
          )
        ).status,
      ).toBe(401);
      const discovery = await call(
        "GET",
        "/boards/alpha",
        undefined,
        anonymous,
      );
      expect(discovery).toMatchObject({
        status: 200,
        body: { url: "https://boards.example/boards/alpha" },
      });
      expect(discovery.body).not.toHaveProperty("board.metadata");
      expect(await call("GET", "/boards/alpha")).toEqual(discovery);

      // A merge patch merges, and plain JSON replaces.
      expect(
        await merge({ title: "Core", metadata: { seats: null, region: "eu" } }),
      ).toMatchObject({ status: 200, body: { board: { title: "Core" } } });
      const metadata = async () =>
        (
          (await call("GET", "/boards/alpha/admin/entry")).body as {
            board: { metadata: unknown };
          }
        ).board.metadata;
      expect(await metadata()).toEqual({ tier: "core", region: "eu" });
      expect((await merge({ metadata: null })).status).toBe(200);
      expect(await metadata()).toEqual({});
      for (const refused of [
        await merge({ title: null }),
        await merge({ metadata: [1] }),
        await call("PATCH", "/boards/alpha", '{"metadata":null}'),
      ]) {
        expect(refused).toMatchObject({
          status: 400,
          body: { error: { code: "invalid_board" } },
        });
      }
      await merge({ metadata: { tier: "core" } });
      await call("PATCH", "/boards/alpha", '{"metadata":{"v":2}}');
      expect(await metadata()).toEqual({ v: 2 });

      // Give the board a message and a stored file, then rename it.
      expect(
        (
          await call(
            "POST",
            "/boards/alpha/messages",
            '{"channel":"general","text":"keep me"}',
          )
        ).status,
      ).toBe(201);
      const uploaded = (await call(
        "POST",
        "/boards/alpha/attachments?name=keep.txt",
        "keep this file",
        { "content-type": "text/plain" },
      )) as { status: number; body: { attachment: { id: string } } };
      expect(uploaded.status).toBe(201);
      const filePath = `/attachments/${uploaded.body.attachment.id}`;

      expect(
        await call("PATCH", "/boards/alpha", '{"slug":"beta"}'),
      ).toMatchObject({
        status: 409,
        body: { error: { code: "board_exists" } },
      });
      expect(
        await call("PATCH", "/boards/alpha", '{"slug":"gamma"}'),
      ).toMatchObject({
        status: 200,
        body: {
          board: {
            id: created.body.board.id,
            slug: "gamma",
            url: "https://boards.example/boards/gamma",
          },
        },
      });

      for (const path of ["", "/me", "/admin/entry", filePath]) {
        expect((await call("GET", `/boards/alpha${path}`)).status).toBe(404);
      }
      expect(
        await call("GET", "/boards/gamma/messages?channel=general"),
      ).toMatchObject({
        status: 200,
        body: { messages: [{ text: "keep me" }] },
      });
      const download = await fetchBoard("GET", `/boards/gamma${filePath}`);
      expect(download.status).toBe(200);
      expect(await download.text()).toBe("keep this file");
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });

  test("DELETE keeps the directory entry when the storage purge fails, and a retry finishes the delete", async () => {
    const d1 = new ShimD1Database(":memory:");
    const cluster = createStorageCluster();
    try {
      await applyDirectoryMigrations(d1);
      let purgeMode: "throw" | "error-status" | "healthy" = "throw";
      const purgedNames: string[] = [];
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        purgeFor: (name) => async () => {
          if (purgeMode === "throw") throw new Error("durable object down");
          if (purgeMode === "error-status") {
            return Response.json({ error: "overloaded" }, { status: 503 });
          }
          purgedNames.push(name);
          cluster.purge(name);
          return Response.json({ ok: true });
        },
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "multi-secret",
        BOARD_URL: "https://boards.example",
      };
      const headers = {
        authorization: "Bearer multi-secret",
        "content-type": "application/json",
      };
      const call = (
        path: string,
        method: string,
        body?: unknown,
      ): Promise<Response> =>
        worker.fetch(
          new Request(`https://boards.example${path}`, {
            method,
            headers,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          }),
          env,
        );

      const created = await call("/boards", "POST", { slug: "beta" });
      expect(created.status).toBe(201);
      const betaId = ((await created.json()) as { board: { id: string } }).board
        .id;
      expect(
        (
          await call("/boards/beta/messages", "POST", {
            channel: "general",
            text: "still here",
          })
        ).status,
      ).toBe(201);
      await cluster
        .getBoard(betaId)
        .blobs.put("att/one", new Uint8Array([1, 2, 3]), "text/plain");

      for (const mode of ["throw", "error-status"] as const) {
        purgeMode = mode;
        const failed = await call("/boards/beta", "DELETE");
        expect(failed.status).toBe(502);
        expect(
          ((await failed.json()) as { error: { code: string } }).error.code,
        ).toBe("board_purge_failed");

        // The entry and the board's rows are still reachable; only the files, swept
        // before the purge was attempted, are gone.
        const listed = (await (await call("/boards", "GET")).json()) as {
          boards: Array<{ slug: string }>;
        };
        expect(listed.boards.map((b) => b.slug)).toEqual(["beta"]);
        const messages = (await (
          await call("/boards/beta/messages?channel=general", "GET")
        ).json()) as { messages: Array<{ text: string }> };
        expect(messages.messages.map((m) => m.text)).toEqual(["still here"]);
        expect(await cluster.getBoard(betaId).blobs.head("att/one")).toBe(null);
      }

      purgeMode = "healthy";
      const betaBlobs = cluster.blobsFor(betaId);
      const retried = await call("/boards/beta", "DELETE");
      expect(retried.status).toBe(200);
      expect(await retried.json()).toEqual({ ok: true, slug: "beta" });
      // Once to empty the board, once more after the row is gone to catch a late write.
      expect(purgedNames).toEqual([betaId, betaId]);
      expect(await betaBlobs.head("att/one")).toBe(null);
      const after = (await (await call("/boards", "GET")).json()) as {
        boards: Array<{ slug: string }>;
      };
      expect(after.boards).toEqual([]);
      expect((await call("/boards/beta/messages", "GET")).status).toBe(404);
      expect((await call("/boards/beta", "DELETE")).status).toBe(404);
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });

  test("DELETE answers 502 with the board, its rows, and its grants intact when the file sweep fails, and a retry finishes", async () => {
    const d1 = new ShimD1Database(":memory:");
    const cluster = createStorageCluster();
    try {
      await applyDirectoryMigrations(d1);
      const purgedNames: string[] = [];
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        purgeFor: (name) => async () => {
          purgedNames.push(name);
          cluster.purge(name);
          return Response.json({ ok: true });
        },
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "multi-secret",
        BOARD_URL: "https://boards.example",
      };
      const headers = {
        authorization: "Bearer multi-secret",
        "content-type": "application/json",
      };
      const call = (
        path: string,
        method: string,
        body?: unknown,
      ): Promise<Response> =>
        worker.fetch(
          new Request(`https://boards.example${path}`, {
            method,
            headers,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          }),
          env,
        );
      const grantsOf = (id: string): unknown[] =>
        cluster
          .getBoard(id)
          .storage.sql.exec(
            "SELECT id, principals, can FROM grants ORDER BY id",
          )
          .toArray();

      const created = await call("/boards", "POST", { slug: "gamma" });
      expect(created.status).toBe(201);
      const gammaId = ((await created.json()) as { board: { id: string } })
        .board.id;
      expect(
        (
          await call("/boards/gamma/messages", "POST", {
            channel: "general",
            text: "untouched",
          })
        ).status,
      ).toBe(201);
      restrictUsersToRead(cluster.getBoard(gammaId).storage);
      const grantsBefore = grantsOf(gammaId);
      expect(grantsBefore.length).toBeGreaterThan(0);
      const bucket = cluster.blobsFor(gammaId);
      await bucket.put("att/one", new Uint8Array([1, 2, 3]), "text/plain");

      bucket.sweepFails = true;
      const failed = await call("/boards/gamma", "DELETE");
      expect(failed.status).toBe(502);
      expect(
        ((await failed.json()) as { error: { code: string } }).error.code,
      ).toBe("board_purge_failed");
      expect(failed.headers.get("cache-control")).toBe("no-store");

      // The storage purge never ran, so the rows and the narrowed grants are as they were.
      expect(purgedNames).toEqual([]);
      expect(grantsOf(gammaId)).toEqual(grantsBefore);
      const messages = (await (
        await call("/boards/gamma/messages?channel=general", "GET")
      ).json()) as { messages: Array<{ text: string }> };
      expect(messages.messages.map((m) => m.text)).toEqual(["untouched"]);
      const listed = (await (await call("/boards", "GET")).json()) as {
        boards: Array<{ slug: string }>;
      };
      expect(listed.boards.map((b) => b.slug)).toEqual(["gamma"]);

      bucket.sweepFails = false;
      const retried = await call("/boards/gamma", "DELETE");
      expect(retried.status).toBe(200);
      expect(await retried.json()).toEqual({ ok: true, slug: "gamma" });
      expect(await bucket.head("att/one")).toBe(null);
      expect((await call("/boards/gamma/messages", "GET")).status).toBe(404);
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });

  test("DELETE removes the directory row by id, so a board re-created under the slug mid-delete survives", async () => {
    const d1 = new ShimD1Database(":memory:");
    const cluster = createStorageCluster();
    try {
      await applyDirectoryMigrations(d1);
      const directory = createBoardDirectory(d1);
      let recreatedId: string | null = null;
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        purgeFor: (name) => async () => {
          cluster.purge(name);
          if (recreatedId === null) {
            // Another caller deletes the board and creates a new one under the same
            // slug while this delete is still waiting on the purge.
            await directory.deleteById(name);
            recreatedId = (await directory.create({ slug: "delta" })).id;
          }
          return Response.json({ ok: true });
        },
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "multi-secret",
        BOARD_URL: "https://boards.example",
      };
      const headers = {
        authorization: "Bearer multi-secret",
        "content-type": "application/json",
      };
      const call = (
        path: string,
        method: string,
        body?: unknown,
      ): Promise<Response> =>
        worker.fetch(
          new Request(`https://boards.example${path}`, {
            method,
            headers,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          }),
          env,
        );

      const created = await call("/boards", "POST", { slug: "delta" });
      expect(created.status).toBe(201);
      const firstId = ((await created.json()) as { board: { id: string } })
        .board.id;

      const raced = await call("/boards/delta", "DELETE");
      expect(raced.status).toBe(404);
      expect(recreatedId).not.toBe(null);
      expect(recreatedId).not.toBe(firstId);
      const survivor = await directory.getBySlug("delta");
      expect(survivor?.id ?? null).toBe(recreatedId as string | null);

      // With no race, the delete takes the row it looked up.
      const deleted = await call("/boards/delta", "DELETE");
      expect(deleted.status).toBe(200);
      expect(await directory.getBySlug("delta")).toBe(null);
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });

  test("the operator bearer manages the directory even when a board's grants leave it without manage, unless it is narrowed", async () => {
    const d1 = new ShimD1Database(":memory:");
    const cluster = createStorageCluster();
    try {
      await applyDirectoryMigrations(d1);
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "multi-secret",
        BOARD_URL: "https://boards.example",
      };
      const operator = {
        authorization: "Bearer multi-secret",
        "content-type": "application/json",
      };
      const call = (
        path: string,
        method: string,
        headers: Record<string, string>,
        body?: unknown,
      ): Promise<Response> =>
        worker.fetch(
          new Request(`https://boards.example${path}`, {
            method,
            headers,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          }),
          env,
        );

      const created = await call("/boards", "POST", operator, {
        slug: "tenant",
      });
      expect(created.status).toBe(201);
      const tenantId = ((await created.json()) as { board: { id: string } })
        .board.id;
      expect((await call("/boards/tenant/me", "GET", operator)).status).toBe(
        200,
      );
      expect((await call("/me", "GET", operator)).status).toBe(200);
      // Both the root board and the tenant board now grant everyone, the operator
      // included, nothing beyond `read`.
      for (const name of ["general", tenantId]) {
        cluster
          .getBoard(name)
          .storage.sql.exec(
            "UPDATE grants SET can = ? WHERE id = 1",
            JSON.stringify({ "*": ["read"] }),
          );
      }

      // The grants really do deny the operator: the grant-checked admin surface refuses it.
      const admin = await call("/boards/tenant/admin/health", "GET", operator);
      expect(admin.status).toBe(403);

      // A narrowed bearer is still refused everywhere on the directory.
      const narrowed = { ...operator, "x-board-can": "*=all" };
      expect((await call("/boards", "GET", narrowed)).status).toBe(403);
      expect((await call("/boards/tenant", "DELETE", narrowed)).status).toBe(
        403,
      );
      expect(
        (
          await call("/boards/tenant", "DELETE", {
            ...operator,
            "x-board-scope": "read",
          })
        ).status,
      ).toBe(403);

      // The un-narrowed bearer can still list, create, retitle, and delete.
      const listed = await call("/boards", "GET", operator);
      expect(listed.status).toBe(200);
      expect(
        (
          (await listed.json()) as { boards: Array<{ slug: string }> }
        ).boards.map((b) => b.slug),
      ).toEqual(["tenant"]);
      expect(
        (await call("/boards", "POST", operator, { slug: "second" })).status,
      ).toBe(201);
      expect(
        (await call("/boards/tenant", "PATCH", operator, { title: "Tenant" }))
          .status,
      ).toBe(200);
      const deleted = await call("/boards/tenant", "DELETE", operator);
      expect(deleted.status).toBe(200);
      expect((await call("/boards/tenant/me", "GET", operator)).status).toBe(
        404,
      );
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });

  test("the inspect board switcher is rendered only for a caller who may list the directory", async () => {
    const nowMs = Date.now();
    const access = await createAccessFixture(nowMs);
    const d1 = new ShimD1Database(":memory:");
    const cluster = createStorageCluster();
    try {
      await applyDirectoryMigrations(d1);
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        jwksFetch: access.jwksFetch,
        now: () => nowMs,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "multi-secret",
        BOARD_URL: "https://boards.example",
        CF_ACCESS_TEAM_DOMAIN: "acme.cloudflareaccess.com",
        CF_ACCESS_AUD: "aud-e2e",
      };
      const operator = {
        authorization: "Bearer multi-secret",
        "content-type": "application/json",
      };
      const person = { cookie: `CF_Authorization=${access.humanJwt}` };
      const call = (
        path: string,
        method: string,
        headers: Record<string, string>,
        body?: unknown,
      ): Promise<Response> =>
        worker.fetch(
          new Request(`https://boards.example${path}`, {
            method,
            headers,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          }),
          env,
        );
      const page = async (
        path: string,
        headers: Record<string, string>,
      ): Promise<string> => {
        const response = await call(path, "GET", headers);
        expect(`${path} ${response.status}`).toBe(`${path} 200`);
        return response.text();
      };
      const switcher = '<details class="bw-switcher">';

      for (const slug of ["alpha", "secret-project"]) {
        expect(
          (await call("/boards", "POST", operator, { slug, title: slug }))
            .status,
        ).toBe(201);
      }
      expect((await call("/me", "GET", operator)).status).toBe(200);

      // Under the default grants the person manages the root board, so may list boards.
      for (const path of ["/inspect/", "/boards/alpha/inspect/"]) {
        const html = await page(path, person);
        expect(html).toContain(switcher);
        expect(html).toContain("secret-project");
      }

      restrictUsersToRead(cluster.getBoard("general").storage);
      expect((await call("/boards", "GET", person)).status).toBe(403);

      // Read-only now: the pages still load, without the directory in them.
      for (const path of ["/inspect/", "/boards/alpha/inspect/"]) {
        const html = await page(path, person);
        expect(html).not.toContain(switcher);
        expect(html).not.toContain("secret-project");
      }

      // A narrowed bearer could not list the directory either.
      for (const path of ["/inspect/", "/boards/alpha/inspect/"]) {
        const html = await page(path, { ...operator, "x-board-can": "*=read" });
        expect(html).not.toContain(switcher);
        expect(html).not.toContain("secret-project");
      }

      // The operator bearer still sees it.
      for (const path of ["/inspect/", "/boards/alpha/inspect/"]) {
        const html = await page(path, operator);
        expect(html).toContain(switcher);
        expect(html).toContain("secret-project");
      }
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });

  test("a junk Authorization header does not excuse a cookie-authenticated directory mutation from the same-origin check", async () => {
    const nowMs = Date.now();
    const access = await createAccessFixture(nowMs);
    const d1 = new ShimD1Database(":memory:");
    const cluster = createStorageCluster();
    try {
      await applyDirectoryMigrations(d1);
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        jwksFetch: access.jwksFetch,
        now: () => nowMs,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "multi-secret",
        BOARD_URL: "https://boards.example",
        CF_ACCESS_TEAM_DOMAIN: "acme.cloudflareaccess.com",
        CF_ACCESS_AUD: "aud-e2e",
      };
      const post = (
        slug: string,
        headers: Record<string, string>,
      ): Promise<Response> =>
        worker.fetch(
          new Request("https://boards.example/boards", {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body: JSON.stringify({ slug }),
          }),
          env,
        );
      const cookie = `CF_Authorization=${access.humanJwt}`;

      const attempts: Array<Record<string, string>> = [
        { cookie, authorization: "Bearer x" },
        { cookie, authorization: "Bearer x", origin: "https://evil.example" },
        {
          cookie,
          authorization: "Bearer x",
          origin: "https://boards.example",
          "sec-fetch-site": "cross-site",
        },
        { cookie },
        // The Access edge copies a browser session into this header, so it earns no exemption.
        { "cf-access-jwt-assertion": access.humanJwt },
      ];
      for (const headers of attempts) {
        const refused = await post("forged", headers);
        expect(refused.status).toBe(403);
        const body = (await refused.json()) as {
          error: { code: string; message: string };
        };
        expect(body.error.code).toBe("forbidden");
        expect(body.error.message).toContain("same-origin");
      }
      const directory = createBoardDirectory(d1);
      expect(await directory.getBySlug("forged")).toBe(null);

      // The same session, same-origin, is allowed (default grants give it manage).
      const allowed = await post("legit", {
        cookie,
        authorization: "Bearer x",
        origin: "https://boards.example",
        "sec-fetch-site": "same-origin",
      });
      expect(allowed.status).toBe(201);
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });

  test("a direct upload without a usable Content-Length answers 411 and stores nothing", async () => {
    const d1 = new ShimD1Database(":memory:");
    const cluster = createStorageCluster();
    try {
      await applyDirectoryMigrations(d1);
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        verifyUploadTicket: async (name, id, token) =>
          handleUploadTicketRequest(cluster.getBoard(name).storage, {
            id,
            token,
          }),
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "multi-secret",
        BOARD_URL: "https://boards.example",
      };
      const payload = new TextEncoder().encode("bytes of unknown length");
      const started = await worker.fetch(
        new Request("https://boards.example/attachments/uploads", {
          method: "POST",
          headers: {
            authorization: "Bearer multi-secret",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: "notes.bin",
            type: "application/octet-stream",
            size: payload.byteLength,
          }),
        }),
        env,
      );
      expect(started.status).toBe(200);
      const ticket = (await started.json()) as {
        id: string;
        url: string;
        headers: Record<string, string>;
      };
      const blobs = cluster.getBoard("general").blobs;
      const streamOf = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        });

      const lengths: Array<string | null> = [null, "abc", "-1", "1.5"];
      for (const length of lengths) {
        const request = new Request(ticket.url, {
          method: "PUT",
          headers: ticket.headers,
          body: streamOf(payload),
        });
        if (length === null) request.headers.delete("content-length");
        else request.headers.set("content-length", length);
        const refused = await worker.fetch(request, env);
        expect(`${length} ${refused.status}`).toBe(`${length} 411`);
        expect(
          ((await refused.json()) as { error: { code: string } }).error.code,
        ).toBe("length_required");
        expect(await blobs.head(dataKey(ticket.id))).toBe(null);
      }

      // The same ticket still works once the length is declared.
      const stored = await worker.fetch(
        new Request(ticket.url, {
          method: "PUT",
          headers: {
            ...ticket.headers,
            "content-length": String(payload.byteLength),
          },
          body: payload,
        }),
        env,
      );
      expect(stored.status).toBe(200);
      expect((await blobs.head(dataKey(ticket.id)))?.size).toBe(
        payload.byteLength,
      );
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });

  test("a direct upload never replaces or deletes the bytes another PUT stored on its ticket", async () => {
    const d1 = new ShimD1Database(":memory:");
    const cluster = createStorageCluster();
    try {
      await applyDirectoryMigrations(d1);
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        verifyUploadTicket: async (name, id, token) =>
          handleUploadTicketRequest(cluster.getBoard(name).storage, {
            id,
            token,
          }),
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "multi-secret",
        BOARD_URL: "https://boards.example",
      };
      const post = async (path: string, body: unknown): Promise<unknown> => {
        const response = await worker.fetch(
          new Request(`https://boards.example${path}`, {
            method: "POST",
            headers: {
              authorization: "Bearer multi-secret",
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          }),
          env,
        );
        expect(`${path} ${response.ok}`).toBe(`${path} true`);
        return response.json();
      };
      const blobs = cluster.getBoard("general").blobs;
      const stored = async (id: string): Promise<string | null> => {
        const found = await blobs.get(dataKey(id));
        return found === null
          ? null
          : new TextDecoder().decode(await readAllBytes(found.data));
      };
      const encode = (text: string) => new TextEncoder().encode(text);

      // How the slow PUT ends, before and after the upload is finished.
      const endings: Array<{
        how: string;
        end: (body: ReadableStreamDefaultController<Uint8Array>) => void;
        status: number | "throws";
      }> = [
        { how: "short", end: (body) => body.close(), status: 400 },
        {
          how: "other bytes",
          end: (body) => {
            body.enqueue(encode("low!"));
            body.close();
          },
          status: 409,
        },
        {
          how: "dropped",
          end: (body) => body.error(new Error("connection lost")),
          status: "throws",
        },
      ];
      for (const finishedFirst of [true, false]) {
        for (const { how, end, status } of endings) {
          const label = `${how}, ${finishedFirst ? "after" : "before"} finish`;
          const ticket = (await post("/attachments/uploads", {
            name: "notes.txt",
            type: "text/plain",
            size: 5,
          })) as { id: string; url: string; headers: Record<string, string> };
          const put = (body: BodyInit): Promise<Response> =>
            worker.fetch(
              new Request(ticket.url, {
                method: "PUT",
                headers: { ...ticket.headers, "content-length": "5" },
                body,
              }),
              env,
            );
          const reading = Promise.withResolvers<void>();
          let slowBody!: ReadableStreamDefaultController<Uint8Array>;
          const slow = put(
            new ReadableStream<Uint8Array>(
              {
                start(controller) {
                  slowBody = controller;
                },
                // Pulled only once the store reads, so the ticket has been checked.
                pull() {
                  reading.resolve();
                },
              },
              { highWaterMark: 0 },
            ),
          ).then(
            (response) => response.status,
            () => "throws" as const,
          );
          await reading.promise;
          slowBody.enqueue(encode("s"));

          expect((await put("quick")).status).toBe(200);
          const finish = () => post(`/attachments/uploads/${ticket.id}`, {});
          if (finishedFirst) await finish();
          end(slowBody);
          expect(`${label}: ${await slow}`).toBe(`${label}: ${status}`);
          expect(`${label}: ${await stored(ticket.id)}`).toBe(
            `${label}: quick`,
          );
          if (!finishedFirst) await finish();
        }
      }

      // A PUT that failed leaves nothing in the way of the next one.
      const ticket = (await post("/attachments/uploads", {
        name: "notes.txt",
        type: "text/plain",
        size: 5,
      })) as { id: string; url: string; headers: Record<string, string> };
      for (const [body, status] of [
        ["bad", 400],
        ["right", 200],
      ] as const) {
        const response = await worker.fetch(
          new Request(ticket.url, {
            method: "PUT",
            headers: { ...ticket.headers, "content-length": "5" },
            body,
          }),
          env,
        );
        expect(`${body} ${response.status}`).toBe(`${body} ${status}`);
      }
      expect(await stored(ticket.id)).toBe("right");
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });

  test("directory routes refuse an oversized JSON body", async () => {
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
      const oversized = await worker.fetch(
        new Request("https://boards.example/boards", {
          method: "POST",
          headers: {
            authorization: "Bearer multi-secret",
            "content-type": "application/json",
          },
          body: JSON.stringify({ slug: "big", title: "x".repeat(300 * 1024) }),
        }),
        env,
      );
      expect(oversized.status).toBe(413);
      expect(
        ((await oversized.json()) as { error: { code: string } }).error.code,
      ).toBe("too_large");
      expect(oversized.headers.get("cache-control")).toBe("no-store");
      expect(oversized.headers.get("x-content-type-options")).toBe("nosniff");
      const listed = (await (
        await worker.fetch(
          new Request("https://boards.example/boards", {
            headers: { authorization: "Bearer multi-secret" },
          }),
          env,
        )
      ).json()) as { boards: unknown[] };
      expect(listed.boards).toEqual([]);
    } finally {
      d1.close();
    }
  });
});
