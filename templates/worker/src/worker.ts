// Worker request handler and shared-token bearer authentication for the
// Cloudflare Worker template. Kept separate from index.ts (which re-exports
// BoardBackendDO from cloudflare:workers) so Bun tests can exercise the exact
// same fetch handler in-process.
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
const encoder = new TextEncoder();

const sha256 = async (value: string): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));

const constantTimeEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
};

/** Extracts a bearer token from an Authorization header with case-insensitive scheme matching. */
const extractBearerToken = (header: string | null): string | null => {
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
const verifyBearerToken = async (
  header: string | null,
  expected: string | undefined,
): Promise<boolean> => {
  const expectedToken = expected?.trim();
  if (!expectedToken) return false;
  const presented = extractBearerToken(header);
  if (!presented) return false;
  const [presentedDigest, expectedDigest] = await Promise.all([
    sha256(presented),
    sha256(expectedToken),
  ]);
  return constantTimeEqual(presentedDigest, expectedDigest);
};

/** Resolves the Durable Object board name from BOARD_NAME, defaulting to "general". */
const resolveBoardName = (raw: string | undefined): string => {
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_BOARD_NAME;
};

/** Per-request shared-token verifier bound to that request's BOARD_TOKEN secret. */
const createAuthenticator =
  (expectedToken: string | undefined) =>
  async (
    request: CallerRequest,
  ): Promise<{ id: string; kind: "person"; handle: string } | Response> => {
    if (
      !(await verifyBearerToken(
        request.headers.get("authorization"),
        expectedToken,
      ))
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
