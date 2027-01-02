import { HttpError } from "@vercel/board";
import { canonical } from "@vercel/board/schemas";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  isNotNull,
  isNull,
  lt,
  sql,
  type SQL,
} from "drizzle-orm";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { decodeBase64url, encodeBase64url } from "../model/cursors.ts";
import { sha256Hex } from "../storage/blob.ts";
import { d1ErrorText, directoryError } from "./errors.ts";
import {
  boards,
  DIRECTORY_LIFECYCLE_MIGRATION_SQL,
  DIRECTORY_MIGRATION_SQL,
  directorySchema,
  type DirectorySchema,
} from "./schema.ts";

/** Structural slice of a Cloudflare D1Database binding consumed by drizzle-orm/d1. */
export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run(): Promise<unknown>;
  raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = unknown>(
    statements: D1PreparedStatementLike[],
  ): Promise<Array<{ results?: T[] }>>;
  exec(query: string): Promise<unknown>;
}

type DrizzleD1Client = Parameters<typeof drizzle>[0];

export type DirectoryDrizzleDb = DrizzleD1Database<DirectorySchema>;

/** One board entry stored in the D1 directory. */
export interface BoardDirectoryEntry {
  id: string;
  slug: string;
  title: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface CreateBoardInput {
  slug: string;
  title?: string;
  metadata?: Record<string, unknown>;
  /**
   * Makes the create safe to retry: repeating it with the same key and payload
   * returns the board the first one made, and a different payload is refused.
   */
  idempotencyKey?: string;
}

export interface UpdateBoardInput {
  title?: string;
  metadata?: Record<string, unknown>;
}

/** The field a listing is ordered by. Boards equal in it are ordered by slug. */
export type BoardSort = "slug" | "createdAt" | "updatedAt";
export type BoardSortOrder = "asc" | "desc";
export type BoardStatusFilter = "active" | "archived" | "all";

export interface ListBoardsOptions {
  prefix?: string;
  /** Defaults to `"slug"`. */
  sort?: BoardSort;
  /** Defaults to `"asc"`. */
  order?: BoardSortOrder;
  /** Defaults to `"all"`. */
  status?: BoardStatusFilter;
  /** The `next` of the page before, from a listing with the same options; only `limit` may differ. */
  after?: string;
  limit?: number;
}

export interface ListBoardsResult {
  boards: BoardDirectoryEntry[];
  /** An opaque cursor to pass as `after`, or null on the last page. */
  next: string | null;
}

export interface BoardDirectoryOptions {
  now?: () => string;
  id?: () => string;
}

export interface BoardDirectory {
  list(options?: ListBoardsOptions): Promise<ListBoardsResult>;
  getBySlug(slug: string): Promise<BoardDirectoryEntry | null>;
  create(input: CreateBoardInput): Promise<BoardDirectoryEntry>;
  update(slug: string, input: UpdateBoardInput): Promise<BoardDirectoryEntry>;
  /**
   * Updates the entry holding this immutable id, whatever its slug is now. A board
   * re-created under the same slug has a fresh id, so it is never the row changed.
   */
  updateById(id: string, input: UpdateBoardInput): Promise<BoardDirectoryEntry>;
  delete(slug: string): Promise<{ ok: true; id: string; slug: string }>;
  /**
   * Removes the entry holding this immutable id, whatever its slug is now. A board
   * re-created under the same slug has a fresh id, so it is never the row removed.
   */
  deleteById(id: string): Promise<{ ok: true; id: string; slug: string }>;
}

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** The Worker's own top-level paths, which a new board may not be named after. */
const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "admin",
  "boards",
  "inspect",
  "uploads",
]);
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,255}$/;
const CONTROL_CHAR_PATTERN = /\p{Cc}/u;
const TITLE_MAX_LENGTH = 200;
const METADATA_MAX_BYTES = 64 * 1024;
const METADATA_MAX_DEPTH = 16;
const METADATA_KEY_MAX_LENGTH = 128;
/** Keys that reach an object's prototype when metadata is merged or copied by assignment. */
const UNSAFE_METADATA_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const LIST_LIMIT_DEFAULT = 100;
const LIST_LIMIT_MAX = 500;
const encoder = new TextEncoder();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates a board URL slug (`a-z`, `0-9`, `-`, 1..63 chars, starting alphanumeric). */
export function validateBoardSlug(raw: unknown): string {
  if (typeof raw !== "string" || !SLUG_PATTERN.test(raw)) {
    throw new HttpError(
      400,
      "invalid_board",
      "board slug must be 1-63 lowercase letters, digits, or hyphens starting with a letter or digit",
    );
  }
  return raw;
}

