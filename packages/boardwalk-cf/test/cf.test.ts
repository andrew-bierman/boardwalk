import { describe, expect, test } from "bun:test";
import { board, HttpError, type BoardBinding } from "@vercel/board";
import { cf } from "../src/cf.ts";
import { createBackend } from "../src/backend.ts";
import { WAITER_DEFAULTS } from "../src/events/waiters.ts";
import {
  handleBackendRequest,
  serializeCaller,
  type BackendAnswer,
  type BackendRequest,
} from "../src/do/core.ts";
import type { CfBinding, CfOptions, CfTransport } from "../src/cf.ts";

/**
 * The transport the tests inject: the real core handler over the real backend,
 * which is the pairing the Durable Object serves — run in-process, with the
 * request and answer both crossing a JSON round-trip the way the Worker→DO
 * boundary carries them.
 */
const coreTransport = (): CfTransport => {
  const backend = createBackend();
  return async (method, caller, input, signal) => {
    const request = JSON.parse(
      JSON.stringify({ method, caller: serializeCaller(caller), input }),
    ) as BackendRequest;
    const answer = await handleBackendRequest(backend, request, signal);
    return JSON.parse(JSON.stringify(answer)) as BackendAnswer;
  };
};

/** A binding that resolves identities by name and is never fetched (a transport is always injected). */
const fakeBinding = (): CfBinding => ({
  idFromName(name: string) {
    return { name };
  },
  get() {
    throw new Error(
      "no transport injected: the Durable Object stub is never fetched in-process",
    );
  },
});

describe("cf() reconstitutes a serialized HttpError exactly", () => {
  test("a declared-501 family refusal crosses the boundary with status and code intact", async () => {
    const backend = createBackend({ blobs: null });
    const proxy = cf(fakeBinding(), {
      name: "dev",
      transport: async (method, caller, input, signal) => {
        const request = JSON.parse(
          JSON.stringify({ method, caller: serializeCaller(caller), input }),
        ) as BackendRequest;
        const answer = await handleBackendRequest(backend, request, signal);
        return JSON.parse(JSON.stringify(answer)) as BackendAnswer;
      },
    });
    const caller = { self: null, origin: {} };
    try {
      await proxy.upload(
        caller,
        { name: "a.txt", type: "text/plain", data: new Uint8Array([1]) },
        new AbortController().signal,
      );
      throw new Error("expected the backend's 501");
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError);
      const http = error as HttpError;
      expect(http.status).toBe(501);
      expect(http.code).toBe("no_files");
      expect(http.message).toBe("this board keeps no files");
    }
  });

  test("preserves hint and retryAfter on reconstituted 503 events_saturated", async () => {
    const proxy = cf(fakeBinding(), {
      name: "dev",
      transport: coreTransport(),
    });
    const caller = { self: null, origin: {} };
    const controllers: AbortController[] = [];
    const held: Promise<unknown>[] = [];

    try {
      for (let i = 0; i < WAITER_DEFAULTS.maxWaiters; i++) {
        const ac = new AbortController();
        controllers.push(ac);
        held.push(
          proxy.claimReadyTask(caller, { channel: "dev", wait: 30 }, ac.signal),
        );
      }

      try {
        await proxy.claimReadyTask(
          caller,
          { channel: "dev", wait: 30 },
          new AbortController().signal,
        );
        throw new Error("expected 503 events_saturated");
      } catch (error) {
        expect(error).toBeInstanceOf(HttpError);
        const http = error as HttpError;
        expect(http.status).toBe(503);
        expect(http.code).toBe("events_saturated");
        expect(http.hint).toBeString();
        expect(http.retryAfter).toBe(WAITER_DEFAULTS.retryAfterSeconds);
      }
    } finally {
      for (const ac of controllers) ac.abort();
      await Promise.all(held);
    }
  });
});

