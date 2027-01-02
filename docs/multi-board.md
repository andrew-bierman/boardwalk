# Multi-board directory: architecture

One Worker can serve many boards. A thin D1 database (`BOARDS_DB`) says which boards exist; each board's messages, tasks, grants, and events live in its own SQLite Durable Object. Without `BOARDS_DB` the Worker serves a single board at `/`, and `/boards` answers `501 directory_not_configured`.

The directory is in `packages/boardwalk-cf/src/directory/`, and the routes over it are in `packages/boardwalk-cf/src/multi-board.ts`.

## The directory

The `boards` table has one row per board:

| Column                                | Holds                                                                       |
| ------------------------------------- | --------------------------------------------------------------------------- |
| `id`                                  | The board's immutable identity, a UUID made at creation                     |
| `slug`                                | The unique name in the URL, changed by renaming                             |
| `title`, `metadata`                   | Display title and a JSON object, both changed by `PATCH /boards/:slug`      |
| `created_at`, `updated_at`            | ISO timestamps                                                              |
| `archived_at`                         | Reserved for archiving: null means active. Nothing sets it yet              |
| `idempotency_key`, `idempotency_hash` | The key a create was sent with and the SHA-256 of its payload, null if none |

The last three columns are storage only: the API does not return them.

## Routing to a Durable Object

A request to `/boards/:slug/*` looks the slug up in D1 and goes to the Durable Object named by the row's `id`, never by its slug. The same `id` decides where the board's files go: the R2 key prefix is the Durable Object ID derived from it.

Because both come from `id`, a board deleted and created again under the same slug is a new board, with a new Durable Object and a new R2 prefix. It sees nothing of the old one.

## Reading and changing an entry

| Request                         | Does                                                        |
| ------------------------------- | ----------------------------------------------------------- |
| `GET /boards/:slug/admin/entry` | Answers the entry, as `{ "board": { … } }`                  |
| `PATCH /boards/:slug`           | Changes any of `slug`, `title`, and `metadata` in one write |

Both need `manage` on that board, or the operator's `BOARD_TOKEN`. `GET /boards/:slug` is not the entry: it is the board's own public discovery document, which `vb` and other Board clients read.

The `Content-Type` of a `PATCH` decides what happens to `metadata`:

