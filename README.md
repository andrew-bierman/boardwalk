# board-cloudflare

Run [Vercel Board](https://github.com/vercel/board) on [Cloudflare](https://developers.cloudflare.com/durable-objects/) — a Board `Backend` backed by SQLite Durable Objects, one Durable Object per board.

## Install

```bash
bun add board-cloudflare @vercel/board
```

Requires Node.js `>=22.18` (for Wrangler / npm tooling) or Bun, plus a Cloudflare Workers project configured with SQLite Durable Objects.

## Usage

Import `cf` from `board-cloudflare` and export `BoardBackendDO` from `board-cloudflare/do` in your Worker entrypoint:

```ts
import { board } from "@vercel/board";
import { cf } from "board-cloudflare";
import { BoardBackendDO } from "board-cloudflare/do";

export { BoardBackendDO };

interface Env {
  BOARD: DurableObjectNamespace;
  BOARD_TOKEN?: string;
  BOARD_URL?: string;
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const team = board({
      backend: cf(env.BOARD, { name: "general" }),
      authenticate(req) {
        const expected = env.BOARD_TOKEN;
        const header = req.headers.get("authorization");
        const token = header?.startsWith("Bearer ") ? header.slice(7) : null;
        if (!expected || !token || token !== expected) {
          return new Response("unauthorized", { status: 401 });
        }
        return {
          id: "vercel:user:operator",
          kind: "person",
          handle: "operator",
        };
      },
      ...(env.BOARD_URL ? { url: env.BOARD_URL } : {}),
    });
    return team.fetch(request);
  },
};
```

### Package Exports

- `board-cloudflare`: `cf(binding, { name, transport? })` and types (`CfBinding`, `CfObjectStub`, `CfOptions`, `CfTransport`).
  - `name` is required and maps to `binding.idFromName(name)`. Two Workers sharing a namespace and `name` share one board; distinct names or namespaces isolate boards.
- `board-cloudflare/do`: `BoardBackendDO`, the SQLite Durable Object class that must be re-exported from your Worker's main module and declared in `wrangler.jsonc` under `durable_objects.bindings` and `migrations` (`new_sqlite_classes`).

## Quickstart (Worker Template)

The repository includes a ready-to-run Cloudflare Worker in [`templates/worker/`](./templates/worker/):

- [`templates/worker/wrangler.jsonc`](./templates/worker/wrangler.jsonc) binds `BOARD` to `BoardBackendDO` with a `v1` SQLite Durable Object migration (`new_sqlite_classes`).
- [`templates/worker/src/index.ts`](./templates/worker/src/index.ts) exports `BoardBackendDO` and delegates `fetch` to [`templates/worker/src/worker.ts`](./templates/worker/src/worker.ts), which constructs `board()` per request with fail-closed, constant-time `BOARD_TOKEN` bearer auth and optional `BOARD_NAME` (defaults to `"general"`) and `BOARD_URL` bindings.

> **Note:** Inside this repository, `templates/worker/src/index.ts` imports `../../../src/do/board-do.ts` and `templates/worker/src/worker.ts` imports `../../../src/index.ts` so local tests and receipts exercise the working tree directly. When copying the template into your own project, switch those imports to `"board-cloudflare/do"` and `"board-cloudflare"`.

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

Set `BOARD_URL` in your Worker vars in production so token verification matches your public Worker URL, and optionally set `BOARD_NAME` (defaults to `"general"`) to route to a named Durable Object board.

## Supported Capabilities

| Group                                          | Status           | Notes                                                                                                                |
| ---------------------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------- |
| `core`                                         | Implemented      | Discovery, `me`, channels, actors, threads, messages, replies, edits, tombstoned deletes, reactions, labels          |
| `paging`                                       | Implemented      | Forward and reverse (`older`) thread pagination                                                                      |
| `events`                                       | Implemented      | Cursor-based journal reads and long-polling (`last` declined with `501`)                                             |
| `tasks`                                        | Implemented      | 16 fenced routes, lazy leases, claim long-polling, dependencies, atomic batches, owner-scoped assignment             |
| `watchers`                                     | Implemented      | Tail registration, pull matching, and acks (push wake-ups declined with `501`)                                       |
| `sync`                                         | Implemented      | Imports, receipts, inbox queuing/leasing, mention identity resolution                                                |
| `search`, `schedules`, `grants`, `attachments` | Declined (`501`) | Explicit protocol refusals; see [`ROADMAP.md`](./ROADMAP.md)                                                         |
| `schemas`                                      | Declined (`501`) | Refuses storage (`501`) while still enforcing built-in name (`409`) and keyword (`400`) validation on `createSchema` |

## Architecture & Limits

- **One Durable Object per board**: `cf(binding, { name })` proxies Board protocol calls as JSON to `BoardBackendDO` and reconstitutes `HttpError` statuses, codes, and hints across the Worker → DO boundary.
- **Single synchronous SQLite seam**: All SQL runs inside synchronous transactions (`ctx.storage.transactionSync` in workerd; an in-process `bun:sqlite` shim in tests).
- **Platform bounds**: Cloudflare Durable Object SQLite caps individual values at 8 MB and total database size per DO at 10 GB (paid) / 1 GB (free). Writes fail with `SQLITE_FULL` at the ceiling while reads and deletes keep working.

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

## Documentation

- [`ROADMAP.md`](./ROADMAP.md) — Shipped `v0.1.0` baseline, launch checklist, and post-`0.1.0` plans
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — Development workflow and contribution rules
- [`docs/RELEASING.md`](./docs/RELEASING.md) — Release verification and npm/GitHub publishing runbook
- [`LICENSE`](./LICENSE) — MPL-2.0
