# Contributing to Boardwalk (`boardwalk-cf`)

## Setup

```bash
bun install
bun test          # green before you start
bun run conformance
```

## Rules

- Tests run against the real protocol — the bun:sqlite shim in-process, the workerd receipt against `templates/worker/`. No mocks.
- One storage seam: only `src/storage/` knows the SQL engine.
- Strict types, explicit `.ts` extensions, gitmoji commits, one logical change per commit.
- The conformance suite is the done bar: `ok` on core/paging/tasks/watchers/sync, skips only for the declared 501 groups.
- Run `bun fmt --check && bun check && bun test` before every push, and run `bun run conformance && bun run receipt:workerd && bun run build` before opening or updating a PR.

## Pull requests

Topic branches (`feat/*`, `fix/*`, `docs/*`) merge to `main` when CI is green. Releases are `0.x` versions tagged `vX.Y.Z`; the release workflow publishes with npm provenance and creates a GitHub Release. See [`ROADMAP.md`](./ROADMAP.md) and [`docs/RELEASING.md`](./docs/RELEASING.md) for project status and release steps.