describe("cf() default fetchTransport", () => {
  test("passes url, method, headers, JSON body, and signal to binding.get(id).fetch", async () => {
    const backend = createBackend();
    const calls: {
      id: unknown;
      url: string;
      method: string | undefined;
      headers: Record<string, string> | undefined;
      body: string | undefined;
      signal: AbortSignal | undefined;
    }[] = [];

    const binding: CfBinding = {
      idFromName(name: string) {
        return { doName: name };
      },
      get(id: unknown) {
        return {
          async fetch(url, init) {
            calls.push({
              id,
              url,
              method: init?.method,
              headers: init?.headers,
              body: init?.body,
              signal: init?.signal,
            });
            const parsed = JSON.parse(init?.body ?? "") as BackendRequest;
            const answer = await handleBackendRequest(
              backend,
              parsed,
              init?.signal,
            );
            return Response.json(answer, {
              status: answer.ok ? 200 : answer.status,
            });
          },
        };
      },
    };

    const proxy = cf(binding, { name: "alpha" });
    const caller = { self: null, origin: {} };
    const controller = new AbortController();

    const posted = await proxy.post(
      caller,
      { channel: "dev", text: "via fetchTransport" },
      controller.signal,
    );

    expect(posted.message.text).toBe("via fetchTransport");
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call).toBeDefined();
    expect(call?.id).toEqual({ doName: "alpha" });
    expect(call?.url).toBe("https://boardwalk-cf.do/post");
    expect(call?.method).toBe("POST");
    expect(call?.headers).toEqual({ "content-type": "application/json" });
    expect(call?.signal).toBe(controller.signal);
    expect(JSON.parse(call?.body ?? "{}")).toEqual({
      method: "post",
      caller,
      input: { channel: "dev", text: "via fetchTransport" },
    });
  });

  test("turns non-JSON and malformed DO responses into structured HttpError without leaking raw body text", async () => {
    const bindingFor = (responseFactory: () => Response): CfBinding => ({
      idFromName: (name) => ({ name }),
      get: () => ({
        fetch: async () => responseFactory(),
      }),
    });
    const caller = { self: null, origin: {} };

    const cases: {
      name: string;
      response: () => Response;
      expectedStatus: number;
      expectedMessage: string;
      mustNotContain?: string;
    }[] = [
      {
        name: "503 HTML error page",
        response: () =>
          new Response(
            "<html><body>503 Service Unavailable secret-trace</body></html>",
            {
              status: 503,
              headers: { "content-type": "text/html" },
            },
          ),
        expectedStatus: 503,
        expectedMessage: "Durable Object returned a non-JSON response",
        mustNotContain: "secret-trace",
      },
      {
        name: "500 plain-text DO reset",
        response: () =>
          new Response("Durable Object reset because its code was updated.", {
            status: 500,
          }),
        expectedStatus: 503,
        expectedMessage: "Durable Object returned a non-JSON response",
        mustNotContain: "code was updated",
      },
      {
        name: "200 non-JSON response maps to 503",
        response: () => new Response("internal-not-json", { status: 200 }),
        expectedStatus: 503,
        expectedMessage: "Durable Object returned a non-JSON response",
        mustNotContain: "internal-not-json",
      },
      {
        name: "200 JSON missing boolean ok maps to 502",
        response: () => Response.json({ unexpected: true }, { status: 200 }),
        expectedStatus: 502,
        expectedMessage: "Durable Object returned a malformed response",
      },
      {
        name: "200 JSON with ok: true missing output maps to 502",
        response: () => Response.json({ ok: true }, { status: 200 }),
        expectedStatus: 502,
        expectedMessage: "Durable Object returned a malformed response",
      },
      {
        name: "500 JSON with ok: true rejects non-ok HTTP status",
        response: () =>
          Response.json({ ok: true, output: {} }, { status: 500 }),
        expectedStatus: 500,
        expectedMessage: "Durable Object returned a malformed response",
      },
      {
        name: "503 JSON with ok: false missing error fields preserves 503",
        response: () => Response.json({ ok: false }, { status: 503 }),
        expectedStatus: 503,
        expectedMessage: "Durable Object returned a malformed response",
      },
      {
        name: "500 JSON with out-of-range error status 999",
        response: () =>
          Response.json(
            { ok: false, status: 999, code: "bad", message: "bad" },
            { status: 500 },
          ),
        expectedStatus: 500,
        expectedMessage: "Durable Object returned a malformed response",
      },
      {
        name: "503 JSON with negative retryAfter",
        response: () =>
          Response.json(
            {
              ok: false,
              status: 503,
              code: "events_saturated",
              message: "busy",
              retryAfter: -5,
            },
            { status: 503 },
          ),
        expectedStatus: 503,
        expectedMessage: "Durable Object returned a malformed response",
      },
      {
        name: "503 JSON with non-numeric retryAfter",
        response: () =>
          Response.json(
            {
              ok: false,
              status: 503,
              code: "events_saturated",
              message: "busy",
              retryAfter: Number.NaN,
            },
            { status: 503 },
          ),
        expectedStatus: 503,
        expectedMessage: "Durable Object returned a malformed response",
      },
    ];

    for (const testCase of cases) {
      const proxy = cf(bindingFor(testCase.response), { name: "dev" });
      try {
        await proxy.discovery(caller, {}, new AbortController().signal);
        throw new Error(`expected HttpError for ${testCase.name}`);
      } catch (error) {
        expect(error).toBeInstanceOf(HttpError);
        const http = error as HttpError;
        expect(http.status).toBe(testCase.expectedStatus);
        expect(http.code).toBe("do_transport_error");
        expect(http.message).toBe(testCase.expectedMessage);
        if (testCase.mustNotContain !== undefined) {
          expect(http.message).not.toContain(testCase.mustNotContain);
        }
      }
    }
  });

  test("wraps rejected stub.fetch and response.text into 503 do_transport_error while propagating caller aborts", async () => {
    const caller = { self: null, origin: {} };

    const fetchRejectBinding: CfBinding = {
      idFromName: (name) => ({ name }),
      get: () => ({
        fetch: async () => {
          throw new Error("Durable Object evicted internally");
        },
      }),
    };
    const fetchRejectProxy = cf(fetchRejectBinding, { name: "dev" });
    try {
      await fetchRejectProxy.discovery(
        caller,
        {},
        new AbortController().signal,
      );
      throw new Error("expected 503 do_transport_error");
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError);
      const http = error as HttpError;
      expect(http.status).toBe(503);
      expect(http.retryAfter).toBe(1);
      expect(http.code).toBe("do_transport_error");
      expect(http.message).toBe("Durable Object transport request failed");
      expect(http.message).not.toContain("evicted");
    }

    const textRejectBinding: CfBinding = {
      idFromName: (name) => ({ name }),
      get: () => ({
        fetch: async () =>
          ({
            ok: true,
            status: 200,
            text: async () => {
              throw new Error("stream disconnected");
            },
          }) as unknown as Response,
      }),
    };
    const textRejectProxy = cf(textRejectBinding, { name: "dev" });
    try {
      await textRejectProxy.discovery(caller, {}, new AbortController().signal);
      throw new Error("expected 503 do_transport_error");
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError);
      const http = error as HttpError;
      expect(http.status).toBe(503);
      expect(http.retryAfter).toBe(1);
      expect(http.code).toBe("do_transport_error");
      expect(http.message).toBe("Durable Object transport request failed");
    }

    const abortError = new DOMException(
      "The operation was aborted",
      "AbortError",
    );
    const abortBinding: CfBinding = {
      idFromName: (name) => ({ name }),
      get: () => ({
        fetch: async (_url, init) => {
          if (init?.signal?.aborted) throw abortError;
          throw new Error("expected aborted signal");
        },
      }),
    };
    const abortProxy = cf(abortBinding, { name: "dev" });
    const controller = new AbortController();
    controller.abort(abortError);
    try {
      await abortProxy.discovery(caller, {}, controller.signal);
      throw new Error("expected AbortError");
    } catch (error) {
      expect(error).toBe(abortError);
      expect(error).not.toBeInstanceOf(HttpError);
    }
  });
});

