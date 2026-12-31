export interface AuthenticatedPrincipal {
  id: string;
  kind: "person";
  handle: string;
  expiresAt?: Date | null;
}

export interface AuthRequestLike {
  headers: Headers;
  audience?: string;
}

/**
 * Configuration for layered Cloudflare authentication:
 * - `boardToken`: shared bearer secret (`BOARD_TOKEN`) for agents, CLI (`vb`),
 *   and automated callers.
 * - `cfAccessTeamDomain` + `cfAccessAud`: optional Cloudflare Access JWT
 *   verification (`CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD`) for human browser
 *   UIs and Cloudflare Access Service Tokens.
 *
 * Authentication fails closed: when neither layer is configured, or when no
 * credential passes verification, every protected request receives HTTP 401
 * with `WWW-Authenticate: Bearer`.
 */
export interface LayeredAuthConfig {
  boardToken?: string;
  cfAccessTeamDomain?: string;
  cfAccessAud?: string;
  /** Override fetch for JWKS retrieval (primarily for deterministic tests). */
  fetch?: typeof globalThis.fetch;
  /** Override clock in ms (primarily for deterministic tests). */
  now?: () => number;
  /** Allowed JWT clock skew in seconds (default 30). */
  clockSkewSeconds?: number;
}

export type LayeredAuthenticator = (
  request: AuthRequestLike,
) => Promise<AuthenticatedPrincipal | Response>;

interface JwksCacheEntry {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
  lastForcedRefreshAt: number;
}

const BEARER_SCHEME = /^bearer\s+(.+)$/i;
const TEAM_DOMAIN_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const IPV4_LITERAL = /^\d+(?:\.\d+){3}$/;
const INTERNAL_HOST_SUFFIX =
  /\.(?:localhost|local|internal|home|lan|corp|intranet)$/;
const JWKS_TTL_MS = 5 * 60 * 1000;
const JWKS_FORCED_REFRESH_COOLDOWN_MS = 30 * 1000;
const JWKS_FETCH_TIMEOUT_MS = 5_000;
const DEFAULT_CLOCK_SKEW_SECONDS = 30;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Module-level JWKS cache keyed by normalized team domain. */
const defaultJwksCache = new Map<string, JwksCacheEntry>();

function unauthorized(): Response {
  return new Response("unauthorized", {
    status: 401,
    headers: { "www-authenticate": "Bearer" },
  });
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(value)),
  );
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

function extractBearerToken(header: string | null): string | null {
  if (!header) return null;
  const match = BEARER_SCHEME.exec(header.trim());
  if (!match) return null;
  const token = match[1]?.trim() ?? "";
  return token.length > 0 ? token : null;
}

async function verifyBearerToken(
  header: string | null,
  expected: string | undefined,
): Promise<boolean> {
  const expectedToken = expected?.trim();
  if (!expectedToken) return false;
  const presented = extractBearerToken(header);
  if (!presented) return false;
  const [presentedDigest, expectedDigest] = await Promise.all([
    sha256(presented),
    sha256(expectedToken),
  ]);
  return constantTimeEqual(presentedDigest, expectedDigest);
}

