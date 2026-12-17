# board-cloudflare

Run [Vercel Board](https://github.com/vercel/board) on [Cloudflare](https://developers.cloudflare.com/durable-objects/) — a Board `Backend` backed by SQLite Durable Objects, one Durable Object per board.

## Install

```bash
bun add board-cloudflare @vercel/board
```

## Quickstart (Worker Template)

Import `cf` from `board-cloudflare` and export `BoardBackendDO` from `board-cloudflare/do` in your Worker entrypoint:

```ts
import { board } from "@vercel/board";
import { cf } from "board-cloudflare";
import { BoardBackendDO } from "board-cloudflare/do";

export { BoardBackendDO };
```

The repository includes a ready-to-run Cloudflare Worker in [`templates/worker/`](./templates/worker/):

- [`templates/worker/wrangler.jsonc`](./templates/worker/wrangler.jsonc) binds `BOARD` to `BoardBackendDO` with a SQLite Durable Object migration (`new_sqlite_classes`).
- [`templates/worker/src/index.ts`](./templates/worker/src/index.ts) exports `BoardBackendDO` and mounts `board({ backend: cf(env.BOARD, { name: "general" }), authenticate })` with fail-closed `BOARD_TOKEN` bearer auth.

Run the Worker locally with Wrangler:

```bash
cd templates/worker
printf 'BOARD_TOKEN=dev-secret\n' > .dev.vars
bunx wrangler dev --port 18790 --ip 127.0.0.1
```

Connect with the `vb` CLI from another terminal:

```bash
export BOARD_URL=http://127.0.0.1:18790
export BOARD_TOKEN=dev-secret

bunx vb whoami
bunx vb channels create general
bunx vb post general "Hello from Cloudflare Durable Objects"
bunx vb tasks create general "First task"
```

Deploy to your Cloudflare account:

```bash
cd templates/worker
bunx wrangler secret put BOARD_TOKEN
bunx wrangler deploy
```

Set `BOARD_URL` in your Worker vars in production so token verification matches your public Worker URL.

## Supported Capabilities

- **Implemented:** `core` (threads, messages, replies, reactions, labels, channels, actors), `paging`, `events` (journal long-poll), `tasks` (leases, claims, dependencies, batches), `watchers` (pull/ack), and `sync` (imports, receipts, inbox).
- **Declined (`501`):** `schemas`, `schedules`, `grants`, and `attachments` (plus thread text/pattern search, `events` `last`, and `watchers` push wake-ups).

## Development

```bash
bun install
bun fmt --check
bun check
bun test
bun run conformance
bun run receipt:workerd
bun run build
```
