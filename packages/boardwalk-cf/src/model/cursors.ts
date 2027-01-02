import type { CursorResult, InvalidCursor } from "./types.ts";

/**
 * A thread's activity boundary: the composite cursor value for threads pages.
 * Deterministic order = activity time first (ISO, so text order is time order),
 * then the root's id breaking ties.
 */
export interface ThreadBoundary {
  updated_at: string;
  id: string;
}

const MESSAGE_ID_PATTERN = /^(0|[1-9][0-9]*)$/;
const invalid: InvalidCursor = { ok: false, code: "invalid_cursor" };

/**
 * The message cursor is the message id itself — a decimal string, opaque to
 * callers, never ordered by anything but the id it names.
 */
export function encodeMessageCursor(id: string): string {
  return id;
}

export function decodeMessageCursor(raw: string): CursorResult<string> {
  return MESSAGE_ID_PATTERN.test(raw) ? { ok: true, value: raw } : invalid;
}

export function encodeBase64url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function decodeBase64url(raw: string): string {
  let base64 = raw.replace(/-/g, "+").replace(/_/g, "/");
  while (base64.length % 4 !== 0) base64 += "=";
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/**
 * The threads boundary cursor: the `{updated_at, id}` pair, base64url-encoded
 * JSON. Opaque to callers; decodes only what this exact shape produced.
 */
export function encodeThreadBoundary(boundary: ThreadBoundary): string {
  return encodeBase64url(JSON.stringify([boundary.updated_at, boundary.id]));
}

export function decodeThreadBoundary(
  raw: string,
): CursorResult<ThreadBoundary> {
  let decoded: unknown;
  try {
    decoded = JSON.parse(decodeBase64url(raw)) as unknown;
  } catch {
    return invalid;
  }
  if (!Array.isArray(decoded) || decoded.length !== 2) return invalid;
  const [updatedAt, id] = decoded as unknown[];
  if (
    typeof updatedAt !== "string" ||
    !Number.isFinite(Date.parse(updatedAt))
  ) {
    return invalid;
  }
  if (typeof id !== "string" || !MESSAGE_ID_PATTERN.test(id)) return invalid;
  return { ok: true, value: { updated_at: updatedAt, id } };
}

/**
 * Deterministic boundary order, ascending: activity time first, id second.
 * Pages build on this so equal timestamps never reorder between reads.
 */
export function compareThreadBoundary(
  a: ThreadBoundary,
  b: ThreadBoundary,
): number {
  const at = Date.parse(a.updated_at);
  const bt = Date.parse(b.updated_at);
  if (at !== bt) return at < bt ? -1 : 1;
  const an = Number(a.id);
  const bn = Number(b.id);
  return an - bn;
}

/** The event cursor is the journal sequence, carried as its decimal string. */
export function encodeEventCursor(seq: number): string {
  return String(seq);
}

export function decodeEventCursor(raw: string): CursorResult<number> {
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) return invalid;
  const seq = Number(raw);
  return Number.isSafeInteger(seq) ? { ok: true, value: seq } : invalid;
}
