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

      // Unknown board returns 404 board_not_found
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
});
