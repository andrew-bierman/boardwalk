/**
 * Shared fail-closed request guards, permission checks, repo validation,
 * HTML escaping, and bounded JSON parsing for Boardwalk app routes
 * (`/swarm/*`, `/factory/*`).
 *
 * 100% `workerd`-compatible.
 */
import { BoardError, HttpError, type Board } from "@vercel/board";
import { compileAccess, type AccessSummary } from "@vercel/board/access";
import type { AuthenticatedPrincipal } from "boardwalk-cf";
import { readBoundedBody } from "boardwalk-cf/sync";

export const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

export const APP_HTML_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** Principal id of a caller authenticated by the shared `BOARD_TOKEN` bearer. */
const OPERATOR_PRINCIPAL_ID = "vercel:user:operator";
/** Principal id prefix of a Cloudflare Access service token. */
const ACCESS_SERVICE_PRINCIPAL_PREFIX = "cf-access:service:";
const DEFAULT_JSON_MAX_BYTES = 65_536;
const SAFE_REPO_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

export function isValidRepoIdentifier(repo: string): boolean {
  if (repo.includes("\0") || repo.includes("\\")) return false;
  const parts = repo.split("/");
  if (parts.length !== 2) return false;
  return parts.every(
    (part) => part !== "." && part !== ".." && SAFE_REPO_SEGMENT.test(part),
  );
}

export function safeDecodeURIComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function appJson(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return Response.json(body, {
    status,
    headers: {
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

export function appJsonError(
  status: number,
  code: string,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  return appJson({ error: { code, message } }, status, extraHeaders);
}

export function appHtml(
  html: string,
  status = 200,
  headOnly = false,
): Response {
  return new Response(headOnly ? null : html, {
    status,
    headers: {
      ...SECURITY_HEADERS,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": APP_HTML_CSP,
    },
  });
}

export function appMarkdown(
  markdown: string,
  status = 200,
  headOnly = false,
): Response {
  return new Response(headOnly ? null : markdown, {
    status,
    headers: {
      ...SECURITY_HEADERS,
      "content-type": "text/markdown; charset=utf-8",
    },
  });
}

export function mapAppError(error: unknown): Response {
  if (error instanceof HttpError || error instanceof BoardError) {
    const status =
      error.status >= 400 && error.status <= 599 ? error.status : 500;
    return appJsonError(status, error.code, error.message);
  }
  return appJsonError(500, "internal", "internal error");
}

function isSameOriginRequest(request: Request): boolean {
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

/**
 * Enforces request-level protections on `/swarm/*` and `/factory/*` routes:
 * - Rejects narrowed `x-board-can` and legacy `x-board-scope` headers on ALL
 *   HTTP methods (including `GET` and `HEAD`).
 * - On non-GET/HEAD mutations, enforces same-origin CSRF (`sec-fetch-site`
 *   must be `"same-origin"` when present AND `origin` must match the request
 *   origin) whenever the principal is a browser session. The `BOARD_TOKEN`
 *   bearer and Cloudflare Access service tokens are credentials a client adds
 *   to the request itself, so a cross-site page cannot ride on them; every
 *   other Access principal is a person's cookie session. The decision follows
 *   the principal that authenticated, so a bogus `Authorization: Bearer ...`
 *   header paired with a valid `CF_Authorization` cookie cannot bypass it.
 */
export function checkAppRequestGuards(
  request: Request,
  principal: AuthenticatedPrincipal,
): Response | null {
  if (
    request.headers.get("x-board-can") !== null ||
    request.headers.get("x-board-scope") !== null
  ) {
    return appJsonError(
      403,
      "forbidden",
      "narrowed x-board-can/x-board-scope tokens cannot access app control routes",
    );
  }

  const reading = request.method === "GET" || request.method === "HEAD";
  if (!reading) {
    const browserSession =
      principal.id !== OPERATOR_PRINCIPAL_ID &&
      !principal.id.startsWith(ACCESS_SERVICE_PRINCIPAL_PREFIX);
    if (browserSession) {
      const fetchSite = request.headers.get("sec-fetch-site");
      if (
        (fetchSite !== null && fetchSite !== "same-origin") ||
        !isSameOriginRequest(request)
      ) {
        return appJsonError(
          403,
          "forbidden",
          "non-bearer app mutations require same-origin",
        );
      }
    }
  }
  return null;
}

/**
 * Verifies the caller holds `manage` permission on `*` by querying `/me`
 * through the Boardwalk board handler with the caller's credentials, mirroring
 * `authorizeAdmin` in `boardwalk-cf`. Prevents restricted Cloudflare Access
 * users from escalating through the Worker's internal privileged `Board` handle.
 */
export async function authorizeAppControl(
  request: Request,
  board: Board,
): Promise<Response | null> {
  const meHeaders = new Headers();
  for (const name of ["authorization", "cf-access-jwt-assertion", "cookie"]) {
    const val = request.headers.get(name);
    if (val !== null) meHeaders.set(name, val);
  }

  let meResponse: Response;
  try {
    meResponse = await board.fetch(
      new Request(new URL("/me", request.url), {
        method: "GET",
        headers: meHeaders,
      }),
    );
  } catch {
    return appJsonError(
      502,
      "upstream_error",
      "unable to verify app control permissions",
    );
  }

  if (meResponse.status === 401) {
    return meResponse;
  }
  if (meResponse.status >= 500) {
    await meResponse.body?.cancel().catch(() => {});
    return appJsonError(
      meResponse.status === 503 ? 503 : 502,
      "upstream_error",
      "unable to verify app control permissions",
    );
  }
  if (!meResponse.ok) {
    await meResponse.body?.cancel().catch(() => {});
    return appJsonError(
      403,
      "forbidden",
      "app control endpoints require manage permission on *",
    );
  }

  let meBody: { can?: unknown };
  try {
    meBody = (await meResponse.json()) as { can?: unknown };
  } catch {
    return appJsonError(
      403,
      "forbidden",
      "app control endpoints require manage permission on *",
    );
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
    return appJsonError(
      403,
      "forbidden",
      "app control endpoints require manage permission on *",
    );
  }

  return null;
}

export async function readBoundedJsonObject(
  request: Request,
  maxBytes = DEFAULT_JSON_MAX_BYTES,
): Promise<
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; response: Response }
> {
  const bodyRead = await readBoundedBody(request, maxBytes);
  if (!bodyRead.ok) {
    return { ok: false, response: bodyRead.response };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bodyRead.bytes));
  } catch {
    return {
      ok: false,
      response: appJsonError(
        400,
        "invalid_request",
        "request body must be valid JSON",
      ),
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      response: appJsonError(
        400,
        "invalid_request",
        "request body must be a JSON object",
      ),
    };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}
