import {
  drizzle,
  type DrizzleSqliteDODatabase,
} from "drizzle-orm/durable-sqlite";
import { boardSchema, type BoardSchema } from "../store/drizzle-schema.ts";
import type { Storage } from "./interface.ts";

type DrizzleDOClient = Parameters<typeof drizzle>[0];

/**
 * Typed Drizzle ORM database bound to a board's SQLite Durable Object storage
 * (or the local bun:sqlite ShimStorage behind the exact same Storage seam).
 */
export type BoardDrizzleDb = DrizzleSqliteDODatabase<BoardSchema>;

/**
 * Instantiates a synchronous `drizzle-orm/durable-sqlite` database over the
 * package's Storage seam. Both Cloudflare Durable Objects (`ctx.storage`) and
 * the local `ShimStorage` (`bun:sqlite`) satisfy the same `sql.exec` +
 * `transactionSync` contract.
 */
export function createBoardDb(storage: Storage): BoardDrizzleDb {
  return drizzle(storage as unknown as DrizzleDOClient, {
    schema: boardSchema,
  });
}
