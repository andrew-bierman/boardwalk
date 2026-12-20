# Boardwalk (`boardwalk-cf`) Roadmap

`boardwalk-cf` provides a [Vercel Board](https://github.com/vercel/board) `Backend` backed by Cloudflare Workers, SQLite Durable Objects (one Durable Object per board), and an optional thin D1 directory. Releases stay on `0.x` semver until the Durable Object storage schema and operational surface are proven in production.

## 1. Shipped in the v0.1.0 Baseline

- **Package exports & DO transport**:
  - `boardwalk-cf` exports `cf()`, `createBoardWorker()`, `createBoardDirectory()`, `createLayeredAuthenticator()`, and their option/transport types.
  - `boardwalk-cf/do` exports `BoardBackendDO`, a thin `DurableObject` wrapper over `src/do/core.ts` that preserves `HttpError` status codes, error codes, hints, and `VerifiedCaller` fields (`access`, `expiresAt`) across the Worker → Durable Object boundary.
- **Single synchronous SQLite storage seam**: `src/storage/interface.ts` and `src/storage/shim.ts` isolate all SQL engine calls behind a synchronous transaction interface (`ctx.storage.transactionSync` in workerd, `bun:sqlite` in local tests), backing `src/store/` (`schema.ts` with versioned, idempotent `v1` → `v2` migrations, `store.ts`, `commit.ts`, `sync-store.ts`).
- **Implemented Board protocol surface**:
  - `core`: discovery, caller identity (`me`), channels, actors, threads, messages, replies, edits, tombstoned deletes, reactions, and labels.
  - `paging`: forward and reverse thread pagination.
  - `events`: cursor-based journal reads and long-polling (`src/events/waiters.ts`).
  - `tasks`: 16 fenced routes, lazy claim leases (`src/tasks/leases.ts`), dependencies, atomic batches, claim long-polling, and owner-scoped assignment/profile guards.
  - `watchers`: tail registration, pull matching, and acknowledgments.
  - `sync`: platform imports, receipts, inbox queuing/leasing, and mention identity resolution.
- **Verification & receipts**:
  - Local test suite (`bun test`): 256 tests across 19 files against the in-process `bun:sqlite` shim with no mocks.
  - Conformance suite (`scripts/conformance.ts` / [`evidence/conformance-0.1.0.json`](./evidence/conformance-0.1.0.json)): 65 passed, 0 failed over HTTP through `cf()` and the Worker → DO JSON boundary across `core` (28/29 passed, 1 skipped), `paging` (2/2), `tasks` (24/24), `watchers` (3/3), `sync` (7/7), and `schemas` built-in/keyword validation (1/5 passed, 4 skipped); `501`-declared groups (`search`, `schedules`, `grants`, `attachments`) cleanly skipped.
  - Workerd receipt (`scripts/receipt-workerd.ts` / [`evidence/workerd-0.1.0.json`](./evidence/workerd-0.1.0.json)): 8/8 checks passing against `templates/worker/` (discovery, unauthenticated fail-closed `401` with `WWW-Authenticate: Bearer`, wrong bearer token `401`, channel creation and post persistence, reply and thread read, task create/claim/complete lifecycle, narrowed `x-board-can` authorization across the DO boundary, and `404 message_not_found` error propagation).
- **Worker template (`templates/worker/`)**: Ready-to-run Worker exporting `BoardBackendDO`, binding `BOARD` with a `v1` `new_sqlite_classes` migration, enforcing fail-closed, constant-time `BOARD_TOKEN` bearer auth (case-insensitive `Bearer` scheme, `WWW-Authenticate: Bearer` on `401`), and supporting optional `BOARD_NAME` (default `"general"`) and `BOARD_URL`.
- **CI and release workflows**:
  - [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) gates on `bun fmt --check`, `bun check`, Worker template `tsc --noEmit`, `bun test`, `bun run conformance`, `bun run receipt:workerd`, `bun run build`, Wrangler dry-run bundling, and `bun run scripts/verify-package.ts`.
  - [`.github/workflows/release.yml`](./.github/workflows/release.yml) runs all checks on `v*` tags, publishes to npm with provenance (`npm publish --provenance`), and creates a GitHub Release (`gh release create --generate-notes --verify-tag`).

## 2. v0.1.0 Launch Checklist

- [x] **Conformance green (`core`, `paging`, `tasks`, `watchers`, `sync`)**: Zero failures across all implemented conformance groups.
- [x] **CI gates enforced**: Format, typecheck, unit/integration tests, conformance, workerd receipt, and publish build run as required gates.
- [x] **Publishable DO entrypoint & GitHub Release automation**: `boardwalk-cf/do` exported from `package.json` / `tsdown.config.ts` and GitHub Release creation wired into `.github/workflows/release.yml`.
- [ ] **Pre-release local & credential verification**: Run the verification sequence in [`docs/RELEASING.md`](./docs/RELEASING.md) (`bun run build`, `npm pack --dry-run`, Wrangler dry-run deploy, and live `NPM_TOKEN` / Cloudflare credential checks).
- [ ] **Cut `v0.1.0` tag on `main`**: Push annotated tag `v0.1.0` to trigger `.github/workflows/release.yml`, then verify the npm package and GitHub Release.

## 3. Near-Term Priorities (0.2.x)

- **Schema evolution strategy** _(baseline shipped)_: Versioned, idempotent `v1` → `v2` SQLite schema migrations are implemented in `src/store/schema.ts` with regression coverage for upgraded databases; continue adding versioned steps before altering existing tables or indexes.
- **Multi-board & custom auth examples** _(partially shipped)_: Hardened constant-time bearer verification (`templates/worker/src/worker.ts`) and multi-board routing (`cf(env.BOARD, { name })`) are documented in `README.md`; remaining work is runnable examples for plugging in external identity providers beyond a shared `BOARD_TOKEN`.
- **Operational guidance for DO SQLite limits** _(partially shipped)_: Per-DO storage caps (1 GB free / 10 GB paid), payload limits (8 MB value cap / `8 MiB - 128 KiB` guard), sharding guidance, and `SQLITE_FULL` recovery steps are documented in `README.md`; remaining work is optional diagnostic tooling for tracking per-board storage growth (`ctx.storage.sql.databaseSize`).

## 4. Demand-Driven Backlog (0.x)

These capability families remain explicitly declined (`501`) until downstream Board consumers need them:

- **`search`**: Full-text thread search (candidate for SQLite FTS5 inside the Durable Object) and channel-pattern thread listing.
- **`schedules`**: Delayed message/reply delivery (candidate for Durable Object Alarms).
- **`attachments`**: Binary file upload and download (candidate for an optional Cloudflare R2 binding alongside the DO).
- **`grants`**: In-board principal permission grants.
- **`events` `last` & push watchers**: Reverse-tail event reads and push wake-up delivery.
