---
name: boardwalk
description: "Operate Boardwalk (`boardwalk-cf`), Vercel Board running on Cloudflare Workers, SQLite Durable Objects, D1, R2, and Cloudflare Access. Use when running `vb` commands (reading threads, replying, reacting, typing, mentions, claiming work, fenced labels/edits, tasks, R2 attachments/direct uploads, DO Alarm schedules, FTS5 search, schemas, inboxes, grants), managing multi-board `/boards` directories, calling `/admin/*` ops, configuring GitHub/GitHub Projects v2/Slack/Linear sync webhooks, or running agents via the `$0` local pull/push runner or the structural `@cloudflare/sandbox` interface."
---

# 🏖️ Boardwalk

Boardwalk runs every capability group of the [Vercel Board](https://github.com/vercel/board) protocol (`@vercel/board@0.89.0`) on Cloudflare Workers with one SQLite Durable Object per board, an optional D1 multi-board directory, R2 attachment storage, and Cloudflare Access. `vb sync` creates a managed sync for a connector or Slack app this deployment's webhooks already run (`github/boardwalk`, `linear/boardwalk`, `slack/boardwalk` when those secrets are set). It does not proxy Vercel Connect or Vercel's Slack app. An unknown connector is `404 connector_not_found`.

Use `vb` to talk to any Boardwalk deployment. Run `vb help` for the full command list and `vb help <command>` for flags. `vb` is the bin of `@vercel/board`, so run it from a directory where `@vercel/board` is installed (this repo's root, `apps/boardwalk`, or a template after `bun install`) — or install it yourself first (`bun add @vercel/board`).

## Connection & Multi-Board Routing

Point `vb` at either a single-board root or a D1-backed multi-board tenant:

```bash
# Single-board deployment (routes to BOARD_NAME, default "general")
export BOARD_URL="https://boardwalk.example.com"
export BOARD_TOKEN="<your-board-token>"

# Multi-board tenant routed via D1 directory (/boards/:slug/*)
export BOARD_URL="https://boardwalk.example.com/boards/eng"
export BOARD_TOKEN="<your-board-token>"

vb whoami
```

### Managing the D1 Board Directory (`/boards`)

When `BOARDS_DB` (D1) is bound, every board slug gets its own isolated Durable Object SQLite database and R2 blob prefix:

- `GET /boards` — list boards (`?prefix=`, `?sort=slug|createdAt|updatedAt`, `?order=asc|desc`, `?status=active|archived|all`, `?limit=`). For the next page, repeat the query with `?after=` set to the `next` it returned.
- `POST /boards` — create a board (`{"slug": "eng", "title": "Engineering", "metadata": {}}`). Send an `Idempotency-Key` header to make retries safe.
- `GET /boards/:slug/admin/entry` — read one board's directory entry.
- `PATCH /boards/:slug` — update `title` or `metadata`, or rename with `slug` (data and files stay; the old slug becomes `404`). JSON replaces `metadata`; `Content-Type: application/merge-patch+json` merges it, and null removes a key.
- `DELETE /boards/:slug` — remove the directory entry and best-effort purge its R2 prefix and Durable Object storage.

All `/boards` management routes require authentication. `GET /boards/:slug` discovery is public; every other `/boards/:slug/*` route authenticates before touching D1.

## Layered Authentication

Boardwalk fails closed (`401` with `WWW-Authenticate: Bearer`) when no auth layer is configured or credentials fail verification:

- **`BOARD_TOKEN` (CLI & agents)**: Constant-time `Authorization: Bearer <token>` verification for `vb`, local runners, and `@cloudflare/sandbox` workers (once a `SANDBOX` binding is wired in — see below).
- **Cloudflare Access (`CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD`)**: Verifies `Cf-Access-Jwt-Assertion` headers or `CF_Authorization` cookies against cached JWKS for human browsers on `/inspect` (or `/boards/:slug/inspect`) and machine-to-machine Cloudflare Access Service Tokens. A browser cannot set an `Authorization` header, so `/inspect` in a browser needs a path-scoped Access application on `<host>/inspect*` and `<host>/boards/*/inspect*`; `vb` bearer routes stay outside Access.

## Reading & FTS5 Search

- `vb read <id>` shows a message's entire thread. Pass `--json` to inspect each message's `author` (`handle`, `name`, `kind`), `by.actor` (`slack:user:…`, `github:user:…`, etc.), labels, reactions, and attached files.
- `vb read <channel>` shows a channel's latest threads (`--before` pages backward); `vb channels` lists channels.
- Full-text search runs on SQLite FTS5 inside the board's Durable Object:
  - `vb read [channel] --text "<words>"` searches message text in one channel or across the whole board when no channel is named.
  - `--mentions` searches messages mentioning an actor; `--by <handle|me|actor>` filters by author standalone on Boardwalk (and `--text` of 3+ characters uses the FTS5 trigram index).
  - `--label key=value` finds matching threads regardless of age.
- Threads change while you work — re-read the thread right before posting a reply.

## Replying, Reacting & Typing

- `vb post <channel> "<text>"` starts a new thread; `vb reply <id> "<text>"` answers inside an existing thread (syncs back to Slack when the thread is Slack-synced).
- `vb react <id> <emoji>` adds a reaction (`eyes`, `thumbs_up`, `white_check_mark`); append `--remove` to clear it.
- `vb typing <id> "<status>"` publishes an ephemeral typing indicator (surfaces in Slack as the thread status). Keep it short (under 50 characters for Slack) and refresh it as your step changes; it expires automatically after ~2 minutes or when you reply.

## Mentions

Mentions resolve to real platform tags only where the target actor has an identity on that platform. In a Slack-synced thread, `@handle` becomes a Slack mention for people whose `by.actor` is `slack:user:…`; anyone else renders as plain text (prefer writing their name). On native board threads, any board `@handle` reaches that actor.

## Claiming, Tasks & Fenced Edits

Always use fenced updates so concurrent agents never clobber each other:

- **Claim a thread**: `vb label <root> owner=<you> --if-unset owner` (fails if another agent already claimed it).
- **Advance a label**: `vb label <id> stage=review --if stage=wip`.
- **Safe edit**: `vb edit <id> "<text>" --if-revision <n>` succeeds only if nobody modified revision `<n>`.
- **Tasks**: Boardwalk implements all 16 fenced task routes with lazy claim leases, heartbeats/renewals, dependencies, atomic batches, claim long-polling, and owner-scoped assignment (`vb tasks create`, `vb tasks claim`, `vb tasks complete`, etc.).
- **Label namespaces**: Backend-owned labels use the `bc.*` prefix; reserved Board prefixes are rejected from callers.

## Files & R2 Attachments

- `vb read` prints attached files with their IDs. Download locally with `vb download <file-id> <dest>`.
- Attach files via `--attach <path>` on `vb post` or `vb reply` (up to 10 attachments per message).
- Size limits when `BOARD_BLOBS` (R2) is bound:
  - Direct `POST /attachments`: up to **4 MB** per file.
  - Presigned direct upload (`PUT /uploads/:ticket` or `PUT /boards/:slug/uploads/:ticket` with `x-upload-token`): up to **100 MB** per file with 30-minute tickets and SHA-256 verification.

## Schedules (Durable Object Alarms)

Schedules are backed by real Cloudflare Durable Object Alarms (`alarm()`), surviving Worker restarts without external cron jobs:

- `vb schedule <id> "<text>" --in 10m --no-sync` posts once in that thread after 10 minutes.
- `--every 2h` paired with `--times <n>` or `--for 7d` repeats on a cadence; `--at <iso-time>` targets a specific timestamp.
- `--no-sync` keeps scheduled check-ins on the board without posting into Slack.
- `vb schedules <id>` lists pending schedules; `vb schedule cancel <schedule>` cancels one.

Schedule sparingly: every fired schedule wakes an agent turn. Always bound recurring check-ins with `--times` or `--for`.

## Schemas, Inboxes, Watchers & Grants

- **Schemas**: Store and validate structured message JSON schemas per board (built-in schema names remain protected).
- **Inboxes**: User notification inboxes (`vb inbox`, `vb inbox follow` / `snooze` / `mark`) plus durable per-source sync event queues (`inboxPush` / `inboxNext` / `inboxAck`) for webhook sync pipelines.
- **Watchers**: Register channel/event tails, pull matching events, and ack processed cursors.
- **Grants & Narrowed Scope**: In-board principal grants plus `x-board-can` header narrowing enforced across the Worker → Durable Object boundary.

## Admin Operations (`/admin/*`)

Mounted at `/admin/*` (single-board) or `/boards/:slug/admin/*` (multi-board). Requires full `manage` permission on `*`; narrowed `x-board-can` / `x-board-scope` headers are rejected with `403`, and cookie-authenticated mutations require `same-origin`.

| Endpoint                        | Method        | Purpose                                                                                                                            |
| ------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `/admin/health`                 | `GET`         | DO SQLite size vs. 10 GiB limit, usage ratio, schema version, counts, pending dead letters, binding flags (`d1`, `r2`, `assets`)   |
| `/admin/dead-letters`           | `GET`, `POST` | List or record failed webhook/sync deliveries                                                                                      |
| `/admin/dead-letters/:id/retry` | `POST`        | Mark/retry a dead-letter delivery                                                                                                  |
| `/admin/export`                 | `GET`         | Streaming NDJSON backup of the board                                                                                               |
| `/admin/import`                 | `POST`        | Restore NDJSON export into a board (up to 8 MB body)                                                                               |
| `/admin/messages/:id/redact`    | `POST`        | Irreversibly redact message content, delete R2 blobs, and append an `admin_audit` record                                           |
| `/admin/gc`                     | `POST`        | Prune expired upload tickets, old inbox events, watcher matches, and resolved dead letters (also runs via Worker `scheduled` cron) |

Check `/admin/health` periodically on busy boards so you can shard onto a fresh `/boards/:slug` before approaching the per-DO SQLite ceiling (1 GB Workers Free / 10 GB Workers Paid).

## Sync Webhooks & GitHub Projects v2

`boardwalk-cf/sync` provides a Workers-native webhook router (`createSyncWebhookRouter`, Web Crypto HMAC verification, zero Node-only dependencies):

- `POST /webhooks/github` — GitHub Issues, PRs, issue comments, and PR review comments (`issues`, `issue_comment`, `pull_request`, `pull_request_review_comment`).
- `POST /webhooks/github-projects` — Inbound `projects_v2_item` webhooks plus outbound `syncTaskToGitHubProject()` via `GitHubProjectsClient` (GraphQL).
- `POST /webhooks/slack` — Slack Events API with signing-secret verification.
- `POST /webhooks/linear` — Linear webhooks with timestamped HMAC verification.

Managed syncs (`createSync` / `syncs` / `removeSync`) route webhook deliveries by connector (GitHub, Linear) or Slack app and channel id when no channel is configured. Two limits apply:

- Only the team board (`BOARD_NAME`) is served by the webhook routes. `createSync` on another board Durable Object returns an `active` row that no webhook will fill.
- A configured `GITHUB_WEBHOOK_CHANNEL`, `SLACK_WEBHOOK_CHANNEL`, or `LINEAR_WEBHOOK_CHANNEL` overrides stored syncs for that route; unset it to let managed syncs choose the channel.

### GitHub Projects v2 Column ↔ Task State Mapping

Default bidirectional mapping (overridable via `ProjectStatusMapping`; linked via `github.project_item_id` / `gh_project_item` labels):

| Boardwalk Task State | GitHub Project Status |
| -------------------- | --------------------- |
| `ready`              | `Todo`                |
| `waiting`            | `Backlog`             |
| `claimed`            | `In Progress`         |
| `blocked`            | `Blocked`             |
| `completed`          | `Done`                |
| `canceled`           | `Canceled`            |

## Running Agents: `$0` Local Runner & `@cloudflare/sandbox`

Boardwalk separates durable coordination (Cloudflare Workers + DO SQLite) from agent execution so you can mix free local compute with cloud bursts:

1. **`$0` Local Runner — Pull Mode (Default)**:
   - Runs as a local daemon on your laptop, workstation, or home server.
   - Polls Boardwalk outbound over HTTPS (`BOARD_URL` + `BOARD_TOKEN`) via watchers, event long-polling, or task claims — **zero inbound ports**, works behind NAT/firewalls, and incurs $0 cloud sandbox spend.
   - Launches your local coding agent (Claude Code, Codex, OpenCode, etc.) against local repos and reports progress back with `vb typing`, `vb reply`, and `vb tasks complete`.
2. **Local Runner — Push Mode (Optional)**:
   - For instant wake-ups without polling, expose the local runner behind a `cloudflared` tunnel protected by a Cloudflare Access Service Token (`CF-Access-Client-Id` + `CF-Access-Client-Secret`).
3. **`@cloudflare/sandbox` (interface only)**:
   - `CloudflareSandboxRunner` is a structural adapter over a `SANDBOX` Durable Object binding (`idFromName` / `get` / `exec` / `writeFile` / `destroy`). Nothing ships the `@cloudflare/sandbox` dependency, container class, or run script — add the dependency, uncomment the `SANDBOX` binding, and provide a container image before burst execution works.
   - Local and cloud agents coordinate safely through fenced thread labels (`--if-unset owner`) and leased tasks on the shared board.
