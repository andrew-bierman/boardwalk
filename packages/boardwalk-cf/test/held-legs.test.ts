import { describe, expect, test } from "bun:test";
import { HttpError } from "@vercel/board";
import { createBackend } from "../src/backend.ts";
import { cf, DO_HOLD_SECONDS } from "../src/cf.ts";
import type { CfBinding, CfTransport } from "../src/cf.ts";
import {
  handleBackendRequest,
  serializeCaller,
  type BackendAnswer,
  type BackendRequest,
} from "../src/do/core.ts";

const fakeBinding = (): CfBinding => ({
  idFromName: (name) => ({ name }),
  get() {
    throw new Error("the transport is injected; the DO stub is never fetched");
  },
});

const caller = { self: null, origin: {} };
const signal = (): AbortSignal => new AbortController().signal;

interface Leg {
  method: string;
  input: Record<string, unknown>;
}

/** A transport that records each leg's input and answers from a script. */
const scripted = (
  answers: Array<Record<string, unknown>>,
): { transport: CfTransport; legs: Leg[] } => {
  const legs: Leg[] = [];
  const transport: CfTransport = async (method, _caller, input) => {
    legs.push({ method, input: input as Record<string, unknown> });
    const output = answers[Math.min(legs.length - 1, answers.length - 1)];
    return { ok: true, output } as BackendAnswer;
  };
  return { transport, legs };
};

