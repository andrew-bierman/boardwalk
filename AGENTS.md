# AGENTS.md

Instructions for coding agents working in this repository.

## What this is

`boardwalk-monorepo` — Bun workspace monorepo hosting `packages/boardwalk-cf` (`boardwalk-cf`), an npm package exporting `cf()` (`boardwalk-cf`), `BoardBackendDO` (`boardwalk-cf/do`), and sync webhook adapters (`boardwalk-cf/sync`): a [Vercel Board](https://github.com/vercel/board) `Backend` whose storage is Cloudflare Workers + SQLite Durable Objects (via Drizzle ORM), one DO per board, with an optional thin D1 multi-board directory. Board is the protocol skin; the Durable Object is the source of truth. The implementation plan lives in `docs/plans/`.

## Commands

```bash
bun install                                                  # deps
bun run build                                                # tsdown publish build for packages/boardwalk-cf
bun fmt                                                      # format (native Bun formatter)
bun fmt --check                                              # format gate
bun lint --max-warnings=0                                    # lint gate
bun check                                                    # typecheck (native Bun checker; strict + noUncheckedIndexedAccess via tsconfig)
./node_modules/.bin/tsc -p templates/worker/tsconfig.json --noEmit  # worker template typecheck
bun test                                                     # all tests — run against the bun:sqlite storage shim, no mocks
bun test packages/boardwalk-cf/src/store                     # focused: storage core
bun run conformance                                          # Board conformance suite over HTTP through cf() and the shim (in-process)
bun run receipt:workerd                                      # scripted workerd receipt via wrangler dev from templates/worker/
bun run verify-package                                       # verify publishable npm tarball contents and secret/state exclusions
```

## Hard rules

- **No mocks.** Tests exercise the real protocol through `packages/boardwalk-cf/src/storage/shim.ts` (the `bun:sqlite` Storage shim) and the workerd receipt. Never mock Board, the SQL engine, or the storage seam.
- **Strict types.** No `any`. `noUncheckedIndexedAccess` is on. Explicit `.ts` import extensions.
- **One storage seam.** Only `packages/boardwalk-cf/src/storage/` knows which SQL engine is running. Routes and stores never touch `ctx.storage.sql` or `bun:sqlite` directly.
- **Transactions are synchronous.** Nothing `await`s while holding a storage transaction, and cursors are fully consumed before the next `await`. The shim throws on an async transaction callback — keep it that way.
- **Namespaces.** Backend-owned labels use `bc.*`; Board's reserved prefixes are rejected from callers, never emitted by us.
- **Plan IDs stay out of written files.** No unit or requirement markers in code, comments, or docs — write what the rule says instead. The plan is in `docs/plans/` if you need the full context.
- **Commits are gitmoji** (`✨ feat:`, `🐛 fix:`, `✅ test:`, `📝 docs:`, `🔧 chore:`, `♻️ refactor:`), one unit per commit, path-limited staging.

## Platform gotchas (learned from the plan's research)

- DO SQLite caps a value at 8 MB; the per-DO database caps at 10 GB paid / 1 GB free — writes fail with `SQLITE_FULL` at the ceiling (reads and deletes keep working).
- `ctx.storage.transactionSync` callbacks are synchronous-only; cursors must be consumed before the next `await`; input/output gates serialize concurrent access.
- `ctx.waitUntil` gives ~30 seconds after the response — never the transport for anything longer; that is what alarms are for (schedules run on them).
- Bun must shell out to the `wrangler` CLI; never import `getPlatformProxy` from Bun (known hang).

## CI bleed

`main` is trunk. Before pushing: `git pull --rebase origin main`. Feature work ships as PRs (`feat/*` branches) that merge to main when CI is green.

## Publishing

Never edit a version. Every version field on `main` reads `0.0.0`, and CI fails a PR that changes one. A merge to `main` tags the next `vX.Y.Z` from its commits (`feat` and breaking changes → minor; docs, tests and CI only → no tag; everything else → patch), so pick the commit type with care. To choose a number, raise `start` in `.github/version.json`.

A tag publishes nothing. A person starts `release.yml` on a tag, which publishes to npm with provenance and creates a GitHub Release (`docs/RELEASING.md`). Versions are semver 0.x — patch/minor bumps only, no 1.0 until the surface is proven.
