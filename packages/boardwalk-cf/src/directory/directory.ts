import { HttpError } from "@vercel/board";
import { and, asc, eq, gt, gte, lt } from "drizzle-orm";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import {
  boards,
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
}

export interface UpdateBoardInput {
  title?: string;
  metadata?: Record<string, unknown>;
}

export interface ListBoardsOptions {
  prefix?: string;
  after?: string;
  limit?: number;
}

export interface ListBoardsResult {
  boards: BoardDirectoryEntry[];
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
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f-\u009f]/;
const TITLE_MAX_LENGTH = 200;
const METADATA_MAX_BYTES = 64 * 1024;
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
  } catch {
    throw new HttpError(
      400,
      "invalid_board",
      "board metadata must be JSON-serializable",
    );
  }
  if (encoder.encode(serialized).length > METADATA_MAX_BYTES) {
    throw new HttpError(
      400,
      "invalid_board",
      `board metadata exceeds ${METADATA_MAX_BYTES} bytes`,
    );
  }
  return JSON.parse(serialized) as Record<string, unknown>;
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

function isUniqueConstraintError(error: unknown): boolean {
  const parts: string[] = [];
  if (error instanceof Error) {
    parts.push(error.message);
    const cause = (error as { cause?: unknown }).cause;
    if (cause instanceof Error) parts.push(cause.message);
    else if (typeof cause === "string") parts.push(cause);
  } else {
    parts.push(String(error));
  }
  const combined = parts.join(" ");
  return (
    combined.includes("UNIQUE constraint failed") ||
    combined.includes("SQLITE_CONSTRAINT_UNIQUE") ||
    combined.includes("SQLITE_CONSTRAINT_PRIMARYKEY")
  );
}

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
 * Applies the idempotent D1 board directory DDL statements. Safe to run in
 * tests or startup bootstrap; production Workers should prefer
 * `wrangler d1 migrations apply`.
 */
export async function applyDirectoryMigrations(
  d1: D1DatabaseLike,
): Promise<void> {
  for (const stmt of DIRECTORY_MIGRATION_SQL) {
    await d1.prepare(stmt).run();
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
      const predicates = [];
      if (listOptions.prefix !== undefined && listOptions.prefix.length > 0) {
        const prefix = listOptions.prefix;
        predicates.push(gte(boards.slug, prefix));
        const upper = prefixUpperBound(prefix);
        if (upper !== null) {
          predicates.push(lt(boards.slug, upper));
        }
      }
      if (listOptions.after !== undefined && listOptions.after.length > 0) {
        predicates.push(gt(boards.slug, listOptions.after));
      }
      const query = db
        .select()
        .from(boards)
        .where(predicates.length > 0 ? and(...predicates) : undefined)
        .orderBy(asc(boards.slug))
        .limit(limit + 1);
      const rows = await query.all();
      const page = rows.slice(0, limit).map(normalizeEntry);
      const last = page[page.length - 1];
      return {
        boards: page,
        next: rows.length > limit && last !== undefined ? last.slug : null,
      };
    },

    async getBySlug(slug: string): Promise<BoardDirectoryEntry | null> {
      if (!SLUG_PATTERN.test(slug)) return null;
      const row = await db
        .select()
        .from(boards)
        .where(eq(boards.slug, slug))
        .get();
      return row ? normalizeEntry(row) : null;
    },

    async create(input: CreateBoardInput): Promise<BoardDirectoryEntry> {
      const slug = validateBoardSlug(input.slug);
      const title = validateTitle(input.title, slug);
      const metadata = validateMetadata(input.metadata);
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
        await db.insert(boards).values(entry).run();
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          throw new HttpError(
            409,
            "board_exists",
            `a board with slug "${slug}" already exists`,
          );
        }
        throw error;
      }
      return entry;
    },

    async update(
      slug: string,
      input: UpdateBoardInput,
    ): Promise<BoardDirectoryEntry> {
      const validSlug = validateBoardSlug(slug);
      const updated = await db
        .update(boards)
        .set(patchFrom(input))
        .where(eq(boards.slug, validSlug))
        .returning()
        .get();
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
      const updated = await db
        .update(boards)
        .set(patchFrom(input))
        .where(eq(boards.id, id))
        .returning()
        .get();
      if (updated === undefined) {
        throw new HttpError(404, "board_not_found", `board not found: ${id}`);
      }
      return normalizeEntry(updated);
    },

    async delete(
      slug: string,
    ): Promise<{ ok: true; id: string; slug: string }> {
      const validSlug = validateBoardSlug(slug);
      const deleted = await db
        .delete(boards)
        .where(eq(boards.slug, validSlug))
        .returning({ id: boards.id, slug: boards.slug })
        .get();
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
      const deleted = await db
        .delete(boards)
        .where(eq(boards.id, id))
        .returning({ id: boards.id, slug: boards.slug })
        .get();
      if (deleted === undefined) {
        throw new HttpError(404, "board_not_found", `board not found: ${id}`);
      }
      return { ok: true, id: deleted.id, slug: deleted.slug };
    },
  };
}
