import { describe, expect, test } from "bun:test";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBackend } from "../src/backend.ts";
import type { CfBinding } from "../src/cf.ts";
import { handleBackendRequest, type BackendRequest } from "../src/do/core.ts";
import { createWorkerHandler } from "../../../templates/worker/src/worker.ts";

const newestSourceMtimeMs = (dir: string): number => {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestSourceMtimeMs(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      newest = Math.max(newest, statSync(full).mtimeMs);
    }
  }
  return newest;
};

describe("boardwalk-cf dist freshness for workspace templates", () => {
  test("packages/boardwalk-cf/dist/index.js is built and not older than src/", () => {
    const pkgDir = fileURLToPath(
      new URL("..", import.meta.url) as unknown as string,
    );
    const distIndex = join(pkgDir, "dist", "index.js");
    const distMtime = statSync(distIndex).mtimeMs;
    const srcMtime = newestSourceMtimeMs(join(pkgDir, "src"));
    expect(distMtime).toBeGreaterThanOrEqual(srcMtime);
  });
});

/**
 * In-process Durable Object namespace backed by real SQLite-shimmed backends,
 * one per resolved board name. Crosses the same JSON fetch boundary as
 * `BoardBackendDO.fetch()` so tests exercise `cf()`, `board()`, and the real
 * storage core with zero mocks.
 */
const createInProcessNamespace = () => {
  const backends = new Map<string, ReturnType<typeof createBackend>>();
  const resolvedNames: string[] = [];

  const getBackend = (name: string) => {
    let backend = backends.get(name);
    if (!backend) {
      backend = createBackend();
      backends.set(name, backend);
    }
    return backend;
  };

  const binding: CfBinding = {
    idFromName(name: string) {
      resolvedNames.push(name);
      return { name };
    },
    get(id: unknown) {
      const { name } = id as { name: string };
      const backend = getBackend(name);
      return {
        async fetch(_url: string, init?: { body?: string }) {
          const parsed = JSON.parse(init?.body ?? "{}") as BackendRequest;
          const answer = await handleBackendRequest(backend, parsed);
          return Response.json(answer, {
            status: answer.ok ? 200 : answer.status,
          });
        },
      };
    },
  };

  return { binding, resolvedNames };
};

describe("worker template fetch handler authentication", () => {
  test("fails closed with 401 and WWW-Authenticate: Bearer on missing or blank BOARD_TOKEN", async () => {
    const { binding } = createInProcessNamespace();
    const handler = createWorkerHandler();

    for (const token of [undefined, "", "   \t\n "]) {
      const response = await handler.fetch(
        new Request("https://board.test/tasks", {
          headers: { authorization: "Bearer some-token" },
        }),
        { BOARD: binding, BOARD_TOKEN: token, BOARD_URL: "https://board.test" },
      );
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
    }
  });

  test("fails closed with 401 and WWW-Authenticate: Bearer on missing, wrong, or non-Bearer credentials", async () => {
    const { binding } = createInProcessNamespace();
    const handler = createWorkerHandler();
    const env = {
      BOARD: binding,
      BOARD_TOKEN: "expected-secret",
      BOARD_URL: "https://board.test",
    };

    const invalidHeaders: Array<string | null> = [
      null,
      "",
      "   ",
      "Basic ZXhwZWN0ZWQtc2VjcmV0",
      "Token expected-secret",
      "Bearer",
      "Bearer   ",
      "Bearerexpected-secret",
      "Bearer wrong-secret",
      "Bearer expected-secre",
      "Bearer expected-secret-2",
    ];

    for (const authHeader of invalidHeaders) {
      const headers = new Headers();
      if (authHeader !== null) headers.set("authorization", authHeader);
      const response = await handler.fetch(
        new Request("https://board.test/tasks", { headers }),
        env,
      );
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
    }
  });

  test("accepts Bearer and case-insensitive bearer schemes, trims outer BOARD_TOKEN whitespace, and authenticates as operator", async () => {
    const { binding } = createInProcessNamespace();
    const handler = createWorkerHandler();
    const env = {
      BOARD: binding,
      BOARD_TOKEN: "  expected-secret\n",
      BOARD_URL: "https://board.test",
    };

    for (const authHeader of [
      "Bearer expected-secret",
      "bearer expected-secret",
      "BEARER expected-secret",
      "BeArEr   expected-secret",
      "BeArEr\texpected-secret",
    ]) {
      const response = await handler.fetch(
        new Request("https://board.test/me", {
          headers: { authorization: authHeader },
        }),
        env,
      );
      expect(response.status).toBe(200);
      const me = (await response.json()) as { id?: string; handle?: string };
      expect(me.handle).toBe("operator");
    }
  });
});

