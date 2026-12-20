import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Thin Cloudflare D1 board directory table: tracks each board's immutable DO
 * identity (`id`), URL slug (`slug`), display title, arbitrary JSON metadata,
 * and timestamps. All live board state (messages, tasks, leases, events, sync)
 * remains isolated inside each board's own SQLite Durable Object.
 */
export const boards = sqliteTable(
  "boards",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull().unique(),
    title: text("title").notNull(),
    metadata: text("metadata", { mode: "json" })
      .$type<Record<string, unknown>>()
      .notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("boards_created_at_idx").on(table.createdAt, table.slug)],
);

export const directorySchema = { boards };

export type DirectorySchema = typeof directorySchema;

/**
 * Idempotent SQL DDL matching `templates/worker/migrations/0000_create_boards_directory.sql`.
 * Executed by `applyDirectoryMigrations()` for tests and programmatic bootstrap;
 * production Workers apply the SQL migration file via `wrangler d1 migrations apply`.
 */
export const DIRECTORY_MIGRATION_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS boards (
    id TEXT PRIMARY KEY NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    metadata TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS boards_created_at_idx ON boards (created_at, slug)`,
];