function normalizeTeamDomain(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (/^http:\/\//i.test(trimmed)) return null;
  const withoutScheme = trimmed
    .replace(/^https:\/\//i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
  if (!TEAM_DOMAIN_PATTERN.test(withoutScheme)) return null;
  if (IPV4_LITERAL.test(withoutScheme)) return null;
  if (INTERNAL_HOST_SUFFIX.test(withoutScheme)) return null;
  return withoutScheme;
}

function unquoteCookieValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function extractAccessJwts(headers: Headers): string[] {
  const headerToken = headers.get("cf-access-jwt-assertion")?.trim();
  if (headerToken && headerToken.length > 0) return [headerToken];
  const cookieHeader = headers.get("cookie");
  if (!cookieHeader) return [];
  const tokens: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (name !== "CF_Authorization") continue;
    const value = unquoteCookieValue(part.slice(eq + 1));
    if (value.length > 0) tokens.push(value);
  }
  return tokens;
}

function decodeBase64Url(segment: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  const padded = segment + "=".repeat((4 - (segment.length % 4)) % 4);
  const base64 = padded.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function parseJsonObject(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(decoder.decode(bytes)) as unknown;
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function sanitizeIdentifier(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 128) : "unknown";
}

function deriveHandle(raw: string): string {
  const base = raw.includes("@") ? (raw.split("@")[0] ?? raw) : raw;
  const cleaned = base
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 64) : "user";
}

async function fetchJwksKeys(
  teamDomain: string,
  fetchFn: typeof globalThis.fetch,
): Promise<Map<string, CryptoKey> | null> {
  let response: Response;
  try {
    response = await fetchFn(`https://${teamDomain}/cdn-cgi/access/certs`, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null) return null;
  const rawKeys = (body as { keys?: unknown }).keys;
  if (!Array.isArray(rawKeys)) return null;
  const keys = new Map<string, CryptoKey>();
  for (const item of rawKeys) {
    if (typeof item !== "object" || item === null) continue;
    const jwk = item as JsonWebKey & { kid?: unknown };
    if (typeof jwk.kid !== "string" || jwk.kid.length === 0) continue;
    if (jwk.kty !== "RSA") continue;
    if (jwk.use !== undefined && jwk.use !== "sig") continue;
    if (jwk.alg !== undefined && jwk.alg !== "RS256") continue;
    try {
      const imported = await crypto.subtle.importKey(
        "jwk",
        jwk,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      keys.set(jwk.kid, imported);
    } catch {
      // Ignore malformed JWK entries rather than rejecting valid sibling keys.
    }
  }
  return keys.size > 0 ? keys : null;
}

async function resolveSigningKey(
  cache: Map<string, JwksCacheEntry>,
  teamDomain: string,
  kid: string,
  fetchFn: typeof globalThis.fetch,
  nowMs: number,
): Promise<CryptoKey | null> {
  const existing = cache.get(teamDomain);
  if (existing && nowMs - existing.fetchedAt < JWKS_TTL_MS) {
    const hit = existing.keys.get(kid);
    if (hit) return hit;
    if (
      nowMs - existing.lastForcedRefreshAt <
      JWKS_FORCED_REFRESH_COOLDOWN_MS
    ) {
      return null;
    }
    // The cooldown starts once the refresh settles, failed or not. Started any earlier,
    // it would turn away the sessions a just-rotated key signed while the keys are in flight.
    const refreshed = await fetchJwksKeys(teamDomain, fetchFn);
    existing.lastForcedRefreshAt = nowMs;
    if (!refreshed) return null;
    cache.set(teamDomain, {
      keys: refreshed,
      fetchedAt: nowMs,
      lastForcedRefreshAt: nowMs,
    });
    return refreshed.get(kid) ?? null;
  }
  const fetched = await fetchJwksKeys(teamDomain, fetchFn);
  if (!fetched) return null;
  cache.set(teamDomain, {
    keys: fetched,
    fetchedAt: nowMs,
    lastForcedRefreshAt: existing?.lastForcedRefreshAt ?? 0,
  });
  return fetched.get(kid) ?? null;
}

function audMatches(claim: unknown, expectedAud: string): boolean {
  if (typeof claim === "string") return claim === expectedAud;
  if (Array.isArray(claim)) {
    return claim.some(
      (entry) => typeof entry === "string" && entry === expectedAud,
    );
  }
  return false;
}

async function verifyCloudflareAccessJwt(
  token: string,
  teamDomain: string,
  expectedAud: string,
  options: {
    cache: Map<string, JwksCacheEntry>;
    fetchFn: typeof globalThis.fetch;
    nowMs: number;
    clockSkewSeconds: number;
  },
): Promise<AuthenticatedPrincipal | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerSeg, payloadSeg, sigSeg] = parts as [string, string, string];
  const headerBytes = decodeBase64Url(headerSeg);
  const payloadBytes = decodeBase64Url(payloadSeg);
  const sigBytes = decodeBase64Url(sigSeg);
  if (!headerBytes || !payloadBytes || !sigBytes) return null;

  const header = parseJsonObject(headerBytes);
  const payload = parseJsonObject(payloadBytes);
  if (!header || !payload) return null;

  if (header.alg !== "RS256") return null;
  const kid = header.kid;
  if (typeof kid !== "string" || kid.length === 0) return null;

  const expectedIssuer = `https://${teamDomain}`;
  if (payload.iss !== expectedIssuer) return null;
  if (!audMatches(payload.aud, expectedAud)) return null;

  const exp = payload.exp;
  if (typeof exp !== "number" || !Number.isFinite(exp)) return null;
  const effectiveExpSeconds = exp + options.clockSkewSeconds;
  const expiresAt = new Date(effectiveExpSeconds * 1000);
  if (!Number.isFinite(expiresAt.getTime())) return null;
  const nowSeconds = Math.floor(options.nowMs / 1000);
  if (effectiveExpSeconds <= nowSeconds) return null;

  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf)) {
      return null;
    }
    if (payload.nbf - options.clockSkewSeconds > nowSeconds) return null;
  }

  const key = await resolveSigningKey(
    options.cache,
    teamDomain,
    kid,
    options.fetchFn,
    options.nowMs,
  );
  if (!key) return null;

  const signingInput = encoder.encode(`${headerSeg}.${payloadSeg}`);
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    sigBytes,
    signingInput,
  );
  if (!valid) return null;

  const email =
    typeof payload.email === "string" && payload.email.trim().length > 0
      ? payload.email.trim()
      : null;
  const sub =
    typeof payload.sub === "string" && payload.sub.trim().length > 0
      ? payload.sub.trim()
      : null;
  const commonName =
    typeof payload.common_name === "string" &&
    payload.common_name.trim().length > 0
      ? payload.common_name.trim()
      : null;

  if (email !== null) {
    return {
      id: `cf-access:user:${sanitizeIdentifier(sub ?? email)}`,
      kind: "person",
      handle: deriveHandle(email),
      expiresAt,
    };
  }
  if (commonName !== null) {
    return {
      id: `cf-access:service:${sanitizeIdentifier(commonName)}`,
      kind: "person",
      handle: deriveHandle(commonName),
      expiresAt,
    };
  }
  if (sub !== null) {
    return {
      id: `cf-access:user:${sanitizeIdentifier(sub)}`,
      kind: "person",
      handle: deriveHandle(sub),
      expiresAt,
    };
  }
  return null;
}

