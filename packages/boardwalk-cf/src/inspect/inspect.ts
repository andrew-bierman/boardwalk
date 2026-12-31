import type {
  AuthenticatedPrincipal,
  LayeredAuthenticator,
} from "../auth/layered.ts";
import { ATTACHMENT_BYTES_MAX } from "../routes/attachments.ts";

/** Credential embedded in the inspector shell `<meta name="inspect-token">` tag. */
export const INSPECT_TOKEN = "page";

/** Maximum request body size for non-attachment proxied writes (1 MB). */
export const INSPECT_BODY_MAX = 1_048_576;

/** Strict Content Security Policy for the built-in Boardwalk inspector shell. */
export const INSPECT_CSP = [
  "default-src 'none'",
  "img-src https: http://localhost:* http://127.0.0.1:* data: blob:",
  "media-src blob:",
  "style-src 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self' https:",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** Allowed static JS asset paths served from Workers Static Assets (`env.ASSETS`). */
const ALLOWED_INSPECT_ASSETS: ReadonlySet<string> = new Set([
  "/app.js",
  "/engine.js",
  "/sheet-presentation.js",
]);

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

const TOKEN_START = /[A-Za-z*]/;
const TCHAR = /[!#$%&'*+\-.^_`|~0-9A-Za-z:/]/;
const KEY_START = /[a-z*]/;
const KEY_CHAR = /[a-z0-9_\-.*]/;
const OTHER_ITEM =
  /^(?:-?\d{1,15}|-?\d{1,12}\.\d{1,3}|\?[01]|:[A-Za-z0-9+/=]*:)$/;

/** Minimal structural slice of Cloudflare's Workers Static Assets `Fetcher`. */
export interface InspectAssetsFetcher {
  fetch(request: Request | string): Promise<Response>;
}

/** Board entry displayed in the optional multi-board switcher dropdown. */
export interface InspectBoardLink {
  slug: string;
  title?: string;
  inspectPath: string;
}

export interface InspectHandlerOptions {
  /** Mount base path without trailing slash (e.g. `"/inspect"` or `"/boards/alpha/inspect"`). */
  basePath: string;
  /** Active board slug or name shown in the Boardwalk header badge. */
  board: string;
  /** Path to the board's `/admin/health` endpoint shown in the header bar. */
  adminHealthPath?: string;
  /** Optional list of boards shown in the multi-board switcher dropdown. */
  boards?: readonly InspectBoardLink[];
  /** In-process Board HTTP handler (`team.fetch`) for `/board/*` proxying. */
  teamFetch: (request: Request) => Promise<Response>;
  /** Public base URL of the board (used as auth audience and proxy origin context). */
  boardUrl: string;
  /** Optional Cloudflare Workers Static Assets binding (`env.ASSETS`). */
  assets?: InspectAssetsFetcher;
  /** Pre-verified principal when the outer Worker already ran layered auth. */
  principal?: AuthenticatedPrincipal;
  /** Fail-closed layered authenticator enforced on every inspect request when supplied. */
  authenticate?: LayeredAuthenticator;
}

export interface ParsedProfileHeader {
  name: string;
  avatar: string | null;
}

class InvalidProfileHeaderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidProfileHeaderError";
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function isRelativeTraversal(path: string): boolean {
  if (path.startsWith("//")) return true;
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return true;
  }
  if (decoded.startsWith("//")) return true;
  return /(^|\/)\.\.?(\/|$)|\\/.test(decoded);
}

/**
 * A root-relative path a browser keeps on this origin. Browsers read `\` as `/`
 * and drop tabs and newlines before resolving a URL, so `/\host` and `/<tab>/host`
 * both leave the origin just as `//host` does: none of them is a local path.
 */
function isSafeLocalPath(value: string): boolean {
  if (!value.startsWith("/") || value.startsWith("//")) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return false;
  }
  return true;
}

function assertSafeLocalPath(value: string, label: string): string {
  if (!isSafeLocalPath(value)) {
    throw new RangeError(
      `${label} must be a same-origin root-relative path starting with "/"`,
    );
  }
  return value;
}

/**
 * Whether an `If-None-Match` header names `etag`, by the weak comparison a
 * conditional `GET` uses: `W/` prefixes are ignored and `*` matches anything.
 */
