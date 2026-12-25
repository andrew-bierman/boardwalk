import { describe, expect, test } from "bun:test";
import {
  HttpError,
  type Backend,
  type Caller,
  type Method,
  type SelfCaller,
  type VerifiedCaller,
} from "@vercel/board";
import { compileAccess } from "@vercel/board/access";
import { createBackend } from "../backend.ts";
import { WAITER_DEFAULTS } from "../events/waiters.ts";
import { ShimStorage } from "../storage/shim.ts";
import {
  createDoBackend,
  handleAlarm,
  handleBackendRequest,
  isBackendRequest,
  rehydrateCaller,
  serializeCaller,
  storageFromContext,
  type BackendRequest,
  type DoStorageContext,
} from "./core.ts";

const SELF_CALLER: SelfCaller = { self: null, origin: {} };

const makeVerifiedCaller = (expiresAt: Date | null): VerifiedCaller => ({
  identity: {
    principal: {
      id: "vercel:user:alice",
      kind: "person",
      handle: "alice",
      access: compileAccess({ "dev/": ["read", "post"] }),
      expiresAt,
    },
    author: {
      actor: "vercel:user:alice",
      principal: "vercel:user:alice",
      profile: null,
    },
    actor: {
      id: "vercel:user:alice",
      kind: "person",
      handle: "alice",
      name: "Alice",
      avatar: null,
    },
  },
  origin: {},
});

describe("serializeCaller / rehydrateCaller", () => {
  test("SelfCaller round-trips across JSON unchanged", () => {
    const caller: SelfCaller = {
      self: "bot",
      can: "dev/=read",
      origin: {},
    };
    const wire = JSON.parse(JSON.stringify(serializeCaller(caller))) as Caller;
    expect(rehydrateCaller(wire)).toEqual(caller);
  });

  test("VerifiedCaller restores Access methods and Date expiresAt across JSON", () => {
    const expiresAt = new Date("2027-06-15T12:34:56.000Z");
    const caller = makeVerifiedCaller(expiresAt);
    const wire = JSON.parse(JSON.stringify(serializeCaller(caller))) as Caller;

    const restored = rehydrateCaller(wire);
    expect("identity" in restored).toBe(true);
    if (!("identity" in restored)) throw new Error("expected VerifiedCaller");

    expect(restored.identity.principal.expiresAt).toBeInstanceOf(Date);
    expect(restored.identity.principal.expiresAt?.toISOString()).toBe(
      expiresAt.toISOString(),
    );
    expect(restored.identity.principal.access.can("read", "dev")).toBe(true);
    expect(restored.identity.principal.access.can("post", "dev")).toBe(true);
    expect(restored.identity.principal.access.can("manage", "dev")).toBe(false);
    expect(restored.identity.principal.access.readable("ops")).toBe(false);
    expect(restored.identity.principal.access.summary()).toEqual({
      "dev/": ["read", "post"],
    });
  });

  test("VerifiedCaller preserves null expiresAt across JSON", () => {
    const caller = makeVerifiedCaller(null);
    const wire = JSON.parse(JSON.stringify(serializeCaller(caller))) as Caller;
    const restored = rehydrateCaller(wire);
    expect("identity" in restored).toBe(true);
    if (!("identity" in restored)) throw new Error("expected VerifiedCaller");
    expect(restored.identity.principal.expiresAt).toBeNull();
  });
});

