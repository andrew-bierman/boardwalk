/**
 * Web Crypto webhook signature verification utilities for Cloudflare Workers
 * (`workerd`). Zero Node-only crypto APIs — relies strictly on `crypto.subtle`
 * and `TextEncoder`.
 */

const encoder = new TextEncoder();

export const DEFAULT_SLACK_TOLERANCE_SECONDS = 300;
const HEX_PATTERN = /^[0-9a-fA-F]+$/;
const SHA256_HEX_LENGTH = 64;
const SHA256_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;
const GITHUB_SIG_PATTERN = /^sha256=[0-9a-fA-F]{64}$/;
const SLACK_SIG_PATTERN = /^v0=[0-9a-fA-F]{64}$/;
const UNIX_SECONDS_PATTERN = /^\d+$/;

function toArrayBufferBytes(
  input: string | Uint8Array,
): Uint8Array<ArrayBuffer> {
  const bytes = typeof input === "string" ? encoder.encode(input) : input;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

/**
 * Constant-time comparison of two byte arrays.
 * Evaluates across the full maximum length so differences in content or length
 * do not short-circuit early.
 */
export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

/** Decodes an even-length hexadecimal string to bytes, or `null` if invalid. */
export function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !HEX_PATTERN.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) return null;
    bytes[i] = byte;
  }
  return bytes;
}

/** Encodes bytes as lowercase hexadecimal. */
export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

/** Computes a lowercase hexadecimal SHA-256 digest via Web Crypto. */
export async function sha256Hex(payload: string | Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    toArrayBufferBytes(payload),
  );
  return bytesToHex(new Uint8Array(digest));
}

async function computeHmacSha256Bytes(
  secret: string,
  payload: string | Uint8Array,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    toArrayBufferBytes(payload),
  );
  return new Uint8Array(signature);
}

/** Computes a lowercase hexadecimal HMAC-SHA256 digest via Web Crypto. */
export async function computeHmacSha256Hex(
  secret: string,
  payload: string | Uint8Array,
): Promise<string> {
  return bytesToHex(await computeHmacSha256Bytes(secret, payload));
}

/**
 * Verifies a hexadecimal HMAC-SHA256 digest against `payload` using `secret`
 * in constant time. Fails closed on empty secret or malformed hex.
 */
export async function verifyHmacSha256Hex(
  secret: string,
  payload: string | Uint8Array,
  expectedHex: string,
): Promise<boolean> {
  if (secret.length === 0 || expectedHex.length !== SHA256_HEX_LENGTH) {
    return false;
  }
  const expectedBytes = hexToBytes(expectedHex);
  if (expectedBytes === null) {
    return false;
  }
  const actualBytes = await computeHmacSha256Bytes(secret, payload);
  return timingSafeEqualBytes(actualBytes, expectedBytes);
}

/** Fast pre-body check for `X-Hub-Signature-256` format (`sha256=<64 hex>`). */
export function hasValidGitHubSignatureFormat(
  signatureHeader: string | null | undefined,
): signatureHeader is string {
  return (
    typeof signatureHeader === "string" &&
    GITHUB_SIG_PATTERN.test(signatureHeader)
  );
}

/**
 * Verifies a GitHub webhook `X-Hub-Signature-256` header (`sha256=<hex>`).
 */
export async function verifyGitHubSignature(
  secret: string,
  rawBody: string | Uint8Array,
  signatureHeader: string | null | undefined,
): Promise<boolean> {
  if (!hasValidGitHubSignatureFormat(signatureHeader)) {
    return false;
  }
  const hex = signatureHeader.slice("sha256=".length);
  return verifyHmacSha256Hex(secret, rawBody, hex);
}

export interface VerifySlackSignatureOptions {
  /** Current timestamp in milliseconds (defaults to `Date.now()`). */
  nowMs?: number;
  /** Maximum allowed timestamp skew in seconds (defaults to 300 = 5 minutes). */
  toleranceSeconds?: number;
}

/**
 * Fast pre-body check for Slack signature format (`v0=<64 hex>`), strict Unix
 * seconds timestamp, and replay window tolerance.
 */
export function hasValidSlackHeaders(
  timestampHeader: string | null | undefined,
  signatureHeader: string | null | undefined,
  options?: VerifySlackSignatureOptions,
): boolean {
  if (
    typeof timestampHeader !== "string" ||
    typeof signatureHeader !== "string" ||
    !UNIX_SECONDS_PATTERN.test(timestampHeader) ||
    !SLACK_SIG_PATTERN.test(signatureHeader)
  ) {
    return false;
  }

  const timestampSeconds = Number(timestampHeader);
  const nowMs = options?.nowMs ?? Date.now();
  const toleranceSeconds =
    options?.toleranceSeconds ?? DEFAULT_SLACK_TOLERANCE_SECONDS;

  if (
    !Number.isSafeInteger(timestampSeconds) ||
    !Number.isFinite(nowMs) ||
    !Number.isFinite(toleranceSeconds) ||
    toleranceSeconds < 0
  ) {
    return false;
  }

  const nowSeconds = Math.floor(nowMs / 1000);
  return Math.abs(nowSeconds - timestampSeconds) <= toleranceSeconds;
}

/**
 * Verifies a Slack Events API request using `X-Slack-Request-Timestamp` and
 * `X-Slack-Signature` (`v0=<hex>` over `v0:${timestamp}:${rawBody}`) with a
 * replay window guard (default 5 minutes).
 */
export async function verifySlackSignature(
  signingSecret: string,
  rawBody: string | Uint8Array,
  timestampHeader: string | null | undefined,
  signatureHeader: string | null | undefined,
  options?: VerifySlackSignatureOptions,
): Promise<boolean> {
  if (
    signingSecret.length === 0 ||
    !hasValidSlackHeaders(timestampHeader, signatureHeader, options)
  ) {
    return false;
  }

  const prefix = encoder.encode(`v0:${timestampHeader as string}:`);
  const bodyBytes = toArrayBufferBytes(rawBody);
  const signingInput = new Uint8Array(prefix.byteLength + bodyBytes.byteLength);
  signingInput.set(prefix, 0);
  signingInput.set(bodyBytes, prefix.byteLength);

  const hex = (signatureHeader as string).slice("v0=".length);
  return verifyHmacSha256Hex(signingSecret, signingInput, hex);
}

/** Fast pre-body check for `Linear-Signature` format (`<64 hex>`). */
export function hasValidLinearSignatureFormat(
  signatureHeader: string | null | undefined,
): signatureHeader is string {
  return (
    typeof signatureHeader === "string" &&
    SHA256_HEX_PATTERN.test(signatureHeader)
  );
}

/**
 * Verifies a Linear webhook `Linear-Signature` header (hex HMAC-SHA256).
 */
export async function verifyLinearSignature(
  secret: string,
  rawBody: string | Uint8Array,
  signatureHeader: string | null | undefined,
): Promise<boolean> {
  if (!hasValidLinearSignatureFormat(signatureHeader)) {
    return false;
  }
  return verifyHmacSha256Hex(secret, rawBody, signatureHeader);
}
