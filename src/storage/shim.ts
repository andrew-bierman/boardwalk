import { Database } from "bun:sqlite";
import type { Sql, SqlCursor, SqlRow, SqlValue, Storage } from "./interface.ts";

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

/**
 * The local leg of the storage seam: bun:sqlite behind the same exec and
 * transactionSync surface the Durable Object's ctx.storage presents in workerd.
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
    this.sql = {
      exec: (query: string, ...bindings: SqlValue[]): SqlCursor => {
        let statement = this.statements.get(query);
        if (statement === undefined) {
          statement = this.db.prepare(query);
          this.statements.set(query, statement);
        }
        const rows = statement.all(...bindings) as SqlRow[];
        return { toArray: () => rows };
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
