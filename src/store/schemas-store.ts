import type { SchemaView } from "@vercel/board";
import {
  BUILT_IN_SCHEMAS,
  canonical,
  checkValue,
  findBlocks,
} from "@vercel/board/schemas";
import type { SqlRow, Storage } from "../storage/interface.ts";

/** Maximum number of custom schema versions a single board may register. */
export const SCHEMAS_MAX = 500;

/** Built-in schemas every board carries, always listed before custom schemas. */
export const BUILT_IN_SCHEMA_VIEWS: readonly SchemaView[] =
  BUILT_IN_SCHEMAS.map((entry) => ({
    id: `${entry.name}@${entry.version}`,
    name: entry.name,
    version: entry.version,
    description: entry.description,
    schema: entry.schema,
    builtIn: true,
    by: null,
    at: null,
  }));

const BUILT_IN_BY_ID: ReadonlyMap<string, SchemaView> = new Map(
  BUILT_IN_SCHEMA_VIEWS.map((entry) => [entry.id, entry]),
);

const BUILT_IN_NAMES: ReadonlySet<string> = new Set(
  BUILT_IN_SCHEMAS.map((entry) => entry.name),
);

/** Whether `name` is reserved by one of the board's built-in schemas. */
export function isBuiltInSchemaName(name: string): boolean {
  return BUILT_IN_NAMES.has(name);
}

export interface CreateSchemaInput {
  name: string;
  version: number;
  description: string | null;
  schema: Record<string, unknown>;
  by: string;
}

export type CreateSchemaResult =
  | { ok: true; schema: SchemaView; created: boolean }
  | {
      ok: false;
      code: "schema_immutable";
      differs: "definition" | "description";
    }
  | { ok: false; code: "too_many_schemas" };

export type BlockValidationResult =
  | { ok: true }
  | { ok: false; code: "invalid_block" | "schema_not_found"; message: string };

export interface SchemasStoreOptions {
  now?: () => string;
}

const CREATE_SCHEMAS_TABLE = `CREATE TABLE IF NOT EXISTS schemas (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version INTEGER NOT NULL,
  description TEXT,
  schema TEXT NOT NULL,
  by TEXT NOT NULL,
  created_at TEXT NOT NULL
)`;

function rowToSchemaView(row: SqlRow): SchemaView | null {
  if (typeof row.schema !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.schema) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  return {
    id: String(row.id),
    name: String(row.name),
    version: Number(row.version),
    description:
      row.description === null || row.description === undefined
        ? null
        : String(row.description),
    schema: parsed as Record<string, unknown>,
    builtIn: false,
    by: String(row.by),
    at: String(row.created_at),
  };
}

/**
 * Durable schema registry over the single `Storage` seam.
 * Built-in schemas are always served first; custom schema versions are
 * immutable once registered and persisted synchronously in SQLite.
 */
export class SchemasStore {
  private readonly now: () => string;

  constructor(
    private readonly storage: Storage,
    options: SchemasStoreOptions = {},
  ) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.storage.transactionSync(() => {
      this.storage.sql.exec(CREATE_SCHEMAS_TABLE);
    });
  }

  /** Lists all schemas: built-ins first, then registered versions by name and version. */
  list(): SchemaView[] {
    const rows = this.storage.sql
      .exec(
        "SELECT id, name, version, description, schema, by, created_at FROM schemas ORDER BY name ASC, version ASC",
      )
      .toArray();
    const custom: SchemaView[] = [];
    for (const row of rows) {
      const view = rowToSchemaView(row);
      if (view !== null) custom.push(view);
    }
    return [...BUILT_IN_SCHEMA_VIEWS, ...custom];
  }

  /** Reads one schema by `name@version`, or null when not present. */
  get(id: string): SchemaView | null {
    const builtIn = BUILT_IN_BY_ID.get(id);
    if (builtIn !== undefined) return builtIn;
    const row = this.storage.sql
      .exec(
        "SELECT id, name, version, description, schema, by, created_at FROM schemas WHERE id = ?",
        id,
      )
      .toArray()[0];
    return row === undefined ? null : rowToSchemaView(row);
  }

  /**
   * Registers a schema version atomically. Re-registering the exact same
   * definition and description is idempotent (`created: false`); any change
   * is refused as `schema_immutable`.
   */
  create(input: CreateSchemaInput): CreateSchemaResult {
    const id = `${input.name}@${input.version}`;
    return this.storage.transactionSync(() => {
      const existingRow = this.storage.sql
        .exec(
          "SELECT id, name, version, description, schema, by, created_at FROM schemas WHERE id = ?",
          id,
        )
        .toArray()[0];
      if (existingRow !== undefined) {
        const existing = rowToSchemaView(existingRow);
        if (existing === null) {
          return {
            ok: false as const,
            code: "schema_immutable" as const,
            differs: "definition" as const,
          };
        }
        if (canonical(existing.schema) !== canonical(input.schema)) {
          return {
            ok: false as const,
            code: "schema_immutable" as const,
            differs: "definition" as const,
          };
        }
        if (existing.description !== input.description) {
          return {
            ok: false as const,
            code: "schema_immutable" as const,
            differs: "description" as const,
          };
        }
        return { ok: true as const, schema: existing, created: false };
      }

      const countRow = this.storage.sql
        .exec("SELECT COUNT(*) AS n FROM schemas")
        .toArray()[0];
      if (Number(countRow?.n ?? 0) >= SCHEMAS_MAX) {
        return { ok: false as const, code: "too_many_schemas" as const };
      }

      const createdAt = this.now();
      this.storage.sql.exec(
        `INSERT INTO schemas (id, name, version, description, schema, by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.name,
        input.version,
        input.description,
        JSON.stringify(input.schema),
        input.by,
        createdAt,
      );
      return {
        ok: true as const,
        schema: {
          id,
          name: input.name,
          version: input.version,
          description: input.description,
          schema: input.schema,
          builtIn: false,
          by: input.by,
          at: createdAt,
        },
        created: true,
      };
    });
  }

  /**
   * Validates every top-level fenced `json#<name>@<version>` block in `text`
   * against built-in and registered schemas.
   */
  validateBlocks(text: string): BlockValidationResult {
    if (!text.includes("json#")) return { ok: true };
    for (const found of findBlocks(text)) {
      if (found.problem !== undefined) {
        return {
          ok: false,
          code: "invalid_block",
          message: found.problem,
        };
      }
      const schema = this.get(found.id);
      if (schema === null) {
        return {
          ok: false,
          code: "schema_not_found",
          message: `the ${found.id} block names a schema this board doesn't have`,
        };
      }
      const problem = checkValue(schema.schema, found.data);
      if (problem !== null) {
        return {
          ok: false,
          code: "invalid_block",
          message: `the ${found.id} block doesn't match its schema: ${problem}`,
        };
      }
    }
    return { ok: true };
  }
}