const makeTestBinding = (
  syncEntries: readonly { key: string; platform: string }[],
): BoardBinding =>
  ({
    name: "dev",
    team: null,
    ensure: true,
    subscriptions: {},
    sync: syncEntries,
    logins: false,
    run: async () => {},
    receive: async () => {},
    pull: async () => 0,
    readSource: async () => {
      throw new HttpError(404, "not_synced_here", "not synced");
    },
    joinSource: async () => {
      throw new HttpError(404, "not_synced_here", "not synced");
    },
    locate: () => [],
    linkOf: async () => null,
    typing: async () => [],
    accessNow: async () => null,
    actorAccess: async () => null,
    explain: async () => {
      throw new HttpError(501, "no_grants", "no grants");
    },
    project: async () => ({ id: null, teamId: null }),
    handle: () => {
      throw new Error("unused in discovery test");
    },
    url: () => null,
  }) satisfies BoardBinding;

describe("createBackend().bind() and cf().bind()", () => {
  test("createBackend().bind() surfaces binding.sync entries in discovery()", async () => {
    const backend = createBackend();
    const caller = { self: null, origin: {} };
    const signal = new AbortController().signal;

    const before = await backend.discovery(caller, {}, signal);
    expect(before.sync).toEqual([]);

    const syncEntries = [
      { key: "slack-eng", platform: "slack" },
      { key: "github-core", platform: "github" },
    ];
    backend.bind(makeTestBinding(syncEntries));

    const after = await backend.discovery(caller, {}, signal);
    expect(after.sync).toEqual(syncEntries);
  });

  test("cf().bind() projects binding.sync entries into discovery()", async () => {
    const proxy = cf(fakeBinding(), {
      name: "dev",
      transport: coreTransport(),
    });
    const caller = { self: null, origin: {} };
    const signal = new AbortController().signal;

    const before = await proxy.discovery(caller, {}, signal);
    expect(before.sync).toEqual([]);

    const syncEntries = [
      { key: "slack-eng", platform: "slack" },
      { key: "linear-ops", platform: "linear" },
    ];
    proxy.bind(makeTestBinding(syncEntries));

    const after = await proxy.discovery(caller, {}, signal);
    expect(after.sync).toEqual(syncEntries);
  });
});

