/// <reference types="@cloudflare/workers-types" />
// Standalone Cloudflare Worker Coding Factory powered by boardwalk-cf and
// boardwalk-cf/sync. Exports BoardBackendDO and runs retention GC + ready-task
// watcher dispatch on its scheduled cron trigger.
import { BoardBackendDO } from "boardwalk-cf/do";
import {
  createFactoryWorker,
  type FactoryEnv,
  type SandboxNamespaceLike,
} from "./worker.ts";

export { BoardBackendDO };

export interface Env extends FactoryEnv {
  BOARD?: DurableObjectNamespace;
  SANDBOX?: SandboxNamespaceLike;
}

const handler = createFactoryWorker();

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handler.fetch(request, env);
  },
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    await handler.scheduled(controller, env, ctx);
  },
};
