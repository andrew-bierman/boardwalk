import { Database } from "bun:sqlite";
import {
  createSqlCursor,
  type Sql,
  type SqlCursor,
  type SqlRow,
  type SqlValue,
  type Storage,
} from "./interface.ts";

type Prepared = ReturnType<Database["prepare"]>;

/**
 * True when a value is a promise-like. The transaction discipline here is
 * synchronous-only: nothing may await while a transaction holds the database.
 */
function isThenable(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/** Maps positional SQLite rows into column-keyed records using the statement's column names. */
function rowsFromValues(
  columnNames: readonly string[],
  rawRows: readonly SqlValue[][],
): SqlRow[] {
  if (columnNames.length === 0 || rawRows.length === 0) return [];
  const rows: SqlRow[] = new Array<SqlRow>(rawRows.length);
  for (let r = 0; r < rawRows.length; r++) {
    const raw = rawRows[r]!;
    const record: SqlRow = {};
    for (let c = 0; c < columnNames.length; c++) {
      record[columnNames[c]!] = raw[c] ?? null;
    }
    rows[r] = record;
  }
  return rows;
}

/**
 * The local leg of the storage seam: bun:sqlite behind the same exec and
 * transactionSync surface the Durable Object's ctx.storage presents in workerd,
 * including `raw()` and cursor iteration for `drizzle-orm/durable-sqlite`.
 *
 * The transaction is synchronous-only, and that is enforced, not documented: a
 * callback that returns a thenable rolls the transaction back and is refused.
 * Write transactions begin IMMEDIATE, so a transaction holds the write lock from
 * the first statement — the serialized shape the claim-then-write commit needs.
 */
export class ShimStorage implements Storage {
  readonly sql: Sql;

  private readonly db: Database;
  private readonly statements = new Map<string, Prepared>();
  private depth = 0;

  constructor(source: Database | string) {
    this.db = typeof source === "string" ? new Database(source) : source;
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.sql = {
      exec: (query: string, ...bindings: SqlValue[]): SqlCursor => {
        let statement = this.statements.get(query);
        if (statement === undefined) {
          statement = this.db.prepare(query);
          this.statements.set(query, statement);
        }
        const rawRows = statement.values(...bindings) as SqlValue[][];
        const columnNames = statement.columnNames;
        let cachedRows: SqlRow[] | null = null;
        const getRows = (): SqlRow[] => {
          if (cachedRows === null) {
            cachedRows = rowsFromValues(columnNames, rawRows);
          }
          return cachedRows;
        };
        let index = 0;
        let consumed = false;
        const drainRows = (): SqlRow[] => {
          if (consumed) return [];
          consumed = true;
          const rows = getRows();
          const remaining = index === 0 ? rows : rows.slice(index);
          index = rows.length;
          return remaining;
        };
        const drainRaw = (): SqlValue[][] => {
          if (consumed) return [];
          consumed = true;
          const remaining = index === 0 ? rawRows : rawRows.slice(index);
          index = rawRows.length;
          return remaining;
        };
        return {
          toArray: () => drainRows(),
          raw: () => {
            const drained = drainRaw();
            return {
              toArray: () => drained,
              [Symbol.iterator]: () => drained[Symbol.iterator](),
            };
          },
          next: (): IteratorResult<SqlRow> => {
            if (consumed) return { value: undefined, done: true };
            const rows = getRows();
            if (index < rows.length) {
              const value = rows[index++]!;
              if (index >= rows.length) consumed = true;
              return { value, done: false };
            }
            consumed = true;
            return { value: undefined, done: true };
          },
          [Symbol.iterator]: () => drainRows()[Symbol.iterator](),
        };
      },
      databaseSize: (): number => {
        const pageCountRow = this.db
          .prepare("PRAGMA page_count")
          .values()[0] as [number] | undefined;
        const pageSizeRow = this.db.prepare("PRAGMA page_size").values()[0] as
          [number] | undefined;
        const bytes =
          Number(pageCountRow?.[0] ?? 0) * Number(pageSizeRow?.[0] ?? 0);
        return Number.isFinite(bytes) && bytes >= 0 ? bytes : 0;
      },
    };
  }

  /** Closes the database. What was committed is on disk; what wasn't is gone. */
  close(): void {
    this.db.close();
  }

  transactionSync<T>(callback: () => T): T {
    if (this.depth > 0) {
      // Already inside a transaction: the callback joins it. A thenable still
      // refuses — the outer transaction rolls back when the refusal propagates.
      const joined = callback();
      if (isThenable(joined))
        throw new TypeError(
          "a transaction callback must be synchronous: nothing may await inside a transaction",
        );
      return joined;
    }
    this.db.exec("BEGIN IMMEDIATE");
    this.depth++;
    try {
      const result = callback();
      if (isThenable(result)) {
        this.db.exec("ROLLBACK");
        throw new TypeError(
          "a transaction callback must be synchronous: nothing may await inside a transaction",
        );
      }
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // The transaction was already over (a refusal above rolled it back).
      }
      throw error;
    } finally {
      this.depth--;
    }
  }
}

export { createSqlCursor };
