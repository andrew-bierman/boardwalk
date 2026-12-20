/**
 * Shared HTTP utilities for Cloudflare Workers webhook handlers:
 * bounded body streaming, Content-Length validation, and post-verification UTF-8 JSON decoding.
 */

export const DEFAULT_WEBHOOK_BODY_MAX_BYTES = 1_048_576;

const CONTENT_LENGTH_PATTERN = /^\d+$/;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export function jsonResponse(
  body: Record<string, unknown>,
  status = 200,
  headers?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...headers,
    },
  });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type BoundedBodyResult =
  { ok: true; bytes: Uint8Array } | { ok: false; response: Response };

/**
 * Reads a request body up to `maxBytes`, rejecting malformed `Content-Length`
 * headers with `400` and canceling overflowing streams with `413 too_large`.
 */
export async function readBoundedBody(
  request: Request,
  maxBytes = DEFAULT_WEBHOOK_BODY_MAX_BYTES,
): Promise<BoundedBodyResult> {
  const limit =
    Number.isSafeInteger(maxBytes) && maxBytes >= 0
      ? maxBytes
      : DEFAULT_WEBHOOK_BODY_MAX_BYTES;

  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const trimmed = contentLengthHeader.trim();
    if (!CONTENT_LENGTH_PATTERN.test(trimmed)) {
      await request.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        response: jsonResponse(
          { ok: false, error: "invalid_content_length" },
          400,
        ),
      };
    }
    const declared = Number(trimmed);
    if (!Number.isSafeInteger(declared)) {
      await request.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        response: jsonResponse(
          { ok: false, error: "invalid_content_length" },
          400,
        ),
      };
    }
    if (declared > limit) {
      await request.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        response: jsonResponse({ ok: false, error: "too_large" }, 413),
      };
    }
  }

  if (request.body === null) {
    return { ok: true, bytes: new Uint8Array(0) };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        return {
          ok: false,
          response: jsonResponse({ ok: false, error: "too_large" }, 413),
        };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: out };
}

export type DecodedJsonObjectResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; response: Response };

/**
 * Decodes raw UTF-8 bytes into a JSON object. Call ONLY after verifying the
 * webhook signature over the raw bytes.
 */
export function decodeUtf8JsonObject(
  bytes: Uint8Array,
): DecodedJsonObjectResult {
  let text: string;
  try {
    text = utf8Decoder.decode(bytes);
  } catch {
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "invalid_json" }, 400),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "invalid_json" }, 400),
    };
  }

  if (!isRecord(parsed)) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: "invalid_json" }, 400),
    };
  }
  return { ok: true, value: parsed };
}
