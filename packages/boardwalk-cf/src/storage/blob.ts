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

/** Minimal structural slice of Cloudflare's `R2Objects` list page. */
export interface R2ObjectsLike {
  readonly objects: readonly { readonly key: string }[];
  readonly truncated: boolean;
  readonly cursor?: string;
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
      sha256?: ArrayBuffer | string;
      onlyIf?: { etagDoesNotMatch?: string };
    },
  ): Promise<R2ObjectLike | null>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  head(key: string): Promise<R2ObjectLike | null>;
  delete(keys: string | string[]): Promise<void>;
  list?(options?: { prefix?: string; cursor?: string }): Promise<R2ObjectsLike>;
}

export interface BlobHead {
  size: number;
  contentType: string;
}

export interface BlobObject extends BlobHead {
  data: Uint8Array | ReadableStream<Uint8Array>;
}

export interface BlobPutOptions {
  /** Expected 64-char lowercase hex SHA-256 digest of the uploaded bytes. */
  sha256?: string;
  /** Optional hard upper bound on accepted byte length. */
  maxBytes?: number;
  /** Optional exact expected byte length (checked before SHA-256 when supported). */
  exactBytes?: number;
  /**
   * Store only while nothing is under the key, checked as the write commits;
   * otherwise throws `BlobExistsError` and leaves what is there alone.
   */
  ifAbsent?: boolean;
}

export interface BlobStore {
  put(
    key: string,
    data: Uint8Array | ReadableStream<Uint8Array>,
    contentType: string,
    options?: BlobPutOptions,
  ): Promise<{ size: number }>;
  get(key: string): Promise<BlobObject | null>;
  head(key: string): Promise<BlobHead | null>;
  delete(key: string): Promise<void>;
  deleteAll?(): Promise<void>;
}

/** Thrown when uploaded bytes do not match their declared SHA-256 digest. */
export class BlobChecksumError extends Error {
  constructor(message = "uploaded bytes do not match declared sha256") {
    super(message);
    this.name = "BlobChecksumError";
  }
}

/** Thrown when uploaded bytes exceed their declared size ceiling. */
export class BlobSizeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlobSizeError";
  }
}

/** Thrown by an `ifAbsent` put when the key already holds an object. */
export class BlobExistsError extends Error {
  constructor(message = "an object is already stored under this key") {
    super(message);
    this.name = "BlobExistsError";
  }
}

/** Canonical object key for an attachment's raw bytes. */
export function dataKey(id: string): string {
  return `board/attachments/${id}`;
}

/** Derives a stable per-board R2 key prefix from a Durable Object ID (or fallback name in tests). */
export function blobPrefixForId(id: unknown, fallbackName: string): string {
  if (typeof id === "string" && id.length > 0) return id;
  if (
    id !== null &&
    typeof id === "object" &&
    typeof (id as { toString?: unknown }).toString === "function" &&
    (id as { toString: unknown }).toString !== Object.prototype.toString
  ) {
    const rendered = String(id);
    if (rendered.length > 0 && rendered !== "[object Object]") return rendered;
  }
  return fallbackName;
}

function normalizePrefix(prefix: string | undefined): string {
  if (prefix === undefined) return "";
  const trimmed = prefix.replace(/^\/+|\/+$/g, "");
  return trimmed.length > 0 ? `${trimmed}/` : "";
}

/** Computes lowercase hex SHA-256 digest using Web Crypto. */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

