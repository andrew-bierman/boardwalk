/**
 * The lease model behind the task routes: the bounds a claim's `lease` ask is
 * read against, the fencing token a claim carries, and the cadence a held
 * claim wait re-evaluates lease expiry on.
 *
 * A claim's lease is seconds — the protocol's default when the ask leaves it
 * out, refused as a typed 400 under the floor or past the ceiling this board
 * grants. A claim carries a raw fencing token — the caller's token when it
 * supplied one, or a fresh random secret — which the claim answer returns.
 * Storage keeps only its SHA-256 hex, and every fenced write hashes the
 * incoming token before comparing, so the raw token is never written down.
 * Expiry is derived, never written: a lease whose end has passed reads as no
 * claim at all, so a held claim wait only has to re-read to see it.
 */
import { createHash } from "node:crypto";

/** The lease a claim gets when it asks for none, in seconds. */
export const LEASE_DEFAULT_SECONDS = 900;

/** The least lease a board may grant: asks under it are refused. */
export const LEASE_MIN_SECONDS = 30;

/** The most lease this board grants: asks past it are refused. */
export const LEASE_MAX_SECONDS = 3600;

/** The protocol's long-poll ceiling for a held claim, in seconds. */
export const CLAIM_WAIT_CAP_SECONDS = 300;

/**
 * How often a held claim wait re-evaluates lease expiry on its own, in
 * milliseconds — the safety cadence. Commits wake it sooner; this is the
 * bound on how long a lease that ran out stays invisible to a waiter.
 */
export const CLAIM_CADENCE_MS = 30_000;

/** A lease ask, read: the seconds to grant, or a refusal the route answers 400. */
export type LeaseResolution = { ok: true; seconds: number } | { ok: false };

/** The lease seconds a claim or renewal carries: the ask inside the bounds, the default without one. */
export function resolveLease(requested: number | undefined): LeaseResolution {
  if (requested === undefined) {
    return { ok: true, seconds: LEASE_DEFAULT_SECONDS };
  }
  if (typeof requested !== "number" || !Number.isFinite(requested)) {
    return { ok: false };
  }
  if (requested < LEASE_MIN_SECONDS || requested > LEASE_MAX_SECONDS) {
    return { ok: false };
  }
  return { ok: true, seconds: Math.floor(requested) };
}

/** A claim's raw fencing token: the caller's token, or a fresh random secret. */
export function newClaimToken(token?: string): string {
  if (token !== undefined) return token;
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** A raw claim token as storage keeps it: the SHA-256 hex of the token. */
export function claimToken(secret?: string): string {
  const material = secret ?? crypto.getRandomValues(new Uint8Array(32));
  return createHash("sha256").update(material).digest("hex");
}

/** Whether a lease's end still lies ahead of `now` — both ISO timestamps. */
export function leaseLive(until: string | null, nowIso: string): boolean {
  if (until === null) return false;
  const end = Date.parse(until);
  return Number.isFinite(end) && end > Date.parse(nowIso);
}

/** The `wait` a claim long-poll holds, in milliseconds, inside the protocol cap. */
export function claimWaitMs(requested: number | undefined): number {
  const seconds =
    typeof requested === "number" && Number.isFinite(requested) ? requested : 0;
  return Math.min(Math.max(seconds, 0), CLAIM_WAIT_CAP_SECONDS) * 1000;
}
