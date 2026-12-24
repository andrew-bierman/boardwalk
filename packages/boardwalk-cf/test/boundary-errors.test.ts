import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { Backend } from "@vercel/board";
import { HttpError } from "@vercel/board";
import { createBackend } from "../src/backend.ts";
import { cf } from "../src/cf.ts";
import type { CfBinding } from "../src/cf.ts";
import {
  handleBackendRequest,
  isStorageFull,
  storageFromContext,
} from "../src/do/core.ts";
import { ShimStorage } from "../src/storage/shim.ts";
import { BoardStore } from "../src/store/store.ts";

const SELF_CALLER = { self: null, origin: {} } as const;

const throwing = (error: unknown): Backend => ({
  ...createBackend(),
  discovery: async () => {
    throw error;
  },
});

const ask = (backend: Backend) =>
  handleBackendRequest(backend, {
    method: "discovery",
    caller: SELF_CALLER,
    input: {},
  });

describe("backend errors at the Durable Object boundary", () => {
  const spies: Array<{ mockRestore(): void }> = [];
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  test("an unknown failure is logged with its method and answered with a fixed message", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => undefined);
    spies.push(logged);
    const failure = new Error("secret detail from the engine");

    const answer = await ask(throwing(failure));

    expect(answer).toEqual({
      ok: false,
      status: 500,
      code: "internal",
      message: "internal backend error",
    });
    expect(logged).toHaveBeenCalledTimes(1);
    const args = logged.mock.calls[0] ?? [];
    expect(args).toContain("discovery");
    expect(args).toContain(failure);
  });

  test("a refusal the protocol names is not logged as a failure", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => undefined);
    spies.push(logged);
    const answer = await ask(
      throwing(new HttpError(409, "conflict", "already there")),
    );
    expect(answer).toMatchObject({ ok: false, status: 409, code: "conflict" });
    expect(logged).not.toHaveBeenCalled();
  });

  test("a full database answers a typed storage_full error, by code, by message, or wrapped", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => undefined);
    spies.push(logged);
    const byCode = Object.assign(new Error("write failed"), {
      code: "SQLITE_FULL",
    });
    const byMessage = new Error("database or disk is full: SQLITE_FULL");
    const wrapped = new Error("Failed query: insert into messages", {
      cause: byMessage,
    });

    for (const failure of [byCode, byMessage, wrapped]) {
      expect(isStorageFull(failure)).toBe(true);
      const answer = await ask(throwing(failure));
      expect(answer).toMatchObject({
        ok: false,
        status: 507,
        code: "storage_full",
      });
      expect(JSON.stringify(answer)).not.toContain("insert into");
    }
    expect(isStorageFull(new Error("no such column: x"))).toBe(false);
    expect(isStorageFull("database or disk is full")).toBe(false);
    expect(isStorageFull(null)).toBe(false);
  });
});

/**
 * The same SQLite engine with a runtime-style transaction: it commits whatever
 * the callback returns, promise or not, and rolls back only on a throw. The
 * adapter over it must do the refusing.
 */
class LooseRuntimeStorage extends ShimStorage {
  override transactionSync<T>(callback: () => T): T {
    this.sql.exec("BEGIN");
    try {
      const result = callback();
      this.sql.exec("COMMIT");
      return result;
    } catch (error) {
      this.sql.exec("ROLLBACK");
      throw error;
    }
  }
}

describe("the Durable Object storage adapter", () => {
  test("refuses an async transaction callback even when the runtime would accept it", () => {
    const runtime = new LooseRuntimeStorage(":memory:");
    try {
      const storage = storageFromContext({ storage: runtime });
      storage.sql.exec("CREATE TABLE t (v INTEGER NOT NULL)");
      expect(() =>
        storage.transactionSync(() => {
          storage.sql.exec("INSERT INTO t (v) VALUES (?)", 1);
          return Promise.resolve();
        }),
      ).toThrow(/synchronous/);
      // The adapter's refusal threw inside the callback, so the write is gone.
      expect(storage.sql.exec("SELECT v FROM t").toArray()).toEqual([]);
      expect(
        storage.transactionSync(() => {
          storage.sql.exec("INSERT INTO t (v) VALUES (?)", 2);
          return 7;
        }),
      ).toBe(7);
      expect(storage.sql.exec("SELECT v FROM t").toArray()).toEqual([{ v: 2 }]);
    } finally {
      runtime.close();
    }
  });
});