/** Only creation refuses a reserved slug, so a board that already has one keeps working. */
function validateNewBoardSlug(raw: unknown): string {
  const slug = validateBoardSlug(raw);
  if (RESERVED_SLUGS.has(slug)) {
    throw new HttpError(
      400,
      "reserved_slug",
      `board slug "${slug}" is reserved`,
    );
  }
  return slug;
}

function validateTitle(raw: unknown, fallback: string): string {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string") {
    throw new HttpError(400, "invalid_board", "board title must be a string");
  }
  if (CONTROL_CHAR_PATTERN.test(raw)) {
    throw new HttpError(
      400,
      "invalid_board",
      "board title must not contain control characters",
    );
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > TITLE_MAX_LENGTH) {
    throw new HttpError(
      400,
      "invalid_board",
      `board title must be 1-${TITLE_MAX_LENGTH} characters`,
    );
  }
  return trimmed;
}

function metadataTooDeep(): HttpError {
  return new HttpError(
    400,
    "metadata_too_deep",
    `board metadata must nest at most ${METADATA_MAX_DEPTH} levels`,
  );
}

/** Checks the nesting and every key of parsed metadata; the metadata object is level 1. */
function checkMetadataTree(value: unknown, depth: number): void {
  if (typeof value !== "object" || value === null) return;
  if (depth > METADATA_MAX_DEPTH) throw metadataTooDeep();
  if (!Array.isArray(value)) {
    for (const key of Object.keys(value)) {
      if (UNSAFE_METADATA_KEYS.has(key)) {
        throw new HttpError(
          400,
          "unsafe_metadata_key",
          `board metadata must not use the key "${key}"`,
        );
      }
      if (
        key.length === 0 ||
        key.length > METADATA_KEY_MAX_LENGTH ||
        CONTROL_CHAR_PATTERN.test(key)
      ) {
        throw new HttpError(
          400,
          "invalid_metadata_key",
          `board metadata keys must be 1-${METADATA_KEY_MAX_LENGTH} characters without control characters`,
        );
      }
    }
  }
  for (const child of Object.values(value)) checkMetadataTree(child, depth + 1);
}

function validateMetadata(raw: unknown): Record<string, unknown> {
  if (raw === undefined) return {};
  if (!isPlainRecord(raw)) {
    throw new HttpError(
      400,
      "invalid_board",
      "board metadata must be a JSON object",
    );
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(raw);
  } catch (error) {
    // Nesting deep enough to overflow the stack.
    if (error instanceof RangeError) throw metadataTooDeep();
    throw new HttpError(
      400,
      "invalid_board",
      "board metadata must be JSON-serializable",
    );
  }
  if (encoder.encode(serialized).length > METADATA_MAX_BYTES) {
    throw new HttpError(
      400,
      "metadata_too_large",
      `board metadata exceeds ${METADATA_MAX_BYTES} bytes`,
    );
  }
  const metadata = JSON.parse(serialized) as Record<string, unknown>;
  checkMetadataTree(metadata, 1);
  return metadata;
}

function validateIdempotencyKey(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(raw)) {
    throw new HttpError(
      400,
      "invalid_idempotency_key",
      "idempotency key must be 1-255 printable ASCII characters without spaces",
    );
  }
  return raw;
}

function clampListLimit(raw: number | undefined): number {
  if (raw === undefined) return LIST_LIMIT_DEFAULT;
  if (!Number.isSafeInteger(raw) || raw < 1) {
    throw new HttpError(
      400,
      "invalid_request",
      `limit must be a whole number of at least 1, got ${String(raw)}`,
    );
  }
  return Math.min(raw, LIST_LIMIT_MAX);
}

