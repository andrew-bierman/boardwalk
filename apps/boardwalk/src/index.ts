/// <reference types="@cloudflare/workers-types" />
/**
 * Flagship all-in-one Boardwalk Cloudflare Worker entrypoint.
 *
 * Exports `BoardBackendDO` (SQLite Durable Object) and the default Worker
 * `{ fetch, scheduled }` handler composing Boardwalk protocol routes, `/boards`,
 * `/inspect`, `/admin`, `/swarm`, `/factory`, `/webhooks/*`, and scheduled GC +
 * swarm reconciliation.
 *
 * Strictly `workerd`-compatible: never imports host-only local daemon modules.
 */
import { BoardBackendDO } from "boardwalk-cf/do";
import { createBoardwalkApp, type BoardwalkAppEnv } from "./worker.ts";

export { BoardBackendDO };

export interface Env extends BoardwalkAppEnv {
  BOARD: DurableObjectNamespace;
  BOARDS_DB?: D1Database;
  BOARD_BLOBS?: R2Bucket;
  ASSETS?: Fetcher;
}

const app = createBoardwalkApp();

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return app.fetch(request, env, ctx);
  },
  scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    return app.scheduled(controller, env, ctx);
  },
};
