import { describe, expect, test } from "bun:test";
import {
  BlobExistsError,
  dataKey,
  MemoryBlobStore,
  R2BlobStore,
  readAllBytes,
  type R2BucketLike,
  type R2ObjectBodyLike,
  type R2ObjectLike,
} from "./blob.ts";

/** Structural in-memory implementation of Cloudflare's R2BucketLike for tests. */
class FakeR2Bucket implements R2BucketLike {
  private readonly items = new Map<
    string,
    { bytes: Uint8Array; contentType?: string }
  >();

  async put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string,
    options?: {
      httpMetadata?: { contentType?: string };
      onlyIf?: { etagDoesNotMatch?: string };
    },
  ): Promise<R2ObjectLike | null> {
    let bytes: Uint8Array;
    if (typeof value === "string") {
      bytes = new TextEncoder().encode(value);
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value.slice(0));
    } else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(
        value.buffer.slice(
          value.byteOffset,
          value.byteOffset + value.byteLength,
        ),
      );
    } else {
      bytes = await readAllBytes(value);
    }
    // R2 checks the condition as the write commits, and answers null when it fails.
    if (options?.onlyIf?.etagDoesNotMatch === "*" && this.items.has(key)) {
      return null;
    }
    const contentType = options?.httpMetadata?.contentType;
    this.items.set(key, { bytes, contentType });
    return {
      key,
      size: bytes.byteLength,
      httpMetadata: contentType !== undefined ? { contentType } : {},
    };
  }

  async get(key: string): Promise<R2ObjectBodyLike | null> {
    const entry = this.items.get(key);
    if (entry === undefined) return null;
    const copy = entry.bytes.slice();
    return {
      key,
      size: copy.byteLength,
      httpMetadata:
        entry.contentType !== undefined
          ? { contentType: entry.contentType }
          : {},
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(copy);
          controller.close();
        },
      }),
      arrayBuffer: async () =>
        copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength),
    };
  }

  async head(key: string): Promise<R2ObjectLike | null> {
    const entry = this.items.get(key);
    if (entry === undefined) return null;
    return {
      key,
      size: entry.bytes.byteLength,
      httpMetadata:
        entry.contentType !== undefined
          ? { contentType: entry.contentType }
          : {},
    };
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      this.items.delete(key);
    }
  }

  async list(options?: { prefix?: string; cursor?: string }): Promise<{
    objects: { key: string }[];
    truncated: boolean;
    cursor?: string;
  }> {
    const prefix = options?.prefix ?? "";
    const keys = [...this.items.keys()]
      .filter((key) => key.startsWith(prefix))
      .sort();
    return {
      objects: keys.map((key) => ({ key })),
      truncated: false,
    };
  }
}

describe("MemoryBlobStore", () => {
  test("stores defensive copies from Uint8Array and ReadableStream, supports head and delete", async () => {
    const blobs = new MemoryBlobStore();
    const key = dataKey("abc123");
    const original = new Uint8Array([0, 1, 2, 254, 255]);

    const putRes = await blobs.put(key, original, "application/octet-stream");
    expect(putRes.size).toBe(5);

    // Mutating caller's buffer does not corrupt stored bytes.
    original[0] = 99;
    const fetched = await blobs.get(key);
    expect(fetched).not.toBeNull();
    expect(fetched?.contentType).toBe("application/octet-stream");
    expect(await readAllBytes(fetched!.data)).toEqual(
      new Uint8Array([0, 1, 2, 254, 255]),
    );

    const head = await blobs.head(key);
    expect(head).toEqual({ size: 5, contentType: "application/octet-stream" });

    // Stream write
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("hello "));
        controller.enqueue(new TextEncoder().encode("stream"));
        controller.close();
      },
    });
    const streamKey = dataKey("stream1");
    await blobs.put(streamKey, stream, "text/plain");
    const streamObj = await blobs.get(streamKey);
    expect(new TextDecoder().decode(await readAllBytes(streamObj!.data))).toBe(
      "hello stream",
    );

    await blobs.delete(key);
    expect(await blobs.head(key)).toBeNull();
    expect(await blobs.get(key)).toBeNull();
  });

  test("readAllBytes enforces maxBytes ceiling on streams", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(10));
        controller.enqueue(new Uint8Array(10));
        controller.close();
      },
    });
    await expect(readAllBytes(stream, 15)).rejects.toThrow(/exceeds 15 bytes/);
  });

  test("readAllBytes reports the ceiling even when the stream fails to cancel", async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(10));
      },
      cancel() {
        throw new Error("connection lost");
      },
    });
    await expect(readAllBytes(stream, 15)).rejects.toThrow(/exceeds 15 bytes/);
  });
});

describe("R2BlobStore", () => {
  test("wraps structural R2BucketLike for put, streaming get, head, and delete", async () => {
    const bucket = new FakeR2Bucket();
    const store = new R2BlobStore(bucket);
    const key = dataKey("r2file");
    const payload = new TextEncoder().encode("r2-backed attachment bytes");

    const written = await store.put(key, payload, "text/plain");
    expect(written.size).toBe(payload.byteLength);

    const head = await store.head(key);
    expect(head).toEqual({
      size: payload.byteLength,
      contentType: "text/plain",
    });

    const obj = await store.get(key);
    expect(obj).not.toBeNull();
    expect(obj?.contentType).toBe("text/plain");
    expect(obj?.data).toBeInstanceOf(ReadableStream);
    expect(await readAllBytes(obj!.data)).toEqual(payload);

    await store.delete(key);
    expect(await store.head(key)).toBeNull();
    expect(await store.get(key)).toBeNull();
  });

  test("an ifAbsent put stores once and leaves what is there alone, on both stores", async () => {
    const encode = (text: string) => new TextEncoder().encode(text);
    for (const store of [
      new MemoryBlobStore(),
      new R2BlobStore(new FakeR2Bucket()),
    ]) {
      const key = dataKey("once");
      const put = (text: string) =>
        store.put(key, encode(text), "text/plain", { ifAbsent: true });
      const raced = await Promise.allSettled([put("one"), put("two")]);
      const lost = raced.filter((result) => result.status === "rejected");
      expect(lost.map((result) => result.reason)).toEqual([
        expect.any(BlobExistsError),
      ]);
      const winner = raced[0].status === "fulfilled" ? "one" : "two";
      const found = await store.get(key);
      expect(await readAllBytes(found!.data)).toEqual(encode(winner));

      await store.delete(key);
      expect(await put("three")).toEqual({ size: 5 });
    }
  });

  test("scopes R2BlobStore keys by prefix and deleteAll cleans only that board's prefix", async () => {
    const bucket = new FakeR2Bucket();
    const boardA = new R2BlobStore(bucket, "board-a");
    const boardB = new R2BlobStore(bucket, "board-b");

    await boardA.put(
      dataKey("file1"),
      new TextEncoder().encode("alpha"),
      "text/plain",
    );
    await boardB.put(
      dataKey("file1"),
      new TextEncoder().encode("beta"),
      "text/plain",
    );

    expect(
      new TextDecoder().decode(
        await readAllBytes((await boardA.get(dataKey("file1")))!.data),
      ),
    ).toBe("alpha");
    expect(
      new TextDecoder().decode(
        await readAllBytes((await boardB.get(dataKey("file1")))!.data),
      ),
    ).toBe("beta");

    await boardA.deleteAll();
    expect(await boardA.head(dataKey("file1"))).toBeNull();
    expect(await boardB.head(dataKey("file1"))).not.toBeNull();
  });
});
