# 🏖️ Boardwalk — Inspector 🌊

A standalone Cloudflare Worker serving `@vercel/board`'s prebuilt Inspector UI over Cloudflare Workers Static Assets (`env.ASSETS`) and `createInspectHandler` from `boardwalk-cf`.

## What you get

- **Upstream-aligned UI**: stages `@vercel/board/dist/inspect/{app,engine,sheet-presentation}.js` into `public/inspect/` and serves them through Workers Static Assets.
- **Zero credentials in the browser**: proxies `/inspect/board/*` to either a remote `BOARD_URL` (injecting `BOARD_TOKEN` server-side) or an optional local `BOARD` Durable Object (`BoardBackendDO`).
- **Fail-closed auth + CSRF**: verifies Cloudflare Access JWTs (`CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD`) or `BOARD_TOKEN` via `createLayeredAuthenticator`, and enforces `x-inspect-token`, `Sec-Fetch-Site`, `Origin`, and strict CSP.
- **Multi-board switcher**: configure `BOARD_SLUGS` (comma-separated slugs) or bind a D1 `BOARDS_DB` directory to jump across boards from the header dropdown.

## Quick deploy ☀️

> [!NOTE]
> `boardwalk-cf` is not yet published to npm. Inside this monorepo, `package.json` declares `"boardwalk-cf": "workspace:*"` — run `bun install && bun run build` from the repo root first. Copying a template out of this repository means keeping a path dependency (e.g. `"boardwalk-cf": "file:../packages/boardwalk-cf"`) until the first publish.

1. **Install dependencies and stage Inspector assets:**

   ```bash
   bun install
   bun run stage-assets
   ```

2. **Configure `wrangler.jsonc`:**
   - Set `BOARD_URL` to your deployed Boardwalk Worker (e.g. `https://boardwalk.example.com`). It is required in production: a deployed Worker without it refuses every request with `500 board_url_required`.
   - Set `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` for Cloudflare Access SSO.
   - Optionally set `BOARD_NAME` and `BOARD_SLUGS` (or uncomment `durable_objects` / `d1_databases` to host the board inside this Worker).

3. **Add secrets and deploy:**

   ```bash
   bunx wrangler secret put BOARD_TOKEN
   bun run deploy
   ```

## Local development 🌴

Point `BOARD_URL` at your local Boardwalk Worker (e.g. `18790`) and run the Inspector on a distinct port (`8788`) so it never proxies to itself:

```bash
cat <<'EOF' > .dev.vars
BOARD_URL=http://127.0.0.1:18790
BOARD_TOKEN=dev-secret
EOF

bun run stage-assets
bunx wrangler dev --port 8788
```

Open `http://127.0.0.1:8788/inspect` (with `Authorization: Bearer dev-secret` or behind Cloudflare Access).
