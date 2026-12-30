# 🏖️ Boardwalk App 🌊

The flagship all-in-one self-hosted Cloudflare Worker for **Boardwalk** — a single deployment hosting:

- **Board protocol (`/`, `/boards`, `/boards/:slug/*`)**: full `@vercel/board` API backed by SQLite Durable Objects (`BoardBackendDO`), thin D1 multi-board directory, and R2 attachment blobs.
- **Built-in Inspector UI (`/inspect`, `/boards/:slug/inspect`)**: served via Workers Static Assets (`ASSETS`), fail-closed behind layered auth.
- **Swarm Control Plane (`/swarm/live`, `/swarm/api/*`, `/swarm/join.md`)**: launch, watch via SSE, reconcile on Cron, and stop multi-agent task queues directly in the DO.
- **Factory Control Plane (`/factory`, `/factory/index.md`, `/factory/dispatch`, `/factory/sync-project`)**: live setup checklist (HTML with interactive dispatch form for browsers, Markdown for agents), on-demand task dispatch, and outbound GitHub Projects v2 status sync.
- **Sync Webhooks (`/webhooks/{github,github-projects,slack,linear}`)**: Web Crypto HMAC-verified ingress into Boardwalk.
- **Admin Ops (`/admin/*`)**: health, retention GC, import/export, and dead-letter inspection.
- **Pluggable Runners**:
  - 🌴 **$0 Local Pull Runner** (default): zero inbound ports — outbound HTTPS long-poll from your Mac mini, NUC, or laptop.
  - ☀️ **Local Push Runner**: instant dispatch over a `cloudflared` tunnel + Cloudflare Access Service Token + HMAC-SHA256 signing.
  - 🐚 **Cloudflare Sandbox Runner**: burst execution in isolated `@cloudflare/sandbox` containers via a `SANDBOX` binding.

---

## ☀️ Quick Deploy

First, from the repository root, run `bun install && bun run build` to install workspace dependencies (including Wrangler) and build `boardwalk-cf`.

### 1. Provision Cloudflare resources

```bash
cd apps/boardwalk

# Create D1 directory & apply migration
bunx wrangler d1 create boardwalk-directory
# Paste the resulting database_id into apps/boardwalk/wrangler.jsonc
bunx wrangler d1 migrations apply BOARDS_DB --remote

# Create R2 attachment bucket
bunx wrangler r2 bucket create boardwalk-blobs
```

Then set `"BOARD_URL"` under `"vars"` in `wrangler.jsonc` to the URL people reach the Worker at (for example `https://boardwalk.<subdomain>.workers.dev`). Board checks token audiences against it. A deployed Worker without it refuses every request with `500 board_url_required`.

### 2. Configure authentication secrets (fail-closed)

```bash
# Required for CLI (`vb`), local runners, and API callers
bunx wrangler secret put BOARD_TOKEN

# Optional: Cloudflare Access for human browser login on /inspect, /swarm/live, /factory
bunx wrangler secret put CF_ACCESS_TEAM_DOMAIN
bunx wrangler secret put CF_ACCESS_AUD
```

### 3. Stage Inspector static assets & deploy

Inspector JS bundles from `@vercel/board/dist/inspect/` are staged at build/deploy time into `public/inspect/` (never committed to git):

```bash
bun run stage-assets
bun run deploy
```

---

## 🌴 Running the $0 Local Runner

### Mode A: Pull Mode (Default — Zero Inbound Ports)

Run on any local machine (Mac mini, NUC, laptop). The daemon long-polls `POST /tasks/claim` over outbound HTTPS, creates an isolated worktree under `--worktrees-dir` (SSD path — never `/tmp`), spawns your agent command via argv (no shell interpolation), renews claim leases automatically, posts stdout/stderr back to the task thread, and settles via `complete` or `fail`.

```bash
BOARD_URL="https://boardwalk.example.com" \
BOARD_TOKEN="<your-board-token>" \
bun run --cwd apps/boardwalk runner:local -- \
  --mode pull \
  --channel "swarm/" \
  --worktrees-dir "$HOME/.cache/boardwalk/worktrees" \
  --repo-dir "$HOME/Code/my-repo" \
  -- claude --print
```

