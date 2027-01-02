import { board, HttpError } from "@vercel/board";
import { compileAccess, type AccessSummary } from "@vercel/board/access";
import {
  ADMIN_CONTROL_BYTES_MAX,
  ADMIN_IMPORT_BYTES_MAX,
} from "./admin/admin.ts";
import {
  createLayeredAuthenticator,
  type AuthenticatedPrincipal,
  type LayeredAuthenticator,
} from "./auth/layered.ts";
import { cf, type CfBinding, type CfTransport } from "./cf.ts";
import type { UploadTicketAnswer } from "./do/core.ts";
import {
  createBoardDirectory,
  type BoardDirectoryEntry,
  type CreateBoardInput,
  type D1DatabaseLike,
  type ListBoardsOptions,
  type UpdateBoardInput,
} from "./directory/directory.ts";
import {
  createInspectHandler,
  type InspectBoardLink,
} from "./inspect/inspect.ts";
import { DIRECT_UPLOAD_BYTES_MAX } from "./routes/attachments.ts";
import {
  BlobChecksumError,
  BlobExistsError,
  blobPrefixForId,
  BlobSizeError,
  dataKey,
  R2BlobStore,
  readAllBytes,
  type BlobStore,
  type R2BucketLike,
} from "./storage/blob.ts";

/** Minimal structural slice of Cloudflare's `Fetcher` for Workers Static Assets. */
export interface AssetsFetcherLike {
  fetch(request: Request | string): Promise<Response>;
}

/** Minimal structural slice of Cloudflare's `ScheduledController`. */
export interface ScheduledControllerLike {
  readonly cron?: string;
  readonly scheduledTime?: number;
  noRetry?(): void;
}

/** Minimal structural slice of Cloudflare's `ExecutionContext`. */
export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

/** Environment bindings consumed by the Cloudflare multi-board Worker handler. */
export interface BoardWorkerEnv {
  BOARD: CfBinding;
  /** Optional thin D1 directory binding enabling `/boards` and `/boards/:slug/*`. */
  BOARDS_DB?: D1DatabaseLike;
  /** Optional R2 bucket binding for durable attachment storage and direct uploads. */
  BOARD_BLOBS?: R2BucketLike;
  /** Optional Workers Static Assets binding serving `/inspect/*` UI assets. */
  ASSETS?: AssetsFetcherLike;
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
  /** Override per-board BlobStore (used by in-process tests; omitted wraps `env.BOARD_BLOBS`). */
  blobsFor?: (name: string) => BlobStore;
  /** Override the DO storage purge a board delete runs (used by in-process tests; omitted uses real DO stub fetch). */
  purgeFor?: (name: string) => () => Promise<Response>;
  /** Override DO admin endpoint handler (used by in-process tests; omitted uses real DO stub fetch). */
  adminFor?: (name: string) => (request: Request) => Promise<Response>;
  /** Override upload ticket verification against the board DO (used by in-process tests). */
  verifyUploadTicket?: (
    name: string,
    id: string,
    token: string,
  ) => Promise<UploadTicketAnswer>;
  /** Override JWKS fetch for deterministic Cloudflare Access JWT tests. */
  jwksFetch?: typeof globalThis.fetch;
  /** Override clock in ms. */
  now?: () => number;
}

const DEFAULT_BOARD_NAME = "general";
const BOARDS_ITEM_ROUTE = /^\/boards\/([^/]+)(\/.*)?$/;
/** Under `/admin`, which is already the Worker's: `GET /boards/:slug` is Board's own discovery. */
const DIRECTORY_ENTRY_ROUTE = /^\/admin\/entry\/?$/;
const DIRECT_UPLOAD_ROUTE = /^\/uploads\/([A-Za-z0-9_][A-Za-z0-9_-]{0,127})$/;
/** The principal the layered authenticator returns for a verified `BOARD_TOKEN` bearer. */
const OPERATOR_PRINCIPAL_ID = "vercel:user:operator";
/** Principal id prefix of a Cloudflare Access service token, which no browser session carries. */
const ACCESS_SERVICE_PRINCIPAL_PREFIX = "cf-access:service:";
const ADMIN_SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;
const INSPECT_STATIC_SUBPATHS: ReadonlySet<string> = new Set([
  "/app.js",
  "/engine.js",
  "/sheet-presentation.js",
]);

function adminErrorResponse(
  status: number,
  code: string,
  message: string,
): Response {
  return Response.json(
    { error: { code, message } },
    { status, headers: ADMIN_SECURITY_HEADERS },
  );
}

function isSameOriginAdminRequest(request: Request): boolean {
  const originHeader = request.headers.get("origin");
  if (originHeader === null) return false;
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }
  return parsedOrigin.origin === new URL(request.url).origin;
}

function isNarrowedRequest(request: Request): boolean {
  return (
    request.headers.get("x-board-can") !== null ||
    request.headers.get("x-board-scope") !== null
  );
}

/**
 * Whether the request was authenticated by something a browser attaches on its own.
 * The operator bearer and Access service tokens are credentials a client has to add
 * to the request itself, so a cross-site page cannot ride on them. Every other Access
 * principal is a person's session, which reaches the Worker as a cookie (the Access
 * edge also copies it into `cf-access-jwt-assertion`, so that header proves nothing
 * about how the browser was asked to send the request).
 */
