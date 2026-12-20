// Worker request handler for the Cloudflare Worker template. Kept separate
// from index.ts (which re-exports BoardBackendDO from cloudflare:workers) so
// Bun tests can exercise the exact same fetch handler in-process.
//
import { createBoardWorker, type BoardWorkerEnv } from "boardwalk-cf";

export type WorkerEnv = BoardWorkerEnv;

/**
 * Creates the Worker's fetch handler supporting single-board mode at `/`,
 * multi-board D1 directory + isolated DO routing at `/boards` & `/boards/:slug/*`,
 * and fail-closed layered auth (`BOARD_TOKEN` bearer + optional Cloudflare Access JWT).
 */
export const createWorkerHandler = () => createBoardWorker();
