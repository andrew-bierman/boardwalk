import { board, HttpError } from "@vercel/board";
import { createLayeredAuthenticator } from "./auth/layered.ts";
import { cf, type CfBinding, type CfTransport } from "./cf.ts";
import {
  createBoardDirectory,
  type BoardDirectoryEntry,
  type CreateBoardInput,
  type D1DatabaseLike,
  type UpdateBoardInput,
} from "./directory/directory.ts";

/** Environment bindings consumed by the Cloudflare multi-board Worker handler. */
export interface BoardWorkerEnv {
  BOARD: CfBinding;
  /** Optional thin D1 directory binding enabling `/boards` and `/boards/:slug/*`. */
  BOARDS_DB?: D1DatabaseLike;
  /** Shared bearer token for CLI (`vb`) and agent callers. */
  BOARD_TOKEN?: string;
  /** Default single-board Durable Object name when serving root routes (defaults to `"general"`). */
  BOARD_NAME?: string;
  /** Canonical public base URL of this Worker (recommended in production). */
  BOARD_URL?: string;
  /** Optional Cloudflare Access team domain (e.g. `myteam.cloudflareaccess.com`). */
  CF_ACCESS_TEAM_DOMAIN?: string;
  /** Optional Cloudflare Access application AUD tag paired with `CF_ACCESS_TEAM_DOMAIN`. */
  CF_ACCESS_AUD?: string;
}

export interface MultiBoardHandlerOptions {
  /** Override DO transport (used by in-process tests; omitted uses real DO stub fetch). */
  transportFor?: (name: string) => CfTransport;
  /** Override JWKS fetch for deterministic Cloudflare Access JWT tests. */
  jwksFetch?: typeof globalThis.fetch;
  /** Override clock in ms. */
  now?: () => number;
}

const DEFAULT_BOARD_NAME = "general";
const BOARDS_ITEM_ROUTE = /^\/boards\/([^/]+)(\/.*)?$/;

function resolveBoardName(raw: string | undefined): string {
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_BOARD_NAME;
}

function resolveBaseUrl(envUrl: string | undefined, requestUrl: URL): string {
  const trimmed = envUrl?.trim();
  if (trimmed && trimmed.length > 0) return trimmed.replace(/\/+$/, "");
  return requestUrl.origin;
}

function jsonError(error: unknown): Response {
  if (error instanceof HttpError) {
    return Response.json(
      {
        error: {
          code: error.code,
          message: error.message,
          ...(error.hint !== undefined ? { hint: error.hint } : {}),
        },
      },
      { status: error.status },
    );
  }
  return Response.json(
    { error: { code: "internal", message: "internal error" } },
    { status: 500 },
  );
}

function directoryNotConfigured(): Response {
  return Response.json(
    {
      error: {
        code: "directory_not_configured",
        message: "multi-board directory requires a D1 BOARDS_DB binding",
      },
    },
    { status: 501 },
  );
}

function withBoardUrl(
  entry: BoardDirectoryEntry,
  baseUrl: string,
): BoardDirectoryEntry & { url: string } {
  return {
    ...entry,
    url: `${baseUrl}/boards/${entry.slug}`,
  };
}

async function readJsonBody(
  request: Request,
): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new HttpError(
      400,
      "invalid_request",
      "request body must be valid JSON",
    );
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(
      400,
      "invalid_request",
      "request body must be a JSON object",
    );
  }
  return body as Record<string, unknown>;
}

/**
 * Creates a per-request Cloudflare Worker `fetch` handler supporting:
 * - Single-board backwards compatibility at `/` and all top-level Board routes
 *   (routed to `BOARD_NAME` or `"general"`, requiring no D1 binding).
 * - Thin D1 board directory management at `/boards` (`GET`, `POST`) and
 *   `/boards/:slug` (`PATCH`, `DELETE`) backed by `drizzle-orm/d1`.
 * - Isolated per-board Durable Object routing at `/boards/:slug` and
 *   `/boards/:slug/*` backed by `cf(env.BOARD, { name: entry.id })`.
 * - Fail-closed layered authentication (`BOARD_TOKEN` bearer + optional
 *   Cloudflare Access JWT verification).
 */