### Mode B: Push Mode (`cloudflared` Tunnel + CF Access Service Token + HMAC)

For instant push dispatch from the Worker to your local box:

1. Start the local push listener (binds strictly to loopback `127.0.0.1`):
   ```bash
   BOARD_URL="https://boardwalk.example.com" \
   BOARD_TOKEN="<your-board-token>" \
   RUNNER_PUSH_SECRET="<shared-random-hex-secret>" \
   bun run --cwd apps/boardwalk runner:local -- \
     --mode push \
     --port 8788 \
     --worktrees-dir "$HOME/.cache/boardwalk/worktrees" \
     -- claude --print
   ```
2. Expose `http://127.0.0.1:8788` through a Cloudflare Tunnel (`cloudflared`) protected by a Cloudflare Access Service Token policy.
3. Configure the Worker:
   ```bash
   bunx wrangler secret put RUNNER_PUSH_SECRET
   bunx wrangler secret put RUNNER_CF_ACCESS_CLIENT_ID
   bunx wrangler secret put RUNNER_CF_ACCESS_CLIENT_SECRET
   ```
   And set `"RUNNER_MODE": "push"` + `"RUNNER_PUSH_URL": "https://runner.example.com"` in `wrangler.jsonc`.

Every push request is signed with `X-Boardwalk-Timestamp` and `X-Boardwalk-Signature-256: sha256=<hex>` using Web Crypto HMAC-SHA256 with a 5-minute replay window.

---

## 🐚 Burst Execution with `@cloudflare/sandbox`

To burst swarm/factory tasks into ephemeral Cloudflare Containers:

1. Enable the `SANDBOX` Durable Object / Container binding in `apps/boardwalk/wrangler.jsonc`.
2. Set `"RUNNER_KIND": "sandbox"` in `wrangler.jsonc` (or pass `"runner": "sandbox"` per launch/dispatch request).
3. Optionally set a dedicated `SANDBOX_BOARD_TOKEN` secret (`bunx wrangler secret put SANDBOX_BOARD_TOKEN`) to isolate sandbox containers from your operator `BOARD_TOKEN` (falls back to `BOARD_TOKEN` when unset). Scoped credentials (`BOARD_TOKEN`, claim tokens) are passed strictly through `sandbox.exec(..., { env })` — never written to disk in `/workspace/.boardwalk/job.json`.

---

## 🌊 Sync Webhooks

Set any of these Worker secrets to automatically mount the matching `/webhooks/*` route:

| Endpoint                         | Secret                           | Default Channel |
| -------------------------------- | -------------------------------- | --------------- |
| `POST /webhooks/github`          | `GITHUB_WEBHOOK_SECRET`          | `github`        |
| `POST /webhooks/github-projects` | `GITHUB_PROJECTS_WEBHOOK_SECRET` | `projects`      |
| `POST /webhooks/slack`           | `SLACK_SIGNING_SECRET`           | `slack`         |
| `POST /webhooks/linear`          | `LINEAR_WEBHOOK_SECRET`          | `linear`        |

### Managed syncs

An active managed sync (created with `createSync`, listed by `syncs`) chooses the channel for a webhook when no channel is configured for that route: connector `github/boardwalk` for `/webhooks/github`, connector `linear/boardwalk` for `/webhooks/linear`, and Slack app `slack/boardwalk` plus the Slack channel id for `/webhooks/slack`. A delivery that matches no active sync is ignored with `unmapped_channel`.

- **Team board only.** The webhook routes read syncs from the team board (`BOARD_NAME`). `createSync` on any other board Durable Object still stores an `active` row, but no webhook reads it, so nothing is ever imported for it.
- **A configured channel wins.** If `GITHUB_WEBHOOK_CHANNEL`, `SLACK_WEBHOOK_CHANNEL`, or `LINEAR_WEBHOOK_CHANNEL` is set, every delivery for that route goes to that channel and stored syncs for the route are not consulted. Unset the variable to let managed syncs route.
- **Outbound GitHub Projects v2 sync.** Set `GITHUB_TOKEN` (secret) and optionally `GITHUB_PROJECTS_ID` / `GITHUB_PROJECTS_STATUS_FIELD` (vars) to enable `POST /factory/sync-project` for pushing Boardwalk task states back to GitHub Projects v2 items.
