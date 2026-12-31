# 🏖️ Contributing to Boardwalk (`boardwalk-cf`)

## Setup

Run `bun run build` before typechecking or running Worker template checks so `packages/boardwalk-cf/dist/` is up to date for workspace consumers:

```bash
bun install
bun run build
bun test              # green before you start
bun run conformance   # @vercel/board/conformance over HTTP (136 passed, 5 skipped)
```

## Rules

- **No mocks**: Tests exercise the real protocol — the `bun:sqlite` shim in-process (`packages/boardwalk-cf/src/storage/shim.ts`) and the live `workerd` receipt against `templates/worker/`.
- **One storage seam**: Only `packages/boardwalk-cf/src/storage/` knows the SQL engine. Routes and stores never touch `ctx.storage.sql` or `bun:sqlite` directly.
- **Synchronous transactions**: Nothing `await`s while holding a storage transaction, and cursors are fully consumed before the next `await`.
- **Strict types & conventions**: Strict TypeScript (`noUncheckedIndexedAccess`, no `any`), explicit `.ts` import extensions, Gitmoji commits, one logical change per commit.
- **Conformance is the done bar**: All 12 `@vercel/board@0.89.0` capability groups implemented with 0 failed checks (136 passed in-process, 137 passed live on `workerd`, 5 skipped grants checks). Managed syncs answer for connectors and Slack apps this board's webhooks can deliver; they do not stay on `501 no_managed_sync`.
- **Pre-push & pre-PR gates**:
  - Before every push: `bun fmt --check && bun lint --max-warnings=0 && bun run typecheck && bun test`
  - Before opening or updating a PR: `bun run conformance && bun run receipt:workerd && bun run verify-package`

## Pull Requests

Topic branches (`feat/*`, `fix/*`, `docs/*`) merge to `main` when CI is green. Each merge that ships something is tagged with the next `0.x` version, so never edit a version field: on `main` they all read `0.0.0`. Publishing is separate: the release workflow, started by hand on a tag, publishes `boardwalk-cf` with npm provenance and creates a GitHub Release. See [`ROADMAP.md`](./ROADMAP.md) and [`docs/RELEASING.md`](./docs/RELEASING.md) for project status and release steps.