/** Collects a `Uint8Array` or `ReadableStream<Uint8Array>` into one `Uint8Array`. */
export async function readAllBytes(
  data: Uint8Array | ReadableStream<Uint8Array>,
  maxBytes?: number,
): Promise<Uint8Array> {
  if (data instanceof Uint8Array) {
    if (maxBytes !== undefined && data.byteLength > maxBytes) {
      throw new BlobSizeError(`blob exceeds ${maxBytes} bytes`);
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
        await reader.cancel().catch(() => {});
        throw new BlobSizeError(`blob exceeds ${maxBytes} bytes`);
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
  private readonly prefix: string;

  constructor(prefix?: string) {
    this.prefix = normalizePrefix(prefix);
  }

  private fullKey(key: string): string {
    return `${this.prefix}${key}`;
  }

  async put(
    key: string,
    data: Uint8Array | ReadableStream<Uint8Array>,
    contentType: string,
    options?: BlobPutOptions,
  ): Promise<{ size: number }> {
    const cap = options?.maxBytes ?? options?.exactBytes;
    const bytes = await readAllBytes(data, cap);
    if (
      options?.exactBytes !== undefined &&
      bytes.byteLength !== options.exactBytes
    ) {
      throw new BlobSizeError(
        `expected ${options.exactBytes} bytes, got ${bytes.byteLength}`,
      );
    }
    if (options?.sha256 !== undefined) {
      const actual = await sha256Hex(bytes);
      if (actual !== options.sha256) {
        throw new BlobChecksumError(
          `sha256 mismatch: expected ${options.sha256}, got ${actual}`,
        );
      }
    }
    // Nothing awaits between this check and the write, so two puts can't both pass it.
    if (options?.ifAbsent === true && this.objects.has(this.fullKey(key))) {
      throw new BlobExistsError();
    }
    const copy = bytes.slice();
    this.objects.set(this.fullKey(key), { data: copy, contentType });
    return { size: copy.byteLength };
  }

  async get(key: string): Promise<BlobObject | null> {
    const entry = this.objects.get(this.fullKey(key));
    if (entry === undefined) return null;
    return {
      data: entry.data.slice(),
      size: entry.data.byteLength,
      contentType: entry.contentType,
    };
  }

  async head(key: string): Promise<BlobHead | null> {
    const entry = this.objects.get(this.fullKey(key));
    if (entry === undefined) return null;
    return {
      size: entry.data.byteLength,
      contentType: entry.contentType,
    };
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(this.fullKey(key));
  }

  async deleteAll(): Promise<void> {
    if (this.prefix === "") {
      this.objects.clear();
      return;
    }
    for (const key of this.objects.keys()) {
      if (key.startsWith(this.prefix)) this.objects.delete(key);
    }
  }
}

/** Cloudflare R2-backed BlobStore wrapping a structural `R2BucketLike` binding. */
export class R2BlobStore implements BlobStore {
  private readonly bucket: R2BucketLike;
  private readonly prefix: string;

  constructor(bucket: R2BucketLike, prefix?: string) {
    this.bucket = bucket;
    this.prefix = normalizePrefix(prefix);
  }

  private fullKey(key: string): string {
    return `${this.prefix}${key}`;
  }

  async put(
    key: string,
    data: Uint8Array | ReadableStream<Uint8Array>,
    contentType: string,
    options?: BlobPutOptions,
  ): Promise<{ size: number }> {
    if (
      data instanceof Uint8Array &&
      options?.maxBytes !== undefined &&
      data.byteLength > options.maxBytes
    ) {
      throw new BlobSizeError(`blob exceeds ${options.maxBytes} bytes`);
    }
    let stored: R2ObjectLike | null;
    try {
      stored = await this.bucket.put(this.fullKey(key), data, {
        httpMetadata: { contentType },
        ...(options?.sha256 !== undefined ? { sha256: options.sha256 } : {}),
        ...(options?.ifAbsent === true
          ? { onlyIf: { etagDoesNotMatch: "*" } }
          : {}),
      });
    } catch (error) {
      if (
        error instanceof BlobChecksumError ||
        error instanceof BlobSizeError
      ) {
        throw error;
      }
      if (
        options?.sha256 !== undefined &&
        error instanceof Error &&
        /checksum|sha-?256|digest/i.test(error.message)
      ) {
        throw new BlobChecksumError(error.message);
      }
      throw error;
    }
    // R2 answers null, storing nothing, when the condition fails.
    if (stored === null && options?.ifAbsent === true) {
      throw new BlobExistsError();
    }
    const size =
      stored?.size ?? (data instanceof Uint8Array ? data.byteLength : 0);
    return { size };
  }

  async get(key: string): Promise<BlobObject | null> {
    const found = await this.bucket.get(this.fullKey(key));
    if (found === null) return null;
    return {
      data: found.body,
      size: found.size,
      contentType:
        found.httpMetadata?.contentType ?? "application/octet-stream",
    };
  }

  async head(key: string): Promise<BlobHead | null> {
    const found = await this.bucket.head(this.fullKey(key));
    if (found === null) return null;
    return {
      size: found.size,
      contentType:
        found.httpMetadata?.contentType ?? "application/octet-stream",
    };
  }

  async delete(key: string): Promise<void> {
    await this.bucket.delete(this.fullKey(key));
  }

  /** Deletes all objects under this store's prefix (when scoped and bucket supports `list`). */
  async deleteAll(): Promise<void> {
    if (this.prefix === "" || typeof this.bucket.list !== "function") return;
    let cursor: string | undefined;
    for (;;) {
      const page = await this.bucket.list({
        prefix: this.prefix,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      if (page.objects.length > 0) {
        await this.bucket.delete(page.objects.map((obj) => obj.key));
      }
      if (!page.truncated || page.cursor === undefined) break;
      cursor = page.cursor;
    }
  }
}