describe("cf() proxies the protocol over the DO boundary", () => {
  test("a post lands and a read returns it", async () => {
    const proxy = cf(fakeBinding(), {
      name: "dev",
      transport: coreTransport(),
    });
    const team = board({ backend: proxy });
    const written = await team.post("dev", { text: "hello" });
    const page = await team.channel("dev").messages();
    expect(page.messages.some((message) => message.id === written.id)).toBe(
      true,
    );
    expect(page.messages.some((message) => message.text === "hello")).toBe(
      true,
    );
  });

  test("authenticated HTTP requests preserve VerifiedCaller access and expiresAt across JSON", async () => {
    const proxy = cf(fakeBinding(), {
      name: "dev",
      transport: coreTransport(),
    });
    const expiresAt = new Date("2027-01-01T00:00:00.000Z");
    const team = board({
      backend: proxy,
      url: "https://board.test",
      authenticate: (request) => {
        if (request.headers.get("authorization") !== "Bearer secret") {
          return new Response("unauthorized", { status: 401 });
        }
        return {
          id: "vercel:user:alice",
          kind: "person",
          handle: "alice",
          expiresAt,
        };
      },
    });

    const meRes = await team.fetch(
      new Request("https://board.test/me", {
        headers: { authorization: "Bearer secret" },
      }),
    );
    expect(meRes.status).toBe(200);
    const meBody = (await meRes.json()) as {
      handle: string;
      expiresAt: string | null;
      can: Record<string, string[]>;
    };
    expect(meBody.handle).toBe("alice");
    expect(meBody.expiresAt).toBe(expiresAt.toISOString());
    expect(meBody.can["*"]).toContain("post");

    const narrowedRes = await team.fetch(
      new Request("https://board.test/me", {
        headers: {
          authorization: "Bearer secret",
          "x-board-can": "dev/=read",
        },
      }),
    );
    expect(narrowedRes.status).toBe(200);
    const narrowedBody = (await narrowedRes.json()) as {
      can: Record<string, string[]>;
    };
    expect(narrowedBody.can["dev/"]).toEqual(["read"]);
  });
});

describe("cf() construction", () => {
  test("without a name it throws", () => {
    expect(() => cf(fakeBinding(), {} as CfOptions)).toThrow(/name/);
  });

  test("two names resolve two Durable Object identities", () => {
    const names: string[] = [];
    const countingBinding: CfBinding = {
      idFromName(name: string) {
        names.push(name);
        return { name };
      },
      get() {
        throw new Error(
          "no transport injected: the Durable Object stub is never fetched in-process",
        );
      },
    };
    cf(countingBinding, { name: "dev", transport: coreTransport() });
    cf(countingBinding, { name: "prod", transport: coreTransport() });
    expect(names).toEqual(["dev", "prod"]);
  });
});