/** Records the most parameters any one statement bound. */
class BindingCountStorage extends ShimStorage {
  maxBindings = 0;

  constructor() {
    super(":memory:");
    const exec = this.sql.exec.bind(this.sql);
    this.sql.exec = (query, ...bindings) => {
      this.maxBindings = Math.max(this.maxBindings, bindings.length);
      return exec(query, ...bindings);
    };
  }
}

describe("statement parameter limits", () => {
  test("reading many thread states binds one parameter, not one per id", () => {
    const storage = new BindingCountStorage();
    const store = new BoardStore(storage);
    try {
      const ids: string[] = [];
      for (let index = 0; index < 150; index++) {
        const made = store.post({
          channel: "dev",
          text: `thread ${index}`,
          author: {
            by: { actor: "agent:ada", principal: "prj_run", profile: null },
            view: null,
          },
        });
        if (!made.ok) throw new Error("fixture post failed");
        ids.push(made.value.id);
      }
      storage.maxBindings = 0;
      const states = store.getThreadStates([...ids, "not-a-ref"]);
      expect(states.size).toBe(150);
      expect(states.get(ids[149] ?? "")).toEqual({
        channel: "dev",
        deleted: false,
      });
      expect(storage.maxBindings).toBeLessThanOrEqual(100);
      expect(storage.maxBindings).toBe(1);
    } finally {
      store.close();
    }
  });
});

describe("transport failures through cf()", () => {
  const caller = { self: null, origin: {} };
  const bindingFor = (fetch: CfBinding["get"]): CfBinding => ({
    idFromName: (name) => ({ name }),
    get: fetch,
  });

  const failure = async (attempt: Promise<unknown>): Promise<unknown> => {
    try {
      await attempt;
    } catch (error) {
      return error;
    }
    throw new Error("expected the call to fail");
  };

  test("a rejected stub.fetch is a retryable 503, never an opaque 500", async () => {
    const proxy = cf(
      bindingFor(() => ({
        fetch: async () => {
          throw new Error("Durable Object reset because its code was updated");
        },
      })),
      { name: "dev" },
    );
    const error = await failure(
      proxy.discovery(caller, {}, new AbortController().signal),
    );
    expect(error).toBeInstanceOf(HttpError);
    const http = error as HttpError;
    expect(http.status).toBe(503);
    expect(http.code).toBe("do_transport_error");
    expect(http.retryAfter).toBe(1);
    expect(http.message).not.toContain("code was updated");
  });

  test("a non-JSON body is a retryable 503 whatever status carried it", async () => {
    for (const status of [200, 500]) {
      const proxy = cf(
        bindingFor(() => ({
          fetch: async () => new Response("overloaded", { status }),
        })),
        { name: "dev" },
      );
      const error = await failure(
        proxy.discovery(caller, {}, new AbortController().signal),
      );
      const http = error as HttpError;
      expect(http.status).toBe(503);
      expect(http.retryAfter).toBe(1);
      expect(http.message).not.toContain("overloaded");
    }
  });

  test("a caller's abort comes back as the signal's own reason, whatever the runtime rejected with", async () => {
    const reason = new DOMException("client went away", "AbortError");
    const controller = new AbortController();
    controller.abort(reason);
    const proxy = cf(
      bindingFor(() => ({
        fetch: async () => {
          throw new Error("a different object than the reason");
        },
      })),
      { name: "dev" },
    );
    const error = await failure(proxy.discovery(caller, {}, controller.signal));
    expect(error).toBe(reason);
  });

  test("an AbortError the caller did not cause is a transport failure, not a disconnect", async () => {
    const proxy = cf(
      bindingFor(() => ({
        fetch: async () => {
          throw new DOMException("the runtime gave up", "AbortError");
        },
      })),
      { name: "dev" },
    );
    const error = await failure(
      proxy.discovery(caller, {}, new AbortController().signal),
    );
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(503);
  });
});