function isBrowserSessionPrincipal(principal: AuthenticatedPrincipal): boolean {
  return (
    principal.id !== OPERATOR_PRINCIPAL_ID &&
    !principal.id.startsWith(ACCESS_SERVICE_PRINCIPAL_PREFIX)
  );
}

/**
 * Whether another site's page made this write on a person's session. Board leaves this
 * check to whoever mounts it behind a cookie. Browsers mark every cross-site write with
 * `Origin`, `Sec-Fetch-Site`, or both, so a write with neither comes from a client that
 * is no browser and set the session itself.
 */
function isCrossSiteSessionWrite(
  request: Request,
  principal: AuthenticatedPrincipal,
): boolean {
  if (request.method === "GET" || request.method === "HEAD") return false;
  if (!isBrowserSessionPrincipal(principal)) return false;
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin") return true;
  return (
    request.headers.get("origin") !== null && !isSameOriginAdminRequest(request)
  );
}

/**
 * Enforces admin-only pre-flight protections before touching D1 or DO storage:
 * - Refuses narrowed `x-board-can` and legacy `x-board-scope` headers (`403`).
 * - Refuses non-GET/HEAD mutations from a browser-session principal unless
 *   `sec-fetch-site` (when present) is `same-origin` AND `origin` matches the
 *   request origin (`403`). The decision follows the principal that actually
 *   authenticated, never the mere presence of an `Authorization` header.
 */
function checkAdminRequestGuards(
  request: Request,
  principal: AuthenticatedPrincipal,
): Response | null {
  if (isNarrowedRequest(request)) {
    return adminErrorResponse(
      403,
      "forbidden",
      "narrowed x-board-can/x-board-scope tokens cannot access admin endpoints",
    );
  }
  const reading = request.method === "GET" || request.method === "HEAD";
  if (!reading && isBrowserSessionPrincipal(principal)) {
    const fetchSite = request.headers.get("sec-fetch-site");
    if (
      (fetchSite !== null && fetchSite !== "same-origin") ||
      !isSameOriginAdminRequest(request)
    ) {
      return adminErrorResponse(
        403,
        "forbidden",
        "cookie-authenticated admin mutations require same-origin",
      );
    }
  }
  return null;
}

function isInspectShellRequest(subpath: string, method: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  if (subpath === "/board" || subpath.startsWith("/board/")) return false;
  return !INSPECT_STATIC_SUBPATHS.has(subpath);
}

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
      {
        status: error.status,
        headers: {
          ...ADMIN_SECURITY_HEADERS,
          ...(error.retryAfter !== undefined
            ? { "retry-after": String(error.retryAfter) }
            : {}),
        },
      },
    );
  }
  return Response.json(
    { error: { code: "internal", message: "internal error" } },
    { status: 500, headers: ADMIN_SECURITY_HEADERS },
  );
}

/**
 * A production Worker must know the URL people reach it at: Board checks token audiences against it,
 * and a request's Host is its sender's to choose. Without `BOARD_URL` every request fails closed
 * here, naming the var, rather than inside Board with advice that fits `board()` callers. Only a
 * build whose `NODE_ENV` is `development` or `test` (`wrangler dev`, `bun test`) may go without it.
 * Wrangler inlines `NODE_ENV` at bundle time, so deploying from a shell that exports
 * `NODE_ENV=development` or `test` ships a Worker without this guard.
 */