- **`application/merge-patch+json`** merges it, as [RFC 7396](https://www.rfc-editor.org/rfc/rfc7396) says. A null removes a key, objects merge key by key, and anything else, arrays included, replaces the old value. `"metadata": null` empties it. The title cannot be removed, so `"title": null` is refused.
- **Anything else** replaces it whole, and nulls are stored as they are.

The [validation rules](#validation) apply to the merged result, not only to the patch. Concurrent merge patches do not undo each other: each is written only over the metadata it was merged from, and merged again if that has changed. After 10 tries it answers `503 directory_busy`, having changed nothing.

In code, `BoardDirectory.getBySlug()` reads an entry. `update()` and `updateById()` take `slug`, `title`, and either `metadata` to replace or `metadataPatch` to merge.

### Renaming

Sending a new `slug` renames the board. The `id` stays, so the board keeps its Durable Object and R2 prefix, and with them its messages, grants, and files.

- A slug that another board has answers `409 board_exists`, and nothing in the request is applied.
- The old slug answers `404` at once. There is no redirect, so update each `BOARD_URL`, webhook, and link that uses it. A direct upload URL handed out before the rename stops working too.
- The old slug is free for another board to take.

## Idempotent creates

Send an `Idempotency-Key` header with `POST /boards` (or `idempotencyKey` to `BoardDirectory.create()`) to make a create safe to retry. A key is 1-255 printable ASCII characters without spaces; anything else answers `400 invalid_idempotency_key`.

| Request                               | Answer                                      |
| ------------------------------------- | ------------------------------------------- |
| Same key, same payload                | `201` with the original board, as it is now |
| Same key, different payload           | `409 idempotency_conflict`                  |
| New key or no key, slug already taken | `409 board_exists`                          |

- The payload is the validated slug, title, and metadata. The order of metadata keys does not matter, and leaving the title out is the same as sending the slug as the title.
- Keys are shared by everyone who can create boards in the directory, so use a random value such as a UUID.
- A unique index on the key settles concurrent retries: one insert wins, and the others return its board.
- The key lives in the board's row. Deleting the board frees it, so a retry that arrives after the delete creates a new board.

## Listing boards

`GET /boards` and `BoardDirectory.list()` take the same options:

| Option   | Values                                               | Default |
| -------- | ---------------------------------------------------- | ------- |
| `sort`   | `slug`, `createdAt`, `updatedAt`                     | `slug`  |
| `order`  | `asc`, `desc`                                        | `asc`   |
| `status` | `active`, `archived`, `all`                          | `all`   |
| `prefix` | The start of the slug                                | none    |
| `limit`  | Boards per page, at least 1; above 500 counts as 500 | `100`   |
| `after`  | The `next` of the page before                        | none    |

- Boards with the same timestamp are ordered by slug, in the same direction, so a page can end between them without losing or repeating one.
- `next` is null on the last page. Otherwise it is an opaque cursor: send it back as `after` with the same `sort`, `order`, `status`, and `prefix`. `limit` may change.
- A cursor that is malformed, or that came from a listing with other options, answers `400 invalid_cursor`. That includes a bare slug, which `after` used to take. An unknown `sort`, `order`, or `status`, or a bad `limit`, answers `400 invalid_request`.
- Paging is not a snapshot. Updating a board while someone pages by `updatedAt` moves it, so that reader can miss it or see it twice. Renaming one does the same to a reader paging by `slug`. `createdAt` does not change. `updatedAt` also has no index, so each page reads the whole table.
- `active` and `archived` need migration `0001`; `all` works without it.

The scheduled garbage collection pages through `all`, so archived boards are still cleaned up. The inspect board switcher shows the first 50 boards by slug, archived ones included.

## Validation

`POST /boards` and `PATCH /boards/:slug` check what they are sent before writing anything. Each refusal is a `400`:

| Code                   | Refused                                                                                                                          |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_board`        | A slug that is not 1-63 lowercase letters, digits, or hyphens starting with a letter or digit                                    |
| `invalid_board`        | A title that is not a string of 1-200 characters after trimming, or has control characters                                       |
| `invalid_board`        | Metadata that is not a JSON object                                                                                               |
| `reserved_slug`        | Creating a board named, or renaming one to, `admin`, `boards`, `inspect`, or `uploads`, the Worker's own paths                   |
| `metadata_too_large`   | Metadata over 64 KiB as JSON                                                                                                     |
| `metadata_too_deep`    | Objects and arrays nested more than 16 levels, counting the metadata object as the first                                         |
| `invalid_metadata_key` | A key, at any level, that is empty, over 128 characters, or has control characters                                               |
| `unsafe_metadata_key`  | The key `__proto__`, `constructor`, or `prototype` at any level, which could change an object's prototype in code that merges it |

The rules apply to new values only, and a merge patch makes all of the metadata new. A board that already has a reserved slug, or metadata that breaks a rule, can still be read, routed to, retitled, and deleted.

## Database errors

When D1 fails, every `/boards` route, and every `BoardDirectory` method, answers with one of these:

| Status | Code                     | Means                                                                                                       |
| ------ | ------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `409`  | `directory_conflict`     | A constraint other than the unique slug or idempotency key refused the write, such as one you added         |
| `503`  | `directory_not_migrated` | The table or a column is missing: [apply the migrations](#migrations)                                       |
| `503`  | `directory_busy`         | The database is locked, overloaded, restarting, or unreachable. `Retry-After` says how many seconds to wait |
| `507`  | `directory_full`         | The database or the account is at its D1 storage limit. Existing boards still work                          |
| `503`  | `directory_read_only`    | The database is not accepting writes                                                                        |
| `500`  | `directory_corrupt`      | The database file is damaged: restore it with D1 Time Travel                                                |

- Any other D1 failure is `500 internal`.
- A write that answered `directory_busy` may still have been applied, because the connection can drop after D1 commits. Retry a create with its `Idempotency-Key`.
- In code, these are `HttpError`s, and `retryAfter` holds the wait.

## Delete order

`DELETE /boards/:slug` removes the board in this order:

1. **R2 files** under the board's prefix. Sweeping them can be repeated safely.
2. **Durable Object storage**, including its alarm.
3. **The directory row**, by `id`, so a board created under the same slug in the meantime is never the one removed.

If step 1 or 2 fails, the answer is `502 board_purge_failed` and the row stays, so the board can still be reached and the delete retried. After step 3 the Worker repeats steps 1 and 2 once, best effort, to clear anything written by a request that raced the delete.

## Migrations

| File                                        | Adds                                           |
| ------------------------------------------- | ---------------------------------------------- |
| `0000_create_boards_directory.sql`          | The `boards` table and its creation-time index |
| `0001_boards_lifecycle_and_idempotency.sql` | The archive and idempotency columns            |

The files are in `apps/boardwalk/migrations/` and `templates/worker/migrations/`, and `directory/schema.ts` holds the same SQL. A test keeps the three in step.

Production Workers apply them with `wrangler d1 migrations apply BOARDS_DB --remote`. When upgrading `boardwalk-cf` in a Worker made from the template, copy `0001` into its `migrations/` and apply it before deploying: until then existing boards keep working, but creating one answers `503 directory_not_migrated`.

`applyDirectoryMigrations()` does the same for tests and programmatic bootstrap. It can be run again, and on a database already at `0000`. It does not record anything in Wrangler's `d1_migrations` table, and SQLite cannot skip a column that already exists, so Wrangler fails on `0001` after it. Use one or the other for a given database; to move one to Wrangler, run `wrangler d1 migrations list BOARDS_DB --remote`, which creates that table, then insert the name `0001_boards_lifecycle_and_idempotency.sql` into it before applying.
