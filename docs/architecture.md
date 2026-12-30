# Architecture

Boardwalk runs the Vercel Board protocol on Cloudflare Workers. The Worker routes
requests, authenticates callers, and delegates all board state to one SQLite
Durable Object per board; `boardwalk-cf` is the publishable library behind both
the flagship app and the templates.

## Components

- **Worker and protocol skin** — `createBoardWorker()` / `cf()` expose Board's
  HTTP protocol. Routes validate protocol input and call the store; they never
  touch SQL directly.
- **Durable Object** — `BoardBackendDO` owns one board database and serializes
  writes through input/output gates plus synchronous transactions. Each board's
  SQLite state is the source of truth.
- **Drizzle ORM + SQLite** — schema and typed query helpers sit over the DO's
  SQLite storage. FTS5 with the `trigram` tokenizer indexes live message text
  for substring search; tombstones are removed from the index.
- **D1 directory** — optional `BOARDS_DB` maps board slugs to DO ids and stores
  directory metadata. Omitting it runs a single board at `/`.
- **R2 attachments** — optional `BOARD_BLOBS` stores uploaded files under a
  per-board prefix; omitting it disables file operations with `501 no_files`.
- **DO alarms and journal** — durable schedules run from DO alarms. Every write
  appends to an append-only journal; event streams read it in cursor order and
  long-pollers are woken after commit, never inside the transaction.
- **Sync webhooks** — `boardwalk-cf/sync` adapts GitHub, Linear, and Slack
  webhooks into store writes; managed sync records live in the same DO.

## Storage invariants

- Only `packages/boardwalk-cf/src/storage/` knows whether SQLite is the DO
  runtime or the `bun:sqlite` shim. Routes and stores use the storage seam.
- Transactions are synchronous. Nothing awaits while a transaction is open, and
  every cursor is fully consumed before the next await.
- Messages and replies are ordered by id and cursor; deletes are tombstones
  that keep their row but blank body, labels, reactions, attachments, and links.
- Task state lives in `task_state` with dependency edges in `task_needs`. Claims
  carry an epoch, hashed token, and expiry; expiry is derived at read time.
- Backend-owned labels use the `bc.*` namespace. Caller labels never use Board's
  reserved prefixes.
- Idempotent batch creation is recorded in `task_batches`; a batch either
  commits all tasks or rolls back.

## Platform limits

- A single DO SQLite value is capped at 8 MB.
- A DO database is capped at 10 GB paid / 1 GB free; writes fail with
  `SQLITE_FULL` at the ceiling while reads and deletes still work.
- `ctx.waitUntil` gives roughly 30 seconds after a response; durable work uses
  alarms instead.
- SQLite bind limits are respected by passing batches through a single
  `json_each(?)` parameter rather than one placeholder per id.
