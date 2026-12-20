// Worker request handler and shared-token bearer authentication for the
// Cloudflare Worker template. Kept separate from index.ts (which re-exports
// BoardBackendDO from cloudflare:workers) so Bun tests can exercise the exact
// same fetch handler in-process.
import { createHash, timingSafeEqual } from "node:crypto";
import { board, type CallerRequest } from "@vercel/board";
// The package's own source while running in-repo tests/receipts. Once
// installed from npm, replace this relative import with:
//   import { cf, type CfBinding } from "board-cloudflare";
import { cf, type CfBinding } from "../../../src/index.ts";

export interface WorkerEnv {
  BOARD: CfBinding;
  BOARD_TOKEN?: string;
  /** Optional board name (Durable Object identity); defaults to "general". */
  BOARD_NAME?: string;
  /** The board's public URL; tokens verify against it, so set it in production. */
  BOARD_URL?: string;
}

const DEFAULT_BOARD_NAME = "general";
const BEARER_SCHEME = /^bearer\s+(.+)$/i;

const sha256 = (value: string): Buffer =>
  createHash("sha256").update(value, "utf8").digest();

/** Extracts a bearer token from an Authorization header with case-insensitive scheme matching. */
export const extractBearerToken = (header: string | null): string | null => {
  if (!header) return null;
  const match = BEARER_SCHEME.exec(header.trim());
  if (!match) return null;
  const token = match[1]?.trim();
  return token && token.length > 0 ? token : null;
};

/**
 * Verifies an Authorization header against BOARD_TOKEN in constant time using
 * SHA-256 digests so token length is never leaked. Fails closed when the
 * configured secret is missing or blank.
 */
export const verifyBearerToken = (
  header: string | null,
  expected: string | undefined,
): boolean => {
  if (!expected || expected.trim().length === 0) return false;
  const presented = extractBearerToken(header);
  if (!presented) return false;
  return timingSafeEqual(sha256(presented), sha256(expected));
};

/** Resolves the Durable Object board name from BOARD_NAME, defaulting to "general". */
export const resolveBoardName = (raw: string | undefined): string => {
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_BOARD_NAME;
};

/** Per-request shared-token verifier bound to that request's BOARD_TOKEN secret. */
export const createAuthenticator =
  (expectedToken: string | undefined) =>
  (
    request: CallerRequest,
  ): { id: string; kind: "person"; handle: string } | Response => {
    if (
      !verifyBearerToken(request.headers.get("authorization"), expectedToken)
    ) {
      return new Response("unauthorized", {
        status: 401,
        headers: { "www-authenticate": "Bearer" },
      });
    }
    // Host principals name themselves in the board's own scheme: `vercel:user:<id>`.
    return { id: "vercel:user:operator", kind: "person", handle: "operator" };
  };

/**
 * Creates the Worker's fetch handler. Constructs `board()` per request from
 * that request's `env` so secret rotation, `.dev.vars` reloads, and distinct
 * env bindings always take effect immediately.
 */
export const createWorkerHandler = () => ({
  fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const name = resolveBoardName(env.BOARD_NAME);
    const url = env.BOARD_URL?.trim();
    const team = board({
      backend: cf(env.BOARD, { name }),
      authenticate: createAuthenticator(env.BOARD_TOKEN),
      ...(url ? { url } : {}),
    });
    return team.fetch(request);
  },
});
