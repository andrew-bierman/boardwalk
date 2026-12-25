import { describe, expect, test } from "bun:test";
import {
  DEFAULT_WEBHOOK_BODY_MAX_BYTES,
  decodeUtf8JsonObject,
  isRecord,
  jsonResponse,
  readBoundedBody,
} from "./http.ts";

function textRequest(text: string, headers?: Record<string, string>): Request {
  return new Request("https://example.com/webhook", {
    method: "POST",
    headers,
    body: text,
  });
}

describe("jsonResponse", () => {
  test("defaults to status 200 with a JSON content type and stringified body", async () => {
    const response = jsonResponse({ ok: true, count: 3 });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(await response.json()).toEqual({ ok: true, count: 3 });
  });

  test("honors a custom status and round-trips nested JSON bodies", async () => {
    const body = {
      ok: false,
      error: "too_large",
      details: { limit: 16, nested: [1, "two", null, true] },
    };
    const response = jsonResponse(body, 413);

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual(body);
  });

  test("merges extra headers while allowing overrides", () => {
    const response = jsonResponse({ ok: true }, 201, {
      "x-custom": "yes",
      "cache-control": "no-store",
    });

    expect(response.status).toBe(201);
    expect(response.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(response.headers.get("x-custom")).toBe("yes");
    expect(response.headers.get("cache-control")).toBe("no-store");

    const overridden = jsonResponse({ ok: true }, 200, {
      "content-type": "application/problem+json",
    });
    expect(overridden.headers.get("content-type")).toBe(
      "application/problem+json",
    );
  });
});

describe("isRecord", () => {
  test("accepts plain objects and class instances", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord(Object.create(null))).toBe(true);
    expect(isRecord(new Date())).toBe(true);
  });

  test("rejects null, arrays, and primitives", () => {
    expect(isRecord(null)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
    expect(isRecord([])).toBe(false);
    expect(isRecord([1, 2])).toBe(false);
    expect(isRecord("object")).toBe(false);
    expect(isRecord(123)).toBe(false);
    expect(isRecord(true)).toBe(false);
    expect(isRecord(Symbol("s"))).toBe(false);
    expect(isRecord(() => ({}))).toBe(false);
  });
});