export function boardUrlRequired(
  boardUrl: string | undefined,
): Response | null {
  if (boardUrl?.trim()) return null;
  const mode =
    typeof process === "undefined" ? undefined : process.env.NODE_ENV;
  if (mode === "development" || mode === "test") return null;
  return Response.json(
    {
      error: {
        code: "board_url_required",
        message: "set the BOARD_URL var to the URL people reach this Worker at",
        hint: 'wrangler.jsonc: "vars": { "BOARD_URL": "https://<your-worker>.workers.dev" }',
      },
    },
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

function isMergePatch(request: Request): boolean {
  const type = request.headers.get("content-type")?.split(";")[0];
  return type?.trim().toLowerCase() === "application/merge-patch+json";
}

/** What a PATCH body asks for. A merge patch merges the metadata; any other body replaces it. */
function boardUpdateFrom(
  body: Record<string, unknown>,
  merge: boolean,
): UpdateBoardInput {
  const metadata = body.metadata as UpdateBoardInput["metadata"] | null;
  return {
    slug: body.slug as UpdateBoardInput["slug"],
    title: body.title as UpdateBoardInput["title"],
    // A merge patch's null removes the metadata, and a board without any has {}.
    ...(!merge
      ? { metadata: metadata as UpdateBoardInput["metadata"] }
      : metadata === null
        ? { metadata: {} }
        : { metadataPatch: metadata }),
  };
}

async function readJsonBody(
  request: Request,
): Promise<Record<string, unknown>> {
  const tooLarge = (): HttpError =>
    new HttpError(
      413,
      "too_large",
      `request body exceeds ${ADMIN_CONTROL_BYTES_MAX} byte limit`,
    );
  const rawLength = request.headers.get("content-length");
  if (
    rawLength !== null &&
    /^\d+$/.test(rawLength) &&
    Number(rawLength) > ADMIN_CONTROL_BYTES_MAX
  ) {
    throw tooLarge();
  }
  let body: unknown;
  let bytes: Uint8Array;
  try {
    bytes =
      request.body === null
        ? new Uint8Array(0)
        : await readAllBytes(request.body, ADMIN_CONTROL_BYTES_MAX);
  } catch (error) {
    if (error instanceof BlobSizeError) throw tooLarge();
    throw new HttpError(400, "invalid_request", "failed to read request body");
  }
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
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
 *   `/boards/:slug` (`PATCH`, `DELETE`), with single entries read at
 *   `/boards/:slug/admin/entry` (`GET`), backed by `drizzle-orm/d1`.
 * - Isolated per-board Durable Object routing at `/boards/:slug` and
 *   `/boards/:slug/*` backed by `cf(env.BOARD, { name: entry.id })`.
 * - Fail-closed layered authentication (`BOARD_TOKEN` bearer + optional
 *   Cloudflare Access JWT verification).
 */
function isUploadTicketAnswer(value: unknown): value is UploadTicketAnswer {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.ok === true) {
    return (
      typeof record.id === "string" &&
      typeof record.name === "string" &&
      typeof record.type === "string" &&
      typeof record.size === "number" &&
      (record.sha256 === null || typeof record.sha256 === "string") &&
      typeof record.expiresAt === "string"
    );
  }
  return (
    record.ok === false &&
    typeof record.status === "number" &&
    typeof record.code === "string" &&
    typeof record.message === "string"
  );
}

export function createBoardWorker(options: MultiBoardHandlerOptions = {}): {
  fetch: (request: Request, env: BoardWorkerEnv) => Promise<Response>;
  scheduled: (
    controller: ScheduledControllerLike,
    env: BoardWorkerEnv,
    ctx?: ExecutionContextLike,
  ) => Promise<void>;
} {
  const resolveBlobs = (
    env: BoardWorkerEnv,
    name: string,
  ): BlobStore | undefined => {
    if (options.blobsFor) return options.blobsFor(name);
    if (env.BOARD_BLOBS) {
      const prefix = blobPrefixForId(env.BOARD.idFromName(name), name);
      return new R2BlobStore(env.BOARD_BLOBS, prefix);
    }
    return undefined;
  };

  const makeBackend = (
    env: BoardWorkerEnv,
    name: string,
    uploadBaseUrl: string,
  ) => {
    const blobs = resolveBlobs(env, name);
    return cf(env.BOARD, {
      name,
      uploadBaseUrl,
      ...(blobs !== undefined ? { blobs } : {}),
      ...(options.transportFor
        ? { transport: options.transportFor(name) }
        : {}),
    });
  };

  const verifyTicket = async (
    env: BoardWorkerEnv,
    boardName: string,
    id: string,
    token: string,
  ): Promise<UploadTicketAnswer> => {
    if (options.verifyUploadTicket) {
      return options.verifyUploadTicket(boardName, id, token);
    }
    let decoded: unknown;
    try {
      const stub = env.BOARD.get(env.BOARD.idFromName(boardName));
      const response = await stub.fetch(
        "https://boardwalk-cf.do/__upload-ticket",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id, token }),
        },
      );
      decoded = await response.json();
    } catch {
      return {
        ok: false,
        status: 502,
        code: "do_transport_error",
        message: "Durable Object upload ticket verification failed",
      };
    }
    if (!isUploadTicketAnswer(decoded)) {
      return {
        ok: false,
        status: 502,
        code: "do_transport_error",
        message: "Durable Object returned malformed upload ticket response",
      };
    }
    return decoded;
  };

  const handleDirectUpload = async (
    request: Request,
    env: BoardWorkerEnv,
    boardName: string,
    ticketId: string,
  ): Promise<Response> => {
    if (request.method !== "PUT") {
      return Response.json(
        {
          error: {
            code: "method_not_allowed",
            message: `method ${request.method} not allowed on /uploads/${ticketId}`,
          },
        },
        { status: 405, headers: { allow: "PUT" } },
      );
    }
    const token = request.headers.get("x-upload-token");
    if (!token) {
      return Response.json(
        {
          error: {
            code: "unauthorized",
            message: "missing x-upload-token header",
          },
        },
        { status: 401 },
      );
    }
    const blobStore = resolveBlobs(env, boardName);
    if (blobStore === undefined) {
      return Response.json(
        {
          error: {
            code: "no_direct_uploads",
            message:
              "direct uploads require a BOARD_BLOBS R2 bucket binding on this Worker",
          },
        },
        { status: 501 },
      );
    }
    const verified = await verifyTicket(env, boardName, ticketId, token);
    if (!verified.ok) {
      return Response.json(
        { error: { code: verified.code, message: verified.message } },
        { status: verified.status },
      );
    }
    // A body of unknown length would have to be buffered whole to be checked against
    // the ticket, so the declared length is required and the body is only ever streamed.
    const contentLengthHeader = request.headers.get("content-length");
    if (contentLengthHeader === null || !/^\d+$/.test(contentLengthHeader)) {
      return Response.json(
        {
          error: {
            code: "length_required",
            message:
              "direct uploads require a content-length header matching the ticket size",
          },
        },
        { status: 411 },
      );
    }
    const declared = Number(contentLengthHeader);
    if (declared > DIRECT_UPLOAD_BYTES_MAX) {
      return Response.json(
        {
          error: {
            code: "too_large",
            message: `direct uploads are at most ${DIRECT_UPLOAD_BYTES_MAX / 1024 / 1024} MB`,
          },
        },
        { status: 413 },
      );
    }
    if (declared !== verified.size) {
      return Response.json(
        {
          error: {
            code: "size_mismatch",
            message: `expected ${verified.size} bytes for ${verified.id}, got content-length ${declared}`,
          },
        },
        { status: 400 },
      );
    }
    if (request.body === null) {
      return Response.json(
        { error: { code: "invalid_request", message: "the file is empty" } },
        { status: 400 },
      );
    }
    const key = dataKey(verified.id);
    const putOpts = {
      maxBytes: verified.size,
      exactBytes: verified.size,
      ifAbsent: true,
      ...(verified.sha256 !== null ? { sha256: verified.sha256 } : {}),
    };
    // Stream directly to R2 / BlobStore when Content-Length matches the ticket,
    // and verify the actual stored size + sha256. The ticket was checked before the body
    // streamed in, so another PUT may have stored its bytes since, and the upload may be
    // finished: this one stores only if the key is still empty, and deletes only its own.
    let written: { size: number };
    try {
      written = await blobStore.put(key, request.body, verified.type, putOpts);
    } catch (error) {
      if (error instanceof BlobExistsError) {
        return Response.json(
          {
            error: {
              code: "already_uploaded",
              message: `the file for ${verified.id} is already uploaded: finish the upload`,
            },
          },
          { status: 409 },
        );
      }
      if (error instanceof BlobSizeError) {
        return Response.json(
          {
            error: {
              code: "size_mismatch",
              message: `upload exceeded declared size ${verified.size} bytes`,
            },
          },
          { status: 400 },
        );
      }
      if (error instanceof BlobChecksumError) {
        return Response.json(
          {
            error: {
              code: "sha256_mismatch",
              message: `uploaded bytes do not match declared sha256 for ${verified.id}`,
            },
          },
          { status: 400 },
        );
      }
      throw error;
    }
    if (written.size !== verified.size) {
      await blobStore.delete(key).catch(() => {});
      return Response.json(
        {
          error: {
            code: "size_mismatch",
            message: `expected ${verified.size} bytes for ${verified.id}, got ${written.size}`,
          },
        },
        { status: 400 },
      );
    }
    return Response.json({ ok: true, id: verified.id, size: verified.size });
  };

  const dispatchAdmin = async (
    request: Request,
    env: BoardWorkerEnv,
    doName: string,
    displayBoard: string,
    adminSubpath: string,
    search: string,
    actor: string,
  ): Promise<Response> => {
    const internalUrl = `https://boardwalk-cf.do/__admin${adminSubpath}${search}`;
    const headers: Record<string, string> = {
      "x-boardwalk-board": displayBoard,
      "x-boardwalk-actor": actor,
      "x-boardwalk-bindings": JSON.stringify({
        d1: Boolean(env.BOARDS_DB),
        r2: Boolean(env.BOARD_BLOBS ?? options.blobsFor),
        assets: Boolean(env.ASSETS),
      }),
    };
    const contentType = request.headers.get("content-type");
    if (contentType !== null) headers["content-type"] = contentType;

    let bodyText: string | undefined;
    if (request.method !== "GET" && request.method !== "HEAD") {
      const maxBodyBytes =
        adminSubpath === "/import"
          ? ADMIN_IMPORT_BYTES_MAX
          : ADMIN_CONTROL_BYTES_MAX;
      const rawLength = request.headers.get("content-length");
      if (rawLength !== null) {
        if (!/^\d+$/.test(rawLength)) {
          return adminErrorResponse(
            400,
            "invalid_request",
            "invalid content-length header",
          );
        }
        if (Number(rawLength) > maxBodyBytes) {
          return adminErrorResponse(
            413,
            "too_large",
            `request body exceeds ${maxBodyBytes} byte limit`,
          );
        }
      }
      if (request.body !== null) {
        let bytes: Uint8Array;
        try {
          bytes = await readAllBytes(request.body, maxBodyBytes);
        } catch (error) {
          if (error instanceof BlobSizeError) {
            return adminErrorResponse(
              413,
              "too_large",
              `request body exceeds ${maxBodyBytes} byte limit`,
            );
          }
          return adminErrorResponse(
            400,
            "invalid_request",
            "failed to read request body",
          );
        }
        bodyText = new TextDecoder().decode(bytes);
      }
    }

    if (options.adminFor) {
      return options.adminFor(doName)(
        new Request(internalUrl, {
          method: request.method,
          headers,
          ...(bodyText !== undefined ? { body: bodyText } : {}),
        }),
      );
    }
    try {
      const stub = env.BOARD.get(env.BOARD.idFromName(doName));
      return await stub.fetch(internalUrl, {
        method: request.method,
        headers,
        ...(bodyText !== undefined ? { body: bodyText } : {}),
      });
    } catch {
      return Response.json(
        { error: { code: "internal", message: "internal admin error" } },
        {
          status: 500,
          headers: {
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
        },
      );
    }
  };

  return {
    async fetch(request: Request, env: BoardWorkerEnv): Promise<Response> {
      const refused = boardUrlRequired(env.BOARD_URL);
      if (refused) return refused;
      const parsed = new URL(request.url);
      const baseUrl = resolveBaseUrl(env.BOARD_URL, parsed);
      const authenticate = createLayeredAuthenticator({
        boardToken: env.BOARD_TOKEN,
        cfAccessTeamDomain: env.CF_ACCESS_TEAM_DOMAIN,
        cfAccessAud: env.CF_ACCESS_AUD,
        fetch: options.jwksFetch,
        now: options.now,
      });

      /** `authenticate` for the board's own routes, which take writes straight from the request. */
      const authenticateDirect: LayeredAuthenticator = async (caller) => {
        const result = await authenticate(caller);
        return !(result instanceof Response) &&
          isCrossSiteSessionWrite(request, result)
          ? adminErrorResponse(
              403,
              "forbidden",
              "a page on another site can't write with your session",
            )
          : result;
      };

      const requireAuth = async (): Promise<Response | null> => {
        const result = await authenticate({
          audience: baseUrl,
          headers: request.headers,
        });
        return result instanceof Response ? result : null;
      };

      /** Authenticates, then applies the admin request guards to the verified principal. */
      const requireGuardedAuth = async (): Promise<
        | { ok: true; principal: AuthenticatedPrincipal }
        | { ok: false; response: Response }
      > => {
        const result = await authenticate({
          audience: baseUrl,
          headers: request.headers,
        });
        if (result instanceof Response) return { ok: false, response: result };
        const guardDenied = checkAdminRequestGuards(request, result);
        if (guardDenied !== null) return { ok: false, response: guardDenied };
        return { ok: true, principal: result };
      };

      const authorizeAdmin = async (
        doName: string,
        boardUrl: string,
      ): Promise<
        { ok: true; actor: string } | { ok: false; response: Response }
      > => {
        const authResult = await authenticate({
          audience: baseUrl,
          headers: request.headers,
        });
        if (authResult instanceof Response) {
          return { ok: false, response: authResult };
        }
        const guardDenied = checkAdminRequestGuards(request, authResult);
        if (guardDenied !== null) {
          return { ok: false, response: guardDenied };
        }
        const meHeaders = new Headers();
        for (const name of [
          "authorization",
          "cf-access-jwt-assertion",
          "cookie",
        ]) {
          const val = request.headers.get(name);
          if (val !== null) meHeaders.set(name, val);
        }
        const team = board({
          backend: makeBackend(env, doName, boardUrl),
          authenticate,
          url: boardUrl,
        });
        let meResponse: Response;
        try {
          meResponse = await team.fetch(
            new Request(new URL("/me", request.url), {
              method: "GET",
              headers: meHeaders,
            }),
          );
        } catch {
          return {
            ok: false,
            response: adminErrorResponse(
              502,
              "upstream_error",
              "unable to verify admin permissions",
            ),
          };
        }
        if (meResponse.status === 401) {
          return { ok: false, response: meResponse };
        }
        if (meResponse.status >= 500) {
          await meResponse.body?.cancel().catch(() => {});
          return {
            ok: false,
            response: adminErrorResponse(
              meResponse.status === 503 ? 503 : 502,
              "upstream_error",
              "unable to verify admin permissions",
            ),
          };
        }
        if (!meResponse.ok) {
          await meResponse.body?.cancel().catch(() => {});
          return {
            ok: false,
            response: adminErrorResponse(
              403,
              "forbidden",
              "admin endpoints require manage permission on *",
            ),
          };
        }
        let meBody: { actor?: unknown; can?: unknown };
        try {
          meBody = (await meResponse.json()) as {
            actor?: unknown;
            can?: unknown;
          };
        } catch {
          return {
            ok: false,
            response: Response.json(
              {
                error: {
                  code: "forbidden",
                  message: "admin endpoints require manage permission on *",
                },
              },
              {
                status: 403,
                headers: {
                  "cache-control": "no-store",
                  "x-content-type-options": "nosniff",
                },
              },
            ),
          };
        }
        let allowed = false;
        try {
          if (
            typeof meBody.can === "object" &&
            meBody.can !== null &&
            !Array.isArray(meBody.can)
          ) {
            const compiled = compileAccess(meBody.can as AccessSummary);
            allowed = compiled.everywhere("manage");
          }
        } catch {
          allowed = false;
        }
        if (!allowed) {
          return {
            ok: false,
            response: Response.json(
              {
                error: {
                  code: "forbidden",
                  message: "admin endpoints require manage permission on *",
                },
              },
              {
                status: 403,
                headers: {
                  "cache-control": "no-store",
                  "x-content-type-options": "nosniff",
                },
              },
            ),
          };
        }
        const actor =
          typeof meBody.actor === "string" && meBody.actor.length > 0
            ? meBody.actor
            : authResult.id;
        return { ok: true, actor };
      };

      /**
       * Authorizes a directory route for a principal that already passed the admin
       * request guards. The un-narrowed operator bearer is the deployment owner's
       * credential and is admitted without consulting grants, so no board's grant set
       * can lock the owner out of listing, creating, retitling, or deleting boards.
       * Everyone else needs `manage` on the named board.
       */
      const authorizeDirectory = async (
        principal: AuthenticatedPrincipal,
        doName: string,
        boardUrl: string,
      ): Promise<Response | null> => {
        if (principal.id === OPERATOR_PRINCIPAL_ID) return null;
        const authz = await authorizeAdmin(doName, boardUrl);
        return authz.ok ? null : authz.response;
      };

      /** Whether the caller may see the directory, by the rule `GET /boards` applies. */
      const mayListDirectory = async (
        principal: AuthenticatedPrincipal,
      ): Promise<boolean> => {
        if (isNarrowedRequest(request)) return false;
        const denied = await authorizeDirectory(
          principal,
          resolveBoardName(env.BOARD_NAME),
          baseUrl,
        );
        if (denied === null) return true;
        await denied.body?.cancel().catch(() => {});
        return false;
      };

      const pathname = parsed.pathname;

      // 1. Directory collection endpoints: GET /boards, POST /boards
      // The directory spans every board, so listing and creating need `manage` on the root board.
      if (pathname === "/boards" || pathname === "/boards/") {
        const guarded = await requireGuardedAuth();
        if (!guarded.ok) return guarded.response;
        if (!env.BOARDS_DB) return directoryNotConfigured();
        const directoryDenied = await authorizeDirectory(
          guarded.principal,
          resolveBoardName(env.BOARD_NAME),
          baseUrl,
        );
        if (directoryDenied !== null) return directoryDenied;
        const directory = createBoardDirectory(env.BOARDS_DB, {
          now: options.now
            ? () => new Date(options.now!()).toISOString()
            : undefined,
        });
        try {
          if (request.method === "GET") {
            const param = (name: string): string | undefined =>
              parsed.searchParams.get(name) ?? undefined;
            const rawLimit = parsed.searchParams.get("limit");
            const limit =
              rawLimit === null
                ? undefined
                : /^\d+$/.test(rawLimit)
                  ? Number(rawLimit)
                  : Number.NaN;
            const page = await directory.list({
              prefix: param("prefix"),
              sort: param("sort") as ListBoardsOptions["sort"],
              order: param("order") as ListBoardsOptions["order"],
              status: param("status") as ListBoardsOptions["status"],
              after: param("after"),
              limit,
            });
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
              idempotencyKey:
                request.headers.get("idempotency-key") ?? undefined,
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

        // PATCH /boards/:slug, DELETE /boards/:slug, and GET /boards/:slug/admin/entry
        // manage the D1 directory entry, and need `manage` on the board it names.
        const isEntryRoute = DIRECTORY_ENTRY_ROUTE.test(rest);
        if (
          isEntryRoute ||
          (isRootOfBoard &&
            (request.method === "PATCH" || request.method === "DELETE"))
        ) {
          const guarded = await requireGuardedAuth();
          if (!guarded.ok) return guarded.response;
          if (!env.BOARDS_DB) return directoryNotConfigured();
          const directory = createBoardDirectory(env.BOARDS_DB, {
            now: options.now
              ? () => new Date(options.now!()).toISOString()
              : undefined,
          });
          try {
            const entry = await directory.getBySlug(slug);
            if (entry === null) {
              throw new HttpError(
                404,
                "board_not_found",
                `board not found: ${slug}`,
              );
            }
            const directoryDenied = await authorizeDirectory(
              guarded.principal,
              entry.id,
              `${baseUrl}/boards/${entry.slug}`,
            );
            if (directoryDenied !== null) return directoryDenied;
            if (isEntryRoute) {
              if (request.method !== "GET" && request.method !== "HEAD") {
                return Response.json(
                  {
                    error: {
                      code: "method_not_allowed",
                      message: `method ${request.method} not allowed on /admin/entry`,
                    },
                  },
                  { status: 405, headers: { allow: "GET, HEAD" } },
                );
              }
              return Response.json(
                { board: withBoardUrl(entry, baseUrl) },
                { headers: ADMIN_SECURITY_HEADERS },
              );
            }
            if (request.method === "PATCH") {
              const body = await readJsonBody(request);
              // By id: the slug may name another board since the check above.
              const updated = await directory.updateById(
                entry.id,
                boardUpdateFrom(body, isMergePatch(request)),
              );
              return Response.json({ board: withBoardUrl(updated, baseUrl) });
            }
            // Order matters. The stored files go first: sweeping them is idempotent
            // and leaves the board's rows and grants untouched if it fails. The
            // storage purge follows, and the directory row goes last, by id, so a
            // failure at either earlier step leaves a routable board whose delete
            // can simply be retried, and a board re-created under the same slug in
            // the meantime is never the row that gets removed.
            const purgeFailed = (message: string): Response =>
              Response.json(
                { error: { code: "board_purge_failed", message } },
                { status: 502, headers: ADMIN_SECURITY_HEADERS },
              );
            const entryBlobs = resolveBlobs(env, entry.id);
            const sweepBlobs = async (): Promise<void> => {
              if (entryBlobs?.deleteAll) await entryBlobs.deleteAll();
            };
            const purgesStorage =
              options.purgeFor !== undefined || !options.transportFor;
            const purgeStorage = async (): Promise<Response> =>
              options.purgeFor
                ? options.purgeFor(entry.id)()
                : env.BOARD.get(env.BOARD.idFromName(entry.id)).fetch(
                    "https://boardwalk-cf.do/__purge",
                    { method: "DELETE" },
                  );
            try {
              await sweepBlobs();
            } catch {
              return purgeFailed(
                `could not delete stored files for ${entry.slug}; the board was kept, retry the delete`,
              );
            }
            if (purgesStorage) {
              let purged: Response;
              try {
                purged = await purgeStorage();
              } catch {
                return purgeFailed(
                  `could not purge board storage for ${entry.slug}; the board was kept without its stored files, retry the delete`,
                );
              }
              await purged.body?.cancel().catch(() => {});
              if (!purged.ok) {
                return purgeFailed(
                  `board storage purge for ${entry.slug} answered ${purged.status}; the board was kept without its stored files, retry the delete`,
                );
              }
            }
            const deleted = await directory.deleteById(entry.id);
            // Until the row went the board was still routable, so a request racing
            // this delete may have rebuilt the schema, armed an alarm, or stored a
            // file. Nothing can reach the board now: wipe once more, best effort.
            if (purgesStorage) {
              try {
                const swept = await purgeStorage();
                await swept.body?.cancel().catch(() => {});
              } catch {
                // The board is already gone from the directory; the delete succeeded.
              }
            }
            await sweepBlobs().catch(() => {});
            return Response.json({ ok: deleted.ok, slug: deleted.slug });
          } catch (error) {
            return jsonError(error);
          }
        }

        // Direct upload endpoint for a multi-board tenant: PUT /boards/:slug/uploads/:ticket
        // Reject non-PUT and missing x-upload-token BEFORE touching D1, and return 404
        // `upload_not_found` for unknown slugs so unauthenticated callers cannot enumerate boards.
        const boardUploadMatch = DIRECT_UPLOAD_ROUTE.exec(rest);
        if (boardUploadMatch) {
          const ticketId = boardUploadMatch[1]!;
          if (request.method !== "PUT") {
            return Response.json(
              {
                error: {
                  code: "method_not_allowed",
                  message: `method ${request.method} not allowed on /uploads/${ticketId}`,
                },
              },
              { status: 405, headers: { allow: "PUT" } },
            );
          }
          if (!request.headers.get("x-upload-token")) {
            return Response.json(
              {
                error: {
                  code: "unauthorized",
                  message: "missing x-upload-token header",
                },
              },
              { status: 401 },
            );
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
                  code: "upload_not_found",
                  message: `no upload: ${ticketId}`,
                },
              },
              { status: 404 },
            );
          }
          return handleDirectUpload(request, env, entry.id, ticketId);
        }

        // Admin ops endpoints for a multi-board tenant: /boards/:slug/admin(/*)
        if (rest === "/admin" || rest.startsWith("/admin/")) {
          const guarded = await requireGuardedAuth();
          if (!guarded.ok) return guarded.response;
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
          const boardUrl = `${baseUrl}/boards/${entry.slug}`;
          const authz = await authorizeAdmin(entry.id, boardUrl);
          if (!authz.ok) return authz.response;
          const adminSubpath = rest.slice("/admin".length) || "/";
          return dispatchAdmin(
            request,
            env,
            entry.id,
            entry.slug,
            adminSubpath,
            parsed.search,
            authz.actor,
          );
        }

        // Built-in /boards/:slug/inspect(/*) UI + in-process proxy
        if (rest === "/inspect" || rest.startsWith("/inspect/")) {
          const authResult = await authenticate({
            audience: baseUrl,
            headers: request.headers,
          });
          if (authResult instanceof Response) return authResult;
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
          const encodedSlug = encodeURIComponent(entry.slug);
          const boardUrl = `${baseUrl}/boards/${entry.slug}`;
          const inspectSubpath = rest.slice("/inspect".length) || "/";
          let switcherBoards: InspectBoardLink[] | undefined;
          // The switcher names every board, so it is built only for a caller who
          // could list the directory; anyone else gets the page without it.
          if (
            isInspectShellRequest(inspectSubpath, request.method) &&
            (await mayListDirectory(authResult))
          ) {
            try {
              const page = await directory.list({ limit: 50 });
              switcherBoards = page.boards.map((b) => ({
                slug: b.slug,
                ...(b.title ? { title: b.title } : {}),
                inspectPath: `/boards/${encodeURIComponent(b.slug)}/inspect`,
              }));
            } catch {
              switcherBoards = undefined;
            }
          }
          const team = board({
            backend: makeBackend(env, entry.id, boardUrl),
            authenticate,
            url: boardUrl,
          });
          const inspectHandler = createInspectHandler({
            basePath: `/boards/${encodedSlug}/inspect`,
            board: entry.slug,
            adminHealthPath: `/boards/${encodedSlug}/admin/health`,
            boards: switcherBoards,
            teamFetch: (req) => team.fetch(req),
            boardUrl,
            assets: env.ASSETS,
            principal: authResult,
          });
          return inspectHandler(request);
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
          backend: makeBackend(env, entry.id, boardUrl),
          authenticate: authenticateDirect,
          url: boardUrl,
        });
        return team.fetch(forwarded);
      }

      // 3. Admin ops endpoints for single-board mode: /admin(/*)
      if (pathname === "/admin" || pathname.startsWith("/admin/")) {
        const boardName = resolveBoardName(env.BOARD_NAME);
        const authz = await authorizeAdmin(boardName, baseUrl);
        if (!authz.ok) return authz.response;
        const adminSubpath = pathname.slice("/admin".length) || "/";
        return dispatchAdmin(
          request,
          env,
          boardName,
          boardName,
          adminSubpath,
          parsed.search,
          authz.actor,
        );
      }

      // 4. Built-in /inspect(/*) UI + in-process proxy for single-board mode
      if (pathname === "/inspect" || pathname.startsWith("/inspect/")) {
        const authResult = await authenticate({
          audience: baseUrl,
          headers: request.headers,
        });
        if (authResult instanceof Response) return authResult;
        const boardName = resolveBoardName(env.BOARD_NAME);
        const inspectSubpath = pathname.slice("/inspect".length) || "/";
        let switcherBoards: InspectBoardLink[] | undefined;
        // The switcher names every board, so it is built only for a caller who
        // could list the directory; anyone else gets the page without it.
        if (
          env.BOARDS_DB &&
          isInspectShellRequest(inspectSubpath, request.method) &&
          (await mayListDirectory(authResult))
        ) {
          try {
            const directory = createBoardDirectory(env.BOARDS_DB);
            const page = await directory.list({ limit: 50 });
            if (page.boards.length > 0) {
              switcherBoards = [
                { slug: boardName, inspectPath: "/inspect" },
                ...page.boards.map((b) => ({
                  slug: b.slug,
                  ...(b.title ? { title: b.title } : {}),
                  inspectPath: `/boards/${encodeURIComponent(b.slug)}/inspect`,
                })),
              ];
            }
          } catch {
            switcherBoards = undefined;
          }
        }
        const boardUrl = env.BOARD_URL?.trim();
        const team = board({
          backend: makeBackend(env, boardName, baseUrl),
          authenticate,
          ...(boardUrl && boardUrl.length > 0 ? { url: boardUrl } : {}),
        });
        const inspectHandler = createInspectHandler({
          basePath: "/inspect",
          board: boardName,
          adminHealthPath: "/admin/health",
          boards: switcherBoards,
          teamFetch: (req) => team.fetch(req),
          boardUrl: baseUrl,
          assets: env.ASSETS,
          principal: authResult,
        });
        return inspectHandler(request);
      }

      // 5. Direct upload endpoint for the root single-board mode: PUT /uploads/:ticket
      const rootUploadMatch = DIRECT_UPLOAD_ROUTE.exec(pathname);
      if (rootUploadMatch) {
        return handleDirectUpload(
          request,
          env,
          resolveBoardName(env.BOARD_NAME),
          rootUploadMatch[1]!,
        );
      }

      // 5. Single-board backwards compatibility at root (no D1 binding required).
      const boardUrl = env.BOARD_URL?.trim();
      const team = board({
        backend: makeBackend(env, resolveBoardName(env.BOARD_NAME), baseUrl),
        authenticate: authenticateDirect,
        ...(boardUrl && boardUrl.length > 0 ? { url: boardUrl } : {}),
      });
      return team.fetch(request);
    },

    async scheduled(
      _controller: ScheduledControllerLike,
      env: BoardWorkerEnv,
      _ctx?: ExecutionContextLike,
    ): Promise<void> {
      const boardNames = new Set<string>([resolveBoardName(env.BOARD_NAME)]);
      if (env.BOARDS_DB) {
        try {
          const directory = createBoardDirectory(env.BOARDS_DB);
          let after: string | undefined;
          for (;;) {
            const page = await directory.list({
              // An archived board still has rows and files to expire.
              status: "all",
              limit: 100,
              after,
            });
            for (const entry of page.boards) {
              boardNames.add(entry.id);
            }
            if (page.next === null) break;
            after = page.next;
          }
        } catch {
          // Continue running retention GC for the default board and any boards listed before the D1 error.
        }
      }
      const gcUrl = "https://boardwalk-cf.do/__admin/gc";
      for (const name of boardNames) {
        const headers = {
          "content-type": "application/json",
          "x-boardwalk-board": name,
        };
        try {
          const response = options.adminFor
            ? await options.adminFor(name)(
                new Request(gcUrl, { method: "POST", headers, body: "{}" }),
              )
            : await env.BOARD.get(env.BOARD.idFromName(name)).fetch(gcUrl, {
                method: "POST",
                headers,
                body: "{}",
              });
          await response.body?.cancel().catch(() => {});
        } catch {
          // Continue pruning other boards if one DO is transiently unavailable.
        }
      }
    },
  };
}
