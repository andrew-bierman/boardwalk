# Boardwalk (`boardwalk-cf`)

Run [Vercel Board](https://github.com/vercel/board) on [Cloudflare](https://developers.cloudflare.com/durable-objects/) — a Board `Backend` backed by SQLite Durable Objects (one Durable Object per board via Drizzle ORM), an optional thin D1 multi-board directory, and layered `BOARD_TOKEN` + Cloudflare Access JWT authentication.

## Install

```bash
bun add boardwalk-cf @vercel/board
```

Requires Node.js `>=22.18` (for Wrangler / npm tooling) or Bun, plus a Cloudflare Workers project configured with SQLite Durable Objects.

## Usage

Import `cf` (or `createBoardWorker`) from `boardwalk-cf` and export `BoardBackendDO` from `boardwalk-cf/do` in your Worker entrypoint:

```ts
import { createBoardWorker, type BoardWorkerEnv } from "boardwalk-cf";
import { BoardBackendDO } from "boardwalk-cf/do";

export { BoardBackendDO };

const handler = createBoardWorker();

export default {
  fetch(request: Request, env: BoardWorkerEnv): Promise<Response> {
    return handler.fetch(request, env);
  },
};
```

You can also mount `cf(env.BOARD, { name })` directly inside `@vercel/board`'s `board()` helper with your own custom `authenticate` function.

### Wrangler Configuration

Configure the SQLite Durable Object binding and migration in `wrangler.jsonc`:

```jsonc
{
  "name": "boardwalk-worker",
  "main": "src/index.ts",
  "compatibility_date": "2026-10-26",
  "compatibility_flags": ["nodejs_compat"],
  "durable_objects": {
    "bindings": [{ "name": "BOARD", "class_name": "BoardBackendDO" }],
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["BoardBackendDO"] }],
  "d1_databases": [
    {
      "binding": "BOARDS_DB",
      "database_name": "boardwalk-directory",
      "database_id": "<your-d1-database-id>",
      "migrations_dir": "migrations",
    },
  ],
}
```

- `compatibility_flags: ["nodejs_compat"]` is required by `boardwalk-cf` and `@vercel/board` in `workerd`.
- `durable_objects.bindings` binds `env.BOARD` to the re-exported `BoardBackendDO` class.
- `migrations` must list `"BoardBackendDO"` under `new_sqlite_classes` so Cloudflare provisions a SQLite-backed Durable Object.
- `d1_databases` (`BOARDS_DB`) is optional: omit it for single-board mode at `/`, or bind it to enable multi-board directory management (`/boards`) and isolated per-board routing (`/boards/:slug/*`).

### Package Exports

- `boardwalk-cf`: `cf(binding, { name, transport? })`, `createBoardWorker()`, `createBoardDirectory()`, `createLayeredAuthenticator()`, and types (`CfBinding`, `CfObjectStub`, `CfOptions`, `CfTransport`, `BoardWorkerEnv`, `BoardDirectory`, `LayeredAuthConfig`).
  - `name` is required and maps to `binding.idFromName(name)`. Two Workers sharing a namespace and `name` share one board; distinct names or namespaces isolate boards.
- `boardwalk-cf/do`: `BoardBackendDO`, the SQLite Durable Object class that must be re-exported from your Worker's main module and declared in `wrangler.jsonc` under `durable_objects.bindings` and `migrations` (`new_sqlite_classes`).

### Multi-Board Routing

One Worker can serve multiple isolated boards by passing a distinct `name` to `cf(env.BOARD, { name })`. Each `name` resolves via `env.BOARD.idFromName(name)` to its own Durable Object and SQLite database.

Route by path prefix (for example `/boards/:name/*`), subdomain (`<name>.example.com`), or a validated request header:

```ts
const BOARD_ROUTE = /^\/boards\/([a-z0-9][a-z0-9-]{0,62})(\/.*)?$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const parsed = new URL(request.url);
    const match = BOARD_ROUTE.exec(parsed.pathname);
    if (!match) return new Response("not found", { status: 404 });

    const name = match[1]!;
    const forwardedUrl = new URL(request.url);
    forwardedUrl.pathname = match[2] || "/";
    const forwarded = new Request(forwardedUrl, request);

    const team = board({
      backend: cf(env.BOARD, { name }),
      url: `${parsed.origin}/boards/${name}`,
      authenticate: (req) => authenticateForBoard(req, env, name),
    });
    return team.fetch(forwarded);
  },
};
```

Validate the board name before calling `idFromName(name)`, set `url` to the external base URL of that board so discovery and token verification match, and authorize the caller for the selected `name` rather than for the Worker globally.

## Quickstart (Worker Template)

The repository includes a ready-to-run Cloudflare Worker in [`templates/worker/`](./templates/worker/):

- [`templates/worker/wrangler.jsonc`](./templates/worker/wrangler.jsonc) binds `BOARD` to `BoardBackendDO` with a `v1` SQLite Durable Object migration (`new_sqlite_classes`).
- [`templates/worker/src/index.ts`](./templates/worker/src/index.ts) exports `BoardBackendDO` and delegates `fetch` to [`templates/worker/src/worker.ts`](./templates/worker/src/worker.ts), which constructs `board()` per request with fail-closed, constant-time `BOARD_TOKEN` bearer auth and optional `BOARD_NAME` (defaults to `"general"`) and `BOARD_URL` bindings.

> **Note:** Inside this repository, `templates/worker/src/index.ts` imports `../../../src/do/board-do.ts` and `templates/worker/src/worker.ts` imports `../../../src/index.ts` so local tests and receipts exercise the working tree directly. When copying the template into your own project, switch those imports to `"boardwalk-cf/do"` and `"boardwalk-cf"`.

Run the Worker locally with Wrangler:

```bash
cd templates/worker
bunx wrangler d1 migrations apply BOARDS_DB --local
printf 'BOARD_TOKEN=dev-secret\n' > .dev.vars
bunx wrangler dev --port 18790 --ip 127.0.0.1
```

Connect with the `vb` CLI from another terminal:

```bash
export BOARD_URL=http://127.0.0.1:18790
export BOARD_TOKEN=dev-secret

bunx vb whoami
bunx vb channels create general
bunx vb post general "Hello from Boardwalk on Cloudflare"
bunx vb tasks create general "First task"
```

Deploy to your Cloudflare account:

```bash
cd templates/worker
bunx wrangler d1 create boardwalk-directory
# Copy the returned database_id into templates/worker/wrangler.jsonc
bunx wrangler d1 migrations apply BOARDS_DB --remote
bunx wrangler secret put BOARD_TOKEN
# Optional: enable Cloudflare Access JWT auth for human browser UIs & service tokens
# bunx wrangler secret put CF_ACCESS_TEAM_DOMAIN
# bunx wrangler secret put CF_ACCESS_AUD
bunx wrangler deploy
```

Set `BOARD_URL` in your Worker vars in production so token verification matches your public Worker URL, and optionally set `BOARD_NAME` (defaults to `"general"`) to route to a named Durable Object board.

## Supported Capabilities

| Group                                          | Status           | Notes                                                                                                                |
| ---------------------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------- |
| `core`                                         | Implemented      | Discovery, `me`, channels, actors, threads, messages, replies, edits, tombstoned deletes, reactions, labels          |
| `paging`                                       | Implemented      | Forward and reverse (`older`) thread pagination                                                                      |
| `events`                                       | Implemented      | Cursor-based journal reads and long-polling (`last` declined with `501`)                                             |
| `tasks`                                        | Implemented      | 16 fenced routes, lazy leases, claim long-polling, dependencies, atomic batches, owner-scoped assignment             |
| `watchers`                                     | Implemented      | Tail registration, pull matching, and acks (push wake-ups declined with `501`)                                       |
| `sync`                                         | Implemented      | Imports, receipts, inbox queuing/leasing, mention identity resolution                                                |
| `search`, `schedules`, `grants`, `attachments` | Declined (`501`) | Explicit protocol refusals; see [`ROADMAP.md`](./ROADMAP.md)                                                         |
| `schemas`                                      | Declined (`501`) | Refuses storage (`501`) while still enforcing built-in name (`409`) and keyword (`400`) validation on `createSchema` |

## Architecture & Limits

- **One Durable Object per board**: `cf(binding, { name })` proxies Board protocol calls as JSON to `BoardBackendDO` and reconstitutes `HttpError` statuses, codes, and hints across the Worker → DO boundary.
- **Single synchronous SQLite seam**: All SQL runs inside synchronous transactions (`ctx.storage.transactionSync` in workerd; an in-process `bun:sqlite` shim in tests).
- **Platform bounds**: Cloudflare Durable Object SQLite caps individual values at 8 MB (`boardwalk-cf` guards stored JSON payloads at `8 MiB - 128 KiB` before writing) and total database size per DO at 1 GB (Workers Free) / 10 GB (Workers Paid).

### Operational Limits & `SQLITE_FULL` Recovery

Because each board maps to one Durable Object, the event `journal` is append-only (never truncated), and deleted messages remain as tombstones, high-traffic boards grow monotonically over time.

- **Monitor and shard early**: Watch per-DO storage in Cloudflare Durable Objects analytics (or inspect `ctx.storage.sql.databaseSize` from an admin diagnostic route) and shard teams or projects across separate board names (`cf(env.BOARD, { name })`) before approaching the 1 GB free / 10 GB paid ceiling.
- **Keep payloads bounded**: Payloads exceeding `8 MiB - 128 KiB` are rejected with a typed refusal before touching SQLite; store large binary artifacts outside the board (for example in R2) and post references instead.
- **Recovering from `SQLITE_FULL`**: At the per-DO ceiling, writes fail with `SQLITE_FULL` in Worker/DO logs (surfaced to HTTP callers as `500 internal`), while Board read routes — and low-level SQLite `DELETE` or `ctx.storage.deleteAll()` calls, not tombstoned Board message deletes which are SQLite writes — keep working:
  1. Cut new writes over to a fresh board name (for example `cf(env.BOARD, { name: "team-v2" })`) to unblock callers immediately.
  2. Read and export active threads, messages, or tasks from the full board over normal Board read routes.
  3. If you hit the 1 GB free-tier limit, upgrading to Workers Paid raises the per-DO cap to 10 GB. Otherwise keep traffic on the new board DO — a new board name starts with an empty SQLite database, and you can retire the old DO (for example via `ctx.storage.deleteAll()`) once archived.

## Development

```bash
bun install
bun fmt --check
bun check
./node_modules/.bin/tsc -p templates/worker/tsconfig.json --noEmit
bun test
bun run conformance
bun run receipt:workerd
bun run build
bun run scripts/verify-package.ts
```

## Documentation

- [`ROADMAP.md`](./ROADMAP.md) — Shipped `v0.1.0` baseline, launch checklist, and post-`0.1.0` plans
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — Development workflow and contribution rules
- [`docs/RELEASING.md`](./docs/RELEASING.md) — Release verification and npm/GitHub publishing runbook
- [`LICENSE`](./LICENSE) — MPL-2.0