describe("isBackendRequest and invalid request guards", () => {
  test("rejects non-object requests, non-string methods, and malformed callers with 400 invalid_request", async () => {
    const backend = createBackend();
    const validVerified = JSON.parse(
      JSON.stringify(serializeCaller(makeVerifiedCaller(null))),
    ) as Record<string, unknown>;
    const validIdentity = validVerified.identity as Record<string, unknown>;
    const validPrincipal = validIdentity.principal as Record<string, unknown>;

    const malformed: unknown[] = [
      null,
      undefined,
      "discovery",
      42,
      [],
      {},
      { method: 123, caller: SELF_CALLER, input: {} },
      { method: "discovery", caller: null, input: {} },
      { method: "discovery", caller: "alice", input: {} },
      { method: "discovery", caller: [], input: {} },
      // Malformed SelfCaller shapes
      { method: "discovery", caller: {}, input: {} },
      { method: "discovery", caller: { origin: {} }, input: {} },
      { method: "discovery", caller: { self: null }, input: {} },
      { method: "discovery", caller: { self: 123, origin: {} }, input: {} },
      {
        method: "discovery",
        caller: { self: null, origin: {}, can: 42 },
        input: {},
      },
      // Malformed VerifiedCaller shapes
      {
        method: "discovery",
        caller: { identity: null, origin: {} },
        input: {},
      },
      {
        method: "discovery",
        caller: { identity: { principal: null }, origin: {} },
        input: {},
      },
      {
        method: "discovery",
        caller: {
          identity: {
            principal: validPrincipal,
            author: validIdentity.author,
          },
          origin: {},
        },
        input: {},
      },
      {
        method: "discovery",
        caller: {
          identity: {
            principal: validPrincipal,
            actor: validIdentity.actor,
          },
          origin: {},
        },
        input: {},
      },
      {
        method: "discovery",
        caller: {
          identity: {
            ...validIdentity,
            principal: { ...validPrincipal, id: 123 },
          },
          origin: {},
        },
        input: {},
      },
      {
        method: "discovery",
        caller: {
          identity: {
            ...validIdentity,
            principal: { ...validPrincipal, handle: null },
          },
          origin: {},
        },
        input: {},
      },
      {
        method: "discovery",
        caller: {
          identity: {
            ...validIdentity,
            principal: { ...validPrincipal, access: "all" },
          },
          origin: {},
        },
        input: {},
      },
      {
        method: "discovery",
        caller: {
          identity: {
            ...validIdentity,
            principal: { ...validPrincipal, access: ["read"] },
          },
          origin: {},
        },
        input: {},
      },
      {
        method: "discovery",
        caller: {
          identity: {
            ...validIdentity,
            principal: { ...validPrincipal, access: { "dev/": "all" } },
          },
          origin: {},
        },
        input: {},
      },
      {
        method: "discovery",
        caller: {
          identity: {
            ...validIdentity,
            principal: { ...validPrincipal, access: { "dev/": [123] } },
          },
          origin: {},
        },
        input: {},
      },
      {
        method: "discovery",
        caller: {
          identity: {
            ...validIdentity,
            principal: { ...validPrincipal, expiresAt: "not-a-date" },
          },
          origin: {},
        },
        input: {},
      },
      {
        method: "discovery",
        caller: {
          identity: {
            ...validIdentity,
            principal: { ...validPrincipal, expiresAt: 12345 },
          },
          origin: {},
        },
        input: {},
      },
      {
        method: "discovery",
        caller: {
          identity: {
            ...validIdentity,
            principal: { ...validPrincipal, expiresAt: new Date("invalid") },
          },
          origin: {},
        },
        input: {},
      },
    ];

    for (const candidate of malformed) {
      expect(isBackendRequest(candidate)).toBe(false);
      const answer = await handleBackendRequest(
        backend,
        candidate as BackendRequest,
      );
      expect(answer.ok).toBe(false);
      if (answer.ok) throw new Error("expected invalid_request");
      expect(answer.status).toBe(400);
      expect(answer.code).toBe("invalid_request");
    }
  });

  test("returns 400 invalid_request when compileAccess rejects invalid caller access rules", async () => {
    const backend = createBackend();
    const wire = JSON.parse(
      JSON.stringify(serializeCaller(makeVerifiedCaller(null))),
    ) as {
      identity: { principal: { access: Record<string, string[]> } };
      origin: Record<string, unknown>;
    };
    wire.identity.principal.access = { "dev/": ["not_a_permission"] };

    const answer = await handleBackendRequest(backend, {
      method: "discovery",
      caller: wire as unknown as Caller,
      input: {},
    });
    expect(answer).toEqual({
      ok: false,
      status: 400,
      code: "invalid_request",
      message: "invalid caller access",
    });
  });

  test("a self caller's can that does not parse is 400 invalid_scope for every method, never a 500", async () => {
    const backend = createBackend();
    const posted = await handleBackendRequest(backend, {
      method: "post",
      caller: SELF_CALLER,
      input: { channel: "dev", text: "hello" },
    });
    if (!posted.ok) throw new Error("fixture post failed");
    const id = (posted.output as { message: { id: string } }).message.id;
    const malformed: SelfCaller = {
      self: null,
      can: "not a can",
      origin: {},
    };
    const calls: Array<[Method, unknown]> = [
      ["events", { after: "0" }],
      ["typing", { id }],
      ["listTyping", {}],
      ["watchers", {}],
      ["register", { watch: {} }],
      ["matches", {}],
      ["ack", { id: "1-w", lease: "l" }],
      ["channelMessages", { channel: "dev" }],
      ["tasks", {}],
      ["message", { id }],
    ];
    for (const [method, input] of calls) {
      const answer = await handleBackendRequest(
        backend,
        JSON.parse(
          JSON.stringify({ method, caller: malformed, input }),
        ) as BackendRequest,
      );
      expect({ method, ok: answer.ok }).toEqual({ method, ok: false });
      if (answer.ok) continue;
      expect({ method, status: answer.status, code: answer.code }).toEqual({
        method,
        status: 400,
        code: "invalid_scope",
      });
    }

    // A can that parses still narrows: nothing here reads past it.
    const narrowed = await handleBackendRequest(backend, {
      method: "events",
      caller: { self: null, can: "ops/=read", origin: {} },
      input: { after: "0" },
    });
    expect(narrowed.ok).toBe(true);
    if (narrowed.ok) {
      expect((narrowed.output as { events: unknown[] }).events).toEqual([]);
    }
  });

  test("accepts valid wire shapes including unknown method names", () => {
    expect(
      isBackendRequest({
        method: "discovery",
        caller: SELF_CALLER,
        input: {},
      }),
    ).toBe(true);
    expect(
      isBackendRequest({
        method: "futureMethod",
        caller: SELF_CALLER,
        input: undefined,
      }),
    ).toBe(true);
  });
});