/**
 * Creates a fail-closed layered authenticator for Cloudflare Workers:
 * 1. Verifies `Authorization: Bearer <token>` against `BOARD_TOKEN` in constant time.
 * 2. When `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD` are set, verifies
 *    `Cf-Access-Jwt-Assertion` (or `CF_Authorization` cookie) against team JWKS.
 */
export function createLayeredAuthenticator(
  config: LayeredAuthConfig,
): LayeredAuthenticator {
  const teamDomain = normalizeTeamDomain(config.cfAccessTeamDomain);
  const expectedAud = config.cfAccessAud?.trim() || null;
  const fetchFn = config.fetch ?? globalThis.fetch.bind(globalThis);
  const now = config.now ?? Date.now;
  const rawSkew = config.clockSkewSeconds;
  const clockSkewSeconds =
    typeof rawSkew === "number" && Number.isFinite(rawSkew) && rawSkew >= 0
      ? rawSkew
      : DEFAULT_CLOCK_SKEW_SECONDS;
  // Isolate test caches when custom fetch is injected; share module cache in prod.
  const cache = config.fetch
    ? new Map<string, JwksCacheEntry>()
    : defaultJwksCache;

  return async (
    request: AuthRequestLike,
  ): Promise<AuthenticatedPrincipal | Response> => {
    const authHeader = request.headers.get("authorization");
    if (await verifyBearerToken(authHeader, config.boardToken)) {
      return {
        id: "vercel:user:operator",
        kind: "person",
        handle: "operator",
      };
    }

    if (teamDomain !== null && expectedAud !== null) {
      const candidates = extractAccessJwts(request.headers);
      const nowMs = now();
      for (const jwt of candidates) {
        const principal = await verifyCloudflareAccessJwt(
          jwt,
          teamDomain,
          expectedAud,
          {
            cache,
            fetchFn,
            nowMs,
            clockSkewSeconds,
          },
        );
        if (principal !== null) return principal;
      }
    }

    return unauthorized();
  };
}
