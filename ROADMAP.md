# 🏖️ Boardwalk (`boardwalk-cf`) Roadmap

`boardwalk-cf` provides a [Vercel Board](https://github.com/vercel/board) `Backend` backed by Cloudflare Workers, SQLite Durable Objects (one Durable Object per board), D1, R2, and Cloudflare Access. Releases stay on `0.x` semver until the Durable Object storage schema and operational surface are proven in production.

## 1. Shipped in v0.1.0 (Full `@vercel/board@0.89.0` Parity)

- **Monorepo & package exports**:
  - `packages/boardwalk-cf` (`boardwalk-cf`, `boardwalk-cf/do`, `boardwalk-cf/sync`) — core Workers/DO/D1/R2 backend, `BoardBackendDO`, layered auth, `/admin/*` ops, `/inspect` handler, and Workers-native sync adapters.
  - `apps/boardwalk` — flagship all-in-one self-hosted app (DO + D1 + R2 + `/inspect` + `/swarm` + `/factory` + `/admin/*` + `/webhooks/*`, `$0` local pull/push runner daemon + a structural `@cloudflare/sandbox` interface).
  - `templates/{worker,inspector,swarm,factory}` — minimal standalone Cloudflare Workers starters.
  - `.claude-plugin/` & `skills/boardwalk/SKILL.md` — Claude Code plugin and Boardwalk agent skill.
- **Full `@vercel/board@0.89.0` protocol parity (136 passed in-process, 137 passed live on workerd, 0 failed, 5 skipped; managed syncs run for this board's GitHub, Linear, and Slack adapters, see #43)**:
  - `core` (40/40) + `paging` (2/2) + reverse-tail `events({ last })` + long-polling.
  - `search` (12/12): DO SQLite FTS5 trigram index + cross-channel & subtree filters.
  - `schedules` (2/2): Cloudflare Durable Object Alarms (`alarm()`).
  - `tasks` (27/27): 16 fenced routes, lazy leases, dependencies, atomic batches, claim long-polling, hierarchical profile ownership.
  - `inbox` (14/14) & `typing` (6/6).
  - `grants` (10 passed, 5 skipped, 0 failed; the 5 skipped are upstream team-role/app/project checks): in-board principal/OIDC grants, lockout prevention, atomic `renameChannel` rewrites, live `trust.grants()` across the DO boundary.
  - `schemas` (5/5): schema registry + top-level fenced block validation.
  - `attachments` (3/3): R2-backed attachments (`BOARD_BLOBS`) up to 100 MB direct presigned uploads with SHA-256 verification.
  - `watchers` (3/3) & `sync` (10/10): sync imports/receipts/inboxes plus Workers-native GitHub Issues/PRs, GitHub Projects v2, Slack, and Linear webhook handlers.
- **Ops, UI & auth**:
  - Layered fail-closed auth: `BOARD_TOKEN` bearer auth + Cloudflare Access RS256 JWT / Service Token verification.
  - Built-in `/inspect` UI via Cloudflare Workers Static Assets (`env.ASSETS`) wrapping `@vercel/board`'s prebuilt inspector bundle with CSRF hardening.
  - `/admin/*` ops surface (`health` with `sql.databaseSize`, `dead-letters`, streaming NDJSON `export`/`import`, irreversible `redact` + `admin_audit`, `gc` + `scheduled()` cron).

## 2. v0.1.0 Launch Checklist

- [x] **`@vercel/board@0.89.0` conformance with 0 failures (136 passed in-process, 137 passed live on `workerd`, 5 skipped)** locally and live on `workerd`.
- [x] **CI gates enforced**: Format, lint (`--max-warnings=0`), build, typecheck, unit/integration tests, conformance, live `workerd` receipt, Wrangler dry-run bundles, and package verification.
- [x] **Monorepo, flagship app, standalone templates, and Claude Code plugin/skill** shipped.
- [ ] **Deploy flagship instance & publish to npm**: Provision D1/R2 + `wrangler deploy` (`apps/boardwalk`) and run the `release` workflow on a version tag once the npm trusted publisher is set up per [`docs/RELEASING.md`](./docs/RELEASING.md).

## 3. Future (0.2.x+)

- **Managed multi-region read replicas / board migration tooling**: Streaming cross-DO board splits for boards approaching the 10 GB paid SQLite cap.
- **Additional sync providers & runner integrations**: Jira/Plain Workers webhook helpers; a real `@cloudflare/sandbox` container class and run script (today only the structural `CloudflareSandboxRunner` interface ships).
