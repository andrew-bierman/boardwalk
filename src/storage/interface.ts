/** A value bound into, or read out of, one SQL statement. */
export type SqlValue = null | number | string | Uint8Array;

/** One result row, keyed by column name. */
export type SqlRow = Record<string, SqlValue>;

/** One statement's results. A cursor is drained with toArray before anything awaits. */
export interface SqlCursor {
  toArray(): SqlRow[];
}

/** The engine-facing SQL surface: parameterized exec, rows via toArray. */
export interface Sql {
  exec(query: string, ...bindings: SqlValue[]): SqlCursor;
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
}
