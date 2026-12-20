// Worker request handler for the standalone Boardwalk Inspector template.
// Kept separate from index.ts (which imports BoardBackendDO from cloudflare:workers)
// so Bun tests can exercise the exact same handler in-process with zero mocks.
import { board } from "@vercel/board";
import {
  cf,
  createBoardDirectory,
  createInspectHandler,
  createLayeredAuthenticator,
  validateBoardSlug,
  type AssetsFetcherLike,
  type AuthenticatedPrincipal,
  type CfBinding,
  type CfTransport,
  type D1DatabaseLike,
  type InspectBoardLink,
} from "boardwalk-cf";

export interface InspectorEnv {
  /** Cloudflare Workers Static Assets binding holding `/inspect/{app,engine,sheet-presentation}.js`. */
  ASSETS?: AssetsFetcherLike;
  /** Optional local Durable Object namespace (`BoardBackendDO`) when hosting the board in this Worker. */
  BOARD?: CfBinding;
  /** Optional D1 board directory binding for automatic multi-board switcher links. */
  BOARDS_DB?: D1DatabaseLike;
  /**
   * Remote Boardwalk Worker URL (e.g. `https://boardwalk.example.com`) when running
   * standalone without a local `BOARD` Durable Object, or this Worker's canonical public URL.
   */
  BOARD_URL?: string;
  /** Explicit remote Boardwalk Worker URL override (takes precedence over local `BOARD` binding). */
  UPSTREAM_BOARD_URL?: string;
  /**
   * Shared bearer secret (`wrangler secret put BOARD_TOKEN`). Used server-side for
   * proxying to `BOARD_URL` (never exposed to browsers) and optional CLI/bearer auth.
   */
  BOARD_TOKEN?: string;
  /** Optional separate upstream bearer token when distinct from the Inspector's own `BOARD_TOKEN`. */
  UPSTREAM_BOARD_TOKEN?: string;
  /** Default board name shown in the Boardwalk header badge (default `"general"`). */
  BOARD_NAME?: string;
  /** Optional comma-separated board slugs for the multi-board switcher (e.g. `"general,engineering,ops"`). */
  BOARD_SLUGS?: string;
  /** Cloudflare Access team domain (e.g. `myteam.cloudflareaccess.com`) for browser SSO. */
  CF_ACCESS_TEAM_DOMAIN?: string;
  /** Cloudflare Access application AUD tag paired with `CF_ACCESS_TEAM_DOMAIN`. */
  CF_ACCESS_AUD?: string;
}

export interface InspectorWorkerOptions {
  /** Override upstream HTTP fetch for in-process tests against a real Boardwalk server. */
  upstreamFetch?: (request: Request) => Promise<Response>;
  /** Override DO transport for in-process tests against a real SQLite shim backend. */
  transportFor?: (name: string) => CfTransport;
  /** Override JWKS fetch for deterministic Cloudflare Access JWT tests. */
  jwksFetch?: typeof globalThis.fetch;
  /** Override clock in ms. */
  now?: () => number;
}

const DEFAULT_BOARD_NAME = "general";
const MULTI_BOARD_INSPECT_ROUTE = /^\/boards\/([^/]+)(\/inspect(?:\/.*)?)$/;
const MULTI_BOARD_HEALTH_ROUTE = /^\/boards\/([^/]+)\/admin\/health$/;
const SAFE_FORWARD_HEADERS = [
  "content-type",
  "accept",
  "x-board-profile",
  "x-board-filename",
  "x-board-can",
  "x-board-scope",
] as const;

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

function jsonError(status: number, code: string, message: string): Response {
  return Response.json(
    { error: { code, message } },
    { status, headers: SECURITY_HEADERS },
  );
}

function resolveDefaultBoardName(raw: string | undefined): string {
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_BOARD_NAME;
}

function parseValidatedUpstreamUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return null;
  }
  return parsed.toString().replace(/\/+$/, "");
}

function parseBoardSlugs(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(",")) {
    const slug = part.trim();
    if (slug.length === 0 || seen.has(slug)) continue;
    try {
      validateBoardSlug(slug);
      seen.add(slug);
      result.push(slug);
    } catch {
      // Ignore malformed slugs from config rather than breaking the whole switcher.
    }
  }
  return result;
}

function decodeSlugSegment(rawSegment: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    return null;
  }
  try {
    validateBoardSlug(decoded);
    return decoded;
  } catch {
    return null;
  }
}

