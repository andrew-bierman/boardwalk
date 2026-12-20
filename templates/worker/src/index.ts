/// <reference types="@cloudflare/workers-types" />
// The operator's Worker: serves Vercel Board on Cloudflare SQLite Durable
// Objects (one DO per board) with an optional thin D1 board directory for
// multi-board `/boards` routing and layered authentication (`BOARD_TOKEN`
// bearer auth for CLI/agents + optional Cloudflare Access JWT verification for
// human browser UIs and service tokens). Authentication fails closed when no
// credential layer is configured.
//
// The Durable Object class wrangler needs exported from the main module.
// Once installed from npm, replace this relative import with:
//   import { BoardBackendDO } from "boardwalk-cf/do";
import { BoardBackendDO } from "../../../src/do/board-do.ts";
import { createWorkerHandler, type WorkerEnv } from "./worker.ts";

export { BoardBackendDO };

export interface Env extends WorkerEnv {
  BOARD: DurableObjectNamespace;
  BOARDS_DB?: D1Database;
  BOARD_BLOBS?: R2Bucket;
  ASSETS?: Fetcher;
}

const handler = createWorkerHandler();

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handler.fetch(request, env);
  },
  scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    return handler.scheduled(controller, env, ctx);
  },
};
