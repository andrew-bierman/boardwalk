# board-cloudflare

**Run [Vercel Board](https://github.com/vercel/board) on [Cloudflare](https://developers.cloudflare.com/durable-objects/) — a Board Backend backed by SQLite Durable Objects**

> Under active construction (0.x). The backend is being implemented against [Board's conformance suite](https://github.com/vercel/board) right now. Nothing on this page describes a stable API yet — pin exact versions if you build on it. The construction plan lives under `docs/plans/`.

board-cloudflare is an npm package exporting `cf()` — a Board `Backend` whose storage is one SQLite Durable Object per board, deployed inside your own Cloudflare account.

```bash
bun i board-cloudflare @vercel/board
```

```ts
import { board } from "@vercel/board";
import { cf } from "board-cloudflare";

export const team = board({ backend: cf(env.BOARD, { name: "general" }) });
export const GET = team.fetch,
  POST = team.fetch;
```

Your board lives in your Worker, your account, your quotas. The `vb` CLI, tasks with leases, threads, event fan-out, and watchers work as usual — every write lands in the Durable Object.