function matchesEtag(header: string | null, etag: string): boolean {
  if (header === null) return false;
  const opaque = (value: string): string => value.trim().replace(/^W\//, "");
  const wanted = opaque(etag);
  return header.split(",").some((candidate) => {
    const trimmed = candidate.trim();
    return trimmed === "*" || opaque(trimmed) === wanted;
  });
}

function isSameOrigin(request: Request): boolean {
  const originHeader = request.headers.get("origin");
  if (originHeader === null) return false;
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }
  const requestOrigin = new URL(request.url).origin;
  return parsedOrigin.origin === requestOrigin;
}

/**
 * Parses an RFC 8941 structured `x-board-profile` item header (matching
 * `@vercel/board`'s profile header syntax). Throws `InvalidProfileHeaderError`
 * on blank or malformed values.
 */
export function parseProfileHeader(value: string): ParsedProfileHeader {
  if (value.trim().length === 0) {
    throw new InvalidProfileHeaderError("x-board-profile cannot be blank");
  }
  let at = 0;
  const fail = (why: string): never => {
    throw new InvalidProfileHeaderError(
      `x-board-profile is a structured header, like fixer;avatar="https://example.com/fixer.png": ${why}`,
    );
  };
  const spaces = (): void => {
    while (value[at] === " ") at += 1;
  };
  const readString = (): string => {
    at += 1;
    let out = "";
    while (at < value.length) {
      const char = value[at++]!;
      if (char === "\\") {
        const next = value[at++];
        if (next !== '"' && next !== "\\") {
          fail('a string escapes only " and \\');
        }
        out += next;
      } else if (char === '"') {
        return out;
      } else if (char < " " || char > "~") {
        fail("a string is printable ASCII");
      } else {
        out += char;
      }
    }
    return fail('a string is missing its closing "');
  };
  const readToken = (): string => {
    const start = at;
    while (at < value.length && TCHAR.test(value[at]!)) at += 1;
    return value.slice(start, at);
  };
  const readBare = (): {
    kind: "string" | "token" | "other";
    value: string;
  } => {
    const char = value[at];
    if (char === '"') return { kind: "string", value: readString() };
    if (char !== undefined && TOKEN_START.test(char)) {
      return { kind: "token", value: readToken() };
    }
    const start = at;
    while (at < value.length && value[at] !== ";" && value[at] !== " ") {
      at += 1;
    }
    const item = value.slice(start, at);
    if (!OTHER_ITEM.test(item)) {
      fail(
        item === ""
          ? "a parameter has no value after its ="
          : `${item} isn't a value`,
      );
    }
    return { kind: "other", value: item };
  };

  spaces();
  const name = readBare();
  if (name.kind === "other" || name.value.trim().length === 0) {
    fail(
      name.value === ""
        ? "it names no profile"
        : `${name.value} isn't a profile's name`,
    );
  }
  let avatar: string | null = null;
  while (value[at] === ";") {
    at += 1;
    spaces();
    if (!KEY_START.test(value[at] ?? "")) {
      fail("a parameter starts with a lowercase letter");
    }
    const start = at;
    while (at < value.length && KEY_CHAR.test(value[at]!)) at += 1;
    const key = value.slice(start, at);
    let param: {
      kind: "string" | "token" | "other" | "boolean";
      value: string;
    } = { kind: "boolean", value: "?1" };
    if (value[at] === "=") {
      at += 1;
      param = readBare();
    }
    if (key !== "avatar") continue;
    if (param.kind !== "string") fail("avatar is a string, in quotes");
    avatar = param.value;
  }
  spaces();
  if (at < value.length) {
    fail(`${JSON.stringify(value.slice(at, at + 20))} follows the profile`);
  }
  return { name: name.value.trim(), avatar };
}

