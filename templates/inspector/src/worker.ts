// Worker request handler for the standalone Boardwalk Inspector template.
// Kept separate from index.ts (which imports BoardBackendDO from cloudflare:workers)
// so Bun tests can exercise the exact same handler in-process with zero mocks.
import { board } from "@vercel/board";
import { compileAccess, type AccessSummary } from "@vercel/board/access";
import {
  boardUrlRequired,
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
  /** Override how long an upstream request may go unanswered, in ms (default 10 s). */
  outboundTimeoutMs?: number;
}

const DEFAULT_BOARD_NAME = "general";
const OUTBOUND_TIMEOUT_MS = 10_000;
/** Longest hold a Board long poll may ask for with `wait`, in seconds. */
const LONG_POLL_WAIT_MAX_SECONDS = 300;
/** Principal id of a caller authenticated by the shared `BOARD_TOKEN` bearer. */
const OPERATOR_PRINCIPAL_ID = "vercel:user:operator";
/**
 * First path segments a Boardwalk Worker answers itself, outside the Board
 * protocol. The remote proxy carries the server-side token, so it never
 * forwards to them: the page reaches one board's protocol and nothing else.
 */
const UPSTREAM_WORKER_NAMESPACES: ReadonlySet<string> = new Set([
  "admin",
  "boards",
  "factory",
  "inspect",
  "swarm",
  "uploads",
]);
const MULTI_BOARD_INSPECT_ROUTE = /^\/boards\/([^/]+)(\/inspect(?:\/.*)?)$/;
const MULTI_BOARD_HEALTH_ROUTE = /^\/boards\/([^/]+)\/admin\/health$/;
const INSPECT_STATIC_SUBPATHS: ReadonlySet<string> = new Set([
  "/app.js",
  "/engine.js",
  "/sheet-presentation.js",
]);
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "localhost",
  "127.0.0.1",
  "[::1]",
  "::1",
]);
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

function combineTimeoutSignal(
  requestSignal: AbortSignal | undefined,
  timeoutMs: number = OUTBOUND_TIMEOUT_MS,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!requestSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([requestSignal, timeoutSignal]);
  }
  return requestSignal;
}

/**
 * How long an upstream request may go unanswered. A long poll (`GET` with
 * `wait` seconds) is held open by the board on purpose, so its hold is added
 * to the deadline rather than cut short by it.
 */
function outboundDeadlineMs(request: Request, baseMs: number): number {
  if (request.method !== "GET") return baseMs;
  const rawWait = new URL(request.url).searchParams.get("wait");
  if (rawWait === null || !/^\d+(?:\.\d+)?$/.test(rawWait)) return baseMs;
  const waitSeconds = Math.min(Number(rawWait), LONG_POLL_WAIT_MAX_SECONDS);
  return baseMs + Math.ceil(waitSeconds * 1000);
}

/** Whether a proxied path names one of the upstream Worker's own namespaces. */
function isUpstreamWorkerNamespace(pathname: string): boolean {
  const firstSegment = pathname.split("/")[1] ?? "";
  let decoded: string;
  try {
    decoded = decodeURIComponent(firstSegment);
  } catch {
    return true;
  }
  return UPSTREAM_WORKER_NAMESPACES.has(decoded.toLowerCase());
}

function resolveDefaultBoardName(raw: string | undefined): string {
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_BOARD_NAME;
}

/**
 * Validates an upstream base URL:
 * - Allows `https:` or `http:` strictly on explicit loopback (`localhost`, `127.0.0.1`, `[::1]`).
 * - Rejects embedded credentials, query strings (`?search`), and fragments (`#hash`).
 */
function parseValidatedUpstreamUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol === "http:") {
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      return null;
    }
  } else if (parsed.protocol !== "https:") {
    return null;
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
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

function isInspectHtmlShellSubpath(subpath: string, method: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  if (subpath === "/board" || subpath.startsWith("/board/")) return false;
  return !INSPECT_STATIC_SUBPATHS.has(subpath);
}

async function resolveBoardEntryBySlug(
  env: InspectorEnv,
  slug: string,
): Promise<{ id: string; slug: string; title?: string } | null> {
  if (env.BOARDS_DB) {
    const directory = createBoardDirectory(env.BOARDS_DB);
    const entry = await directory.getBySlug(slug);
    if (!entry) return null;
    return { id: entry.id, slug: entry.slug, title: entry.title };
  }
  const slugs = parseBoardSlugs(env.BOARD_SLUGS);
  if (!slugs.includes(slug)) return null;
  return { id: slug, slug };
}

async function listSwitcherLinks(
  env: InspectorEnv,
): Promise<InspectBoardLink[]> {
  if (env.BOARDS_DB) {
    const directory = createBoardDirectory(env.BOARDS_DB);
    const page = await directory.list({ limit: 100 });
    return page.boards.map((entry) => ({
      slug: entry.slug,
      title: entry.title,
      inspectPath: `/boards/${encodeURIComponent(entry.slug)}/inspect`,
    }));
  }
  return parseBoardSlugs(env.BOARD_SLUGS).map((slug) => ({
    slug,
    inspectPath: `/boards/${encodeURIComponent(slug)}/inspect`,
  }));
}

function createRemoteTeamFetch(options: {
  upstreamBaseUrl: string;
  upstreamToken: string;
  fetchFn: (request: Request) => Promise<Response>;
  timeoutMs: number;
}): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const incomingUrl = new URL(request.url);
    if (isUpstreamWorkerNamespace(incomingUrl.pathname)) {
      return jsonError(
        404,
        "not_found",
        "the inspector proxy reaches only the board's own protocol routes",
      );
    }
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

    // The deadline is for the answer to begin. Its body may be a live event feed
    // or a large file, which last as long as the page keeps reading them.
    const deadline = new AbortController();
    const timer = setTimeout(
      () =>
        deadline.abort(
          new DOMException("the board did not answer in time", "TimeoutError"),
        ),
      outboundDeadlineMs(request, options.timeoutMs),
    );
    try {
      const upstream = await options.fetchFn(
        new Request(target, {
          method: request.method,
          headers,
          redirect: "manual",
          signal: AbortSignal.any([request.signal, deadline.signal]),
          ...(body !== undefined ? { body } : {}),
        }),
      );
      // workerd cannot refuse redirects for us, so refuse one here.
      if (upstream.status >= 300 && upstream.status < 400) {
        await upstream.body?.cancel().catch(() => {});
        return jsonError(502, "unreachable", "upstream board redirected");
      }
      return upstream;
    } finally {
      clearTimeout(timer);
    }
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
  const outboundTimeoutMs = options.outboundTimeoutMs ?? OUTBOUND_TIMEOUT_MS;

  return {
    async fetch(request: Request, env: InspectorEnv): Promise<Response> {
      const refused = boardUrlRequired(env.BOARD_URL);
      if (refused) return refused;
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
      const explicitUpstreamRaw = env.UPSTREAM_BOARD_URL?.trim();
      if (
        explicitUpstreamRaw &&
        parseValidatedUpstreamUrl(explicitUpstreamRaw) === null
      ) {
        return jsonError(
          503,
          "invalid_configuration",
          "UPSTREAM_BOARD_URL must be an HTTPS URL (or loopback HTTP) with no query string, fragment, or credentials.",
        );
      }
      const explicitUpstream = parseValidatedUpstreamUrl(explicitUpstreamRaw);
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
          "Inspector requires either a valid HTTPS BOARD_URL (or loopback HTTP) or a BOARD Durable Object binding.",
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
            timeoutMs: outboundTimeoutMs,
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

      const proxyRemoteHealth = async (
        targetUrl: string,
      ): Promise<Response> => {
        let upstream: Response;
        try {
          upstream = await fetchFn(
            new Request(targetUrl, {
              method: request.method,
              headers: {
                authorization: `Bearer ${upstreamToken}`,
                accept: "application/json",
              },
              redirect: "manual",
              signal: combineTimeoutSignal(request.signal, outboundTimeoutMs),
            }),
          );
        } catch {
          return jsonError(
            502,
            "unreachable",
            "upstream board health endpoint did not respond",
          );
        }
        if (request.method === "HEAD") {
          await upstream.body?.cancel().catch(() => {});
          return new Response(null, {
            status: upstream.status,
            headers: {
              "content-type":
                upstream.headers.get("content-type") ?? "application/json",
              ...SECURITY_HEADERS,
            },
          });
        }
        return new Response(upstream.body, {
          status: upstream.status,
          headers: {
            "content-type":
              upstream.headers.get("content-type") ?? "application/json",
            ...SECURITY_HEADERS,
          },
        });
      };

      /**
       * Whether the caller may be shown every board's name, by the rule a
       * Boardwalk Worker applies to its directory: `manage` on the default
       * board, and never through a narrowed token. In remote mode every caller
       * already acts as the one server-side token.
       */
      const mayListBoards = async (): Promise<boolean> => {
        if (
          request.headers.get("x-board-can") !== null ||
          request.headers.get("x-board-scope") !== null
        ) {
          return false;
        }
        if (useRemote || principal.id === OPERATOR_PRINCIPAL_ID) return true;
        const meHeaders = new Headers();
        for (const name of [
          "authorization",
          "cf-access-jwt-assertion",
          "cookie",
        ]) {
          const value = request.headers.get(name);
          if (value !== null) meHeaders.set(name, value);
        }
        try {
          const meResponse = await buildTeamFetch(
            defaultBoard,
            null,
          )(
            new Request(new URL("/me", request.url), {
              method: "GET",
              headers: meHeaders,
            }),
          );
          if (!meResponse.ok) {
            await meResponse.body?.cancel().catch(() => {});
            return false;
          }
          const me = (await meResponse.json()) as { can?: unknown };
          if (
            typeof me.can !== "object" ||
            me.can === null ||
            Array.isArray(me.can)
          ) {
            return false;
          }
          return compileAccess(me.can as AccessSummary).everywhere("manage");
        } catch {
          return false;
        }
      };

      /**
       * Switcher links for an HTML shell request. The page works without the
       * switcher, so a caller who may not list boards, or a directory that
       * cannot be read, leaves it out instead of failing the page.
       */
      const switcherLinksFor = async (
        subpath: string,
      ): Promise<InspectBoardLink[] | undefined> => {
        if (!isInspectHtmlShellSubpath(subpath, request.method)) {
          return undefined;
        }
        if (!(await mayListBoards())) return undefined;
        try {
          const links = await listSwitcherLinks(env);
          return links.length > 0 ? links : undefined;
        } catch {
          return undefined;
        }
      };

      /** The directory entry for a slug, or a 404/503 answer when there is none to serve. */
      const resolveEntry = async (
        rawSegment: string,
      ): Promise<{ id: string; slug: string; title?: string } | Response> => {
        const slug = decodeSlugSegment(rawSegment);
        let entry: { id: string; slug: string; title?: string } | null;
        try {
          entry = slug ? await resolveBoardEntryBySlug(env, slug) : null;
        } catch {
          return jsonError(
            503,
            "directory_unavailable",
            "the board directory could not be read",
          );
        }
        return entry ?? jsonError(404, "board_not_found", "unknown board slug");
      };

      // 3. Authenticated health endpoint for the header's Health link (no BOARDS_DB query).
      if (url.pathname === "/admin/health") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return jsonError(405, "method_not_allowed", "method not allowed");
        }
        if (useRemote) {
          return proxyRemoteHealth(`${remoteUrl}/admin/health`);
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
        const entry = await resolveEntry(multiHealthMatch[1]!);
        if (entry instanceof Response) return entry;
        if (useRemote) {
          return proxyRemoteHealth(
            `${remoteUrl}/boards/${encodeURIComponent(entry.slug)}/admin/health`,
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
        const entry = await resolveEntry(multiMatch[1]!);
        if (entry instanceof Response) return entry;
        const encodedSlug = encodeURIComponent(entry.slug);
        const subpath = multiMatch[2]!.slice("/inspect".length) || "/";
        const boards = await switcherLinksFor(subpath);
        const inspectHandler = createInspectHandler({
          basePath: `/boards/${encodedSlug}/inspect`,
          board: entry.slug,
          adminHealthPath: `/boards/${encodedSlug}/admin/health`,
          boards,
          teamFetch: buildTeamFetch(entry.id, entry.slug),
          boardUrl: `${publicOrigin}/boards/${encodedSlug}`,
          assets: env.ASSETS,
          principal,
        });
        return inspectHandler(request);
      }

      // 5. Default Inspector routes: `/inspect*` (skip D1 list on static JS & `/board/*` polls).
      if (url.pathname === "/inspect" || url.pathname.startsWith("/inspect/")) {
        const subpath = url.pathname.slice("/inspect".length) || "/";
        const boards = await switcherLinksFor(subpath);
        const inspectHandler = createInspectHandler({
          basePath: "/inspect",
          board: defaultBoard,
          adminHealthPath: "/admin/health",
          boards,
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
