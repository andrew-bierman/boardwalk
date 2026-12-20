/**
 * Shared fail-closed request guards, HTML escaping, and bounded JSON parsing
 * for Boardwalk app routes (`/swarm/*`, `/factory/*`).
 *
 * 100% `workerd`-compatible.
 */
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

const BEARER_HEADER_PATTERN = /^bearer\s+\S/i;
const DEFAULT_JSON_MAX_BYTES = 65_536;

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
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
 * Protects app control mutations against CSRF and narrowed-scope abuse:
 * - Rejects narrowed `x-board-can` / `x-board-scope` headers on mutations.
 * - Rejects non-Bearer (cookie / Cloudflare Access) mutations unless
 *   `sec-fetch-site` (when present) is `same-origin` AND `origin` matches
 *   the request origin.
 */
export function checkMutationGuards(request: Request): Response | null {
  const reading = request.method === "GET" || request.method === "HEAD";
  if (reading) return null;

  if (
    request.headers.get("x-board-can") !== null ||
    request.headers.get("x-board-scope") !== null
  ) {
    return appJsonError(
      403,
      "forbidden",
      "narrowed x-board-can/x-board-scope tokens cannot mutate app control routes",
    );
  }

  const hasBearer = BEARER_HEADER_PATTERN.test(
    request.headers.get("authorization")?.trim() ?? "",
  );
  if (!hasBearer) {
    const fetchSite = request.headers.get("sec-fetch-site");
    if (
      (fetchSite !== null && fetchSite !== "same-origin") ||
      !isSameOriginRequest(request)
    ) {
      return appJsonError(
        403,
        "forbidden",
        "cookie-authenticated mutations require same-origin",
      );
    }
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
