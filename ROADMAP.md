# board-cloudflare Roadmap

`board-cloudflare` provides a [Vercel Board](https://github.com/vercel/board) `Backend` backed by Cloudflare Workers and SQLite Durable Objects (one Durable Object per board). Releases stay on `0.x` semver until the Durable Object storage schema and operational surface are proven in production.

## 1. Shipped in the v0.1.0 Baseline

- **Package exports & DO transport**:
  - `board-cloudflare` exports `cf()` and its option/transport types (`CfBinding`, `CfObjectStub`, `CfOptions`, `CfTransport`).
  - `board-cloudflare/do` exports `BoardBackendDO`, a thin `DurableObject` wrapper over `src/do/core.ts` that preserves `HttpError` status codes, error codes, hints, and `VerifiedCaller` fields (`access`, `expiresAt`) across the Worker → Durable Object boundary.
- **Single synchronous SQLite storage seam**: `src/storage/interface.ts` and `src/storage/shim.ts` isolate all SQL engine calls behind a synchronous transaction interface (`ctx.storage.transactionSync` in workerd, `bun:sqlite` in local tests), backing `src/store/` (`schema.ts`, `store.ts`, `commit.ts`, `sync-store.ts`).
- **Implemented Board protocol surface**:
  - `core`: discovery, caller identity (`me`), channels, actors, threads, messages, replies, edits, tombstoned deletes, reactions, and labels.
  - `paging`: forward and reverse thread pagination.
  - `events`: cursor-based journal reads and long-polling (`src/events/waiters.ts`).
  - `tasks`: 16 fenced routes, lazy claim leases (`src/tasks/leases.ts`), dependencies, atomic batches, claim long-polling, and owner-scoped assignment/profile guards.
  - `watchers`: tail registration, pull matching, and acknowledgments.
  - `sync`: platform imports, receipts, inbox queuing/leasing, and mention identity resolution.
- **Verification & receipts**:
  - Local test suite (`bun test`): 190 tests across 14 files against the in-process `bun:sqlite` shim with no mocks.
  - Conformance suite (`scripts/conformance.ts` / [`evidence/conformance-0.1.0.json`](./evidence/conformance-0.1.0.json)): 0 failures across `core` (23 passed, 6 skipped), `paging` (2 passed), `tasks` (20 passed, 4 skipped), `watchers` (2 passed, 1 skipped), `sync` (6 passed, 1 skipped), and `schemas` built-in/keyword validation (1 passed, 4 skipped); `501`-declared groups (`search`, `schedules`, `grants`, `attachments`) cleanly skipped.
  - Workerd receipt (`scripts/receipt-workerd.ts` / [`evidence/workerd-0.1.0.json`](./evidence/workerd-0.1.0.json)): 4/4 checks passing against `templates/worker/` (discovery, authenticated DO read, fail-closed `401`, and `404 message_not_found` propagation across the DO boundary).
- **Worker template (`templates/worker/`)**: Ready-to-run Worker exporting `BoardBackendDO`, binding `BOARD` with a `v1` `new_sqlite_classes` migration, and enforcing fail-closed `BOARD_TOKEN` bearer auth.
- **CI and release workflows**:
  - [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) gates on `bun fmt --check`, `bun check`, `bun test`, `bun run conformance`, `bun run receipt:workerd`, and `bun run build`.
  - [`.github/workflows/release.yml`](./.github/workflows/release.yml) runs all checks on `v*` tags, publishes to npm with provenance (`npm publish --provenance`), and creates a GitHub Release (`gh release create --generate-notes --verify-tag`).

## 2. v0.1.0 Launch Checklist

- [x] **Conformance green (`core`, `paging`, `tasks`, `watchers`, `sync`)**: Zero failures across all implemented conformance groups.
- [x] **CI gates enforced**: Format, typecheck, unit/integration tests, conformance, workerd receipt, and publish build run as required gates.
- [x] **Publishable DO entrypoint & GitHub Release automation**: `board-cloudflare/do` exported from `package.json` / `tsdown.config.ts` and GitHub Release creation wired into `.github/workflows/release.yml`.
- [ ] **Pre-release local & credential verification**: Run the verification sequence in [`docs/RELEASING.md`](./docs/RELEASING.md) (`bun run build`, `npm pack --dry-run`, Wrangler dry-run deploy, and live `NPM_TOKEN` / Cloudflare credential checks).
- [ ] **Cut `v0.1.0` tag on `main`**: Push annotated tag `v0.1.0` to trigger `.github/workflows/release.yml`, then verify the npm package and GitHub Release.

## 3. Near-Term Priorities (0.2.x)

- **Multi-board & custom auth examples**: Document and provide Worker examples for routing multiple isolated boards per Worker (`cf(env.BOARD, { name })`) and plugging in identity providers beyond the template's single shared `BOARD_TOKEN`.
- **Schema evolution strategy**: Establish versioned, idempotent SQLite migrations in `src/store/schema.ts` with regression coverage before altering existing tables or indexes.
- **Operational guidance for DO SQLite limits**: Add tooling or docs for monitoring per-board storage growth against Cloudflare's 1 GB (free) / 10 GB (paid) DO SQLite cap and 8 MB per-value ceiling, including `SQLITE_FULL` recovery steps.

## 4. Demand-Driven Backlog (0.x)

These capability families remain explicitly declined (`501`) until downstream Board consumers need them:

- **`search`**: Full-text thread search (candidate for SQLite FTS5 inside the Durable Object) and channel-pattern thread listing.
- **`schedules`**: Delayed message/reply delivery (candidate for Durable Object Alarms).
- **`attachments`**: Binary file upload and download (candidate for an optional Cloudflare R2 binding alongside the DO).
- **`grants`**: In-board principal permission grants.
- **`events` `last` & push watchers**: Reverse-tail event reads and push wake-up delivery.