const SORT_COLUMNS = {
  slug: boards.slug,
  createdAt: boards.createdAt,
  updatedAt: boards.updatedAt,
} as const satisfies Record<BoardSort, unknown>;
const SORT_ORDERS = { asc, desc } as const satisfies Record<
  BoardSortOrder,
  unknown
>;
const STATUS_PREDICATES: Record<BoardStatusFilter, SQL | undefined> = {
  active: isNull(boards.archivedAt),
  archived: isNotNull(boards.archivedAt),
  all: undefined,
};

/** Checks that a list option, which over HTTP is any string, names one of the choices. */
function validateChoice<T extends string>(
  name: string,
  raw: T,
  choices: Record<T, unknown>,
): T {
  if (!Object.hasOwn(choices, raw)) {
    throw new HttpError(
      400,
      "invalid_request",
      `${name} must be one of ${Object.keys(choices).join(", ")}`,
    );
  }
  return raw;
}

/** The sort key and slug of the last board on a page: where the next page starts. */
type ListBoundary = [key: string, slug: string];

/**
 * A list cursor carries the listing it came from, because its boundary means
 * nothing in another one: resuming there would skip or repeat boards.
 */
function encodeListCursor(
  listing: readonly string[],
  boundary: ListBoundary,
): string {
  return encodeBase64url(JSON.stringify([...listing, ...boundary]));
}

function decodeListCursor(
  raw: string,
  listing: readonly string[],
): ListBoundary {
  let decoded: unknown;
  try {
    decoded = JSON.parse(decodeBase64url(raw));
  } catch {
    decoded = undefined;
  }
  if (
    !Array.isArray(decoded) ||
    decoded.length !== listing.length + 2 ||
    !decoded.every((part) => typeof part === "string")
  ) {
    throw new HttpError(
      400,
      "invalid_cursor",
      "after must be the next value of an earlier page",
    );
  }
  if (listing.some((part, index) => decoded[index] !== part)) {
    throw new HttpError(
      400,
      "invalid_cursor",
      "after came from a listing with a different sort, order, status, or prefix",
    );
  }
  return decoded.slice(listing.length) as ListBoundary;
}

function isUniqueConstraintError(text: string): boolean {
  return (
    text.includes("UNIQUE constraint failed") ||
    text.includes("SQLITE_CONSTRAINT_UNIQUE") ||
    text.includes("SQLITE_CONSTRAINT_PRIMARYKEY")
  );
}

/** Runs a directory query, turning a D1 failure into its typed protocol error. */
async function typed<T>(query: Promise<T>): Promise<T> {
  try {
    return await query;
  } catch (error) {
    throw directoryError(error);
  }
}

/**
 * The columns an entry is read from. Naming them keeps every read working on a
 * database the lifecycle migration has not reached yet.
 */
const ENTRY_COLUMNS = {
  id: boards.id,
  slug: boards.slug,
  title: boards.title,
  metadata: boards.metadata,
  createdAt: boards.createdAt,
  updatedAt: boards.updatedAt,
};

