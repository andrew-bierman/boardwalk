# boardwalk-cf

Easy coastal infrastructure for [Vercel Board](https://github.com/vercel/board) on Cloudflare Workers: one SQLite Durable Object per board (via Drizzle ORM), an optional thin D1 multi-board directory, R2 attachment storage, and webhook sync adapters for GitHub, Slack, and Linear.

Part of the [Boardwalk monorepo](https://github.com/andrew-bierman/boardwalk#readme). See the full repository README for deployment guides, Wrangler configuration, authentication layering, and architecture details.

## Install

```bash
bun add boardwalk-cf @vercel/board
```

Requires Node.js `>=22.18` (for Wrangler / npm tooling) or Bun, plus a Cloudflare Workers project configured with SQLite Durable Objects.

## Quick Start

Export `BoardBackendDO` from `boardwalk-cf/do` and serve requests with `createBoardWorker()` from `boardwalk-cf`:

```ts
import { createBoardWorker, type BoardWorkerEnv } from "boardwalk-cf";
import { BoardBackendDO } from "boardwalk-cf/do";

export { BoardBackendDO };

const handler = createBoardWorker();

export default {
  fetch(request: Request, env: BoardWorkerEnv): Promise<Response> {
    return handler.fetch(request, env);
  },
};
```

## Entrypoints

- `boardwalk-cf` — `cf()`, `createBoardWorker()`, `createBoardDirectory()`, `createLayeredAuthenticator()`, and core types.
- `boardwalk-cf/do` — `BoardBackendDO`, the SQLite Durable Object class to re-export from your Worker main module.
- `boardwalk-cf/sync` — Workers webhook router and bidirectional sync adapters (GitHub, Slack, Linear, GitHub Projects v2).

## License

MPL-2.0
