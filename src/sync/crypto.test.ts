import { describe, expect, test } from "bun:test";
import {
  bytesToHex,
  computeHmacSha256Hex,
  hexToBytes,
  timingSafeEqualBytes,
  verifyGitHubSignature,
  verifyHmacSha256Hex,
  verifyLinearSignature,
  verifySlackSignature,
} from "./crypto.ts";

describe("sync Web Crypto verification utilities", () => {
  test("timingSafeEqualBytes handles matching, differing, and mismatched lengths", () => {
    const a = new Uint8Array([1, 2, 3, 4]);
    const b = new Uint8Array([1, 2, 3, 4]);
    const c = new Uint8Array([1, 2, 3, 5]);
    const shorter = new Uint8Array([1, 2, 3]);

    expect(timingSafeEqualBytes(a, b)).toBe(true);
    expect(timingSafeEqualBytes(a, c)).toBe(false);
    expect(timingSafeEqualBytes(a, shorter)).toBe(false);
    expect(timingSafeEqualBytes(new Uint8Array(), new Uint8Array())).toBe(true);
  });

  test("hexToBytes and bytesToHex round-trip and reject malformed hex", () => {
    const bytes = hexToBytes("deadbeef00ff");
    expect(bytes).not.toBeNull();
    expect(bytesToHex(bytes!)).toBe("deadbeef00ff");
    expect(hexToBytes("")).toBeNull();
    expect(hexToBytes("abc")).toBeNull();
    expect(hexToBytes("zzzz")).toBeNull();
  });

  test("verifyHmacSha256Hex verifies string and binary payloads and fails closed", async () => {
    const secret = "top-secret-key";
    const body = '{"hello":"world"}';
    const digest = await computeHmacSha256Hex(secret, body);

    expect(digest).toHaveLength(64);
    expect(await verifyHmacSha256Hex(secret, body, digest)).toBe(true);
    expect(await verifyHmacSha256Hex(secret, body, digest.toUpperCase())).toBe(
      true,
    );
    expect(
      await verifyHmacSha256Hex(secret, new TextEncoder().encode(body), digest),
    ).toBe(true);

    // Tampered body, wrong secret, empty secret, truncated hex, non-hex
    expect(
      await verifyHmacSha256Hex(secret, '{"hello":"tampered"}', digest),
    ).toBe(false);
    expect(await verifyHmacSha256Hex("wrong-secret", body, digest)).toBe(false);
    expect(await verifyHmacSha256Hex("", body, digest)).toBe(false);
    expect(await verifyHmacSha256Hex(secret, body, digest.slice(0, 62))).toBe(
      false,
    );
    expect(await verifyHmacSha256Hex(secret, body, "g".repeat(64))).toBe(false);
  });

  test("verifyGitHubSignature enforces sha256= prefix and HMAC match", async () => {
    const secret = "gh-webhook-secret";
    const body = '{"zen":"Keep it logically awesome."}';
    const digest = await computeHmacSha256Hex(secret, body);

    expect(await verifyGitHubSignature(secret, body, `sha256=${digest}`)).toBe(
      true,
    );
    expect(await verifyGitHubSignature(secret, body, digest)).toBe(false);
    expect(await verifyGitHubSignature(secret, body, `SHA256=${digest}`)).toBe(
      false,
    );
    expect(await verifyGitHubSignature(secret, body, null)).toBe(false);
    expect(await verifyGitHubSignature(secret, body, undefined)).toBe(false);
  });

  test("verifySlackSignature verifies v0 signature and enforces replay window", async () => {
    const secret = "slack-signing-secret";
    const body = '{"type":"url_verification","challenge":"abc123"}';
    const ts = "1700000000";
    const digest = await computeHmacSha256Hex(secret, `v0:${ts}:${body}`);
    const sig = `v0=${digest}`;

    // Within 5-minute window
    expect(
      await verifySlackSignature(secret, body, ts, sig, {
        nowMs: 1700000100 * 1000,
      }),
    ).toBe(true);

    // Binary payload support
    expect(
      await verifySlackSignature(
        secret,
        new TextEncoder().encode(body),
        ts,
        sig,
        { nowMs: 1700000000 * 1000 },
      ),
    ).toBe(true);

    // Exactly at 300s boundary succeeds; 301s fails
    expect(
      await verifySlackSignature(secret, body, ts, sig, {
        nowMs: (1700000000 + 300) * 1000,
      }),
    ).toBe(true);
    expect(
      await verifySlackSignature(secret, body, ts, sig, {
        nowMs: (1700000000 + 301) * 1000,
      }),
    ).toBe(false);

    // Future timestamp beyond tolerance fails
    expect(
      await verifySlackSignature(secret, body, ts, sig, {
        nowMs: (1700000000 - 301) * 1000,
      }),
    ).toBe(false);

    // Custom tolerance
    expect(
      await verifySlackSignature(secret, body, ts, sig, {
        nowMs: (1700000000 + 60) * 1000,
        toleranceSeconds: 30,
      }),
    ).toBe(false);

    // Malformed timestamp / missing headers / wrong prefix
    expect(
      await verifySlackSignature(secret, body, "not-a-number", sig, {
        nowMs: 1700000000 * 1000,
      }),
    ).toBe(false);
    expect(
      await verifySlackSignature(secret, body, ts, `v1=${digest}`, {
        nowMs: 1700000000 * 1000,
      }),
    ).toBe(false);
    expect(await verifySlackSignature(secret, body, null, sig)).toBe(false);
    expect(await verifySlackSignature(secret, body, ts, null)).toBe(false);
  });

  test("verifyLinearSignature verifies hex HMAC-SHA256 from Linear-Signature", async () => {
    const secret = "linear-webhook-secret";
    const body = '{"action":"create","type":"Issue"}';
    const digest = await computeHmacSha256Hex(secret, body);

    expect(await verifyLinearSignature(secret, body, digest)).toBe(true);
    expect(await verifyLinearSignature(secret, body, `sha256=${digest}`)).toBe(
      false,
    );
    expect(await verifyLinearSignature(secret, body, "")).toBe(false);
    expect(await verifyLinearSignature(secret, body, null)).toBe(false);
  });
});
