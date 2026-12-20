import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  CLAIM_WAIT_CAP_SECONDS,
  LEASE_DEFAULT_SECONDS,
  LEASE_MAX_SECONDS,
  LEASE_MIN_SECONDS,
  claimToken,
  claimWaitMs,
  leaseLive,
  resolveLease,
} from "./leases.ts";

describe("resolveLease", () => {
  test("returns the protocol default when requested is omitted", () => {
    expect(resolveLease(undefined)).toEqual({
      ok: true,
      seconds: LEASE_DEFAULT_SECONDS,
    });
    expect(LEASE_DEFAULT_SECONDS).toBe(900);
  });

  test("accepts inclusive min and max bounds and truncates fractional seconds", () => {
    expect(resolveLease(LEASE_MIN_SECONDS)).toEqual({ ok: true, seconds: 30 });
    expect(resolveLease(LEASE_MAX_SECONDS)).toEqual({
      ok: true,
      seconds: 3600,
    });
    expect(resolveLease(45.9)).toEqual({ ok: true, seconds: 45 });
    expect(resolveLease(30.001)).toEqual({ ok: true, seconds: 30 });
    expect(resolveLease(3599.99)).toEqual({ ok: true, seconds: 3599 });
  });

  test("refuses out-of-range and non-finite lease asks", () => {
    expect(resolveLease(0)).toEqual({ ok: false });
    expect(resolveLease(-30)).toEqual({ ok: false });
    expect(resolveLease(29.999)).toEqual({ ok: false });
    expect(resolveLease(LEASE_MIN_SECONDS - 1)).toEqual({ ok: false });
    expect(resolveLease(LEASE_MAX_SECONDS + 0.001)).toEqual({ ok: false });
    expect(resolveLease(LEASE_MAX_SECONDS + 1)).toEqual({ ok: false });
    expect(resolveLease(Number.NaN)).toEqual({ ok: false });
    expect(resolveLease(Number.POSITIVE_INFINITY)).toEqual({ ok: false });
    expect(resolveLease(Number.NEGATIVE_INFINITY)).toEqual({ ok: false });
  });
});

describe("claimToken", () => {
  test("hashes an explicit secret deterministically into a 64-char lowercase hex SHA-256", () => {
    const secret = "claim-secret-123";
    const expected = createHash("sha256").update(secret).digest("hex");
    const first = claimToken(secret);
    const second = claimToken(secret);
    expect(first).toBe(expected);
    expect(second).toBe(first);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(claimToken("other-secret")).not.toBe(first);
  });

  test("hashes empty string deterministically when explicitly provided", () => {
    const expected = createHash("sha256").update("").digest("hex");
    expect(claimToken("")).toBe(expected);
  });

  test("generates distinct 64-char lowercase hex tokens when secret is omitted", () => {
    const tokens = new Set<string>();
    for (let i = 0; i < 8; i += 1) {
      const token = claimToken();
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      tokens.add(token);
    }
    expect(tokens.size).toBe(8);
  });
});

describe("leaseLive", () => {
  const nowIso = "2026-12-20T00:00:00.000Z";

  test("returns false for null", () => {
    expect(leaseLive(null, nowIso)).toBe(false);
  });

  test("returns true strictly when until lies after now", () => {
    expect(leaseLive("2026-12-20T00:00:00.001Z", nowIso)).toBe(true);
    expect(leaseLive("2026-12-20T00:15:00.000Z", nowIso)).toBe(true);
  });

  test("returns false at exact equality and in the past", () => {
    expect(leaseLive(nowIso, nowIso)).toBe(false);
    expect(leaseLive("2026-12-19T23:59:59.999Z", nowIso)).toBe(false);
    expect(leaseLive("2020-01-01T00:00:00.000Z", nowIso)).toBe(false);
  });

  test("returns false for invalid ISO timestamps", () => {
    expect(leaseLive("not-a-timestamp", nowIso)).toBe(false);
    expect(leaseLive("", nowIso)).toBe(false);
    expect(leaseLive("2026-12-20T00:15:00.000Z", "not-a-timestamp")).toBe(
      false,
    );
  });
});

describe("claimWaitMs", () => {
  test("returns 0 when omitted, negative, or non-finite", () => {
    expect(claimWaitMs(undefined)).toBe(0);
    expect(claimWaitMs(0)).toBe(0);
    expect(claimWaitMs(-1)).toBe(0);
    expect(claimWaitMs(-300)).toBe(0);
    expect(claimWaitMs(Number.NaN)).toBe(0);
    expect(claimWaitMs(Number.POSITIVE_INFINITY)).toBe(0);
    expect(claimWaitMs(Number.NEGATIVE_INFINITY)).toBe(0);
  });

  test("converts requested seconds within the protocol cap to milliseconds", () => {
    expect(claimWaitMs(1)).toBe(1000);
    expect(claimWaitMs(2.5)).toBe(2500);
    expect(claimWaitMs(CLAIM_WAIT_CAP_SECONDS)).toBe(
      CLAIM_WAIT_CAP_SECONDS * 1000,
    );
  });

  test("clamps values above CLAIM_WAIT_CAP_SECONDS to the cap", () => {
    expect(claimWaitMs(CLAIM_WAIT_CAP_SECONDS + 1)).toBe(
      CLAIM_WAIT_CAP_SECONDS * 1000,
    );
    expect(claimWaitMs(10_000)).toBe(CLAIM_WAIT_CAP_SECONDS * 1000);
  });
});
