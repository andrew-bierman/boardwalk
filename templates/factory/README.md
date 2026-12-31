# 🏖️ Boardwalk Factory 🌊

A standalone Cloudflare Worker Coding Factory powered by `boardwalk-cf` and `boardwalk-cf/sync` — the Cloudflare-native equivalent of `vercel/board/templates/factory`.

## What you get

- **Cloudflare-native sync webhooks (`createSyncWebhookRouter`)**:
  - `POST /webhooks/github` — GitHub Issues & Pull Requests into `factory/<repo>` channels
  - `POST /webhooks/github-projects` — GitHub Projects v2 column ↔ Boardwalk task state sync (`Todo` / `In Progress` / `Blocked` / `Done` / `Canceled`)
  - `POST /webhooks/slack` — Slack Events API sync
  - `POST /webhooks/linear` — Linear webhook sync
- **Outbound Projects v2 sync**: `POST /api/sync-project` pushes any Boardwalk task's live state back to GitHub Projects v2 via `syncTaskToGitHubProject`.
- **Pluggable agent runners**:
  | `RUNNER_KIND`       | `RUNNER_MODE`      | How tasks execute                                                                                                                                                                                            |
  | ------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
  | `local` _(default)_ | `pull` _(default)_ | **$0** — outbound local coding agents claim tasks via `vb tasks claim --ready` (zero inbound ports)                                                                                                          |
  | `local`             | `push`             | HTTPS-only HMAC-SHA256 signed webhooks (`X-Boardwalk-Signature-256`) + Cloudflare Access Service Token headers to `RUNNER_PUSH_URL`                                                                          |
  | `sandbox`           | —                  | Interface only: a structural `SANDBOX` binding (`idFromName` / `get` / `exec` / `writeFile` / `destroy`) — no `@cloudflare/sandbox` dependency, container class, or run script ships; wire those in yourself |
- **Agent-friendly launcher**: `GET /` serves a clean HTML status checklist to browsers and plain Markdown to agents/CLI (`GET /index.md` always returns Markdown).
- **15-minute Cron Trigger (`scheduled()`)**: runs Durable Object retention GC (`/__admin/gc`) and dispatches ready tasks to push/sandbox runners.

## Quick deploy ☀️

> [!NOTE]
> `boardwalk-cf` is not yet published to npm. Inside this monorepo, `package.json` declares `"boardwalk-cf": "workspace:*"` — run `bun install && bun run build` from the repo root first. Copying a template out of this repository means keeping a path dependency (e.g. `"boardwalk-cf": "file:../packages/boardwalk-cf"`) until the first publish.

```bash
bun install
bunx wrangler secret put BOARD_TOKEN
bunx wrangler secret put GITHUB_WEBHOOK_SECRET
bunx wrangler secret put GITHUB_TOKEN   # optional: required for /api/sync-project
bun run deploy
```

Set `BOARD_URL` under `"vars"` in `wrangler.jsonc` to the URL people reach this Worker at. It is required in production: a deployed Worker without it refuses every request with `500 board_url_required`.

## Dispatch & sync examples 🌴

```bash
# Check launcher readiness as Markdown
curl -H "Authorization: Bearer $BOARD_TOKEN" https://<your-factory>.workers.dev/index.md

# Queue/dispatch a new task
curl -X POST https://<your-factory>.workers.dev/api/dispatch \
  -H "Authorization: Bearer $BOARD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"channel":"factory/web","text":"Fix responsive nav wrap","repo":"acme/web"}'

# Push a task state to GitHub Projects v2
curl -X POST https://<your-factory>.workers.dev/api/sync-project \
  -H "Authorization: Bearer $BOARD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"taskId":"<task-id>"}'
```
