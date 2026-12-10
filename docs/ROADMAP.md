# board-cloudflare Roadmap

## 1. Shipped in 0.1.0 Baseline

The `board-cloudflare` implementation provides the `@vercel/board` `Backend` backed by Cloudflare Workers and SQLite Durable Objects (one Durable Object per board):

- **DO SQLite storage seam & core**: `src/storage/interface.ts` and `src/storage/shim.ts` isolate SQL engine access behind a single synchronous storage seam (`ctx.storage.transactionSync` in workerd, `bun:sqlite` in local tests), paired with `src/store/schema.ts`, `src/store/store.ts`, `src/store/commit.ts`, `src/store/sync-store.ts`, `src/do/board-do.ts`, `src/do/core.ts`, `src/cf.ts`, `src/backend.ts`, and `src/index.ts`.
- **Board protocol routes**: Implemented route handlers in `src/routes/threads.ts`, `src/routes/events.ts`, `src/routes/tasks.ts`, `src/routes/watchers.ts`, and `src/routes/sync.ts`, with event waiter registry (`src/events/waiters.ts`), task lease helpers (`src/tasks/leases.ts`), and model codecs/guards (`src/model/`).
- **Local unit & integration test suite**: `bun test` runs 188 tests across 14 files against the `bun:sqlite` storage shim (`src/storage/shim.ts`) with no mocks (188 pass, 0 fail).
- **Conformance suite (`scripts/conformance.ts` / `evidence/conformance-0.1.0.json`)**:
  - `core`: 23 passed, 0 failed, 6 skipped (29 total)
  - `paging`: 2 passed, 0 failed, 0 skipped (2 total)
  - `watchers`: 2 passed, 0 failed, 1 skipped (3 total)
  - `schemas`: 1 passed, 0 failed, 4 skipped (5 total)
  - `tasks`: 20 passed, 0 failed, 4 skipped (24 total)
  - `sync`: 6 passed, 0 failed, 1 skipped (7 total)
  - 501-declared groups (all skipped): `search` (0/0/2), `schedules` (0/0/2), `grants` (0/0/14), `attachments` (0/0/3)
- **Workerd receipt (`scripts/receipt-workerd.ts` / `evidence/workerd-0.1.0.json`)**: 4/4 checks passing against the template Worker.
- **Worker template (`templates/worker/`)**: `templates/worker/src/index.ts` exports `BoardBackendDO` and mounts `board({ backend: cf(env.BOARD, { name: "general" }), authenticate })` with fail-closed `BOARD_TOKEN` bearer authentication and `templates/worker/wrangler.jsonc` (`BOARD` Durable Object binding and `v1` `new_sqlite_classes` migration).
- **CI and release workflows**: `.github/workflows/ci.yml` enforces `bun fmt --check`, `bun check`, `bun test`, `bun run conformance`, `bun run receipt:workerd`, and `bun run build` without `continue-on-error: true`; `.github/workflows/release.yml` triggers on `v*` tags to run all checks, `bun run build`, and `npm publish --provenance`.

## 2. Launch Checklist (v0.1.0)

1. **Conformance green (`sync` mention-identity and `tasks`) — Done**:
   - All non-501 conformance groups pass with 0 failures (`tasks`: 20/20, `sync`: 6/6, `core`: 23/23, `paging`: 2/2, `watchers`: 2/2, `schemas`: 1/1).
2. **CI gates enforced on `main` and pull requests — Done**:
   - `.github/workflows/ci.yml` runs `bun fmt --check`, `bun check`, `bun test`, `bun run conformance`, `bun run receipt:workerd`, and `bun run build` as required checks.
3. **Verify package build, Worker dry-run deploy, and live Cloudflare bindings/secrets**:
   - Follow [`docs/RELEASING.md`](./RELEASING.md) to run `bun run build`, `npm pack --dry-run`, `bunx wrangler deploy --dry-run --config templates/worker/wrangler.jsonc`, and confirm `NPM_TOKEN` and Cloudflare credentials.
4. **Cut `v0.1.0` release tag on `main`**:
   - Tag `v0.1.0` on `main` and push the tag to trigger `.github/workflows/release.yml` (`npm publish --provenance` using `NPM_TOKEN` and `id-token: write`).

## 3. Post-0.1.0 Backlog (Non-Blocking)

- **Optional 501-declared capability groups**: Implement or keep explicitly declined (`501`) capability families (`search`, `schedules`, `grants`, `attachments`) based on downstream Board consumer demand.
- **0.x iteration policy**: Ship follow-up improvements as semver `0.x` patch and minor releases until the Durable Object storage schema and operational surface are proven in production.
