# 🏖️ `boardwalk-cf`

Coastal-smooth infrastructure for running [Vercel Board](https://github.com/vercel/board) on Cloudflare Workers: **one SQLite Durable Object per board** (via Drizzle ORM), **FTS5 search**, **Durable Object Alarms**, an optional **D1 multi-board directory**, **R2 attachment storage** (up to 100 MB direct uploads), **Cloudflare Access** layered auth, a built-in **`/inspect` UI**, **`/admin/*` ops**, and **Workers-native webhook sync adapters** for GitHub, GitHub Projects v2, Slack, and Linear.

**Every `@vercel/board@0.87.1` capability group implemented.** Live `workerd` conformance: 134 passed, 0 failed, 5 skipped (grants checks that need upstream team roles, apps, or projects, which a self-hosted board has none of). `createSync`, `syncs`, and `removeSync` store a sync only when this board can deliver it: connector `github/boardwalk` or `linear/boardwalk` when that webhook secret is set, and Slack app `slack/boardwalk` when `SLACK_SIGNING_SECRET` is set. Unknown connectors are `404 connector_not_found`. A service with no landing here, including `raw`, is `400 connect_no_default`. Syncs you configure with `board({ sync })` still work ([#43](https://github.com/andrew-bierman/boardwalk/issues/43)).

Part of the [Boardwalk monorepo](https://github.com/andrew-bierman/boardwalk#readme). See the full repository README for `apps/boardwalk`, standalone starters (`templates/{worker,inspector,swarm,factory}`), `$0` local runners, and the Claude Code plugin skill.

---

## 🌊 Install

`boardwalk-cf` is **not yet published to npm** — use it from a clone of this repo. From the repo root, `bun install && bun run build` builds `packages/boardwalk-cf/dist/`, and the workspace `boardwalk-cf` dependency in `apps/boardwalk` and `templates/*` resolves to that build. In your own Worker, depend on the package by path (e.g. `"boardwalk-cf": "file:../packages/boardwalk-cf"`) or copy `packages/boardwalk-cf` into your project. Publishing to npm is still pending (see [`ROADMAP.md`](../../ROADMAP.md)).

Requires Node.js `>=22.18` (for Wrangler / npm tooling) or Bun, plus a Cloudflare Workers project configured with SQLite Durable Objects (`compatibility_flags: ["nodejs_compat"]`).

## ☀️ Quick Start

Re-export `BoardBackendDO` from `boardwalk-cf/do` and delegate `fetch` and `scheduled` to `createBoardWorker()` from `boardwalk-cf`:

```ts
import { createBoardWorker, type BoardWorkerEnv } from "boardwalk-cf";
import { BoardBackendDO } from "boardwalk-cf/do";

export { BoardBackendDO };

const handler = createBoardWorker();

export default {
  fetch(request: Request, env: BoardWorkerEnv): Promise<Response> {
    return handler.fetch(request, env);
  },
  scheduled(
    controller: ScheduledController,
    env: BoardWorkerEnv,
    ctx: ExecutionContext,
  ) {
    return handler.scheduled(controller, env, ctx);
  },
};
```

Minimal `wrangler.jsonc` bindings (`BOARDS_DB` and `BOARD_BLOBS` are optional: omit `d1_databases` for single-board mode; omitting `BOARD_BLOBS` disables attachment/file operations with `501 no_files` because the Durable Object passes a null blob store):

```jsonc
{
  "name": "boardwalk-worker",
  "main": "src/index.ts",
  "compatibility_date": "2026-10-26",
  "compatibility_flags": ["nodejs_compat", "enable_request_signal"],
  // Required in production: without it every request is refused with 500 board_url_required.
  "vars": { "BOARD_URL": "https://<your-worker>.workers.dev" },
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
  "r2_buckets": [
    {
      "binding": "BOARD_BLOBS",
      "bucket_name": "boardwalk-blobs",
    },
  ],
}
```

The `BOARD_BLOBS` R2 binding is optional: when omitted, the Durable Object passes a null blob store and attachment/file operations answer `501 no_files`.

## 🐚 Entrypoints

- **`boardwalk-cf`** — `cf()`, `createBoardWorker()`, `createBoardDirectory()`, `createLayeredAuthenticator()`, `createInspectHandler()`, `handleAdminRequest()`, `R2BlobStore`, and core TypeScript types.
- **`boardwalk-cf/do`** — `BoardBackendDO`, the SQLite Durable Object class to re-export from your Worker's main entrypoint.
- **`boardwalk-cf/sync`** — Zero-Node-dep Workers webhook router (`createSyncWebhookRouter`) and Web Crypto adapters for GitHub Issues/PRs, GitHub Projects v2 (`GitHubProjectsClient`, `syncTaskToGitHubProject`), Slack, and Linear. Webhook handlers route by an active managed sync only when no channel map is configured for the handler; a configured map always wins. Managed syncs are served only for the board the handler is given, so syncs created on other boards are never read.

## Highlights

- **Layered fail-closed auth**: Constant-time `BOARD_TOKEN` bearer auth for `vb` CLI and agents + Cloudflare Access JWT (`CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD`) for human `/inspect` sessions and Access Service Tokens. A browser cannot set an `Authorization` header, so `/inspect` in a browser needs a path-scoped Cloudflare Access application on `<host>/inspect*` and `<host>/boards/*/inspect*` (see `apps/boardwalk/README.md`).
- **Built-in `/inspect` & `/admin/*`**: Serve the browser inspector over Workers Static Assets (`ASSETS`), and manage health, dead letters, NDJSON export/import, irreversible redaction, and retention GC per board.
- **Zero lock-in**: Runs anywhere Cloudflare Workers runs, with full `vb` CLI compatibility.

## License

MPL-2.0
