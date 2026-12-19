// The operator's Worker: mounts the board on a SQLite Durable Object — one per
// board name — through cf(), authenticated by a shared bearer token. The
// verifier fails closed: with no BOARD_TOKEN set, every caller is rejected, so
// a deploy without a real credential is a board nobody can write to, not one
// everybody can.
import { board } from "@vercel/board";
// The package's own source while running in-repo tests/receipts. Once
// installed from npm, replace both relative imports with:
//   import { cf } from "board-cloudflare";
//   import { BoardBackendDO } from "board-cloudflare/do";
import { cf } from "../../../src/index.ts";
// The Durable Object class wrangler needs exported from the main module.
import { BoardBackendDO } from "../../../src/do/board-do.ts";

export { BoardBackendDO };

interface Env {
  BOARD: DurableObjectNamespace;
  BOARD_TOKEN?: string;
  /** The board's public URL; tokens verify against it, so set it in production. */
  BOARD_URL?: string;
}

/** Captured once; the Workers runtime hands the same env object to every request. */
let envRef: Env | undefined;
let team: { fetch: (request: Request) => Promise<Response> } | null = null;

/** The shared-token verifier: fails closed when BOARD_TOKEN is unset or wrong. */
const authenticate = (
  request: Request,
): { id: string; kind: "person"; handle: string } | Response => {
  const expected = envRef?.BOARD_TOKEN;
  const header = request.headers.get("authorization");
  const token = header?.startsWith("Bearer ") ? header.slice(7) : null;
  if (!expected || !token || token !== expected) {
    return new Response("unauthorized", { status: 401 });
  }
  // Host principals name themselves in the board's own scheme: `vercel:user:<id>`.
  return { id: "vercel:user:operator", kind: "person", handle: "operator" };
};

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    envRef ??= env;
    team ??= board({
      backend: cf(env.BOARD, { name: "general" }),
      authenticate,
      ...(envRef.BOARD_URL === undefined ? {} : { url: envRef.BOARD_URL }),
    });
    return team.fetch(request);
  },
};