describe("handleBackendRequest", () => {
  test("forwards AbortSignal so an aborted long-poll settles immediately and frees waiter slots", async () => {
    const backend = createBackend();
    const controller = new AbortController();

    const started = Date.now();
    const pending = handleBackendRequest(
      backend,
      { method: "events", caller: SELF_CALLER, input: { wait: 30 } },
      controller.signal,
    );

    controller.abort();
    const answer = await pending;
    const elapsedMs = Date.now() - started;

    expect(elapsedMs).toBeLessThan(2_000);
    expect(answer).toEqual({
      ok: true,
      output: { events: [], cursor: "0" },
    });
  });

  test("serializes HttpError hint and retryAfter in ErrorAnswer on claim-wait saturation and releases slots on abort", async () => {
    const backend = createBackend();
    const controllers: AbortController[] = [];
    const held: Promise<unknown>[] = [];

    try {
      for (let i = 0; i < WAITER_DEFAULTS.maxWaiters; i++) {
        const ac = new AbortController();
        controllers.push(ac);
        held.push(
          handleBackendRequest(
            backend,
            {
              method: "claimReadyTask",
              caller: SELF_CALLER,
              input: { channel: "dev", wait: 30 },
            },
            ac.signal,
          ),
        );
      }

      const saturated = await handleBackendRequest(backend, {
        method: "claimReadyTask",
        caller: SELF_CALLER,
        input: { channel: "dev", wait: 30 },
      });

      expect(saturated.ok).toBe(false);
      if (saturated.ok) throw new Error("expected 503 events_saturated");
      expect(saturated.status).toBe(503);
      expect(saturated.code).toBe("events_saturated");
      expect(saturated.hint).toBeString();
      expect(saturated.retryAfter).toBe(WAITER_DEFAULTS.retryAfterSeconds);
    } finally {
      for (const ac of controllers) ac.abort();
      await Promise.all(held);
    }

    // Re-fill all maxWaiters slots with wait: 30 so waiters.register() runs
    // for every slot, proving all 48 prior slots were freed on abort.
    const refillControllers: AbortController[] = [];
    const refilled: Promise<unknown>[] = [];
    try {
      for (let i = 0; i < WAITER_DEFAULTS.maxWaiters; i++) {
        const ac = new AbortController();
        refillControllers.push(ac);
        refilled.push(
          handleBackendRequest(
            backend,
            {
              method: "claimReadyTask",
              caller: SELF_CALLER,
              input: { channel: "dev", wait: 30 },
            },
            ac.signal,
          ),
        );
      }
      for (const ac of refillControllers) ac.abort();
      const answers = await Promise.all(refilled);
      for (const answer of answers) {
        expect(answer).toEqual({
          ok: true,
          output: { task: null },
        });
      }
    } finally {
      for (const ac of refillControllers) ac.abort();
      await Promise.all(refilled);
    }
  });

  test("watchers.matches with an already-aborted signal returns empty without leasing matches", async () => {
    const backend = createBackend();
    const live = new AbortController().signal;

    const registered = await handleBackendRequest(
      backend,
      {
        method: "register",
        caller: SELF_CALLER,
        input: { watch: { alerts: { tail: "dev" } } },
      },
      live,
    );
    expect(registered.ok).toBe(true);

    const posted = await handleBackendRequest(
      backend,
      {
        method: "post",
        caller: SELF_CALLER,
        input: { channel: "dev", text: "needs attention" },
      },
      live,
    );
    expect(posted.ok).toBe(true);

    const aborted = new AbortController();
    aborted.abort();
    const deadResult = await handleBackendRequest(
      backend,
      {
        method: "matches",
        caller: SELF_CALLER,
        input: { wait: 30 },
      },
      aborted.signal,
    );
    expect(deadResult).toEqual({ ok: true, output: { matches: [] } });

    const liveResult = await handleBackendRequest(
      backend,
      {
        method: "matches",
        caller: SELF_CALLER,
        input: { wait: 0 },
      },
      live,
    );
    expect(liveResult.ok).toBe(true);
    if (!liveResult.ok) throw new Error("expected matches");
    const page = liveResult.output as { matches: unknown[] };
    expect(page.matches).toHaveLength(1);
  });

  test("omits hint and retryAfter when HttpError does not set them", async () => {
    const backend = createBackend({ blobs: null });
    const answer = await handleBackendRequest(backend, {
      method: "upload",
      caller: SELF_CALLER,
      input: {
        name: "a.txt",
        type: "text/plain",
        data: new Uint8Array([1]),
      },
    });
    expect(answer.ok).toBe(false);
    if (answer.ok) throw new Error("expected 501 no_files");
    expect(answer.status).toBe(501);
    expect(answer.code).toBe("no_files");
    expect("hint" in answer).toBe(false);
    expect("retryAfter" in answer).toBe(false);
  });

  test("returns 501 not_supported for unknown or unimplemented methods", async () => {
    const backend = createBackend();

    const unknownAnswer = await handleBackendRequest(backend, {
      method: "notARealMethod" as Method,
      caller: SELF_CALLER,
      input: {},
    });
    expect(unknownAnswer.ok).toBe(false);
    if (unknownAnswer.ok) throw new Error("expected 501");
    expect(unknownAnswer.status).toBe(501);
    expect(unknownAnswer.code).toBe("not_supported");

    const partial: Backend = {
      ...backend,
      discovery: undefined as unknown as Backend["discovery"],
    };
    const missingAnswer = await handleBackendRequest(partial, {
      method: "discovery",
      caller: SELF_CALLER,
      input: {},
    });
    expect(missingAnswer.ok).toBe(false);
    if (missingAnswer.ok) throw new Error("expected 501");
    expect(missingAnswer.status).toBe(501);
    expect(missingAnswer.code).toBe("not_supported");
  });

  test("flattens non-HttpError throws to 500 internal without leaking raw details", async () => {
    const base = createBackend();
    const crashingError: Backend = {
      ...base,
      discovery: async () => {
        throw new Error("boom from backend");
      },
    };
    const errorAnswer = await handleBackendRequest(crashingError, {
      method: "discovery",
      caller: SELF_CALLER,
      input: {},
    });
    expect(errorAnswer).toEqual({
      ok: false,
      status: 500,
      code: "internal",
      message: "internal backend error",
    });

    const crashingString: Backend = {
      ...base,
      discovery: async () => {
        throw "raw string throw";
      },
    };
    const stringAnswer = await handleBackendRequest(crashingString, {
      method: "discovery",
      caller: SELF_CALLER,
      input: {},
    });
    expect(stringAnswer).toEqual({
      ok: false,
      status: 500,
      code: "internal",
      message: "internal backend error",
    });
  });

  test("preserves HttpError retryAfter without hint", async () => {
    const base = createBackend();
    const rateLimited: Backend = {
      ...base,
      discovery: async () => {
        throw new HttpError(429, "rate_limited", "slow down", {
          retryAfter: 12,
        });
      },
    };
    const answer = await handleBackendRequest(rateLimited, {
      method: "discovery",
      caller: SELF_CALLER,
      input: {},
    });
    expect(answer).toEqual({
      ok: false,
      status: 429,
      code: "rate_limited",
      message: "slow down",
      retryAfter: 12,
    });
  });
});

