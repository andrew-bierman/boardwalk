/**
 * The waiter registry behind the events long-poll: who is holding a feed
 * open, at which cursor, and who a commit should wake.
 *
 * The registry is memory-only. Losing it — to an eviction, a deploy, or a
 * restart — delays delivery, never loses it: the durable journal replays
 * from any cursor a client already holds.
 *
 * Liveness is explicit, never trusted across a request boundary: every
 * waiter carries a last-seen stamp refreshed by its holder (the board's SSE
 * layer re-requests, each new hold registers afresh), and a sweeper
 * reclaims waiters that have gone quiet past the stall window, so a client
 * that vanished cannot hold a slot forever. The sweeper runs lazily — on
 * every registration and wake — because that is exactly when a freed slot
 * matters.
 *
 * At saturation the registry refuses with a typed answer carrying
 * `Retry-After` guidance. The cap stays on until the board()-SSE tolerance
 * probe reports otherwise; `probe(false)` defers the cap and the risk is
 * then documented, not enforced.
 */

/** The lifecycle constants, as named defaults. Every one is tunable. */
export interface WaiterConstants {
  /** How often a held wait re-reads the journal on its own (ms). */
  cadenceMs: number;
  /** The hold cadence a live client aims for by re-requesting (ms). */
  heartbeatMs: number;
  /** How long a waiter may go without a heartbeat before it is reclaimed (ms). */
  stallMs: number;
  /** How many held waits this board holds at once before refusing. */
  maxWaiters: number;
  /** The pause a saturation refusal tells the client to wait (seconds). */
  retryAfterSeconds: number;
  /** How long a feed read past the cap sleeps, slotless, before its empty page (ms). */
  saturatedHoldMs: number;
}

export const WAITER_DEFAULTS: WaiterConstants = {
  cadenceMs: 500,
  heartbeatMs: 20_000,
  stallMs: 30_000,
  maxWaiters: 48,
  retryAfterSeconds: 30,
  saturatedHoldMs: 5_000,
};

/**
 * Sleeps without holding a waiter slot: for `ms`, or until the signal aborts.
 * A feed read past the cap uses it to pace its empty answer, so a streaming
 * client that reconnects at once does not spin against a saturated board.
 */
export function sleepUnheld(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** Why a registration was refused: the board holds as many waits as it will. */
export interface WaiterRefusal {
  code: "events_saturated";
  retryAfter: number;
}

export interface WaiterHandle {
  /** The cursor the waiter holds past. */
  readonly cursor: number;
  /** One live heartbeat: refreshes the last-seen stamp the sweeper reads. */
  touch(): void;
  /** The hold ended (it answered, lapsed, or aborted): its slot frees at once. */
  release(): void;
}

export type RegisterResult =
  { ok: true; handle: WaiterHandle } | { ok: false; refusal: WaiterRefusal };

export interface WaiterOptions extends Partial<WaiterConstants> {
  /** The clock the sweeper reads. Defaults to the real one. */
  now?: () => number;
}

export interface Waiters {
  readonly constants: WaiterConstants;
  /** How many waits are held right now. */
  readonly size: number;
  /** The probe's verdict once it has run; null until then. */
  readonly probeVerdict: boolean | null;
  /**
   * Holds one wait past `cursor`. `onWake` fires once, when a commit lands a
   * seq past it — the hold then settles and its slot frees. The wake carries
   * no data: the holder re-reads the journal, which stays the only truth.
   */
  register(cursor: number, onWake?: () => void): RegisterResult;
  /**
   * The store's post-commit hook lands here. The seqs are a hint only:
   * waiters re-read the journal, which is the only truth.
   */
  wake(seqs: readonly number[]): void;
  /** Reclaims every waiter quiet past the stall window; answers how many. */
  sweep(): number;
  /**
   * The board()-SSE tolerance probe's verdict. False defers the saturation
   * cap (refusals off) and leaves the unbounded-waiter risk documented.
   */
  probe(tolerated: boolean): void;
}

interface Entry {
  cursor: number;
  onWake: (() => void) | null;
  lastSeen: number;
}

export function createWaiters(options: WaiterOptions = {}): Waiters {
  const constants: WaiterConstants = {
    cadenceMs: options.cadenceMs ?? WAITER_DEFAULTS.cadenceMs,
    heartbeatMs: options.heartbeatMs ?? WAITER_DEFAULTS.heartbeatMs,
    stallMs: options.stallMs ?? WAITER_DEFAULTS.stallMs,
    maxWaiters: options.maxWaiters ?? WAITER_DEFAULTS.maxWaiters,
    retryAfterSeconds:
      options.retryAfterSeconds ?? WAITER_DEFAULTS.retryAfterSeconds,
    saturatedHoldMs: options.saturatedHoldMs ?? WAITER_DEFAULTS.saturatedHoldMs,
  };
  const now = options.now ?? Date.now;
  const entries = new Set<Entry>();
  let verdict: boolean | null = null;

  function sweep(): number {
    const stamp = now();
    let reclaimed = 0;
    for (const entry of [...entries]) {
      if (stamp - entry.lastSeen >= constants.stallMs) {
        entries.delete(entry);
        reclaimed++;
      }
    }
    return reclaimed;
  }

  return {
    constants,

    get size(): number {
      return entries.size;
    },

    get probeVerdict(): boolean | null {
      return verdict;
    },

    register(cursor, onWake) {
      sweep();
      // The cap stays on until the probe says otherwise.
      const capOn = verdict === null ? true : verdict;
      if (capOn && entries.size >= constants.maxWaiters) {
        return {
          ok: false,
          refusal: {
            code: "events_saturated",
            retryAfter: constants.retryAfterSeconds,
          },
        };
      }
      const entry: Entry = { cursor, onWake: onWake ?? null, lastSeen: now() };
      entries.add(entry);
      return {
        ok: true,
        handle: {
          cursor,
          touch: () => {
            entry.lastSeen = now();
          },
          release: () => {
            entries.delete(entry);
          },
        },
      };
    },

    wake(seqs) {
      if (seqs.length === 0) return;
      sweep();
      const head = Math.max(...seqs);
      for (const entry of [...entries]) {
        if (entry.cursor >= head) continue;
        // One-shot: the wake settles the hold and frees its slot. The
        // holder re-reads the journal — never a payload pushed through
        // here — and re-registers if it still has nothing to answer.
        entries.delete(entry);
        entry.onWake?.();
      }
    },

    sweep,

    probe(tolerated) {
      verdict = tolerated;
    },
  };
}
