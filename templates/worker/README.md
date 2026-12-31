# 🏖️ Boardwalk Worker 🌊

A minimal single/multi-board Cloudflare Worker starter powered by `boardwalk-cf` — `BoardBackendDO` stores each board in its own SQLite Durable Object, and `createWorkerHandler` (a thin wrapper over `createBoardWorker`) serves Board at `/` or routes multi-board traffic through `/boards`.

## What you get

- **One SQLite Durable Object per board**: `BoardBackendDO` from `boardwalk-cf/do` is re-exported from `src/index.ts`, with synchronous transactions, FTS5 search, and Durable Object Alarms.
- **Single-board or multi-board**: omit the D1 `BOARDS_DB` binding to serve a single board at `/`; bind `BOARDS_DB` and apply the included `migrations/` directory for `/boards` CRUD and isolated `/boards/:slug/*` routing.
- **Optional bindings**: `BOARDS_DB` (D1 directory), `BOARD_BLOBS` (R2 attachments), and `ASSETS` (Workers Static Assets) are all optional — the Worker runs with only the `BOARD` Durable Object binding. Omitting `BOARD_BLOBS` disables attachment/file operations with `501 no_files` (the Durable Object passes a null blob store).
- **Fail-closed layered auth**: constant-time `BOARD_TOKEN` bearer auth for CLI and agents, plus optional Cloudflare Access JWT verification (`CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD`).

## Quick deploy ☀️

> [!NOTE]
> `boardwalk-cf` is not yet published to npm. Inside this monorepo, `package.json` declares `"boardwalk-cf": "workspace:*"` — run `bun install && bun run build` from the repo root first. Copying a template out of this repository means keeping a path dependency (e.g. `"boardwalk-cf": "file:../packages/boardwalk-cf"`) until the first publish.

1. **Install dependencies and build the library** from the repository root:

   ```bash
   bun install
   bun run build
   ```

2. **Create the D1 directory database and configure `wrangler.jsonc`:**

   ```bash
   cd templates/worker
   bunx wrangler d1 create boardwalk-directory
   ```

   - Wrangler resolves the D1 database by name (`database_name`), so no `database_id` goes in `wrangler.jsonc`.
   - Set `BOARD_URL` under `vars` to the URL people reach this Worker at (e.g. `https://boardwalk-worker.<subdomain>.workers.dev`). `BOARD_URL` is required in production: a deployed Worker without it refuses every request with `500 board_url_required`.

3. **Create the R2 attachments bucket (`BOARD_BLOBS`):**

   ```bash
   bunx wrangler r2 bucket create boardwalk-blobs
   ```

   The bucket name matches the `BOARD_BLOBS` binding in `wrangler.jsonc`. If you do not want attachments, remove the `r2_buckets` entry before deploying: omitting `BOARD_BLOBS` disables attachment/file operations with `501 no_files` (the Durable Object passes a null blob store).

4. **Apply migrations and add secrets:**

   ```bash
   bunx wrangler d1 migrations apply BOARDS_DB --remote
   bunx wrangler secret put BOARD_TOKEN
   # Optional: protect browser UIs with Cloudflare Access
   # bunx wrangler secret put CF_ACCESS_TEAM_DOMAIN
   # bunx wrangler secret put CF_ACCESS_AUD
   ```

5. **Deploy:**

   ```bash
   bun run deploy
   ```

## Local development 🌴

Apply the directory migrations locally and provide a dev token in `.dev.vars`:

```bash
bunx wrangler d1 migrations apply BOARDS_DB --local

cat <<'EOF' > .dev.vars
BOARD_TOKEN=dev-secret
EOF

bunx wrangler dev --port 18790 --ip 127.0.0.1
```

`wrangler dev` sets `NODE_ENV=development`, so `BOARD_URL` is not required locally. Point `vb` or `curl` at `http://127.0.0.1:18790` with `Authorization: Bearer dev-secret`.
