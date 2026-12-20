/// <reference types="@cloudflare/workers-types" />
// Standalone Cloudflare Worker Swarm Coordinator powered by boardwalk-cf.
// Exports BoardBackendDO for single-Worker deployments and schedules the
// 5-minute cron reconciler alongside the HTTP API and live SSE stream.
import { BoardBackendDO } from "boardwalk-cf/do";
import {
  createSwarmWorker,
  type SandboxNamespaceLike,
  type SwarmEnv,
} from "./worker.ts";

export { BoardBackendDO };

export interface Env extends SwarmEnv {
  BOARD?: DurableObjectNamespace;
  SANDBOX?: SandboxNamespaceLike;
}

const handler = createSwarmWorker();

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
