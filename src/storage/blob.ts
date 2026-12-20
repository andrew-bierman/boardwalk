/**
 * Blob storage seam for board attachments: an in-memory store for tests and
 * local in-process runs, and a structural Cloudflare R2 wrapper with no
 * `cloudflare:workers` import.
 */

/** Minimal structural slice of Cloudflare's `R2Object`. */
export interface R2ObjectLike {
  readonly key: string;
  readonly size: number;
  readonly httpMetadata?: {
    readonly contentType?: string;
  };
}

/** Minimal structural slice of Cloudflare's `R2ObjectBody`. */
export interface R2ObjectBodyLike extends R2ObjectLike {
  readonly body: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/**
 * Minimal structural slice of Cloudflare's `R2Bucket`.
 * Typed structurally so the package never imports `cloudflare:workers`.
 */
export interface R2BucketLike {
  put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string,
    options?: {
      httpMetadata?: {
        contentType?: string;
      };
    },
  ): Promise<R2ObjectLike | null>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  head(key: string): Promise<R2ObjectLike | null>;
  delete(keys: string | string[]): Promise<void>;
}

export interface BlobHead {
  size: number;
  contentType: string;
}

export interface BlobObject extends BlobHead {
  data: Uint8Array | ReadableStream<Uint8Array>;
}

export interface BlobStore {
  put(
    key: string,
    data: Uint8Array | ReadableStream<Uint8Array>,
    contentType: string,
  ): Promise<{ size: number }>;
  get(key: string): Promise<BlobObject | null>;
  head(key: string): Promise<BlobHead | null>;
  delete(key: string): Promise<void>;
}

/** Canonical object key for an attachment's raw bytes. */
export function dataKey(id: string): string {
  return `board/attachments/${id}`;
}

/** Collects a `Uint8Array` or `ReadableStream<Uint8Array>` into one `Uint8Array`. */
export async function readAllBytes(
  data: Uint8Array | ReadableStream<Uint8Array>,
  maxBytes?: number,
): Promise<Uint8Array> {
  if (data instanceof Uint8Array) {
    if (maxBytes !== undefined && data.byteLength > maxBytes) {
      throw new RangeError(`blob exceeds ${maxBytes} bytes`);
    }
    return data;
  }
  const reader = data.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (maxBytes !== undefined && total > maxBytes) {
        await reader.cancel();
        throw new RangeError(`blob exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/** In-memory BlobStore for unit tests and in-process conformance runs. */
export class MemoryBlobStore implements BlobStore {
  private readonly objects = new Map<
    string,
    { data: Uint8Array; contentType: string }
  >();

  async put(
    key: string,
    data: Uint8Array | ReadableStream<Uint8Array>,
    contentType: string,
  ): Promise<{ size: number }> {
    const bytes = await readAllBytes(data);
    const copy = bytes.slice();
    this.objects.set(key, { data: copy, contentType });
    return { size: copy.byteLength };
  }

  async get(key: string): Promise<BlobObject | null> {
    const entry = this.objects.get(key);
    if (entry === undefined) return null;
    return {
      data: entry.data.slice(),
      size: entry.data.byteLength,
      contentType: entry.contentType,
    };
  }

  async head(key: string): Promise<BlobHead | null> {
    const entry = this.objects.get(key);
    if (entry === undefined) return null;
    return {
      size: entry.data.byteLength,
      contentType: entry.contentType,
    };
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
}

/** Cloudflare R2-backed BlobStore wrapping a structural `R2BucketLike` binding. */
export class R2BlobStore implements BlobStore {
  private readonly bucket: R2BucketLike;

  constructor(bucket: R2BucketLike) {
    this.bucket = bucket;
  }

  async put(
    key: string,
    data: Uint8Array | ReadableStream<Uint8Array>,
    contentType: string,
  ): Promise<{ size: number }> {
    const stored = await this.bucket.put(key, data, {
      httpMetadata: { contentType },
    });
    const size =
      stored?.size ?? (data instanceof Uint8Array ? data.byteLength : 0);
    return { size };
  }

  async get(key: string): Promise<BlobObject | null> {
    const found = await this.bucket.get(key);
    if (found === null) return null;
    return {
      data: found.body,
      size: found.size,
      contentType:
        found.httpMetadata?.contentType ?? "application/octet-stream",
    };
  }

  async head(key: string): Promise<BlobHead | null> {
    const found = await this.bucket.head(key);
    if (found === null) return null;
    return {
      size: found.size,
      contentType:
        found.httpMetadata?.contentType ?? "application/octet-stream",
    };
  }

  async delete(key: string): Promise<void> {
    await this.bucket.delete(key);
  }
}