async function resolveSwitcherBoards(env: InspectorEnv): Promise<{
  links: InspectBoardLink[];
  bySlug: Map<string, { id: string; slug: string; title?: string }>;
}> {
  const bySlug = new Map<
    string,
    { id: string; slug: string; title?: string }
  >();
  const links: InspectBoardLink[] = [];

  if (env.BOARDS_DB) {
    const directory = createBoardDirectory(env.BOARDS_DB);
    const page = await directory.list({ limit: 100 });
    for (const entry of page.boards) {
      bySlug.set(entry.slug, {
        id: entry.id,
        slug: entry.slug,
        title: entry.title,
      });
      links.push({
        slug: entry.slug,
        title: entry.title,
        inspectPath: `/boards/${encodeURIComponent(entry.slug)}/inspect`,
      });
    }
    return { links, bySlug };
  }

  for (const slug of parseBoardSlugs(env.BOARD_SLUGS)) {
    bySlug.set(slug, { id: slug, slug });
    links.push({
      slug,
      inspectPath: `/boards/${encodeURIComponent(slug)}/inspect`,
    });
  }
  return { links, bySlug };
}

function createRemoteTeamFetch(options: {
  upstreamBaseUrl: string;
  upstreamToken: string;
  fetchFn: (request: Request) => Promise<Response>;
}): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const incomingUrl = new URL(request.url);
    const target = `${options.upstreamBaseUrl}${incomingUrl.pathname}${incomingUrl.search}`;
    const headers = new Headers();
    for (const name of SAFE_FORWARD_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    headers.set("authorization", `Bearer ${options.upstreamToken}`);

    const hasBody =
      request.method !== "GET" &&
      request.method !== "HEAD" &&
      request.body !== null;
    const body = hasBody ? await request.arrayBuffer() : undefined;

    return options.fetchFn(
      new Request(target, {
        method: request.method,
        headers,
        redirect: "manual",
        signal: request.signal,
        ...(body !== undefined ? { body } : {}),
      }),
    );
  };
}

/**
 * Creates the standalone Boardwalk Inspector Worker handler.
 *
 * Serves `@vercel/board`'s prebuilt inspector bundle via `env.ASSETS` and
 * `createInspectHandler`, proxying authenticated browser sessions to either:
 * - a remote Boardwalk server (`BOARD_URL` + server-side `BOARD_TOKEN`), or
 * - a local/bound `BOARD` Durable Object (`BoardBackendDO`).
 */