describe("worker template per-request env handling", () => {
  test("reflects BOARD_TOKEN rotation immediately on the same handler instance", async () => {
    const { binding } = createInProcessNamespace();
    const handler = createWorkerHandler();

    const first = await handler.fetch(
      new Request("https://board.test/tasks", {
        headers: { authorization: "Bearer secret-v1" },
      }),
      {
        BOARD: binding,
        BOARD_TOKEN: "secret-v1",
        BOARD_URL: "https://board.test",
      },
    );
    expect(first.status).toBe(200);

    // Rotate secret: old token is rejected immediately.
    const oldRejected = await handler.fetch(
      new Request("https://board.test/tasks", {
        headers: { authorization: "Bearer secret-v1" },
      }),
      {
        BOARD: binding,
        BOARD_TOKEN: "secret-v2",
        BOARD_URL: "https://board.test",
      },
    );
    expect(oldRejected.status).toBe(401);
    expect(oldRejected.headers.get("www-authenticate")).toBe("Bearer");

    // New token is accepted immediately.
    const rotatedAccepted = await handler.fetch(
      new Request("https://board.test/tasks", {
        headers: { authorization: "bearer secret-v2" },
      }),
      {
        BOARD: binding,
        BOARD_TOKEN: "secret-v2",
        BOARD_URL: "https://board.test",
      },
    );
    expect(rotatedAccepted.status).toBe(200);

    // Removing the secret fails closed immediately.
    const removedSecret = await handler.fetch(
      new Request("https://board.test/tasks", {
        headers: { authorization: "Bearer secret-v2" },
      }),
      {
        BOARD: binding,
        BOARD_TOKEN: undefined,
        BOARD_URL: "https://board.test",
      },
    );
    expect(removedSecret.status).toBe(401);
    expect(removedSecret.headers.get("www-authenticate")).toBe("Bearer");
  });

  test("resolves distinct Durable Object identities when BOARD_NAME changes across requests", async () => {
    const { binding, resolvedNames } = createInProcessNamespace();
    const handler = createWorkerHandler();

    const postTo = (boardName: string | undefined, text: string) =>
      handler.fetch(
        new Request("https://board.test/messages", {
          method: "POST",
          headers: {
            authorization: "Bearer shared-secret",
            "content-type": "application/json",
          },
          body: JSON.stringify({ channel: "dev", text }),
        }),
        {
          BOARD: binding,
          BOARD_TOKEN: "shared-secret",
          BOARD_NAME: boardName,
          BOARD_URL: "https://board.test",
        },
      );

    const readFrom = (boardName: string | undefined, authHeader?: string) => {
      const headers = new Headers();
      if (authHeader !== undefined) headers.set("authorization", authHeader);
      return handler.fetch(
        new Request("https://board.test/messages?channel=dev", { headers }),
        {
          BOARD: binding,
          BOARD_TOKEN: "shared-secret",
          BOARD_NAME: boardName,
          BOARD_URL: "https://board.test",
        },
      );
    };

    const alphaPost = await postTo("  alpha  ", "hello alpha");
    expect(alphaPost.status).toBe(201);

    const defaultPost = await postTo(undefined, "hello general");
    expect(defaultPost.status).toBe(201);

    // Read back from alpha, beta (empty), and blank/empty BOARD_NAME (defaults to general).
    const readAlpha = await readFrom("alpha", "Bearer shared-secret");
    expect(readAlpha.status).toBe(200);
    const alphaBody = (await readAlpha.json()) as {
      messages: Array<{ text: string }>;
    };
    expect(alphaBody.messages.map((m) => m.text)).toEqual(["hello alpha"]);

    const readBeta = await readFrom("beta", "Bearer shared-secret");
    expect(readBeta.status).toBe(200);
    const betaBody = (await readBeta.json()) as {
      messages: Array<{ text: string }>;
    };
    expect(betaBody.messages).toEqual([]);

    const readBlank = await readFrom("   ", "Bearer shared-secret");
    expect(readBlank.status).toBe(200);
    const blankBody = (await readBlank.json()) as {
      messages: Array<{ text: string }>;
    };
    expect(blankBody.messages.map((m) => m.text)).toEqual(["hello general"]);

    const readEmpty = await readFrom("", "Bearer shared-secret");
    expect(readEmpty.status).toBe(200);
    const emptyBody = (await readEmpty.json()) as {
      messages: Array<{ text: string }>;
    };
    expect(emptyBody.messages.map((m) => m.text)).toEqual(["hello general"]);

    expect(resolvedNames).toEqual([
      "alpha",
      "general",
      "alpha",
      "beta",
      "general",
      "general",
    ]);

    // Verify unauthenticated read still rejects even with BOARD_NAME set.
    const unauthed = await readFrom("alpha");
    expect(unauthed.status).toBe(401);
    expect(unauthed.headers.get("www-authenticate")).toBe("Bearer");
  });

  test("switches cleanly between distinct env.BOARD bindings on the same handler instance", async () => {
    const namespaceA = createInProcessNamespace();
    const namespaceB = createInProcessNamespace();
    const handler = createWorkerHandler();

    const postA = await handler.fetch(
      new Request("https://board.test/messages", {
        method: "POST",
        headers: {
          authorization: "Bearer shared-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({ channel: "dev", text: "only in namespace A" }),
      }),
      {
        BOARD: namespaceA.binding,
        BOARD_TOKEN: "shared-secret",
        BOARD_NAME: "general",
        BOARD_URL: "https://board.test",
      },
    );
    expect(postA.status).toBe(201);

    const readA = await handler.fetch(
      new Request("https://board.test/messages?channel=dev", {
        headers: { authorization: "Bearer shared-secret" },
      }),
      {
        BOARD: namespaceA.binding,
        BOARD_TOKEN: "shared-secret",
        BOARD_NAME: "general",
        BOARD_URL: "https://board.test",
      },
    );
    expect(readA.status).toBe(200);
    const bodyA = (await readA.json()) as {
      messages: Array<{ text: string }>;
    };
    expect(bodyA.messages.map((m) => m.text)).toEqual(["only in namespace A"]);

    const readB = await handler.fetch(
      new Request("https://board.test/messages?channel=dev", {
        headers: { authorization: "Bearer shared-secret" },
      }),
      {
        BOARD: namespaceB.binding,
        BOARD_TOKEN: "shared-secret",
        BOARD_NAME: "general",
        BOARD_URL: "https://board.test",
      },
    );
    expect(readB.status).toBe(200);
    const bodyB = (await readB.json()) as {
      messages: Array<{ text: string }>;
    };
    expect(bodyB.messages).toEqual([]);
  });

  test("forwards BOARD_URL to board({ url }) per request", async () => {
    const { binding } = createInProcessNamespace();
    const handler = createWorkerHandler();

    const first = await handler.fetch(new Request("https://internal.local/"), {
      BOARD: binding,
      BOARD_TOKEN: "secret",
      BOARD_URL: "https://one.board.example",
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { url?: string };
    expect(firstBody.url).toBe("https://one.board.example");

    const second = await handler.fetch(new Request("https://internal.local/"), {
      BOARD: binding,
      BOARD_TOKEN: "secret",
      BOARD_URL: "  https://two.board.example  ",
    });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as { url?: string };
    expect(secondBody.url).toBe("https://two.board.example");

    const fallback = await handler.fetch(
      new Request("https://origin.board.example/"),
      {
        BOARD: binding,
        BOARD_TOKEN: "secret",
        BOARD_URL: "   ",
      },
    );
    expect(fallback.status).toBe(200);
    const fallbackBody = (await fallback.json()) as { url?: string };
    expect(fallbackBody.url).toBe("https://origin.board.example");
  });
});
