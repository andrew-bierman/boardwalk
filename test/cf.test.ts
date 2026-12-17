import { describe, expect, test } from "bun:test";
import { board, HttpError } from "@vercel/board";
import { cf } from "../src/cf.ts";
import { createBackend } from "../src/backend.ts";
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
  return async (method, caller, input) => {
    const request = JSON.parse(
      JSON.stringify({ method, caller: serializeCaller(caller), input }),
    ) as BackendRequest;
    const answer = await handleBackendRequest(backend, request);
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
    const proxy = cf(fakeBinding(), {
      name: "dev",
      transport: coreTransport(),
    });
    const caller = { self: null, origin: {} };
    try {
      await proxy.schedules(
        caller,
        { channel: "dev" },
        new AbortController().signal,
      );
      throw new Error("expected the backend's 501");
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError);
      const http = error as HttpError;
      expect(http.status).toBe(501);
      expect(http.code).toBe("no_scheduler");
      expect(http.message).toBe("this board keeps no schedules");
    }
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
