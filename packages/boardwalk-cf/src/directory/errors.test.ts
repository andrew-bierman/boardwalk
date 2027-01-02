import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DrizzleQueryError } from "drizzle-orm";
import { createBoardWorker, type BoardWorkerEnv } from "../multi-board.ts";
import { ShimD1Database } from "../storage/d1-shim.ts";
import { applyDirectoryMigrations, createBoardDirectory } from "./directory.ts";
import { directoryError } from "./errors.ts";
import { DIRECTORY_MIGRATION_SQL } from "./schema.ts";

const READS = [
  "GET /boards",
  "GET /boards/alpha",
  "GET /boards/alpha/messages",
  "PUT /boards/alpha/uploads/ticket",
  "GET /boards/alpha/admin/entry",
  "GET /boards/alpha/admin/health",
  "GET /boards/alpha/inspect",
];
const WRITES = ["POST /boards", "PATCH /boards/alpha", "DELETE /boards/alpha"];

/** Calls a `/boards` route as the operator. Each of these fails in D1 before any board is reached. */
async function call(d1: ShimD1Database, route: string): Promise<Response> {
  const unreachable = (): never => {
    throw new Error("no board should be reached");
  };
  const env: BoardWorkerEnv = {
    BOARD: { idFromName: (name: string) => name, get: unreachable },
    BOARDS_DB: d1,
    BOARD_TOKEN: "secret",
    BOARD_URL: "https://boards.example",
  };
  const [method, path] = route.split(" ") as [string, string];
  const body =
    method === "POST"
      ? { slug: "new", metadata: { filler: "x".repeat(60_000) } }
      : method === "PATCH"
        ? { title: "New" }
        : undefined;
  return createBoardWorker({ transportFor: () => unreachable }).fetch(
    new Request(`https://boards.example${path}`, {
      method,
      headers: { authorization: "Bearer secret", "x-upload-token": "token" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env,
  );
}

async function expectFailure(
  d1: ShimD1Database,
  routes: string[],
  status: number,
  code: string,
  retryAfter: string | null = null,
): Promise<void> {
  for (const route of routes) {
    const response = await call(d1, route);
    const body = (await response.json()) as { error: { code: string } };
    expect({
      route,
      status: response.status,
      code: body.error.code,
      retryAfter: response.headers.get("retry-after"),
    }).toEqual({ route, status, code, retryAfter });
  }
}

/** Runs against a migrated database file holding the board `alpha`. */
async function withDirectory(
  run: (d1: ShimD1Database, file: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "board-directory-"));
  const file = join(dir, "directory.sqlite");
  const d1 = new ShimD1Database(file);
  try {
    await applyDirectoryMigrations(d1);
    await createBoardDirectory(d1).create({ slug: "alpha" });
    // Without a WAL file, a lock stops readers too and every page is in the one file.
    await d1.exec("PRAGMA journal_mode = DELETE");
    await run(d1, file);
  } finally {
    d1.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("D1 failures on the /boards routes", () => {
  test("a database without the directory's schema answers directory_not_migrated", async () => {
    const d1 = new ShimD1Database(":memory:");
    try {
      await expectFailure(
        d1,
        [...READS, ...WRITES],
        503,
        "directory_not_migrated",
      );
      // One migration behind, only creating a board needs the missing columns.
      for (const stmt of DIRECTORY_MIGRATION_SQL) await d1.prepare(stmt).run();
      await expectFailure(d1, ["POST /boards"], 503, "directory_not_migrated");
    } finally {
      d1.close();
    }
  });

  test("a locked database answers directory_busy with Retry-After, and works once released", async () => {
    await withDirectory(async (d1, file) => {
      const other = new Database(file);
      try {
        other.exec("BEGIN EXCLUSIVE");
        await expectFailure(
          d1,
          [...READS, ...WRITES],
          503,
          "directory_busy",
          "5",
        );
        other.exec("ROLLBACK");
        expect((await call(d1, "GET /boards")).status).toBe(200);
      } finally {
        other.close();
      }
    });
  });

  test("a damaged database answers directory_corrupt", async () => {
    await withDirectory(async (_d1, file) => {
      const bytes = readFileSync(file);
      // The first page holds the schema, and the boards are in the pages after it.
      const damaged = `${file}.damaged`;
      writeFileSync(damaged, bytes.fill(0xff, 4096));
      const d1 = new ShimD1Database(damaged);
      try {
        await expectFailure(
          d1,
          [...READS, ...WRITES],
          500,
          "directory_corrupt",
        );
      } finally {
        d1.close();
      }
    });
  });

  test("a read-only database answers directory_read_only to writes", async () => {
    await withDirectory(async (d1) => {
      await d1.exec("PRAGMA query_only = ON");
      await expectFailure(d1, WRITES, 503, "directory_read_only");
      expect((await call(d1, "GET /boards")).status).toBe(200);
    });
  });

  test("a full database answers directory_full to a create", async () => {
    await withDirectory(async (d1) => {
      // SQLite raises this to the pages already in use, leaving no room to grow.
      await d1.exec("PRAGMA max_page_count = 1");
      await expectFailure(d1, ["POST /boards"], 507, "directory_full");
      expect((await call(d1, "GET /boards")).status).toBe(200);
    });
  });

  test("a constraint other than the slug's answers directory_conflict", async () => {
    await withDirectory(async (d1) => {
      for (const event of ["INSERT", "UPDATE", "DELETE"]) {
        // The message imitates another failure: what was violated decides.
        await d1.exec(
          `CREATE TRIGGER refuse_${event} BEFORE ${event} ON boards
           BEGIN SELECT RAISE(ABORT, 'database is locked'); END`,
        );
      }
      await expectFailure(d1, WRITES, 409, "directory_conflict");
    });
    await withDirectory(async (d1) => {
      await d1.exec("CREATE UNIQUE INDEX one_title ON boards (title)");
      const directory = createBoardDirectory(d1);
      await expect(
        directory.create({ slug: "beta", title: "alpha" }),
      ).rejects.toMatchObject({ status: 409, code: "directory_conflict" });
      await expect(
        directory.create({ slug: "alpha", title: "Other" }),
      ).rejects.toMatchObject({
        status: 409,
        code: "board_exists",
      });
    });
  });
});

describe("directoryError", () => {
  test("names the failures D1 words itself", () => {
    for (const [message, code] of [
      ["D1 DB is overloaded. Requests queued for too long.", "directory_busy"],
      ["D1 DB is overloaded. Too many requests queued.", "directory_busy"],
      ["D1 DB reset because its code was updated.", "directory_busy"],
      [
        "Internal error while starting up D1 DB storage caused object to be reset.",
        "directory_busy",
      ],
      [
        "D1 DB storage operation exceeded timeout which caused object to be reset.",
        "directory_busy",
      ],
      [
        "D1 DB's isolate exceeded its memory limit and was reset.",
        "directory_busy",
      ],
      ["Network connection lost.", "directory_busy"],
      ["Replica disconnected from primary.", "directory_busy"],
      [
        "Cannot resolve D1 DB due to transient issue on remote node.",
        "directory_busy",
      ],
      ["Exceeded maximum DB size.", "directory_full"],
      [
        "Your account has exceeded D1's maximum account storage limit, please contact Cloudflare to raise your limit",
        "directory_full",
      ],
      [
        "table boards has no column named idempotency_key: SQLITE_ERROR",
        "directory_not_migrated",
      ],
    ] as const) {
      const error = directoryError(
        new DrizzleQueryError("q", [], new Error(`D1_ERROR: ${message}`)),
      );
      expect(error).toMatchObject({
        code,
        retryAfter: code === "directory_busy" ? 5 : undefined,
      });
    }
  });

  test("leaves any other failure as it is, whatever the bound values say", () => {
    const error = new DrizzleQueryError(
      "insert",
      ["database is locked", "UNIQUE constraint failed: boards.slug"],
      new Error("D1_ERROR: something new"),
    );
    expect(directoryError(error)).toBe(error);
  });
});
