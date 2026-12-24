import { describe, expect, test } from "bun:test";
import { WAITER_DEFAULTS, createWaiters, type Waiters } from "./waiters.ts";

/** A registry over a controllable clock, so stall windows need no real time. */
function makeRegistry(
  options: Partial<{ stallMs: number; maxWaiters: number }> = {},
): { waiters: Waiters; advance(ms: number): void } {
  let nowMs = 0;
  const waiters = createWaiters({
    now: () => nowMs,
    stallMs: options.stallMs ?? WAITER_DEFAULTS.stallMs,
    maxWaiters: options.maxWaiters ?? WAITER_DEFAULTS.maxWaiters,
  });
  return { waiters, advance: (ms) => (nowMs += ms) };
}

describe("the waiter registry", () => {
  test("its constants carry the named defaults, and options override them", () => {
    expect(WAITER_DEFAULTS).toEqual({
      cadenceMs: 500,
      heartbeatMs: 20_000,
      stallMs: 30_000,
      maxWaiters: 48,
      retryAfterSeconds: 30,
      saturatedHoldMs: 5_000,
    });
    expect(createWaiters().constants).toEqual(WAITER_DEFAULTS);
    expect(createWaiters({ cadenceMs: 42 }).constants.cadenceMs).toBe(42);
    expect(createWaiters({ maxWaiters: 2 }).constants.maxWaiters).toBe(2);
  });

  test("a write past a waiter's cursor wakes it once; one at or below does not", () => {
    const { waiters } = makeRegistry();
    let woken = 0;
    const held = waiters.register(5, () => woken++);
    expect(held.ok).toBe(true);
    expect(waiters.size).toBe(1);

    waiters.wake([4]);
    expect(woken).toBe(0);
    waiters.wake([]);
    expect(woken).toBe(0);

    waiters.wake([6]);
    expect(woken).toBe(1);
    // One-shot: the wake settles the hold, and its slot frees at once. A
    // holder that finds nothing re-registers on its next loop leg.
    expect(waiters.size).toBe(0);

    waiters.wake([7]);
    expect(woken).toBe(1);
    if (held.ok) held.handle.release();
    expect(waiters.size).toBe(0);
  });

  test("a wake reaches the waiters it passes and skips the ones it doesn't", () => {
    const { waiters } = makeRegistry();
    const woken: string[] = [];
    const early = waiters.register(1, () => woken.push("early"));
    const late = waiters.register(10, () => woken.push("late"));
    expect(early.ok && late.ok).toBe(true);

    waiters.wake([5]);
    expect(woken).toEqual(["early"]);
    waiters.wake([12]);
    expect(woken).toEqual(["early", "late"]);
  });

  test("a waiter quiet past the stall window is reclaimed and its slot freed", () => {
    const { waiters, advance } = makeRegistry({ maxWaiters: 1 });
    const first = waiters.register(1);
    expect(first.ok).toBe(true);
    expect(waiters.register(2)).toMatchObject({ ok: false });

    advance(WAITER_DEFAULTS.stallMs + 1);
    // The sweep runs lazily, on the next registration: the vanished
    // client's slot is freed exactly when someone else needs it.
    const second = waiters.register(2);
    expect(second).toMatchObject({ ok: true });
    expect(waiters.size).toBe(1);
  });

  test("a heartbeat keeps a waiter past the stall window; the quiet one goes", () => {
    const { waiters, advance } = makeRegistry();
    const kept = waiters.register(1);
    advance(10_000);
    const quiet = waiters.register(2);
    advance(10_000);
    if (kept.ok) kept.handle.touch();
    advance(25_000);

    expect(waiters.sweep()).toBe(1);
    expect(waiters.size).toBe(1);
    // The survivor is the heartbeating one.
    if (kept.ok) kept.handle.release();
    expect(waiters.size).toBe(0);
    if (quiet.ok) quiet.handle.release();
    expect(waiters.size).toBe(0);
  });

  test("saturation refuses the overflow with retry guidance, and the held still wake", () => {
    const { waiters } = makeRegistry({ maxWaiters: 1 });
    let woken = 0;
    const first = waiters.register(1, () => woken++);
    expect(first.ok).toBe(true);

    const overflow = waiters.register(1);
    expect(overflow).toEqual({
      ok: false,
      refusal: { code: "events_saturated", retryAfter: 30 },
    });

    waiters.wake([2]);
    expect(woken).toBe(1);
    if (first.ok) first.handle.release();
  });

  test("the probe's verdict defers the cap when board() cannot tolerate a refusal", () => {
    const { waiters } = makeRegistry({ maxWaiters: 1 });
    expect(waiters.probeVerdict).toBeNull();

    expect(waiters.register(1)).toMatchObject({ ok: true });
    expect(waiters.register(1)).toMatchObject({ ok: false });

    waiters.probe(false);
    expect(waiters.probeVerdict).toBe(false);
    expect(waiters.register(1)).toMatchObject({ ok: true });
    expect(waiters.size).toBe(2);
  });
});