export function createInspectorWorker(options: InspectorWorkerOptions = {}): {
  fetch: (request: Request, env: InspectorEnv) => Promise<Response>;
} {
  const fetchFn: (request: Request) => Promise<Response> =
    options.upstreamFetch ?? ((request: Request) => globalThis.fetch(request));

  return {
    async fetch(request: Request, env: InspectorEnv): Promise<Response> {
      const url = new URL(request.url);
      const publicOrigin = url.origin;
      const authenticate = createLayeredAuthenticator({
        boardToken: env.BOARD_TOKEN,
        cfAccessTeamDomain: env.CF_ACCESS_TEAM_DOMAIN,
        cfAccessAud: env.CF_ACCESS_AUD,
        fetch: options.jwksFetch,
        now: options.now,
      });

      // 1. Fail-closed layered authentication across every route.
      const authResult = await authenticate({
        audience: env.BOARD_URL?.trim() || publicOrigin,
        headers: request.headers,
      });
      if (authResult instanceof Response) return authResult;
      const principal: AuthenticatedPrincipal = authResult;

      // 2. Root redirect into `/inspect`.
      if (url.pathname === "/" || url.pathname === "") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return jsonError(405, "method_not_allowed", "method not allowed");
        }
        return new Response(null, {
          status: 302,
          headers: {
            ...SECURITY_HEADERS,
            location: "/inspect",
          },
        });
      }

      // Determine whether this Worker proxies to a remote Boardwalk server or binds a DO.
      const explicitUpstream = parseValidatedUpstreamUrl(
        env.UPSTREAM_BOARD_URL,
      );
      const remoteUrl =
        explicitUpstream ??
        (env.BOARD === undefined
          ? parseValidatedUpstreamUrl(env.BOARD_URL)
          : null);
      const useRemote = remoteUrl !== null;

      if (!useRemote && env.BOARD === undefined) {
        return jsonError(
          503,
          "not_configured",
          "Inspector requires either a valid BOARD_URL (remote Boardwalk Worker) or a BOARD Durable Object binding.",
        );
      }

      const upstreamToken =
        env.UPSTREAM_BOARD_TOKEN?.trim() || env.BOARD_TOKEN?.trim() || "";
      if (useRemote && upstreamToken.length === 0) {
        return jsonError(
          503,
          "not_configured",
          "Remote BOARD_URL proxying requires a server-side BOARD_TOKEN (or UPSTREAM_BOARD_TOKEN) secret.",
        );
      }

      const defaultBoard = resolveDefaultBoardName(env.BOARD_NAME);
      const switcher = await resolveSwitcherBoards(env);

      const buildTeamFetch = (
        doName: string,
        slug: string | null,
      ): ((request: Request) => Promise<Response>) => {
        if (useRemote) {
          const upstreamBaseUrl =
            slug !== null
              ? `${remoteUrl}/boards/${encodeURIComponent(slug)}`
              : remoteUrl;
          return createRemoteTeamFetch({
            upstreamBaseUrl,
            upstreamToken,
            fetchFn,
          });
        }
        const boardBinding = env.BOARD!;
        const boardUrl =
          slug !== null
            ? `${publicOrigin}/boards/${encodeURIComponent(slug)}`
            : publicOrigin;
        const team = board({
          backend: cf(boardBinding, {
            name: doName,
            uploadBaseUrl: boardUrl,
            ...(options.transportFor
              ? { transport: options.transportFor(doName) }
              : {}),
          }),
          authenticate,
          url: boardUrl,
        });
        return (req: Request) => team.fetch(req);
      };

      // 3. Authenticated health endpoint for the header's Health link.
      if (url.pathname === "/admin/health") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return jsonError(405, "method_not_allowed", "method not allowed");
        }
        if (useRemote) {
          const upstream = await fetchFn(
            new Request(`${remoteUrl}/admin/health`, {
              method: request.method,
              headers: {
                authorization: `Bearer ${upstreamToken}`,
                accept: "application/json",
              },
              redirect: "manual",
              signal: request.signal,
            }),
          );
          return new Response(
            request.method === "HEAD" ? null : upstream.body,
            {
              status: upstream.status,
              headers: {
                "content-type":
                  upstream.headers.get("content-type") ?? "application/json",
                ...SECURITY_HEADERS,
              },
            },
          );
        }
        return Response.json(
          {
            ok: true,
            mode: "durable-object",
            board: defaultBoard,
          },
          { status: 200, headers: SECURITY_HEADERS },
        );
      }

      const multiHealthMatch = MULTI_BOARD_HEALTH_ROUTE.exec(url.pathname);
      if (multiHealthMatch) {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return jsonError(405, "method_not_allowed", "method not allowed");
        }
        const slug = decodeSlugSegment(multiHealthMatch[1]!);
        const entry = slug ? switcher.bySlug.get(slug) : undefined;
        if (!entry) {
          return jsonError(404, "board_not_found", "unknown board slug");
        }
        if (useRemote) {
          const upstream = await fetchFn(
            new Request(
              `${remoteUrl}/boards/${encodeURIComponent(entry.slug)}/admin/health`,
              {
                method: request.method,
                headers: {
                  authorization: `Bearer ${upstreamToken}`,
                  accept: "application/json",
                },
                redirect: "manual",
                signal: request.signal,
              },
            ),
          );
          return new Response(
            request.method === "HEAD" ? null : upstream.body,
            {
              status: upstream.status,
              headers: {
                "content-type":
                  upstream.headers.get("content-type") ?? "application/json",
                ...SECURITY_HEADERS,
              },
            },
          );
        }
        return Response.json(
          {
            ok: true,
            mode: "durable-object",
            board: entry.slug,
          },
          { status: 200, headers: SECURITY_HEADERS },
        );
      }

      // 4. Multi-board Inspector routes: `/boards/:slug/inspect*`.
      const multiMatch = MULTI_BOARD_INSPECT_ROUTE.exec(url.pathname);
      if (multiMatch) {
        const slug = decodeSlugSegment(multiMatch[1]!);
        const entry = slug ? switcher.bySlug.get(slug) : undefined;
        if (!entry) {
          return jsonError(404, "board_not_found", "unknown board slug");
        }
        const encodedSlug = encodeURIComponent(entry.slug);
        const inspectHandler = createInspectHandler({
          basePath: `/boards/${encodedSlug}/inspect`,
          board: entry.slug,
          adminHealthPath: `/boards/${encodedSlug}/admin/health`,
          boards: switcher.links,
          teamFetch: buildTeamFetch(entry.id, entry.slug),
          boardUrl: `${publicOrigin}/boards/${encodedSlug}`,
          assets: env.ASSETS,
          principal,
        });
        return inspectHandler(request);
      }

      // 5. Default Inspector routes: `/inspect*`.
      if (url.pathname === "/inspect" || url.pathname.startsWith("/inspect/")) {
        const inspectHandler = createInspectHandler({
          basePath: "/inspect",
          board: defaultBoard,
          adminHealthPath: "/admin/health",
          boards: switcher.links.length > 0 ? switcher.links : undefined,
          teamFetch: buildTeamFetch(defaultBoard, null),
          boardUrl: publicOrigin,
          assets: env.ASSETS,
          principal,
        });
        return inspectHandler(request);
      }

      return jsonError(404, "not_found", "not found");
    },
  };
}