export function createBoardWorker(options: MultiBoardHandlerOptions = {}): {
  fetch: (request: Request, env: BoardWorkerEnv) => Promise<Response>;
} {
  const makeBackend = (env: BoardWorkerEnv, name: string) =>
    cf(env.BOARD, {
      name,
      ...(options.transportFor
        ? { transport: options.transportFor(name) }
        : {}),
    });

  return {
    async fetch(request: Request, env: BoardWorkerEnv): Promise<Response> {
      const parsed = new URL(request.url);
      const baseUrl = resolveBaseUrl(env.BOARD_URL, parsed);
      const authenticate = createLayeredAuthenticator({
        boardToken: env.BOARD_TOKEN,
        cfAccessTeamDomain: env.CF_ACCESS_TEAM_DOMAIN,
        cfAccessAud: env.CF_ACCESS_AUD,
        fetch: options.jwksFetch,
        now: options.now,
      });

      const requireAuth = async (): Promise<Response | null> => {
        const result = await authenticate({
          audience: baseUrl,
          headers: request.headers,
        });
        return result instanceof Response ? result : null;
      };

      const pathname = parsed.pathname;

      // 1. Directory collection endpoints: GET /boards, POST /boards
      if (pathname === "/boards" || pathname === "/boards/") {
        const denied = await requireAuth();
        if (denied) return denied;
        if (!env.BOARDS_DB) return directoryNotConfigured();
        const directory = createBoardDirectory(env.BOARDS_DB, {
          now: options.now
            ? () => new Date(options.now!()).toISOString()
            : undefined,
        });
        try {
          if (request.method === "GET") {
            const prefix = parsed.searchParams.get("prefix") ?? undefined;
            const after = parsed.searchParams.get("after") ?? undefined;
            const rawLimit = parsed.searchParams.get("limit");
            const limit =
              rawLimit === null
                ? undefined
                : /^\d+$/.test(rawLimit)
                  ? Number(rawLimit)
                  : Number.NaN;
            const page = await directory.list({ prefix, after, limit });
            return Response.json({
              boards: page.boards.map((entry) => withBoardUrl(entry, baseUrl)),
              next: page.next,
            });
          }
          if (request.method === "POST") {
            const body = await readJsonBody(request);
            const created = await directory.create({
              slug: body.slug as CreateBoardInput["slug"],
              title: body.title as CreateBoardInput["title"],
              metadata: body.metadata as CreateBoardInput["metadata"],
            });
            return Response.json(
              { board: withBoardUrl(created, baseUrl) },
              { status: 201 },
            );
          }
          return Response.json(
            {
              error: {
                code: "method_not_allowed",
                message: `method ${request.method} not allowed on /boards`,
              },
            },
            { status: 405, headers: { allow: "GET, POST" } },
          );
        } catch (error) {
          return jsonError(error);
        }
      }

      // 2. Per-board directory mutations + per-board Durable Object routing: /boards/:slug(/*)
      const boardMatch = BOARDS_ITEM_ROUTE.exec(pathname);
      if (boardMatch) {
        const rawSlug = boardMatch[1]!;
        let slug: string;
        try {
          slug = decodeURIComponent(rawSlug);
        } catch {
          return Response.json(
            { error: { code: "invalid_board", message: "invalid board slug" } },
            { status: 400 },
          );
        }
        const rest = boardMatch[2] ?? "";
        const isRootOfBoard = rest === "" || rest === "/";

        // PATCH /boards/:slug and DELETE /boards/:slug manage the D1 directory entry.
        if (
          isRootOfBoard &&
          (request.method === "PATCH" || request.method === "DELETE")
        ) {
          const denied = await requireAuth();
          if (denied) return denied;
          if (!env.BOARDS_DB) return directoryNotConfigured();
          const directory = createBoardDirectory(env.BOARDS_DB, {
            now: options.now
              ? () => new Date(options.now!()).toISOString()
              : undefined,
          });
          try {
            if (request.method === "PATCH") {
              const body = await readJsonBody(request);
              const updated = await directory.update(slug, {
                title: body.title as UpdateBoardInput["title"],
                metadata: body.metadata as UpdateBoardInput["metadata"],
              });
              return Response.json({ board: withBoardUrl(updated, baseUrl) });
            }
            const deleted = await directory.delete(slug);
            if (!options.transportFor) {
              // Best-effort purge of the board's Durable Object storage after removing its directory entry.
              try {
                const stub = env.BOARD.get(env.BOARD.idFromName(deleted.id));
                await stub.fetch("https://do.internal/__purge", {
                  method: "DELETE",
                });
              } catch {
                // Directory removal already succeeded; avoid turning a transient purge failure into a 500.
              }
            }
            return Response.json({ ok: deleted.ok, slug: deleted.slug });
          } catch (error) {
            return jsonError(error);
          }
        }

        // All other /boards/:slug/* requests route to that board's isolated Durable Object.
        // Authenticate before querying D1 (except unauthenticated discovery on the board root)
        // so unauthenticated callers cannot enumerate slugs or burn D1 reads.
        const isDiscovery =
          isRootOfBoard &&
          (request.method === "GET" || request.method === "HEAD");
        if (!isDiscovery) {
          const denied = await requireAuth();
          if (denied) return denied;
        }
        if (!env.BOARDS_DB) return directoryNotConfigured();
        const directory = createBoardDirectory(env.BOARDS_DB);
        let entry: BoardDirectoryEntry | null;
        try {
          entry = await directory.getBySlug(slug);
        } catch (error) {
          return jsonError(error);
        }
        if (entry === null) {
          return Response.json(
            {
              error: {
                code: "board_not_found",
                message: `board not found: ${slug}`,
              },
            },
            { status: 404 },
          );
        }

        const forwardedUrl = new URL(request.url);
        forwardedUrl.pathname = rest || "/";
        const forwarded = new Request(forwardedUrl, request);
        const boardUrl = `${baseUrl}/boards/${entry.slug}`;

        const team = board({
          backend: makeBackend(env, entry.id),
          authenticate,
          url: boardUrl,
        });
        return team.fetch(forwarded);
      }

      // 3. Single-board backwards compatibility at root (no D1 binding required).
      const boardUrl = env.BOARD_URL?.trim();
      const team = board({
        backend: makeBackend(env, resolveBoardName(env.BOARD_NAME)),
        authenticate,
        ...(boardUrl && boardUrl.length > 0 ? { url: boardUrl } : {}),
      });
      return team.fetch(request);
    },
  };
}
