/// <reference types="@cloudflare/workers-types" />
// Standalone Cloudflare Worker serving the Boardwalk Inspector UI.
// Proxies authenticated browser requests to either a remote `BOARD_URL`
// (with server-side `BOARD_TOKEN`, never exposed to browsers) or an optional
// local `BOARD` Durable Object (`BoardBackendDO`).
import { BoardBackendDO } from "boardwalk-cf/do";
import { createInspectorWorker, type InspectorEnv } from "./worker.ts";

export { BoardBackendDO };

export interface Env extends InspectorEnv {
  ASSETS?: Fetcher;
  BOARD?: DurableObjectNamespace;
  BOARDS_DB?: D1Database;
}

const handler = createInspectorWorker();

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handler.fetch(request, env);
  },
};
