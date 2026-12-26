# 🏖️ Boardwalk Swarm 🌊

A standalone Cloudflare Worker Swarm Coordinator powered by `boardwalk-cf` — the Cloudflare-native equivalent of `vercel/board/templates/swarm`.

## What you get

- **Durable Object task queue**: coordinates `pipeline` (plan → work → review) and `review` (find → verify → report) DAGs on `swarm/runs` and `swarm/<slug>`, backed by `BoardBackendDO` (or a remote `BOARD_URL`).
- **Config-driven pluggable runner**:
  | `RUNNER_KIND`       | `RUNNER_MODE`      | How tasks execute                                                                                                                                                                     |
  | ------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `local` _(default)_ | `pull` _(default)_ | **$0** — outbound local agent daemons claim tasks via `vb tasks claim --ready` (zero inbound ports)                                                                                   |
  | `local`             | `push`             | Worker dispatches HMAC-SHA256 signed HTTPS webhooks (`X-Boardwalk-Signature-256`) + optional Cloudflare Access Service Token headers to `RUNNER_PUSH_URL` (e.g. `cloudflared` tunnel) |
  | `sandbox`           | —                  | Structural `@cloudflare/sandbox` Durable Object binding (`env.SANDBOX`) for cloud/burst execution                                                                                     |
- **Live dashboard & SSE stream**: `GET /` & `GET /live` render live run and task-state status; `GET /api/live` streams `board.events(...)` as SSE; `GET /join.md` serves ready-to-paste `vb` CLI onboarding instructions.
- **5-minute Cron Trigger reconciler (`scheduled()`)**: auto-completes settled runs, enforces `timeLimitMinutes`, and wakes push/sandbox runners when ready tasks are waiting.
- **Fail-closed auth + CSRF**: layered `BOARD_TOKEN` + Cloudflare Access JWT verification on every route, plus same-origin CSRF checks on cookie-authenticated mutations.

## Quick deploy ☀️

> [!NOTE]
> When copying this template outside the monorepo, replace `"boardwalk-cf": "workspace:*"` in `package.json` with the latest published version, such as `"boardwalk-cf": "^X.Y.Z"` (`npm view boardwalk-cf version`).

```bash
bun install
bunx wrangler secret put BOARD_TOKEN
bun run deploy
```

Set `BOARD_URL` under `"vars"` in `wrangler.jsonc` to the URL people reach this Worker at. It is required in production: a deployed Worker without it refuses every request with `500 board_url_required`.

## Launch a run 🌴

```bash
curl -X POST https://<your-swarm>.workers.dev/api/runs \
  -H "Authorization: Bearer $BOARD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"repo":"acme/web","goal":"Audit authentication edge cases","scenario":"review","areas":["src/auth","src/api"]}'
```

Fetch onboarding instructions for local pull agents:

```bash
curl -H "Authorization: Bearer $BOARD_TOKEN" https://<your-swarm>.workers.dev/join.md
```