describe("storageFromContext and createDoBackend", () => {
  test("maps sql.exec and transactionSync one-to-one over ctx.storage", () => {
    const shim = new ShimStorage(":memory:");
    try {
      const context: DoStorageContext = { storage: shim };
      const storage = storageFromContext(context);

      storage.sql.exec(
        "CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
      );
      storage.transactionSync(() => {
        storage.sql.exec("INSERT INTO kv (key, value) VALUES (?, ?)", "a", "1");
      });

      expect(() =>
        storage.transactionSync(() => {
          storage.sql.exec(
            "INSERT INTO kv (key, value) VALUES (?, ?)",
            "b",
            "2",
          );
          throw new Error("rollback");
        }),
      ).toThrow("rollback");

      const rows = storage.sql
        .exec("SELECT key, value FROM kv ORDER BY key")
        .toArray();
      expect(rows).toEqual([{ key: "a", value: "1" }]);
    } finally {
      shim.close();
    }
  });

  test("createDoBackend serves protocol requests through the mapped storage", async () => {
    const shim = new ShimStorage(":memory:");
    try {
      const backend = createDoBackend({ storage: shim });
      const posted = await handleBackendRequest(backend, {
        method: "post",
        caller: SELF_CALLER,
        input: { channel: "dev", text: "from DO storage" },
      });
      expect(posted.ok).toBe(true);

      const read = await handleBackendRequest(backend, {
        method: "channelMessages",
        caller: SELF_CALLER,
        input: { channel: "dev" },
      });
      expect(read.ok).toBe(true);
      if (!read.ok) throw new Error("expected channelMessages output");
      const page = read.output as { messages: { text: string }[] };
      expect(page.messages.some((m) => m.text === "from DO storage")).toBe(
        true,
      );
    } finally {
      shim.close();
    }
  });

  test("storageFromContext bridges setAlarm/deleteAlarm and handleAlarm executes due schedules", async () => {
    const shim = new ShimStorage(":memory:");
    const alarmEvents: { op: "set" | "delete"; at?: number }[] = [];
    const context: DoStorageContext = {
      storage: {
        sql: shim.sql,
        transactionSync: (cb) => shim.transactionSync(cb),
        setAlarm(at: number | Date) {
          alarmEvents.push({
            op: "set",
            at: typeof at === "number" ? at : at.getTime(),
          });
        },
        deleteAlarm() {
          alarmEvents.push({ op: "delete" });
        },
      },
    };
    try {
      const backend = createDoBackend(context);
      const dueAt = Date.now() + 5_000;
      const scheduled = await handleBackendRequest(backend, {
        method: "schedule",
        caller: SELF_CALLER,
        input: {
          channel: "ops",
          text: "alarm-driven message",
          at: new Date(dueAt).toISOString(),
        },
      });
      expect(scheduled.ok).toBe(true);
      expect(alarmEvents).toEqual([{ op: "set", at: dueAt }]);

      const fired = await handleAlarm(backend, dueAt + 1);
      expect(fired).toBe(1);
      expect(alarmEvents[alarmEvents.length - 1]).toEqual({ op: "delete" });

      const read = await handleBackendRequest(backend, {
        method: "channelMessages",
        caller: SELF_CALLER,
        input: { channel: "ops" },
      });
      expect(read.ok).toBe(true);
      if (!read.ok) throw new Error("expected channelMessages output");
      const page = read.output as { messages: { text: string }[] };
      expect(page.messages.some((m) => m.text === "alarm-driven message")).toBe(
        true,
      );
    } finally {
      shim.close();
    }
  });
});
