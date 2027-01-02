import { HttpError } from "@vercel/board";
import { DrizzleQueryError } from "drizzle-orm";

/** How far down an error's `cause` chain the D1 error is looked for. */
const CAUSE_DEPTH = 5;
const RETRY_AFTER_SECONDS = 5;

/**
 * What D1 or SQLite said, by code and message, along the `cause` chain. Drizzle's own
 * message is left out: it quotes the bound values, so a board's title could pass for
 * an error.
 */
export function d1ErrorText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < CAUSE_DEPTH && current != null; depth += 1) {
    if (!(current instanceof Error)) {
      parts.push(String(current));
      break;
    }
    if (!(current instanceof DrizzleQueryError)) {
      const code = (current as { code?: unknown }).code;
      if (typeof code === "string") parts.push(code);
      parts.push(current.message);
    }
    current = current.cause;
  }
  return parts.join(" ");
}

export function directoryBusy(): HttpError {
  return new HttpError(
    503,
    "directory_busy",
    "the board directory's database is busy, try again shortly",
    { retryAfter: RETRY_AFTER_SECONDS },
  );
}

/**
 * Each failure the directory names, by the text that tells it apart. Constraints go
 * first because a trigger words its own message. The D1 messages are the ones listed at
 * https://developers.cloudflare.com/d1/observability/debug-d1/#error-list.
 */
const FAILURES: ReadonlyArray<readonly [RegExp, () => HttpError]> = [
  [
    /SQLITE_CONSTRAINT|constraint failed/i,
    () =>
      new HttpError(
        409,
        "directory_conflict",
        "the change conflicts with a constraint of the board directory",
      ),
  ],
  [
    /no such (?:table|column)|has no column named/i,
    () =>
      new HttpError(
        503,
        "directory_not_migrated",
        "the board directory's database is missing a migration",
        { hint: "wrangler d1 migrations apply BOARDS_DB --remote" },
      ),
  ],
  [
    /SQLITE_FULL|database or disk is full|exceeded maximum DB size|maximum account storage limit/i,
    () =>
      new HttpError(
        507,
        "directory_full",
        "the board directory's database is at its storage limit",
        { hint: "existing boards still work: delete boards to free space" },
      ),
  ],
  [
    /SQLITE_READONLY|readonly database/i,
    () =>
      new HttpError(
        503,
        "directory_read_only",
        "the board directory's database is not accepting writes",
      ),
  ],
  [
    /SQLITE_CORRUPT|SQLITE_NOTADB|disk image is malformed|file is not a database/i,
    () =>
      new HttpError(
        500,
        "directory_corrupt",
        "the board directory's database is damaged",
        { hint: "restore BOARDS_DB with D1 Time Travel" },
      ),
  ],
  [
    /SQLITE_BUSY|SQLITE_LOCKED|database (?:table )?is locked|D1 DB is overloaded|object to be reset|D1 DB reset because|and was reset|Network connection lost|Replica disconnected from primary|Cannot resolve D1 DB due to transient issue/i,
    directoryBusy,
  ],
];

/** The typed protocol error for a failed directory query, or the error itself if it is none of them. */
export function directoryError(error: unknown): unknown {
  if (error instanceof HttpError) return error;
  const text = d1ErrorText(error);
  return FAILURES.find(([pattern]) => pattern.test(text))?.[1]() ?? error;
}