async function readUpTo(
  request: Request,
  limit: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; status: 400 | 413 }> {
  const rawLength = request.headers.get("content-length");
  if (rawLength !== null) {
    if (!/^\d+$/.test(rawLength)) return { ok: false, status: 400 };
    if (Number(rawLength) > limit) return { ok: false, status: 413 };
  }
  if (request.body === null) return { ok: true, bytes: new Uint8Array(0) };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return { ok: false, status: 413 };
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

function derivedHumanProfile(
  principal: AuthenticatedPrincipal | undefined,
): string | null {
  if (principal === undefined) return null;
  if (!principal.id.startsWith("cf-access:user:")) return null;
  const handle = principal.handle.trim();
  if (handle.length === 0) return null;
  try {
    parseProfileHeader(handle);
    return handle;
  } catch {
    return null;
  }
}

/** Renders the Boardwalk inspector HTML shell matching `@vercel/board`'s `<meta>` contract. */
export function renderInspectHtml(options: {
  basePath: string;
  board: string;
  adminHealthPath: string;
  profile: string | null;
  boards?: readonly InspectBoardLink[];
}): string {
  const base = assertSafeLocalPath(
    options.basePath.replace(/\/+$/, ""),
    "basePath",
  );
  const adminHealthPath = assertSafeLocalPath(
    options.adminHealthPath,
    "adminHealthPath",
  );
  const switcherHtml =
    options.boards && options.boards.length > 0
      ? `<details class="bw-switcher"><summary class="bw-btn" aria-label="Switch board">Boards ▾</summary><nav class="bw-menu" aria-label="Boards">${options.boards
          .map((item) => {
            const safePath = assertSafeLocalPath(
              item.inspectPath,
              "inspectPath",
            );
            const label =
              item.title && item.title.trim().length > 0
                ? `${item.slug} — ${item.title}`
                : item.slug;
            const activeClass =
              item.slug === options.board
                ? ' class="bw-active" aria-current="page"'
                : "";
            return `<a href="${escapeHtml(safePath)}"${activeClass}>${escapeHtml(label)}</a>`;
          })
          .join("")}</nav></details>`
      : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="inspect-token" content="${escapeHtml(INSPECT_TOKEN)}">
<meta name="inspect-profile" content="${escapeHtml(JSON.stringify(options.profile))}">
<meta name="inspect-base" content="${escapeHtml(base)}">
<meta name="inspect-named" content="1">
<title>🏖️ Boardwalk — Inspector</title>
<style>
  :root {
    --bw-bg: #faf6ee;
    --bw-fg: #1b2a38;
    --bw-muted: #556b7a;
    --bw-border: #e5dac6;
    --bw-badge-bg: #e4f3f6;
    --bw-badge-fg: #0b5d73;
    --bw-accent: #0f7a94;
    --bw-menu-bg: #ffffff;
    --bw-menu-hover: #eef6f8;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bw-bg: #111921;
      --bw-fg: #e8eff5;
      --bw-muted: #93a7b8;
      --bw-border: #223242;
      --bw-badge-bg: #16303d;
      --bw-badge-fg: #7dd3e8;
      --bw-accent: #5ec2db;
      --bw-menu-bg: #16212b;
      --bw-menu-hover: #1f303e;
    }
  }
  body {
    margin: 0;
    height: 100vh;
    height: 100dvh;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  /* The app's panes are fixed to the viewport; the transform keeps them inside
     #root, below the bar, so the bar never covers their close button. */
  #root { flex: 1; min-height: 0; transform: translateZ(0); }
  #root > div, #root .shell { height: 100% !important; min-height: 0 !important; }
  .bw-bar {
    position: sticky;
    top: 0;
    z-index: 50;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.4rem 0.85rem;
    font: 500 13px/1.3 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: var(--bw-bg);
    color: var(--bw-fg);
    border-bottom: 1px solid var(--bw-border);
  }
  .bw-left, .bw-right { display: flex; align-items: center; gap: 0.6rem; }
  .bw-brand { font-weight: 600; letter-spacing: 0.01em; }
  .bw-badge {
    display: inline-flex;
    align-items: center;
    padding: 0.12rem 0.5rem;
    border-radius: 999px;
    background: var(--bw-badge-bg);
    color: var(--bw-badge-fg);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
  }
  .bw-link {
    color: var(--bw-accent);
    text-decoration: none;
    font-size: 12px;
  }
  .bw-link:hover { text-decoration: underline; }
  .bw-switcher { position: relative; }
  .bw-btn {
    list-style: none;
    cursor: pointer;
    padding: 0.16rem 0.5rem;
    border: 1px solid var(--bw-border);
    border-radius: 6px;
    color: var(--bw-fg);
    background: var(--bw-menu-bg);
    font-size: 12px;
    user-select: none;
  }
  .bw-btn::-webkit-details-marker { display: none; }
  .bw-menu {
    position: absolute;
    right: 0;
    margin-top: 0.3rem;
    min-width: 11rem;
    max-height: 16rem;
    overflow-y: auto;
    padding: 0.25rem;
    border: 1px solid var(--bw-border);
    border-radius: 8px;
    background: var(--bw-menu-bg);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.14);
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
  }
  .bw-menu a {
    padding: 0.35rem 0.55rem;
    border-radius: 5px;
    color: var(--bw-fg);
    text-decoration: none;
    font-size: 12px;
    white-space: nowrap;
  }
  .bw-menu a:hover, .bw-menu a.bw-active { background: var(--bw-menu-hover); }
  .bw-menu a.bw-active { color: var(--bw-accent); font-weight: 600; }
  .bw-btn:focus-visible, .bw-link:focus-visible, .bw-menu a:focus-visible {
    outline: 2px solid var(--bw-accent);
    outline-offset: 2px;
  }
</style>
</head>
<body>
<header class="bw-bar">
  <div class="bw-left">
    <span class="bw-brand">🏖️ Boardwalk 🌊</span>
    <span class="bw-badge" data-board="${escapeHtml(options.board)}">${escapeHtml(options.board)}</span>
  </div>
  <div class="bw-right">
    ${switcherHtml}
    <a class="bw-link" href="${escapeHtml(adminHealthPath)}" target="_blank" rel="noopener noreferrer">Health</a>
  </div>
</header>
<div id="root"></div>
<script type="module" src="${escapeHtml(base)}/app.js"></script>
</body>
</html>`;
}

function jsonError(status: number, code: string, message: string): Response {
  return Response.json(
    { error: { code, message } },
    { status, headers: SECURITY_HEADERS },
  );
}

function textResponse(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: {
      ...SECURITY_HEADERS,
      "content-type": "text/plain; charset=utf-8",
    },
  });
}

function unauthorized(): Response {
  return new Response("unauthorized", {
    status: 401,
    headers: {
      ...SECURITY_HEADERS,
      "www-authenticate": "Bearer",
    },
  });
}

/**
 * Creates a `workerd`-safe `/inspect` handler serving the Boardwalk-branded
 * HTML shell, `@vercel/board` inspector JS bundles via Workers Static Assets
 * (`env.ASSETS`), and an in-process hardened `/board/*` proxy into `team.fetch`.
 */
export function createInspectHandler(
  options: InspectHandlerOptions,
): (request: Request) => Promise<Response> {
  const base = options.basePath.replace(/\/+$/, "");
  const adminHealthPath = options.adminHealthPath ?? "/admin/health";

  return async (request: Request): Promise<Response> => {
    // 1. Fail-closed authentication on every inspect route (HTML, JS assets, and proxy).
    let principal = options.principal;
    if (options.authenticate !== undefined) {
      const authResult = await options.authenticate({
        audience: options.boardUrl,
        headers: request.headers,
      });
      if (authResult instanceof Response) return authResult;
      principal = authResult;
    } else if (principal === undefined) {
      return unauthorized();
    }

    const url = new URL(request.url);
    const subpath =
      url.pathname === base || url.pathname.startsWith(`${base}/`)
        ? url.pathname.slice(base.length) || "/"
        : null;
    if (subpath === null) return textResponse(404, "not found");

    // 2. In-process `/board/*` proxy with full CSRF, token, profile, path, and size guards.
    if (subpath === "/board" || subpath.startsWith("/board/")) {
      const proxyPath = subpath.slice("/board".length) || "/";
      const reading = request.method === "GET" || request.method === "HEAD";
      const fetchSite = request.headers.get("sec-fetch-site");
      if (
        request.headers.get("x-inspect-token") !== INSPECT_TOKEN ||
        (fetchSite !== null && fetchSite !== "same-origin") ||
        (!reading && !isSameOrigin(request))
      ) {
        return jsonError(
          403,
          "forbidden",
          "the board is reachable only from the inspector's own page",
        );
      }

      if (isRelativeTraversal(proxyPath)) {
        return jsonError(400, "bad_path", "no relative paths");
      }

      const rawProfile = request.headers.get("x-board-profile");
      let effectiveProfileHeader: string | null = null;
      if (rawProfile !== null) {
        try {
          parseProfileHeader(rawProfile);
          effectiveProfileHeader = rawProfile.trim();
        } catch (error) {
          return jsonError(
            400,
            "invalid_profile",
            error instanceof InvalidProfileHeaderError
              ? error.message
              : "invalid x-board-profile header",
          );
        }
      } else if (!reading) {
        const derived = derivedHumanProfile(principal);
        if (derived === null) {
          return jsonError(
            401,
            "profile_required",
            "name a profile to write as via x-board-profile",
          );
        }
        effectiveProfileHeader = derived;
      }

      let bodyBytes: Uint8Array | undefined;
      if (!reading) {
        const limit =
          proxyPath === "/attachments"
            ? ATTACHMENT_BYTES_MAX
            : INSPECT_BODY_MAX;
        const read = await readUpTo(request, limit);
        if (!read.ok) {
          return read.status === 400
            ? jsonError(400, "invalid_request", "invalid content-length header")
            : jsonError(
                413,
                "too_large",
                `a request to the inspector is at most ${limit} bytes`,
              );
        }
        bodyBytes = read.bytes;
      }

      const forwardHeaders = new Headers();
      for (const name of [
        "content-type",
        "accept",
        "x-board-filename",
        "authorization",
        "cf-access-jwt-assertion",
        "cookie",
        "x-board-can",
        "x-board-scope",
      ]) {
        const value = request.headers.get(name);
        if (value !== null) forwardHeaders.set(name, value);
      }
      if (effectiveProfileHeader !== null) {
        forwardHeaders.set("x-board-profile", effectiveProfileHeader);
      }

      const targetUrl = new URL(request.url);
      targetUrl.pathname = proxyPath;
      targetUrl.search = url.search;
      const upstreamRequest = new Request(targetUrl, {
        method: request.method,
        headers: forwardHeaders,
        ...(bodyBytes !== undefined ? { body: bodyBytes } : {}),
        signal: request.signal,
      });

      try {
        const upstream = await options.teamFetch(upstreamRequest);
        return new Response(upstream.body, {
          status: upstream.status,
          headers: {
            "content-type":
              upstream.headers.get("content-type") ?? "application/json",
            ...SECURITY_HEADERS,
          },
        });
      } catch {
        return jsonError(
          502,
          "unreachable",
          "the board did not answer the inspector proxy",
        );
      }
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return textResponse(405, "method not allowed");
    }

    // 3. Static JS assets served from Cloudflare Workers Static Assets (`env.ASSETS`).
    if (ALLOWED_INSPECT_ASSETS.has(subpath)) {
      if (options.assets === undefined) {
        return textResponse(
          503,
          "Inspector static assets require an ASSETS binding with @vercel/board/dist/inspect/* staged under /inspect/.",
        );
      }
      const assetUrl = new URL(`/inspect${subpath}`, request.url);
      let assetResponse: Response;
      try {
        assetResponse = await options.assets.fetch(
          new Request(assetUrl, { method: "GET" }),
        );
      } catch {
        return textResponse(
          503,
          `Failed to load /inspect${subpath} from the ASSETS binding.`,
        );
      }
      if (!assetResponse.ok) {
        return textResponse(
          503,
          `Inspector asset /inspect${subpath} is not staged in the ASSETS binding (received ${assetResponse.status}).`,
        );
      }
      const etag = assetResponse.headers.get("etag");
      const assetHeaders = {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "private, no-cache",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        ...(etag !== null ? { etag } : {}),
      };
      // `no-cache` makes the browser revalidate on every load: answer the copy it
      // already holds with 304 instead of sending the whole bundle again.
      if (
        etag !== null &&
        matchesEtag(request.headers.get("if-none-match"), etag)
      ) {
        await assetResponse.body?.cancel().catch(() => {});
        return new Response(null, { status: 304, headers: assetHeaders });
      }
      return new Response(
        request.method === "HEAD" ? null : assetResponse.body,
        { status: 200, headers: assetHeaders },
      );
    }

    // 4. Branded HTML shell for `/inspect`, `/inspect/`, and SPA client subpaths.
    const html = renderInspectHtml({
      basePath: base,
      board: options.board,
      adminHealthPath,
      profile: derivedHumanProfile(principal),
      boards: options.boards,
    });
    return new Response(request.method === "HEAD" ? null : html, {
      status: 200,
      headers: {
        ...SECURITY_HEADERS,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": INSPECT_CSP,
      },
    });
  };
}
