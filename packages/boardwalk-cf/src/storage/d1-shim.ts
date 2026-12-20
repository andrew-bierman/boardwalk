import { Database } from "bun:sqlite";
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
} from "../directory/directory.ts";

type SqlBinding = null | number | string | Uint8Array | boolean;

function normalizeBinding(value: unknown): SqlBinding {
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "string" ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value === undefined) {
    throw new TypeError("D1_TYPE_ERROR: Type 'undefined' not supported");
  }
  return JSON.stringify(value);
}

interface InternalPrepared extends D1PreparedStatementLike {
  readonly query: string;
  readonly bindings: SqlBinding[];
}

/**
 * Local `bun:sqlite`-backed Cloudflare D1 shim for in-process unit/integration
 * tests over `drizzle-orm/d1` — executes real SQLite statements with no mocks.
 */
export class ShimD1Database implements D1DatabaseLike {
  private readonly db: Database;

  constructor(source: Database | string = ":memory:") {
    this.db = typeof source === "string" ? new Database(source) : source;
    this.db.exec("PRAGMA journal_mode = WAL");
  }

  close(): void {
    this.db.close();
  }

  prepare(query: string): D1PreparedStatementLike {
    const db = this.db;
    const makeStatement = (bindings: SqlBinding[]): InternalPrepared => ({
      query,
      bindings,
      bind(...values: unknown[]): D1PreparedStatementLike {
        return makeStatement(values.map(normalizeBinding));
      },
      async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
        const stmt = db.prepare(query);
        const results = stmt.all(...bindings) as T[];
        return { results };
      },
      async first<T = Record<string, unknown>>(
        colName?: string,
      ): Promise<T | null> {
        const stmt = db.prepare(query);
        const row = stmt.get(...bindings) as Record<string, unknown> | null;
        if (row === null || row === undefined) return null;
        if (colName !== undefined) {
          return (row[colName] as T | undefined) ?? null;
        }
        return row as T;
      },
      async run(): Promise<{ success: true; meta: { changes: number } }> {
        const stmt = db.prepare(query);
        const info = stmt.run(...bindings);
        return { success: true, meta: { changes: info.changes } };
      },
      async raw<T = unknown[]>(options?: {
        columnNames?: boolean;
      }): Promise<T[]> {
        const stmt = db.prepare(query);
        const values = stmt.values(...bindings) as T[];
        if (options?.columnNames) {
          return [stmt.columnNames as unknown as T, ...values];
        }
        return values;
      },
    });
    return makeStatement([]);
  }

  async batch<T = unknown>(
    statements: D1PreparedStatementLike[],
  ): Promise<Array<{ results?: T[] }>> {
    const results: Array<{ results?: T[] }> = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const stmt of statements) {
        const rows = await stmt.all<T>();
        results.push(rows);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Already rolled back.
      }
      throw error;
    }
    return results;
  }

  async exec(query: string): Promise<{ count: number; duration: number }> {
    const start = Date.now();
    this.db.exec(query);
    return { count: 1, duration: Date.now() - start };
  }
}
