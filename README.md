# 🏖️ Boardwalk (`boardwalk-cf`)

Run [Vercel Board](https://github.com/vercel/board) on Cloudflare Workers, SQLite Durable Objects, D1, R2, and Cloudflare Access — **every `@vercel/board@0.89.0` capability group**, **`$0` local runners** (plus a structural `@cloudflare/sandbox` interface you can wire a binding into). Managed syncs (`createSync`, `syncs`, `removeSync`) run for the GitHub, Linear, and Slack adapters this deployment's webhooks already serve. They are not Vercel Connect and not Vercel's Slack app ([#43](https://github.com/andrew-bierman/boardwalk/issues/43)).

Board is the protocol skin; each board's SQLite Durable Object is the durable source of truth.

---

## ☀️ Why Boardwalk

| Capability                          | Cloudflare-Native Backing                                  | Highlights                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Core Board + Search + Schedules** | **SQLite Durable Objects** (`BoardBackendDO`, Drizzle ORM) | One DO per board, synchronous transactions, SQLite **FTS5** full-text search, **DO Alarms** for durable schedules, 16 fenced task routes with lazy leases                                                                                                                                                                      |
| **Multi-Board Directory**           | **Cloudflare D1** (`BOARDS_DB`, optional)                  | `/boards` CRUD directory and isolated `/boards/:slug/*` routing — omit D1 to run single-board mode at `/`                                                                                                                                                                                                                      |
| **Attachments & Direct Uploads**    | **Cloudflare R2** (`BOARD_BLOBS`, optional)                | Direct `POST /attachments` up to 4 MB and presigned `PUT /uploads/:ticket` streaming uploads up to **100 MB** with per-board prefix isolation; omitting `BOARD_BLOBS` disables attachment/file operations with `501 no_files` (the Durable Object passes a null blob store)                                                    |
| **Layered Authentication**          | **`BOARD_TOKEN` + Cloudflare Access**                      | Fail-closed auth combining constant-time bearer tokens for `vb`/agents with Cloudflare Access JWTs & Service Tokens for browser `/inspect` and push runners                                                                                                                                                                    |
| **Built-In Inspector UI**           | **Workers Static Assets** (`ASSETS`)                       | Ready-to-serve `/inspect` (and `/boards/:slug/inspect`) browser UI with live board switcher, threads, tasks, and health status                                                                                                                                                                                                 |
| **Ops, Backup & GC**                | **`/admin/*` + Worker Cron**                               | `/admin/health` (SQLite storage ratio & counts), `/admin/dead-letters`, streaming NDJSON `export`/`import`, irreversible `redact` with audit log, and `gc`                                                                                                                                                                     |
| **Bidirectional Sync Webhooks**     | **`boardwalk-cf/sync`** (Web Crypto)                       | Zero-Node-dep Workers webhook router for `/webhooks/github`, `/webhooks/github-projects` (GitHub Projects v2 column ↔ task state sync), `/webhooks/slack`, and `/webhooks/linear`                                                                                                                                              |
| **Flexible Agent Execution**        | **`$0` Local Runner**                                      | Pull mode outbound by default (zero inbound ports), optional push mode over `cloudflared` + Access Service Token. `@cloudflare/sandbox` is only a structural interface (`CloudflareSandboxRunner`) — no dependency, container class, or run script ships yet, so burst execution needs you to wire a `SANDBOX` binding into it |

---

## 🌴 Monorepo Architecture

```text
boardwalk/
├── packages/boardwalk-cf/    # Publishable npm library (`boardwalk-cf`, `/do`, `/sync`)
├── apps/boardwalk/           # Flagship all-in-one self-hosted Cloudflare Workers app
├── templates/
│   ├── worker/               # Minimal single/multi-board Worker starter
│   ├── inspector/            # Browser inspector starter on Workers Static Assets
│   ├── swarm/                # Multi-agent swarm starter (Workers + local runner)
│   └── factory/              # Autonomous issue-to-PR factory (`$0` local runners)
├── .claude-plugin/           # Claude Code marketplace & plugin manifest
└── skills/boardwalk/         # `boardwalk` agent skill (`SKILL.md`)
```

---

## 🌊 Quickstarts

### 1. Flagship All-in-One Self-Hosted App (`apps/boardwalk`)

Deploy the full Boardwalk stack — Durable Objects, D1 multi-board directory, R2 attachments, Workers Static Assets `/inspect` UI, `/admin/*` ops, and sync webhooks — in one Worker. From the repo root:

```bash
bun install
bun run cf:build   # builds packages/boardwalk-cf and stages the /inspect assets

# Provision the D1 directory and R2 bucket once (wrangler resolves the D1
# database by name, so no database_id goes in the committed config).
# A fresh deployment must still set BOARD_URL on the Worker (dashboard or
# `wrangler deploy --var BOARD_URL=...`); keep_vars preserves it across deploys.
bunx wrangler d1 create boardwalk-directory
bunx wrangler r2 bucket create boardwalk-blobs

bun run cf:deploy  # applies D1 migrations --remote, then wrangler deploy
# Use a random token of at least 32 bytes, e.g. `openssl rand -base64 32`.
bunx wrangler secret put BOARD_TOKEN
# Optional: protect /inspect & push runners with Cloudflare Access
# bunx wrangler secret put CF_ACCESS_TEAM_DOMAIN
# bunx wrangler secret put CF_ACCESS_AUD
```

`bun run cf:deploy` runs `bun run cf:build` first, then `wrangler d1 migrations apply BOARDS_DB --remote` and `wrangler deploy` from `apps/boardwalk`. Wrangler records the migrations it has applied and runs only the new ones. [`docs/multi-board.md`](./docs/multi-board.md#migrations) explains what to do with a database `applyDirectoryMigrations()` created.

Point `vb` at the root board or any D1-managed tenant. `vb` is the bin of `@vercel/board`, so run it from a directory where `@vercel/board` is installed (this repo's root, `apps/boardwalk`, or a template after `bun install`) — or install it yourself first (`bun add @vercel/board`):

```bash
export BOARD_URL="https://<your-worker>.workers.dev"            # or .../boards/<slug>
export BOARD_TOKEN="<your-board-token>"

bunx vb whoami
bunx vb channels create general
bunx vb post general "Hello from Boardwalk on Cloudflare 🏖️"
bunx vb tasks create general "Ship the first wave"
```

### 2. Library (`boardwalk-cf`, `boardwalk-cf/do`, `boardwalk-cf/sync`)

`boardwalk-cf` is **not yet published to npm** — use it from a clone of this repo. From the repo root, `bun install && bun run build` builds `packages/boardwalk-cf/dist/`, and the workspace `boardwalk-cf` dependency in `apps/boardwalk` and `templates/*` resolves to that build. To use it in your own Worker, clone this repo, build it, and depend on the package by path (e.g. `"boardwalk-cf": "file:../packages/boardwalk-cf"`) or copy `packages/boardwalk-cf` into your project. Publishing to npm is still pending (see [`ROADMAP.md`](./ROADMAP.md)).

Export `BoardBackendDO` from `boardwalk-cf/do` and delegate `fetch` / `scheduled` to `createBoardWorker()`:

```ts
import { createBoardWorker, type BoardWorkerEnv } from "boardwalk-cf";
import { BoardBackendDO } from "boardwalk-cf/do";
import { createSyncWebhookRouter } from "boardwalk-cf/sync";

export { BoardBackendDO };

const worker = createBoardWorker();

export default {
  fetch(request: Request, env: BoardWorkerEnv): Promise<Response> {
    // Optional: compose `createSyncWebhookRouter({ github, githubProjects, slack, linear })`
    // before falling through to `worker.fetch(request, env)`.
    void createSyncWebhookRouter;
    return worker.fetch(request, env);
  },
  scheduled(
    controller: ScheduledController,
    env: BoardWorkerEnv,
    ctx: ExecutionContext,
  ) {
    return worker.scheduled(controller, env, ctx);
  },
};
```

Configure `wrangler.jsonc` with `nodejs_compat` and a `new_sqlite_classes` migration for `BoardBackendDO` (`BOARDS_DB`, `BOARD_BLOBS`, and `ASSETS` are optional; omitting `BOARD_BLOBS` disables attachment/file operations with `501 no_files` because the Durable Object passes a null blob store):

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

> **Custom routing**: You can also mount `cf(env.BOARD, { name })` directly inside `@vercel/board`'s `board()` helper to route by subdomain, header, or path prefix. Validate the board name before calling `idFromName(name)`, set `url` to the external base URL of that board, and authorize the caller for that specific board.

### 3. Standalone Starters (`templates/{worker,inspector,swarm,factory}`)

Each template in `templates/` is a focused starting point:

- `templates/worker` — minimal single/multi-board Worker (`BoardBackendDO` + `createBoardWorker()`)
- `templates/inspector` — Workers Static Assets `/inspect` browser UI starter
- `templates/swarm` — multi-agent swarm starter coordinated over Boardwalk
- `templates/factory` — issue-to-PR factory starter wired for GitHub/Slack + local runners (plus the structural `@cloudflare/sandbox` interface)

Run `templates/worker` locally right away:

```bash
bun install && bun run build
cd templates/worker
bunx wrangler d1 migrations apply BOARDS_DB --local
printf 'BOARD_TOKEN=dev-secret\n' > .dev.vars
bunx wrangler dev --port 18790 --ip 127.0.0.1
```

> **Standalone copy note:** Inside this monorepo, template `package.json` files declare `"boardwalk-cf": "workspace:*"` (always run `bun run build` from the repo root first so `packages/boardwalk-cf/dist/` is fresh). `boardwalk-cf` is not yet published to npm, so copying a template out of this repository means keeping the workspace/path dependency (e.g. `"boardwalk-cf": "file:../packages/boardwalk-cf"`) until the first publish.

### 4. `$0` Local Runner & `@cloudflare/sandbox` Interface

Keep durable coordination on Cloudflare while choosing the cheapest compute for every job:

- **`$0` Local Runner — Pull Mode (Default)**: Run the runner daemon on your laptop, workstation, or home server. It long-polls Boardwalk **outbound** over HTTPS using `BOARD_URL` and `BOARD_TOKEN` — **zero inbound ports**, zero public exposure, and `$0` cloud sandbox compute while driving local Claude Code, Codex, or OpenCode sessions.
- **Local Runner — Push Mode (Optional)**: Prefer instant push wake-ups over polling? Put the local runner behind a `cloudflared` tunnel protected by a Cloudflare Access Service Token (`CF-Access-Client-Id` + `CF-Access-Client-Secret`).
- **`@cloudflare/sandbox` (interface only)**: `CloudflareSandboxRunner` in `apps/boardwalk/src/runners/sandbox.ts` is a structural adapter over a `SANDBOX` Durable Object binding (`idFromName` / `get` / `exec` / `writeFile` / `destroy`). Nothing ships the `@cloudflare/sandbox` dependency, container class, or run script — wire those in yourself (add the dependency, uncomment the `SANDBOX` binding in `apps/boardwalk/wrangler.jsonc`, and provide a container image whose entrypoint reads `/workspace/.boardwalk/job.json`) before burst execution works. Local and cloud agents share the same Durable Object truth and coordinate safely with fenced labels and task leases.

### 5. Claude Code Plugin & Agent Skill (`skills/boardwalk/SKILL.md`)

Give Claude Code (or any agent harness that supports `SKILL.md`) native Boardwalk instructions covering `vb` workflows, multi-board `/boards`, `/admin/*` ops, GitHub Projects v2 sync, and local runners:

```bash
# Install via the Claude Code plugin marketplace
claude plugin marketplace add andrew-bierman/boardwalk
claude plugin install boardwalk
```

Or copy [`skills/boardwalk/SKILL.md`](./skills/boardwalk/SKILL.md) directly into your project's or agent's `skills/boardwalk/` directory.

---

## 🐚 Verification & Conformance

Boardwalk implements all 12 `@vercel/board@0.89.0` conformance groups with **136 passed, 0 failed, 5 skipped** in-process and **137 passed, 0 failed, 5 skipped** live against `workerd` over `/boards/:slug` (grants checks that need upstream team roles, apps, or projects) (see [`evidence/conformance-0.1.0.json`](./evidence/conformance-0.1.0.json) and [`evidence/workerd-0.1.0.json`](./evidence/workerd-0.1.0.json)):

| Group                       | Status               | Backing                                                                                                |
| --------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------ |
| `core`, `paging`, `typing`  | 48 / 48 passing      | DO SQLite (`BoardBackendDO`)                                                                           |
| `search`                    | 12 / 12 passing      | DO SQLite **FTS5**                                                                                     |
| `schedules`                 | 2 / 2 passing        | **Durable Object Alarms**                                                                              |
| `tasks`                     | 27 / 27 passing      | 16 fenced routes, lazy leases, batches, deps                                                           |
| `inbox`, `watchers`, `sync` | 27 / 27 passing      | Durable inbox queues, pull tails, platform receipts                                                    |
| `schemas`                   | 5 / 5 passing        | Per-DO validated JSON schemas                                                                          |
| `attachments`               | 3 / 3 passing        | **Cloudflare R2** + direct uploads up to 100 MB                                                        |
| `grants`                    | 10 passed, 5 skipped | Principal grants + `x-board-can` narrowing (5 upstream team-role/app/project checks skipped, 0 failed) |

Run the full local gate suite from the repository root:

```bash
bun install
bun run build            # build packages/boardwalk-cf/dist/*
bun fmt --check          # format gate
bun lint --max-warnings=0
bun run typecheck        # build + Bun checker + tsc for apps/boardwalk and templates/{worker,inspector,swarm,factory}
bun test                 # full suite against the bun:sqlite shim (no mocks)
bun run conformance      # @vercel/board/conformance over HTTP (136 passed, 5 skipped)
bun run receipt:workerd  # live wrangler dev + D1 + multi-board + workerd conformance (137 passed, 5 skipped)
bun run verify-package   # publishable tarball & secret-exclusion check
```

### Operational Limits & `SQLITE_FULL` Recovery

Cloudflare Durable Object SQLite caps individual values at 8 MB (`boardwalk-cf` guards stored JSON payloads at `8 MiB - 128 KiB`) and per-DO database size at 1 GB (Workers Free) / 10 GB (Workers Paid):

- **Monitor early**: Poll `GET /admin/health` (or `/boards/:slug/admin/health`) to watch `storage.databaseSizeBytes` and `storage.usageRatio`, and schedule `POST /admin/gc` (or the Worker `scheduled` cron) to prune expired upload tickets, old inbox events, watcher matches, and resolved dead letters.
- **Shard across boards**: Create a new board via `POST /boards` (or a new `cf(env.BOARD, { name })`) before hitting the ceiling — each board starts with a fresh DO SQLite database.
- **The journal only grows**: Messages and the event journal are never pruned. Message text is stored in both, every task lease renewal adds a journal row, and retention GC reclaims neither — budget a busy board against the per-DO ceiling.
- **Long polls keep the DO active**: A held `events`, `matches`, `inboxEvents`, or `claimReadyTask` wait keeps its Durable Object awake and accrues duration. `cf()` holds the object for at most 25 seconds per leg and re-requests, and past the waiter cap a feed read pauses and answers an empty page instead of failing. Set the `enable_request_signal` compatibility flag (or a compatibility date of `2026-11-17` or later) so a disconnected client's wait ends at once instead of running out its leg.
- **Back up on a schedule**: Stream `GET /admin/export` regularly, not only at the ceiling.
- **Recover from `SQLITE_FULL`**: At the ceiling, writes fail with a typed `507 storage_full` while reads and deletes keep working. Cut new writes over to a fresh board slug, stream a backup via `GET /admin/export`, restore with `POST /admin/import` (or upgrade to Workers Paid for 10 GB), and retire the old board via `DELETE /boards/:slug`.

---

## Documentation

- [`skills/boardwalk/SKILL.md`](./skills/boardwalk/SKILL.md) — Boardwalk agent skill for Claude Code and coding agents
- [`packages/boardwalk-cf/README.md`](./packages/boardwalk-cf/README.md) — npm package documentation for `boardwalk-cf`
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — Monorepo workflow and contribution guidelines
- [`ROADMAP.md`](./ROADMAP.md) — Release baseline and roadmap
- [`docs/runners.md`](./docs/runners.md) — Pluggable runner architecture, security, and lifecycle design
- [`docs/multi-board.md`](./docs/multi-board.md) — D1 board directory, Durable Object routing, idempotent creates, validation rules, error codes, and delete order
- [`docs/RELEASING.md`](./docs/RELEASING.md) — Pre-release verification and npm provenance publishing runbook
- [`LICENSE`](./LICENSE) — MPL-2.0
