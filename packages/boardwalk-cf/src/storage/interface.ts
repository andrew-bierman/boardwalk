/** A value bound into, or read out of, one SQL statement. */
export type SqlValue = null | number | string | Uint8Array;

/** One result row, keyed by column name. */
export type SqlRow = Record<string, SqlValue>;

/** Raw positional-column view of a cursor, as Cloudflare's SqlStorageCursor and Drizzle expect. */
export interface SqlRawCursor {
  toArray(): SqlValue[][];
  [Symbol.iterator](): IterableIterator<SqlValue[]>;
}

/**
 * One statement's results. A cursor is drained synchronously (via `toArray`,
 * `raw().toArray()`, or iteration) before anything awaits.
 */
export interface SqlCursor {
  toArray(): SqlRow[];
  raw(): SqlRawCursor;
  next(): IteratorResult<SqlRow>;
  [Symbol.iterator](): IterableIterator<SqlRow>;
}

/** Builds a full SqlCursor from materialized keyed rows and optional positional raw rows. */
export function createSqlCursor(
  rows: SqlRow[],
  rawRows?: SqlValue[][],
): SqlCursor {
  let index = 0;
  const cursor: SqlCursor = {
    toArray: () => rows,
    raw: () => {
      const values = rawRows ?? rows.map((row) => Object.values(row));
      return {
        toArray: () => values,
        [Symbol.iterator]: () => values[Symbol.iterator](),
      };
    },
    next: (): IteratorResult<SqlRow> => {
      if (index < rows.length) {
        return { value: rows[index++]!, done: false };
      }
      return { value: undefined, done: true };
    },
    [Symbol.iterator]: () => rows[Symbol.iterator](),
  };
  return cursor;
}

/** The engine-facing SQL surface: parameterized exec, rows via toArray/raw/iteration. */
export interface Sql {
  exec(query: string, ...bindings: SqlValue[]): SqlCursor;
  /** Optional byte size of the underlying SQLite database (DO `ctx.storage.sql.databaseSize` or `PRAGMA page_count * page_size`). */
  databaseSize?: () => number;
}

/**
 * Optional alarm scheduler hook: wired to `ctx.storage.setAlarm` / `deleteAlarm`
 * inside a Durable Object so scheduled sends survive hibernation and restarts.
 */
export interface AlarmScheduler {
  setAlarm(atMs: number): Promise<void> | void;
  deleteAlarm(): Promise<void> | void;
}

/**
 * The storage seam: the only engine-aware abstraction point in the package. The
 * storage core codes against this interface — `bun:sqlite` locally (the shim), and
 * `ctx.storage.sql` inside the Durable Object in workerd. Nothing outside
 * src/storage names an engine.
 */
export interface Storage {
  readonly sql: Sql;
  /** Runs callback synchronously inside one write transaction. */
  transactionSync<T>(callback: () => T): T;
  /** Durable alarm hook when backed by a Cloudflare Durable Object. */
  readonly alarm?: AlarmScheduler;
}

/**
 * Refuses a promise-like transaction result. The transaction discipline is
 * synchronous-only on every engine: nothing may await while a transaction
 * holds the database. Throwing inside the transaction callback rolls it back.
 */
export function assertSynchronous<T>(result: T): T {
  if (
    typeof result === "object" &&
    result !== null &&
    typeof (result as { then?: unknown }).then === "function"
  ) {
    throw new TypeError(
      "a transaction callback must be synchronous: nothing may await inside a transaction",
    );
  }
  return result;
}