function normalizeEntry(row: {
  id: string;
  slug: string;
  title: string;
  metadata: Record<string, unknown> | string;
  createdAt: string;
  updatedAt: string;
}): BoardDirectoryEntry {
  let metadata: Record<string, unknown> = {};
  if (isPlainRecord(row.metadata)) {
    metadata = row.metadata;
  } else if (typeof row.metadata === "string") {
    try {
      const parsed = JSON.parse(row.metadata) as unknown;
      if (isPlainRecord(parsed)) metadata = parsed;
    } catch {
      metadata = {};
    }
  }
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    metadata,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Instantiates a typed `drizzle-orm/d1` database for the board directory. */
export function createDirectoryDb(d1: D1DatabaseLike): DirectoryDrizzleDb {
  return drizzle(d1 as unknown as DrizzleD1Client, {
    schema: directorySchema,
  });
}

/**
 * Applies the D1 board directory DDL statements. Safe to run again, and on a
 * database with only some of them applied, in tests or startup bootstrap;
 * production Workers should prefer `wrangler d1 migrations apply`.
 */
export async function applyDirectoryMigrations(
  d1: D1DatabaseLike,
): Promise<void> {
  for (const stmt of DIRECTORY_MIGRATION_SQL) {
    await d1.prepare(stmt).run();
  }
  for (const stmt of DIRECTORY_LIFECYCLE_MIGRATION_SQL) {
    try {
      await d1.prepare(stmt).run();
    } catch (error) {
      // The column is already there. Asking first would race another bootstrap.
      if (!d1ErrorText(error).includes("duplicate column name")) throw error;
    }
  }
}

function prefixUpperBound(prefix: string): string | null {
  for (let i = prefix.length - 1; i >= 0; i -= 1) {
    const code = prefix.charCodeAt(i);
    if (code < 0xffff) {
      return prefix.slice(0, i) + String.fromCharCode(code + 1);
    }
  }
  return null;
}

/**
 * Creates the thin D1 board directory over `drizzle-orm/d1`. Each entry maps a
 * human-readable URL `slug` to an immutable Durable Object identity (`id`),
 * keeping live board state completely isolated inside its per-board DO.
 */
export function createBoardDirectory(
  d1: D1DatabaseLike,
  options: BoardDirectoryOptions = {},
): BoardDirectory {
  const db = createDirectoryDb(d1);
  const now = options.now ?? (() => new Date().toISOString());
  const nextId = options.id ?? (() => crypto.randomUUID());

  const patchFrom = (
    input: UpdateBoardInput,
  ): Partial<{
    title: string;
    metadata: Record<string, unknown>;
    updatedAt: string;
  }> => ({
    updatedAt: now(),
    ...(input.title !== undefined
      ? { title: validateTitle(input.title, "") }
      : {}),
    ...(input.metadata !== undefined
      ? { metadata: validateMetadata(input.metadata) }
      : {}),
  });

  return {
    async list(listOptions: ListBoardsOptions = {}): Promise<ListBoardsResult> {
      const limit = clampListLimit(listOptions.limit);
      const sort = validateChoice(
        "sort",
        listOptions.sort ?? "slug",
        SORT_COLUMNS,
      );
      const order = validateChoice(
        "order",
        listOptions.order ?? "asc",
        SORT_ORDERS,
      );
      const status = validateChoice(
        "status",
        listOptions.status ?? "all",
        STATUS_PREDICATES,
      );
      const prefix = listOptions.prefix ?? "";
      const listing = [sort, order, status, prefix];
      const sortColumn = SORT_COLUMNS[sort];
      const predicates = [STATUS_PREDICATES[status]];
      if (prefix.length > 0) {
        predicates.push(gte(boards.slug, prefix));
        const upper = prefixUpperBound(prefix);
        if (upper !== null) {
          predicates.push(lt(boards.slug, upper));
        }
      }
      if (listOptions.after !== undefined && listOptions.after.length > 0) {
        const [key, slug] = decodeListCursor(listOptions.after, listing);
        const beyond = sql.raw(order === "asc" ? ">" : "<");
        predicates.push(
          sql`(${sortColumn}, ${boards.slug}) ${beyond} (${key}, ${slug})`,
        );
      }
      const query = db
        .select(ENTRY_COLUMNS)
        .from(boards)
        .where(and(...predicates))
        .orderBy(
          SORT_ORDERS[order](sortColumn),
          SORT_ORDERS[order](boards.slug),
        )
        .limit(limit + 1);
      const rows = await typed(query.all());
      const page = rows.slice(0, limit).map(normalizeEntry);
      const last = page[page.length - 1];
      return {
        boards: page,
        next:
          rows.length > limit && last !== undefined
            ? encodeListCursor(listing, [last[sort], last.slug])
            : null,
      };
    },

    async getBySlug(slug: string): Promise<BoardDirectoryEntry | null> {
      if (!SLUG_PATTERN.test(slug)) return null;
      const row = await typed(
        db
          .select(ENTRY_COLUMNS)
          .from(boards)
          .where(eq(boards.slug, slug))
          .get(),
      );
      return row ? normalizeEntry(row) : null;
    },

    async create(input: CreateBoardInput): Promise<BoardDirectoryEntry> {
      const slug = validateNewBoardSlug(input.slug);
      const title = validateTitle(input.title, slug);
      const metadata = validateMetadata(input.metadata);
      const idempotencyKey = validateIdempotencyKey(input.idempotencyKey);
      const idempotencyHash =
        idempotencyKey === undefined
          ? undefined
          : await sha256Hex(
              encoder.encode(canonical({ slug, title, metadata })),
            );
      const stamp = now();
      const entry: BoardDirectoryEntry = {
        id: nextId(),
        slug,
        title,
        metadata,
        createdAt: stamp,
        updatedAt: stamp,
      };
      try {
        await db
          .insert(boards)
          .values({ ...entry, idempotencyKey, idempotencyHash })
          .run();
      } catch (error) {
        const text = d1ErrorText(error);
        if (isUniqueConstraintError(text)) {
          // Looked up only after losing the insert, so concurrent retries of one
          // create settle here too.
          const original =
            idempotencyKey === undefined
              ? undefined
              : await typed(
                  db
                    .select({ ...ENTRY_COLUMNS, hash: boards.idempotencyHash })
                    .from(boards)
                    .where(eq(boards.idempotencyKey, idempotencyKey))
                    .get(),
                );
          if (original !== undefined) {
            if (original.hash === idempotencyHash) {
              return normalizeEntry(original);
            }
            throw new HttpError(
              409,
              "idempotency_conflict",
              "this idempotency key already created a board from a different payload",
            );
          }
          if (text.includes("boards.slug")) {
            throw new HttpError(
              409,
              "board_exists",
              `a board with slug "${slug}" already exists`,
            );
          }
        }
        throw directoryError(error);
      }
      return entry;
    },

    async update(
      slug: string,
      input: UpdateBoardInput,
    ): Promise<BoardDirectoryEntry> {
      const validSlug = validateBoardSlug(slug);
      const updated = await typed(
        db
          .update(boards)
          .set(patchFrom(input))
          .where(eq(boards.slug, validSlug))
          .returning(ENTRY_COLUMNS)
          .get(),
      );
      if (updated === undefined) {
        throw new HttpError(
          404,
          "board_not_found",
          `board not found: ${validSlug}`,
        );
      }
      return normalizeEntry(updated);
    },

    async updateById(
      id: string,
      input: UpdateBoardInput,
    ): Promise<BoardDirectoryEntry> {
      const updated = await typed(
        db
          .update(boards)
          .set(patchFrom(input))
          .where(eq(boards.id, id))
          .returning(ENTRY_COLUMNS)
          .get(),
      );
      if (updated === undefined) {
        throw new HttpError(404, "board_not_found", `board not found: ${id}`);
      }
      return normalizeEntry(updated);
    },

    async delete(
      slug: string,
    ): Promise<{ ok: true; id: string; slug: string }> {
      const validSlug = validateBoardSlug(slug);
      const deleted = await typed(
        db
          .delete(boards)
          .where(eq(boards.slug, validSlug))
          .returning({ id: boards.id, slug: boards.slug })
          .get(),
      );
      if (deleted === undefined) {
        throw new HttpError(
          404,
          "board_not_found",
          `board not found: ${validSlug}`,
        );
      }
      return { ok: true, id: deleted.id, slug: deleted.slug };
    },

    async deleteById(
      id: string,
    ): Promise<{ ok: true; id: string; slug: string }> {
      const deleted = await typed(
        db
          .delete(boards)
          .where(eq(boards.id, id))
          .returning({ id: boards.id, slug: boards.slug })
          .get(),
      );
      if (deleted === undefined) {
        throw new HttpError(404, "board_not_found", `board not found: ${id}`);
      }
      return { ok: true, id: deleted.id, slug: deleted.slug };
    },
  };
}