describe("decodeUtf8JsonObject", () => {
  const encoder = new TextEncoder();

  test("decodes a valid UTF-8 JSON object", () => {
    const bytes = encoder.encode('{"message":"héllo","n":1}');
    const result = decodeUtf8JsonObject(bytes);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({ message: "héllo", n: 1 });
    }
  });

  test("rejects invalid UTF-8 bytes such as 0xff with 400 invalid_json", async () => {
    const result = decodeUtf8JsonObject(new Uint8Array([0xff]));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(400);
      expect(await result.response.json()).toEqual({
        ok: false,
        error: "invalid_json",
      });
    }
  });

  test("rejects malformed JSON with 400 invalid_json", async () => {
    const result = decodeUtf8JsonObject(encoder.encode("{not json"));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(400);
      expect(await result.response.json()).toEqual({
        ok: false,
        error: "invalid_json",
      });
    }
  });

  test.each([
    ["array", "[]"],
    ["null", "null"],
    ["string", '"hello"'],
    ["number", "42"],
  ])(
    "rejects non-object JSON (%s) with 400 invalid_json",
    async (_label, raw) => {
      const result = decodeUtf8JsonObject(encoder.encode(raw));

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.response.status).toBe(400);
        expect(await result.response.json()).toEqual({
          ok: false,
          error: "invalid_json",
        });
      }
    },
  );

  test("accepts a body that opens with a UTF-8 byte order mark", () => {
    const body = encoder.encode('{"ok":true}');
    const bytes = new Uint8Array(3 + body.byteLength);
    bytes.set([0xef, 0xbb, 0xbf], 0);
    bytes.set(body, 3);

    const result = decodeUtf8JsonObject(bytes);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({ ok: true });
    }
  });

  test("keeps a key named for the object prototype as plain data", () => {
    const result = decodeUtf8JsonObject(
      encoder.encode('{"__proto__":{"polluted":true},"constructor":1}'),
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(Object.hasOwn(result.value, "__proto__")).toBe(true);
      expect(Object.getPrototypeOf(result.value)).toBe(Object.prototype);
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("readBoundedBody", () => {
  test("reads a body within the byte limit", async () => {
    const request = textRequest("hello");
    const result = await readBoundedBody(request, 5);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(new TextDecoder().decode(result.bytes)).toBe("hello");
    }
  });

  test("trims whitespace around Content-Length before validating", async () => {
    const request = textRequest("hello", { "content-length": "  5\t" });
    const result = await readBoundedBody(request, 5);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(new TextDecoder().decode(result.bytes)).toBe("hello");
    }
  });

  test("rejects when trimmed Content-Length exceeds the limit", async () => {
    const request = textRequest("hello", { "content-length": " 6 " });
    const result = await readBoundedBody(request, 5);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(413);
      expect(await result.response.json()).toEqual({
        ok: false,
        error: "too_large",
      });
    }
  });

  test.each([
    ["negative", -1],
    ["unsafe integer", Number.MAX_SAFE_INTEGER + 1],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
  ])(
    "falls back to the default limit for %s maxBytes",
    async (_label, maxBytes) => {
      const oversized = textRequest(
        "x".repeat(DEFAULT_WEBHOOK_BODY_MAX_BYTES + 1),
      );
      const tooLarge = await readBoundedBody(oversized, maxBytes);
      expect(tooLarge.ok).toBe(false);
      if (!tooLarge.ok) {
        expect(tooLarge.response.status).toBe(413);
      }

      const small = textRequest("ok");
      const accepted = await readBoundedBody(small, maxBytes);
      expect(accepted.ok).toBe(true);
      if (accepted.ok) {
        expect(new TextDecoder().decode(accepted.bytes)).toBe("ok");
      }
    },
  );

  test("zero limit accepts an empty body and rejects any non-empty body", async () => {
    const empty = await readBoundedBody(textRequest(""), 0);
    expect(empty.ok).toBe(true);
    if (empty.ok) {
      expect(empty.bytes.byteLength).toBe(0);
    }

    const nullBody = new Request("https://example.com/webhook", {
      method: "POST",
    });
    const fromNullBody = await readBoundedBody(nullBody, 0);
    expect(fromNullBody.ok).toBe(true);
    if (fromNullBody.ok) {
      expect(fromNullBody.bytes.byteLength).toBe(0);
    }

    const nonEmpty = await readBoundedBody(textRequest("a"), 0);
    expect(nonEmpty.ok).toBe(false);
    if (!nonEmpty.ok) {
      expect(nonEmpty.response.status).toBe(413);
    }

    const declared = await readBoundedBody(
      textRequest("a", { "content-length": "1" }),
      0,
    );
    expect(declared.ok).toBe(false);
    if (!declared.ok) {
      expect(declared.response.status).toBe(413);
    }
  });

  test("returns empty bytes for a null request body", async () => {
    const request = new Request("https://example.com/webhook", {
      method: "POST",
    });

    const result = await readBoundedBody(request);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.bytes).toEqual(new Uint8Array(0));
    }
  });

  test("rejects malformed Content-Length and cancels the body", async () => {
    for (const header of ["abc", "-1", "1.5", "9007199254740992"]) {
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
        cancel() {
          cancelled = true;
        },
      });
      const request = new Request("https://example.com/webhook", {
        method: "POST",
        headers: { "content-length": header },
        body: stream,
        duplex: "half",
      });

      const result = await readBoundedBody(request);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.response.status).toBe(400);
        expect(await result.response.json()).toEqual({
          ok: false,
          error: "invalid_content_length",
        });
      }
      expect(cancelled).toBe(true);
    }
  });

  test("cancels an overflowing stream with 413 too_large", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.enqueue(new Uint8Array([4, 5]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = new Request("https://example.com/webhook", {
      method: "POST",
      body: stream,
      duplex: "half",
    });

    const result = await readBoundedBody(request, 3);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(413);
      expect(await result.response.json()).toEqual({
        ok: false,
        error: "too_large",
      });
    }
    expect(cancelled).toBe(true);
  });

  test("reads a chunked body with no Content-Length up to exactly the limit", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.enqueue(new Uint8Array(0));
        controller.enqueue(new Uint8Array([3, 4, 5]));
        controller.close();
      },
    });
    const request = new Request("https://example.com/webhook", {
      method: "POST",
      body: stream,
      duplex: "half",
    });
    expect(request.headers.get("content-length")).toBeNull();

    const result = await readBoundedBody(request, 5);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(Array.from(result.bytes)).toEqual([1, 2, 3, 4, 5]);
    }
  });

  test("falls back to the default limit when given one that is not a byte count", async () => {
    for (const limit of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      const within = await readBoundedBody(textRequest("small"), limit);
      expect(within.ok).toBe(true);

      const over = await readBoundedBody(
        textRequest("x", {
          "content-length": String(DEFAULT_WEBHOOK_BODY_MAX_BYTES + 1),
        }),
        limit,
      );
      expect(over.ok).toBe(false);
      if (!over.ok) {
        expect(over.response.status).toBe(413);
      }
    }
  });
});
