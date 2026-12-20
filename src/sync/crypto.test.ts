import { describe, expect, test } from "bun:test";
import {
  bytesToHex,
  computeHmacSha256Hex,
  hasValidGitHubSignatureFormat,
  hasValidLinearSignatureFormat,
  hasValidSlackHeaders,
  hexToBytes,
  sha256Hex,
  timingSafeEqualBytes,
  verifyGitHubSignature,
  verifyHmacSha256Hex,
  verifyLinearSignature,
  verifySlackSignature,
} from "./crypto.ts";
import { readBoundedBody } from "./http.ts";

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

  test("hexToBytes, bytesToHex, and sha256Hex round-trip and reject malformed hex", async () => {
    const bytes = hexToBytes("deadbeef00ff");
    expect(bytes).not.toBeNull();
    expect(bytesToHex(bytes!)).toBe("deadbeef00ff");
    expect(hexToBytes("")).toBeNull();
    expect(hexToBytes("abc")).toBeNull();
    expect(hexToBytes("zzzz")).toBeNull();

    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  test("pre-body header format validators reject malformed headers before reading body", () => {
    const hex64 = "a".repeat(64);
    expect(hasValidGitHubSignatureFormat(`sha256=${hex64}`)).toBe(true);
    expect(hasValidGitHubSignatureFormat(`sha256=${hex64.slice(0, 63)}`)).toBe(
      false,
    );
    expect(hasValidGitHubSignatureFormat(null)).toBe(false);

    expect(hasValidLinearSignatureFormat(hex64)).toBe(true);
    expect(hasValidLinearSignatureFormat(`sha256=${hex64}`)).toBe(false);

    expect(
      hasValidSlackHeaders("1700000000", `v0=${hex64}`, {
        nowMs: 1700000050 * 1000,
      }),
    ).toBe(true);
    expect(
      hasValidSlackHeaders("1700000000", `v0=${hex64}`, {
        nowMs: 1700000500 * 1000,
      }),
    ).toBe(false);
  });

  test("readBoundedBody rejects malformed Content-Length (400) and overflowing bodies (413)", async () => {
    const badCl = await readBoundedBody(
      new Request("https://worker.test/webhook", {
        method: "POST",
        headers: { "content-length": "not-a-number" },
        body: "{}",
      }),
      64,
    );
    expect(badCl.ok).toBe(false);
    if (!badCl.ok) expect(badCl.response.status).toBe(400);

    const declaredTooLarge = await readBoundedBody(
      new Request("https://worker.test/webhook", {
        method: "POST",
        headers: { "content-length": "1024" },
        body: "{}",
      }),
      64,
    );
    expect(declaredTooLarge.ok).toBe(false);
    if (!declaredTooLarge.ok)
      expect(declaredTooLarge.response.status).toBe(413);

    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(40));
      },
      cancel() {
        canceled = true;
      },
    });
    const streamTooLarge = await readBoundedBody(
      new Request("https://worker.test/webhook", {
        method: "POST",
        body: stream,
      }),
      64,
    );
    expect(streamTooLarge.ok).toBe(false);
    if (!streamTooLarge.ok) expect(streamTooLarge.response.status).toBe(413);
    expect(canceled).toBe(true);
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

    expect(
      await verifySlackSignature(secret, body, ts, sig, {
        nowMs: 1700000100 * 1000,
      }),
    ).toBe(true);

    expect(
      await verifySlackSignature(
        secret,
        new TextEncoder().encode(body),
        ts,
        sig,
        { nowMs: 1700000000 * 1000 },
      ),
    ).toBe(true);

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

    expect(
      await verifySlackSignature(secret, body, ts, sig, {
        nowMs: (1700000000 - 301) * 1000,
      }),
    ).toBe(false);

    expect(
      await verifySlackSignature(secret, body, ts, sig, {
        nowMs: (1700000000 + 60) * 1000,
        toleranceSeconds: 30,
      }),
    ).toBe(false);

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
