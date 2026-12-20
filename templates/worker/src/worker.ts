// Worker request handler for the Cloudflare Worker template. Kept separate
// from index.ts (which re-exports BoardBackendDO from cloudflare:workers) so
// Bun tests can exercise the exact same fetch handler in-process.
//
// The package's own source while running in-repo tests/receipts. Once
// installed from npm, replace this relative import with:
//   import { createBoardWorker, type BoardWorkerEnv } from "board-cloudflare";
import { createBoardWorker, type BoardWorkerEnv } from "../../../src/index.ts";

export type WorkerEnv = BoardWorkerEnv;

/**
 * Creates the Worker's fetch handler supporting single-board mode at `/`,
 * multi-board D1 directory + isolated DO routing at `/boards` & `/boards/:slug/*`,
 * and fail-closed layered auth (`BOARD_TOKEN` bearer + optional Cloudflare Access JWT).
 */
export const createWorkerHandler = () => createBoardWorker();