describe("long polls through cf() hold the Durable Object in capped legs", () => {
  test("an events wait past the cap is cut into legs that read on from each empty page's cursor", async () => {
    const event = { cursor: "9", type: "actor.seen" };
    const { transport, legs } = scripted([
      { events: [], cursor: "7" },
      { events: [], cursor: "7" },
      { events: [event], cursor: "9" },
    ]);
    const proxy = cf(fakeBinding(), { name: "dev", transport });

    const page = await proxy.events(caller, { wait: 300 }, signal());

    expect(page).toEqual({ events: [event], cursor: "9" } as never);
    expect(legs).toHaveLength(3);
    for (const leg of legs) {
      expect(leg.method).toBe("events");
      expect(leg.input.wait).toBe(DO_HOLD_SECONDS);
    }
    // The first leg starts "from now"; later legs must not, or events that
    // land between legs would be skipped.
    expect(legs[0]?.input.after).toBeUndefined();
    expect(legs[1]?.input.after).toBe("7");
    expect(legs[2]?.input.after).toBe("7");
  });

  test("a held claim and a matches poll loop until they carry something", async () => {
    const claims = scripted([{ task: null }, { task: { id: "3" }, claim: {} }]);
    const claimed = await cf(fakeBinding(), {
      name: "dev",
      transport: claims.transport,
    }).claimReadyTask(caller, { channel: "dev", wait: 120 }, signal());
    expect((claimed.task as { id: string } | null)?.id).toBe("3");
    expect(claims.legs.map((leg) => leg.input.wait)).toEqual([25, 25]);
    expect(claims.legs[1]?.input.channel).toBe("dev");

    const polls = scripted([{ matches: [] }, { matches: [{ id: "m1" }] }]);
    const matched = await cf(fakeBinding(), {
      name: "dev",
      transport: polls.transport,
    }).matches(caller, { wait: 60 }, signal());
    expect(matched.matches).toHaveLength(1);
    expect(polls.legs).toHaveLength(2);
  });

  test("a wait within the cap, a reverse read, and other methods cross once, unchanged", async () => {
    const short = scripted([{ events: [], cursor: "4" }]);
    const proxy = cf(fakeBinding(), {
      name: "dev",
      transport: short.transport,
    });
    await proxy.events(caller, { wait: DO_HOLD_SECONDS }, signal());
    await proxy.events(caller, {}, signal());
    await proxy.events(caller, { last: 5 }, signal());
    expect(short.legs.map((leg) => leg.input)).toEqual([
      { wait: DO_HOLD_SECONDS },
      {},
      { last: 5 },
    ]);
  });

  test("an empty page whose cursor moved is final: progress is handed back, not held", async () => {
    const { transport, legs } = scripted([{ events: [], cursor: "250" }]);
    const page = await cf(fakeBinding(), { name: "dev", transport }).events(
      caller,
      { after: "50", wait: 300 },
      signal(),
    );
    expect(page).toEqual({ events: [], cursor: "250" });
    expect(legs).toHaveLength(1);
  });

  test("a wait beyond the protocol's cap, or a non-finite one, never loops past it", async () => {
    const huge = scripted([{ task: { id: "1" }, claim: {} }]);
    await cf(fakeBinding(), {
      name: "dev",
      transport: huge.transport,
    }).claimReadyTask(caller, { channel: "dev", wait: 1e9 }, signal());
    expect(huge.legs[0]?.input.wait).toBe(DO_HOLD_SECONDS);

    const endless = scripted([{ task: null }]);
    await cf(fakeBinding(), {
      name: "dev",
      transport: endless.transport,
    }).claimReadyTask(
      caller,
      { channel: "dev", wait: Number.POSITIVE_INFINITY },
      signal(),
    );
    expect(endless.legs).toHaveLength(1);
  });

  test("an abort between legs ends the loop with the empty answer in hand", async () => {
    const controller = new AbortController();
    const legs: Leg[] = [];
    const transport: CfTransport = async (method, _caller, input) => {
      legs.push({ method, input: input as Record<string, unknown> });
      controller.abort();
      return { ok: true, output: { events: [], cursor: "2" } };
    };
    const page = await cf(fakeBinding(), { name: "dev", transport }).events(
      caller,
      { wait: 300 },
      controller.signal,
    );
    expect(page).toEqual({ events: [], cursor: "2" });
    expect(legs).toHaveLength(1);
  });

  test("a refusal on any leg comes back as the error it is", async () => {
    let calls = 0;
    const transport: CfTransport = async () => {
      calls += 1;
      if (calls === 1) return { ok: true, output: { events: [], cursor: "1" } };
      return { ok: false, status: 403, code: "forbidden", message: "no" };
    };
    await expect(
      cf(fakeBinding(), { name: "dev", transport }).events(
        caller,
        { wait: 300 },
        signal(),
      ),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
    expect(calls).toBe(2);
  });

  test("a transport failure after a from-now feed learned its cursor answers that position, not the failure", async () => {
    let calls = 0;
    const transport: CfTransport = async () => {
      calls += 1;
      if (calls === 1) return { ok: true, output: { events: [], cursor: "7" } };
      throw new HttpError(503, "do_transport_error", "the object went away");
    };
    // The caller never held "7": losing it would restart the feed from a
    // later "now" and skip whatever landed in between.
    const page = await cf(fakeBinding(), { name: "dev", transport }).events(
      caller,
      { wait: 300 },
      signal(),
    );
    expect(page).toEqual({ events: [], cursor: "7" });
    expect(calls).toBe(2);
  });

  test("a transport failure the caller can replay from its own cursor stays the failure it is", async () => {
    let calls = 0;
    const transport: CfTransport = async () => {
      calls += 1;
      if (calls === 1) return { ok: true, output: { events: [], cursor: "7" } };
      throw new HttpError(503, "do_transport_error", "the object went away", {
        retryAfter: 1,
      });
    };
    const proxy = cf(fakeBinding(), { name: "dev", transport });
    await expect(
      proxy.events(caller, { after: "7", wait: 300 }, signal()),
    ).rejects.toMatchObject({
      status: 503,
      code: "do_transport_error",
      retryAfter: 1,
    });
    expect(calls).toBe(2);

    // A first-leg failure has no position in hand, from now or not.
    const dead: CfTransport = async () => {
      throw new HttpError(503, "do_transport_error", "unreachable");
    };
    await expect(
      cf(fakeBinding(), { name: "dev", transport: dead }).events(
        caller,
        { wait: 300 },
        signal(),
      ),
    ).rejects.toMatchObject({ status: 503, code: "do_transport_error" });

    // Polls without a cursor to hand back keep failing as they did.
    let pulls = 0;
    const flaky: CfTransport = async () => {
      pulls += 1;
      if (pulls === 1) return { ok: true, output: { matches: [] } };
      throw new HttpError(503, "do_transport_error", "the object went away");
    };
    await expect(
      cf(fakeBinding(), { name: "dev", transport: flaky }).matches(
        caller,
        { wait: 60 },
        signal(),
      ),
    ).rejects.toMatchObject({ status: 503 });
  });

  test("the caller's own abort on a later leg is never swallowed into a page", async () => {
    const controller = new AbortController();
    const reason = new Error("client went away");
    let calls = 0;
    const transport: CfTransport = async () => {
      calls += 1;
      if (calls === 1) return { ok: true, output: { events: [], cursor: "7" } };
      controller.abort(reason);
      throw reason;
    };
    await expect(
      cf(fakeBinding(), { name: "dev", transport }).events(
        caller,
        { wait: 300 },
        controller.signal,
      ),
    ).rejects.toBe(reason);
  });

  test("against the real backend, a capped leg's cursor continues the feed without loss", async () => {
    const backend = createBackend();
    const seen: Array<Record<string, unknown>> = [];
    const transport: CfTransport = async (method, who, input, sig) => {
      // Shrink each leg so the loop turns over quickly in the test.
      const wire = { ...(input as Record<string, unknown>), wait: 0.05 };
      seen.push(input as Record<string, unknown>);
      if (seen.length === 2) {
        await backend.createChannel(who, { path: "dev" }, sig);
      }
      const request = JSON.parse(
        JSON.stringify({ method, caller: serializeCaller(who), input: wire }),
      ) as BackendRequest;
      return JSON.parse(
        JSON.stringify(await handleBackendRequest(backend, request, sig)),
      ) as BackendAnswer;
    };
    const page = await cf(fakeBinding(), { name: "dev", transport }).events(
      caller,
      { wait: 60, all: true },
      signal(),
    );
    expect(page.events.length).toBeGreaterThan(0);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen[1]?.after).toBeString();
  });
});
