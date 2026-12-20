/// <reference types="@cloudflare/workers-types" />
// The operator's Worker: mounts the board on a SQLite Durable Object — one per
// board name — through cf(), authenticated by a shared bearer token. The
// verifier fails closed: with no BOARD_TOKEN set, every caller is rejected, so
// a deploy without a real credential is a board nobody can write to, not one
// everybody can.
//
// The Durable Object class wrangler needs exported from the main module.
// Once installed from npm, replace this relative import with:
//   import { BoardBackendDO } from "board-cloudflare/do";
import { BoardBackendDO } from "../../../src/do/board-do.ts";
import { createWorkerHandler, type WorkerEnv } from "./worker.ts";

export { BoardBackendDO };

export interface Env extends WorkerEnv {
  BOARD: DurableObjectNamespace;
}

const handler = createWorkerHandler();

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handler.fetch(request, env);
  },
};
