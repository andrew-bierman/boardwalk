// Worker request and cron handler for the Boardwalk Coding Factory template.
// Kept separate from index.ts (which re-exports BoardBackendDO from
// cloudflare:workers) so Bun tests exercise the exact handler in-process.
import {
  board,
  BoardError,
  HttpError,
  type Board,
  type ClaimedTask,
  type HeldTask,
  type MessageView,
  type TaskClaim,
  type TasksPage,
  type ThreadView,
} from "@vercel/board";
import { compileAccess, type AccessSummary } from "@vercel/board/access";
import {
  boardUrlRequired,
  cf,
  createLayeredAuthenticator,
  type AuthenticatedPrincipal,
  type CfBinding,
  type CfTransport,
  type ExecutionContextLike,
  type ScheduledControllerLike,
} from "boardwalk-cf";
import {
  computeHmacSha256Hex,
  createSyncWebhookRouter,
  GitHubGraphQLError,
  GitHubProjectsClient,
  hasValidGitHubSignatureFormat,
  hasValidLinearSignatureFormat,
  hasValidSlackHeaders,
  readBoundedBody,
  syncTaskToGitHubProject,
  type FetchLike,
  type SyncDeliveryMode,
} from "boardwalk-cf/sync";

/** Minimal structural slice of a `@cloudflare/sandbox` Durable Object binding. */
export interface SandboxStubLike {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

export interface SandboxNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): SandboxStubLike;
}

export type RunnerKind = "local" | "sandbox";
export type RunnerMode = "pull" | "push";

export interface FactoryEnv {
  /** Local SQLite Durable Object hosting the factory's board (`BoardBackendDO`). */
  BOARD?: CfBinding;
  /** Optional `@cloudflare/sandbox` binding used when `RUNNER_KIND="sandbox"`. */
  SANDBOX?: SandboxNamespaceLike;
  /** Shared bearer secret for CLI/agent auth and remote `BOARD_URL` auth. */
  BOARD_TOKEN?: string;
  /** Optional separate token for remote `BOARD_URL` when distinct from `BOARD_TOKEN`. */
  UPSTREAM_BOARD_TOKEN?: string;
  /** Durable Object board name (default `"factory"`). */
  BOARD_NAME?: string;
  /** Remote Boardwalk URL (when `BOARD` is unbound) or canonical public URL. */
  BOARD_URL?: string;
  /** Explicit remote Boardwalk URL override (takes precedence over local `BOARD`). */
  UPSTREAM_BOARD_URL?: string;
  /** Display name for this factory (default `"boardwalk-factory"`). */
  FACTORY_NAME?: string;
  /** Base channel prefix for factory repos and tasks (default `"factory"`). */
  FACTORY_CHANNEL?: string;
  /** Webhook delivery mode: `"import"` (default) or `"inbox"`. */
  SYNC_MODE?: string;
  /** GitHub Issues & PRs webhook signing secret (`X-Hub-Signature-256`). */
  GITHUB_WEBHOOK_SECRET?: string;
  /** Optional dedicated GitHub Projects v2 webhook secret (falls back to `GITHUB_WEBHOOK_SECRET`). */
  GITHUB_PROJECTS_WEBHOOK_SECRET?: string;
  /** GitHub token (PAT or App installation token with `project` scope) for outbound Projects v2 sync. */
  GITHUB_TOKEN?: string;
  /** Default GitHub ProjectV2 node ID (e.g. `PVT_kwDO...`). */
  GITHUB_PROJECT_ID?: string;
  /** GitHub Projects v2 single-select Status field name (default `"Status"`). */
  GITHUB_PROJECT_STATUS_FIELD?: string;
  /** Optional GitHub bot login ignored on Projects v2 webhooks to prevent echo loops. */
  GITHUB_BOT_LOGIN?: string;
  /** Slack signing secret for `/webhooks/slack`. */
  SLACK_SIGNING_SECRET?: string;
  /** Linear webhook signing secret for `/webhooks/linear`. */
  LINEAR_WEBHOOK_SECRET?: string;
  /** Optional repo->channel map (`JSON` object or `owner/repo=channel,...`). */
  FACTORY_REPO_CHANNELS?: string;
  /** Optional Slack channel ID->board channel map (`JSON` object or `C123=channel,...`). */
  FACTORY_SLACK_CHANNELS?: string;
  /** Optional Linear team key->board channel map (`JSON` object or `ENG=channel,...`). */
  FACTORY_LINEAR_TEAMS?: string;
  /** Runner implementation: `"local"` (default, $0) or `"sandbox"`. */
  RUNNER_KIND?: string;
  /** Local runner delivery mode: `"pull"` (default, zero inbound ports) or `"push"`. */
  RUNNER_MODE?: string;
  /** HTTPS webhook URL for `RUNNER_KIND="local"` + `RUNNER_MODE="push"` (e.g. cloudflared tunnel). */
  RUNNER_PUSH_URL?: string;
  /** Shared HMAC-SHA256 signing secret for push runner webhooks. */
  RUNNER_PUSH_SECRET?: string;
  /** Optional Cloudflare Access Service Token Client ID sent on push webhooks. */
  RUNNER_CF_ACCESS_CLIENT_ID?: string;
  /** Optional Cloudflare Access Service Token Client Secret sent on push webhooks. */
  RUNNER_CF_ACCESS_CLIENT_SECRET?: string;
  /** Cloudflare Access team domain for browser SSO. */
  CF_ACCESS_TEAM_DOMAIN?: string;
  /** Cloudflare Access application AUD tag. */
  CF_ACCESS_AUD?: string;
}

export interface FactoryWorkerOptions {
  /** Override DO transport for in-process tests against the SQLite shim. */
  transportFor?: (name: string) => CfTransport;
  /** Override DO admin handler for in-process retention GC tests. */
  adminFor?: (name: string) => (request: Request) => Promise<Response>;
  /** Override outbound HTTP fetch for remote board & push runner tests. */
  fetch?: FetchLike;
  /** Override GitHub GraphQL fetch for deterministic Projects v2 sync tests. */
  githubFetch?: FetchLike;
  /** Override JWKS fetch for deterministic Cloudflare Access JWT tests. */
  jwksFetch?: typeof globalThis.fetch;
  /** Override clock in ms. */
  now?: () => number;
}

export interface RunnerDispatchResult {
  kind: RunnerKind;
  mode: RunnerMode;
  dispatched: boolean;
  status?: number;
  detail: string;
}

export interface FactoryCronSummary {
  gcRan: boolean;
  gcStatus: number | null;
  readyTasks: number;
  dispatchedTaskIds: string[];
}

interface SetupChecklistItem {
  id: string;
  label: string;
  ready: boolean;
  detail: string;
}

const DEFAULT_FACTORY_NAME = "boardwalk-factory";
const DEFAULT_FACTORY_CHANNEL = "factory";
const DEFAULT_BOARD_NAME = "factory";
const OUTBOUND_TIMEOUT_MS = 10_000;
const MUTATION_BODY_MAX_BYTES = 65_536;
const STALE_DISPATCH_TTL_MS = 5 * 60_000;
const MAX_PAGINATION_PAGES = 20;
const PAGE_LIMIT = 100;

const OPEN_TASK_STATES: ReadonlySet<string> = new Set([
  "ready",
  "claimed",
  "waiting",
  "blocked",
]);

const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const INTERNAL_HOST_SUFFIX =
  /\.(?:localhost|local|internal|home|lan|corp|intranet)$/;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "localhost",
  "127.0.0.1",
  "[::1]",
  "::1",
]);

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

const FACTORY_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

const textDecoder = new TextDecoder();

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function jsonError(
  status: number,
  code: string,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  return Response.json(
    { error: { code, message } },
    { status, headers: { ...SECURITY_HEADERS, ...extraHeaders } },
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

function boardErrorResponse(error: unknown): Response {
  if (error instanceof HttpError || error instanceof BoardError) {
    return jsonError(error.status, error.code, error.message);
  }
  // Unknown failures may carry upstream URLs, tokens, or storage detail in
  // their message; never echo them to the caller.
  return jsonError(500, "internal", "internal error");
}

/**
 * Enforces same-origin CSRF on non-GET/HEAD mutations for browser sessions
 * (Cloudflare Access cookies). The verified `BOARD_TOKEN` bearer and Access
 * service tokens are credentials a client adds to the request itself, so a
 * cross-site page cannot ride on them. Never inspects raw `Authorization` headers.
 */
function checkCookieCsrf(
  request: Request,
  principal: AuthenticatedPrincipal,
): Response | null {
  const reading = request.method === "GET" || request.method === "HEAD";
  if (reading) return null;
  if (
    principal.id === "vercel:user:operator" ||
    principal.id.startsWith("cf-access:service:")
  ) {
    return null;
  }
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin") {
    return jsonError(
      403,
      "forbidden",
      "cross-site cookie-authenticated mutations are forbidden",
    );
  }
  const originHeader = request.headers.get("origin");
  if (originHeader === null) {
    return jsonError(
      403,
      "forbidden",
      "cookie-authenticated mutations require a same-origin Origin header",
    );
  }
  try {
    if (new URL(originHeader).origin !== new URL(request.url).origin) {
      return jsonError(
        403,
        "forbidden",
        "Origin header does not match request origin",
      );
    }
  } catch {
    return jsonError(403, "forbidden", "invalid Origin header");
  }
  return null;
}

/**
 * Request-level protections for control routes (everything except the
 * `/board/*` passthrough, which enforces its own grants):
 * - Rejects narrowed `x-board-can` and legacy `x-board-scope` headers on every
 *   method, since control routes act through the Worker's privileged board
 *   handle and cannot honor a narrowed token.
 * - Enforces same-origin CSRF on cookie-authenticated mutations.
 */
function checkControlRequestGuards(
  request: Request,
  principal: AuthenticatedPrincipal,
): Response | null {
  if (
    request.headers.get("x-board-can") !== null ||
    request.headers.get("x-board-scope") !== null
  ) {
    return jsonError(
      403,
      "forbidden",
      "narrowed x-board-can/x-board-scope tokens cannot access control routes",
    );
  }
  return checkCookieCsrf(request, principal);
}

const CONTROL_FORBIDDEN_MESSAGE =
  "control endpoints require manage permission on *";
const CONTROL_UPSTREAM_MESSAGE = "unable to verify control permissions";

/**
 * Verifies the caller holds `manage` on `*` before any control route runs, so
 * a Cloudflare Access user with a narrower grant cannot escalate through the
 * Worker's privileged board handle. With a local board the caller's own
 * credentials are replayed against `/me`; with a remote board the Worker has
 * no view of the caller's grants, so only the verified `BOARD_TOKEN` operator
 * is admitted.
 */
async function authorizeControl(
  request: Request,
  principal: AuthenticatedPrincipal,
  localBoard: Board | null,
): Promise<Response | null> {
  if (localBoard === null) {
    return principal.id === "vercel:user:operator"
      ? null
      : jsonError(403, "forbidden", CONTROL_FORBIDDEN_MESSAGE);
  }

  const meHeaders = new Headers();
  for (const name of ["authorization", "cf-access-jwt-assertion", "cookie"]) {
    const value = request.headers.get(name);
    if (value !== null) meHeaders.set(name, value);
  }

  let meResponse: Response;
  try {
    meResponse = await localBoard.fetch(
      new Request(new URL("/me", request.url), {
        method: "GET",
        headers: meHeaders,
      }),
    );
  } catch {
    return jsonError(502, "upstream_error", CONTROL_UPSTREAM_MESSAGE);
  }

  if (meResponse.status === 401) return meResponse;
  if (meResponse.status >= 500) {
    await meResponse.body?.cancel().catch(() => {});
    return jsonError(
      meResponse.status === 503 ? 503 : 502,
      "upstream_error",
      CONTROL_UPSTREAM_MESSAGE,
    );
  }
  if (!meResponse.ok) {
    await meResponse.body?.cancel().catch(() => {});
    return jsonError(403, "forbidden", CONTROL_FORBIDDEN_MESSAGE);
  }

  let allowed = false;
  try {
    const meBody = (await meResponse.json()) as { can?: unknown };
    if (
      typeof meBody.can === "object" &&
      meBody.can !== null &&
      !Array.isArray(meBody.can)
    ) {
      allowed = compileAccess(meBody.can as AccessSummary).everywhere("manage");
    }
  } catch {
    allowed = false;
  }
  return allowed
    ? null
    : jsonError(403, "forbidden", CONTROL_FORBIDDEN_MESSAGE);
}

async function readBoundedJsonObject(
  request: Request,
): Promise<
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; response: Response }
> {
  const bodyRead = await readBoundedBody(request, MUTATION_BODY_MAX_BYTES);
  if (!bodyRead.ok) {
    return { ok: false, response: bodyRead.response };
  }
  if (bodyRead.bytes.byteLength === 0) {
    return {
      ok: false,
      response: jsonError(
        400,
        "invalid_request",
        "request body must be a JSON object",
      ),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(bodyRead.bytes));
  } catch {
    return {
      ok: false,
      response: jsonError(
        400,
        "invalid_request",
        "request body must be valid JSON",
      ),
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      response: jsonError(
        400,
        "invalid_request",
        "request body must be a JSON object",
      ),
    };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

function resolveFactoryName(env: FactoryEnv): string {
  const trimmed = env.FACTORY_NAME?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_FACTORY_NAME;
}

function resolveFactoryChannel(env: FactoryEnv): string {
  const trimmed = env.FACTORY_CHANNEL?.trim().replace(/^\/+|\/+$/g, "");
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_FACTORY_CHANNEL;
}

function resolveBoardName(env: FactoryEnv): string {
  const trimmed = env.BOARD_NAME?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_BOARD_NAME;
}

function resolveSyncMode(env: FactoryEnv): SyncDeliveryMode {
  return env.SYNC_MODE?.trim().toLowerCase() === "inbox" ? "inbox" : "import";
}

function resolveRunnerConfig(env: FactoryEnv): {
  kind: RunnerKind;
  mode: RunnerMode;
} {
  const rawKind = env.RUNNER_KIND?.trim().toLowerCase();
  const kind: RunnerKind = rawKind === "sandbox" ? "sandbox" : "local";
  const rawMode = env.RUNNER_MODE?.trim().toLowerCase();
  const mode: RunnerMode = rawMode === "push" ? "push" : "pull";
  return { kind, mode };
}

/**
 * Validates a remote Boardwalk base URL (`https:` or loopback `http:` only;
 * no credentials, query string, or fragment).
 */
function parseValidatedBoardUrl(raw: string | undefined): string | null {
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

/**
 * Validates an outbound push webhook URL: strictly `https:`, no credentials,
 * no query/fragment, and rejects IPv4/IPv6 literals and internal/metadata hostnames.
 */
function parseValidatedPushUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "169.254.169.254" ||
    host.includes(":") ||
    host.startsWith("[") ||
    IPV4_LITERAL.test(host) ||
    INTERNAL_HOST_SUFFIX.test(host) ||
    !host.includes(".")
  ) {
    return null;
  }
  return parsed.toString().replace(/\/+$/, "");
}

function validateRunnerConfig(env: FactoryEnv): string | null {
  const { kind, mode } = resolveRunnerConfig(env);
  if (kind === "sandbox") {
    if (!env.SANDBOX) {
      return "RUNNER_KIND=sandbox requires a SANDBOX binding";
    }
    return null;
  }
  if (mode === "push") {
    if (!parseValidatedPushUrl(env.RUNNER_PUSH_URL)) {
      return "RUNNER_MODE=push requires a public HTTPS RUNNER_PUSH_URL without IP literals, internal hosts, query strings, fragments, or credentials";
    }
    if ((env.RUNNER_PUSH_SECRET?.trim() ?? "").length === 0) {
      return "RUNNER_MODE=push requires a non-empty RUNNER_PUSH_SECRET";
    }
  }
  return null;
}

function parseChannelMapping(raw: string | undefined): Record<string, string> {
  const trimmed = raw?.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        const result: Record<string, string> = {};
        for (const [k, v] of Object.entries(
          parsed as Record<string, unknown>,
        )) {
          if (
            typeof v === "string" &&
            k.trim().length > 0 &&
            v.trim().length > 0
          ) {
            result[k.trim()] = v.trim();
          }
        }
        return result;
      }
    } catch {
      return {};
    }
  }
  const result: Record<string, string> = {};
  for (const pair of trimmed.split(",")) {
    const eq = pair.indexOf("=");
    if (eq === -1) continue;
    const key = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (key.length > 0 && value.length > 0) {
      result[key] = value;
    }
  }
  return result;
}

function sanitizeChannelSegment(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 64) : "repo";
}

function normalizeWebhookPath(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith("/")
    ? pathname.slice(0, -1)
    : pathname;
}

/**
 * Cheaply validates webhook method, route configuration, and provider signature
 * header syntax BEFORE opening a Durable Object or registering sync keys.
 */
function preflightWebhookRequest(
  request: Request,
  env: FactoryEnv,
):
  | { ok: true; provider: "github" | "github-projects" | "slack" | "linear" }
  | { ok: false; response: Response } {
  const path = normalizeWebhookPath(new URL(request.url).pathname);
  let provider: "github" | "github-projects" | "slack" | "linear" | null = null;
  if (path === "/webhooks/github") provider = "github";
  else if (path === "/webhooks/github-projects") provider = "github-projects";
  else if (path === "/webhooks/slack") provider = "slack";
  else if (path === "/webhooks/linear") provider = "linear";

  if (provider === null) {
    return {
      ok: false,
      response: jsonError(
        404,
        "webhook_not_configured",
        "unknown webhook route",
      ),
    };
  }

  if (request.method !== "POST") {
    return {
      ok: false,
      response: jsonError(405, "method_not_allowed", "method not allowed", {
        allow: "POST",
      }),
    };
  }

  const githubSecret = env.GITHUB_WEBHOOK_SECRET?.trim() ?? "";
  const projectsSecret =
    env.GITHUB_PROJECTS_WEBHOOK_SECRET?.trim() || githubSecret;
  const slackSecret = env.SLACK_SIGNING_SECRET?.trim() ?? "";
  const linearSecret = env.LINEAR_WEBHOOK_SECRET?.trim() ?? "";

  if (provider === "github") {
    if (githubSecret.length === 0) {
      return {
        ok: false,
        response: jsonError(
          404,
          "webhook_not_configured",
          "GITHUB_WEBHOOK_SECRET is not configured",
        ),
      };
    }
    if (
      !hasValidGitHubSignatureFormat(request.headers.get("x-hub-signature-256"))
    ) {
      return {
        ok: false,
        response: jsonError(
          401,
          "invalid_signature",
          "missing or malformed X-Hub-Signature-256 header",
        ),
      };
    }
  } else if (provider === "github-projects") {
    if (projectsSecret.length === 0) {
      return {
        ok: false,
        response: jsonError(
          404,
          "webhook_not_configured",
          "GITHUB_PROJECTS_WEBHOOK_SECRET is not configured",
        ),
      };
    }
    if (
      !hasValidGitHubSignatureFormat(request.headers.get("x-hub-signature-256"))
    ) {
      return {
        ok: false,
        response: jsonError(
          401,
          "invalid_signature",
          "missing or malformed X-Hub-Signature-256 header",
        ),
      };
    }
  } else if (provider === "slack") {
    if (slackSecret.length === 0) {
      return {
        ok: false,
        response: jsonError(
          404,
          "webhook_not_configured",
          "SLACK_SIGNING_SECRET is not configured",
        ),
      };
    }
    if (
      !hasValidSlackHeaders(
        request.headers.get("x-slack-request-timestamp"),
        request.headers.get("x-slack-signature"),
      )
    ) {
      return {
        ok: false,
        response: jsonError(
          401,
          "invalid_signature",
          "missing or malformed Slack signature headers",
        ),
      };
    }
  } else if (provider === "linear") {
    if (linearSecret.length === 0) {
      return {
        ok: false,
        response: jsonError(
          404,
          "webhook_not_configured",
          "LINEAR_WEBHOOK_SECRET is not configured",
        ),
      };
    }
    if (
      !hasValidLinearSignatureFormat(request.headers.get("linear-signature"))
    ) {
      return {
        ok: false,
        response: jsonError(
          401,
          "invalid_signature",
          "missing or malformed Linear-Signature header",
        ),
      };
    }
  }

  return { ok: true, provider };
}

/**
 * Minimal workerd-native HTTP Board adapter for deployments pointing at a
 * remote Boardwalk Worker (`BOARD_URL` + `BOARD_TOKEN`) without a local DO binding.
 */
function createRemoteFactoryBoard(
  baseUrl: string,
  token: string,
  fetchFn: FetchLike,
): Board {
  const reqJson = async <T>(
    path: string,
    init: { method?: string; body?: unknown; signal?: AbortSignal } = {},
  ): Promise<T> => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: "application/json",
    };
    let body: string | undefined;
    if (init.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(init.body);
    }
    const res = await fetchFn(`${baseUrl}${path}`, {
      method: init.method ?? "GET",
      headers,
      redirect: "manual",
      signal: combineTimeoutSignal(init.signal),
      ...(body !== undefined ? { body } : {}),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let code = "upstream_error";
      let message = text.slice(0, 200) || `HTTP ${res.status}`;
      try {
        const parsed = JSON.parse(text) as {
          error?: { code?: unknown; message?: unknown };
        };
        if (typeof parsed.error?.code === "string") code = parsed.error.code;
        if (typeof parsed.error?.message === "string") {
          message = parsed.error.message;
        }
      } catch {
        // Non-JSON error body.
      }
      throw new HttpError(res.status, code, message);
    }
    return (await res.json()) as T;
  };

  const makeHeldTask = (
    id: string,
    proof: { epoch: number; token: string },
  ): HeldTask => ({
    async renew(lease?: number): Promise<ClaimedTask> {
      const res = await reqJson<{ task: MessageView; claim: TaskClaim }>(
        `/tasks/${encodeURIComponent(id)}/renew`,
        {
          method: "POST",
          body: {
            epoch: proof.epoch,
            token: proof.token,
            ...(lease !== undefined ? { lease } : {}),
          },
        },
      );
      return {
        ...res.claim,
        task: res.task,
        ...makeHeldTask(id, {
          epoch: res.claim.epoch,
          token: res.claim.token,
        }),
      };
    },
    async release(): Promise<MessageView> {
      const res = await reqJson<{ task?: MessageView } & MessageView>(
        `/tasks/${encodeURIComponent(id)}/release`,
        {
          method: "POST",
          body: { epoch: proof.epoch, token: proof.token },
        },
      );
      return res.task ?? res;
    },
    async complete(result?: string): Promise<MessageView> {
      const res = await reqJson<{ task?: MessageView } & MessageView>(
        `/tasks/${encodeURIComponent(id)}/complete`,
        {
          method: "POST",
          body: {
            epoch: proof.epoch,
            token: proof.token,
            ...(result !== undefined ? { result } : {}),
          },
        },
      );
      return res.task ?? res;
    },
    async fail(reason: string): Promise<MessageView> {
      const res = await reqJson<{ task?: MessageView } & MessageView>(
        `/tasks/${encodeURIComponent(id)}/fail`,
        {
          method: "POST",
          body: { epoch: proof.epoch, token: proof.token, reason },
        },
      );
      return res.task ?? res;
    },
    async block(
      reason: string,
      opts?: { kind?: string },
    ): Promise<MessageView> {
      const res = await reqJson<{ task?: MessageView } & MessageView>(
        `/tasks/${encodeURIComponent(id)}/block`,
        {
          method: "POST",
          body: {
            epoch: proof.epoch,
            token: proof.token,
            reason,
            ...(opts?.kind ? { kind: opts.kind } : {}),
          },
        },
      );
      return res.task ?? res;
    },
  });

  const remote = {
    url: baseUrl,
    me: () => reqJson("/me"),
    watchers: async () =>
      (await reqJson<{ watchers: unknown[] }>("/watchers")).watchers,
    register: (input: unknown) =>
      reqJson("/watchers", { method: "POST", body: input }),
    inboxPush: (key: string, events: unknown[]) =>
      reqJson(`/inbox/${encodeURIComponent(key)}`, {
        method: "POST",
        body: { events },
      }),
    syncFind: (query: Record<string, string | undefined>) => {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) params.set(k, v);
      }
      return reqJson(`/sync/find?${params.toString()}`);
    },
    syncImport: (body: unknown) =>
      reqJson("/sync/imports", { method: "POST", body }),
    post: async (channel: string, input: string | Record<string, unknown>) => {
      const body =
        typeof input === "string"
          ? { channel, text: input }
          : { channel, ...input };
      const res = await reqJson<{ message: MessageView }>("/messages", {
        method: "POST",
        body,
      });
      return res.message;
    },
    reply: async (id: string, input: string | Record<string, unknown>) => {
      const body =
        typeof input === "string"
          ? { re: id, text: input }
          : { re: id, ...input };
      const res = await reqJson<{ message: MessageView }>("/messages", {
        method: "POST",
        body,
      });
      return res.message;
    },
    label: (id: string, change: unknown) =>
      reqJson(`/messages/${encodeURIComponent(id)}/labels`, {
        method: "POST",
        body: change,
      }),
    thread: (id: string) =>
      reqJson<ThreadView>(`/messages/${encodeURIComponent(id)}`),
    threads: (query: Record<string, unknown> = {}) => {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined) continue;
        if (
          k === "label" &&
          typeof v === "object" &&
          v !== null &&
          !Array.isArray(v)
        ) {
          for (const [lk, lv] of Object.entries(v as Record<string, string>)) {
            params.append("label", `${lk}=${lv}`);
          }
        } else if (Array.isArray(v)) {
          for (const item of v) params.append(k, String(item));
        } else {
          params.set(k, String(v));
        }
      }
      const qs = params.toString();
      return reqJson(`/threads${qs ? `?${qs}` : ""}`);
    },
    tasks: {
      list: (query: Record<string, unknown> = {}) => {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(query)) {
          if (v === undefined) continue;
          if (
            k === "label" &&
            typeof v === "object" &&
            v !== null &&
            !Array.isArray(v)
          ) {
            for (const [lk, lv] of Object.entries(
              v as Record<string, string>,
            )) {
              params.append("label", `${lk}=${lv}`);
            }
          } else {
            params.set(k, String(v));
          }
        }
        const qs = params.toString();
        return reqJson<TasksPage>(`/tasks${qs ? `?${qs}` : ""}`);
      },
      create: (
        target: string | { re: string },
        input: string | Record<string, unknown> = {},
      ) => {
        const base =
          typeof target === "string" ? { channel: target } : { re: target.re };
        const extra = typeof input === "string" ? { text: input } : input;
        return reqJson<{ task: MessageView }>("/tasks", {
          method: "POST",
          body: { ...base, ...extra },
        });
      },
      claim: async (
        target: string | Record<string, unknown>,
        opts?: { lease?: number; token?: string; signal?: AbortSignal },
      ): Promise<ClaimedTask | null> => {
        if (typeof target === "string") {
          const res = await reqJson<{ task: MessageView; claim: TaskClaim }>(
            `/tasks/${encodeURIComponent(target)}/claim`,
            {
              method: "POST",
              body: {
                ...(opts?.lease !== undefined ? { lease: opts.lease } : {}),
                ...(opts?.token !== undefined ? { token: opts.token } : {}),
              },
              signal: opts?.signal,
            },
          );
          return {
            ...res.claim,
            task: res.task,
            ...makeHeldTask(target, {
              epoch: res.claim.epoch,
              token: res.claim.token,
            }),
          };
        }
        const res = await reqJson<{
          task: MessageView | null;
          claim?: TaskClaim;
        }>("/tasks/claim", {
          method: "POST",
          body: target,
          signal: opts?.signal,
        });
        if (!res.task || !res.claim) return null;
        return {
          ...res.claim,
          task: res.task,
          ...makeHeldTask(res.task.id, {
            epoch: res.claim.epoch,
            token: res.claim.token,
          }),
        };
      },
      held: (id: string, proof: { epoch: number; token: string }): HeldTask =>
        makeHeldTask(id, proof),
      block: async (id: string, reason: string, opts?: { kind?: string }) => {
        const res = await reqJson<{ task?: MessageView } & MessageView>(
          `/tasks/${encodeURIComponent(id)}/block`,
          {
            method: "POST",
            body: { reason, ...(opts?.kind ? { kind: opts.kind } : {}) },
          },
        );
        return res.task ?? res;
      },
      unblock: async (id: string) => {
        const res = await reqJson<{ task?: MessageView } & MessageView>(
          `/tasks/${encodeURIComponent(id)}/unblock`,
          { method: "POST" },
        );
        return res.task ?? res;
      },
      reopen: async (id: string) => {
        const res = await reqJson<{ task?: MessageView } & MessageView>(
          `/tasks/${encodeURIComponent(id)}/reopen`,
          { method: "POST" },
        );
        return res.task ?? res;
      },
      cancel: async (id: string, reason: string) => {
        const res = await reqJson<{ task?: MessageView } & MessageView>(
          `/tasks/${encodeURIComponent(id)}/cancel`,
          { method: "POST", body: { reason } },
        );
        return res.task ?? res;
      },
    },
  };

  return remote as unknown as Board;
}

async function listReadyTasksForChannel(
  team: Board,
  channel: string,
): Promise<MessageView[]> {
  const results: MessageView[] = [];
  const seen = new Set<string>();
  let after: string | undefined;

  for (let pageIndex = 0; pageIndex < MAX_PAGINATION_PAGES; pageIndex += 1) {
    const page = await team.tasks.list({
      channel,
      state: "ready",
      limit: PAGE_LIMIT,
      ...(after ? { after } : {}),
    });
    for (const item of page.tasks) {
      if (seen.has(item.message.id)) continue;
      seen.add(item.message.id);
      results.push(item.message);
    }
    if (
      page.tasks.length < PAGE_LIMIT ||
      !page.cursor ||
      page.cursor === after
    ) {
      break;
    }
    after = page.cursor;
  }
  return results;
}

async function listAllFactoryReadyTasks(
  team: Board,
  factoryChannel: string,
): Promise<MessageView[]> {
  const [rootReady, subReady] = await Promise.all([
    listReadyTasksForChannel(team, factoryChannel),
    listReadyTasksForChannel(team, `${factoryChannel}/`),
  ]);
  const seen = new Set<string>();
  const combined: MessageView[] = [];
  for (const msg of [...rootReady, ...subReady]) {
    if (seen.has(msg.id)) continue;
    seen.add(msg.id);
    combined.push(msg);
  }
  return combined;
}

/** Dispatches a factory task/thread to the active pluggable runner. */
export async function dispatchFactoryTask(
  env: FactoryEnv,
  payload: {
    taskId: string;
    channel: string;
    boardUrl: string;
    text?: string;
    repo?: string;
    source: "api" | "cron";
  },
  options: { fetchFn: FetchLike; now: () => number; signal?: AbortSignal },
): Promise<RunnerDispatchResult> {
  const { kind, mode } = resolveRunnerConfig(env);

  if (kind === "sandbox") {
    if (!env.SANDBOX) {
      return {
        kind,
        mode,
        dispatched: false,
        detail:
          "RUNNER_KIND=sandbox selected but no SANDBOX binding is configured",
      };
    }
    const stub = env.SANDBOX.get(
      env.SANDBOX.idFromName(`factory-${payload.taskId}`),
    );
    const response = await stub.fetch(
      "https://sandbox.internal/factory/dispatch",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-boardwalk-event": "factory.dispatch",
        },
        body: JSON.stringify(payload),
        redirect: "manual",
        signal: combineTimeoutSignal(options.signal),
      },
    );
    await response.body?.cancel().catch(() => {});
    return {
      kind,
      mode,
      dispatched: response.ok,
      status: response.status,
      detail: response.ok
        ? "dispatched task to Cloudflare Sandbox binding"
        : `sandbox dispatch returned HTTP ${response.status}`,
    };
  }

  if (mode === "pull") {
    return {
      kind: "local",
      mode: "pull",
      dispatched: false,
      detail:
        "queued on Boardwalk DO for outbound local coding agents (zero inbound ports)",
    };
  }

  const pushUrl = parseValidatedPushUrl(env.RUNNER_PUSH_URL);
  if (!pushUrl) {
    throw new Error(
      "RUNNER_MODE=push requires a public HTTPS RUNNER_PUSH_URL without IP literals, internal hosts, query strings, fragments, or credentials",
    );
  }
  const secret = env.RUNNER_PUSH_SECRET?.trim() ?? "";
  if (secret.length === 0) {
    throw new Error("RUNNER_MODE=push requires a non-empty RUNNER_PUSH_SECRET");
  }

  const timestamp = String(Math.floor(options.now() / 1000));
  const body = JSON.stringify({
    event: "factory.dispatch",
    timestamp,
    ...payload,
  });
  const sigHex = await computeHmacSha256Hex(secret, `${timestamp}.${body}`);

  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-boardwalk-event": "factory.dispatch",
    "x-boardwalk-timestamp": timestamp,
    "x-boardwalk-signature-256": `sha256=${sigHex}`,
  };
  const cfClientId = env.RUNNER_CF_ACCESS_CLIENT_ID?.trim();
  const cfClientSecret = env.RUNNER_CF_ACCESS_CLIENT_SECRET?.trim();
  if (cfClientId && cfClientSecret) {
    headers["CF-Access-Client-Id"] = cfClientId;
    headers["CF-Access-Client-Secret"] = cfClientSecret;
  }

  const response = await options.fetchFn(pushUrl, {
    method: "POST",
    headers,
    body,
    redirect: "manual",
    signal: combineTimeoutSignal(options.signal),
  });
  await response.body?.cancel().catch(() => {});
  return {
    kind: "local",
    mode: "push",
    dispatched: response.ok,
    status: response.status,
    detail: response.ok
      ? "pushed signed factory.dispatch webhook to local runner"
      : `push webhook returned HTTP ${response.status}`,
  };
}

function buildChecklist(
  env: FactoryEnv,
  runner: { kind: RunnerKind; mode: RunnerMode },
): SetupChecklistItem[] {
  const hasAuth = Boolean(
    env.BOARD_TOKEN?.trim() ||
    (env.CF_ACCESS_TEAM_DOMAIN?.trim() && env.CF_ACCESS_AUD?.trim()),
  );
  // Match resolveBoard precedence: UPSTREAM_BOARD_URL > BOARD > BOARD_URL
  const explicitRemote = parseValidatedBoardUrl(env.UPSTREAM_BOARD_URL);
  const fallbackRemote =
    env.BOARD === undefined ? parseValidatedBoardUrl(env.BOARD_URL) : null;
  const hasBoard = Boolean(explicitRemote || env.BOARD || fallbackRemote);
  const boardDetail = explicitRemote
    ? `Remote Boardwalk (${explicitRemote})`
    : env.BOARD
      ? `Local Durable Object (${resolveBoardName(env)})`
      : fallbackRemote
        ? `Remote Boardwalk (${fallbackRemote})`
        : "Bind BOARD Durable Object or set a valid HTTPS BOARD_URL";

  const hasGitHubWebhook = Boolean(env.GITHUB_WEBHOOK_SECRET?.trim());
  const hasProjectsWebhook = Boolean(
    env.GITHUB_PROJECTS_WEBHOOK_SECRET?.trim() ||
    env.GITHUB_WEBHOOK_SECRET?.trim(),
  );
  const hasProjectsOutbound = Boolean(
    env.GITHUB_TOKEN?.trim() && env.GITHUB_PROJECT_ID?.trim(),
  );
  const hasSlack = Boolean(env.SLACK_SIGNING_SECRET?.trim());
  const hasLinear = Boolean(env.LINEAR_WEBHOOK_SECRET?.trim());
  const runnerReady = validateRunnerConfig(env) === null;

  return [
    {
      id: "auth",
      label: "Layered authentication (BOARD_TOKEN / Cloudflare Access)",
      ready: hasAuth,
      detail: hasAuth
        ? "Fail-closed authentication active"
        : "Set BOARD_TOKEN or CF_ACCESS_TEAM_DOMAIN + CF_ACCESS_AUD",
    },
    {
      id: "board",
      label: "Boardwalk storage (BOARD DO or remote BOARD_URL)",
      ready: hasBoard,
      detail: boardDetail,
    },
    {
      id: "github",
      label: "GitHub Issues & PRs sync (/webhooks/github)",
      ready: hasGitHubWebhook,
      detail: hasGitHubWebhook
        ? "Configured"
        : "Optional: set GITHUB_WEBHOOK_SECRET",
    },
    {
      id: "github-projects",
      label:
        "GitHub Projects v2 sync (/webhooks/github-projects + /api/sync-project)",
      ready: hasProjectsWebhook && hasProjectsOutbound,
      detail:
        hasProjectsWebhook && hasProjectsOutbound
          ? "Bidirectional webhook + GraphQL sync ready"
          : "Optional: set GITHUB_PROJECTS_WEBHOOK_SECRET, GITHUB_TOKEN, and GITHUB_PROJECT_ID",
    },
    {
      id: "slack",
      label: "Slack Events sync (/webhooks/slack)",
      ready: hasSlack,
      detail: hasSlack
        ? "Configured"
        : "Optional: set SLACK_SIGNING_SECRET and FACTORY_SLACK_CHANNELS",
    },
    {
      id: "linear",
      label: "Linear sync (/webhooks/linear)",
      ready: hasLinear,
      detail: hasLinear
        ? "Configured"
        : "Optional: set LINEAR_WEBHOOK_SECRET and FACTORY_LINEAR_TEAMS",
    },
    {
      id: "runner",
      label: `Agent runner (${runner.kind}/${runner.mode})`,
      ready: runnerReady,
      detail: runnerReady
        ? runner.kind === "local" && runner.mode === "pull"
          ? "$0 outbound pull mode active (zero inbound ports)"
          : `${runner.kind}/${runner.mode} ready`
        : "Configure RUNNER_PUSH_URL + RUNNER_PUSH_SECRET (push) or SANDBOX binding",
    },
  ];
}

function renderLauncherMarkdown(options: {
  factoryName: string;
  factoryChannel: string;
  boardUrl: string;
  checklist: readonly SetupChecklistItem[];
  readyTaskCount: number;
}): string {
  const lines = options.checklist.map(
    (item) =>
      `- [${item.ready ? "x" : " "}] **${item.label}** — ${item.detail}`,
  );
  return `# 🏖️ Boardwalk Factory 🌊 — ${options.factoryName}

Cloudflare-native coding factory coordinating GitHub Issues/PRs, GitHub Projects v2, Slack, Linear, and pluggable agent runners over \`boardwalk-cf\`.

## Setup checklist

${lines.join("\n")}

## Endpoints

- \`POST /webhooks/github\` — GitHub Issues & Pull Requests webhook
- \`POST /webhooks/github-projects\` — GitHub Projects v2 \`projects_v2_item\` status sync
- \`POST /webhooks/slack\` — Slack Events API webhook
- \`POST /webhooks/linear\` — Linear webhook
- \`POST /api/dispatch\` — Create or dispatch a thread/task to the configured runner
- \`POST /api/sync-project\` — Push a Boardwalk task state to GitHub Projects v2
- \`GET /index.md\` — This machine-readable launcher checklist

## Queue status

- Board URL: \`${options.boardUrl}\`
- Factory channel prefix: \`${options.factoryChannel}/\`
- Ready tasks waiting: **${options.readyTaskCount}**
`;
}

function renderLauncherHtml(options: {
  factoryName: string;
  factoryChannel: string;
  runner: { kind: RunnerKind; mode: RunnerMode };
  checklist: readonly SetupChecklistItem[];
  readyTaskCount: number;
}): string {
  const itemsHtml = options.checklist
    .map(
      (item) => `<li class="${item.ready ? "ok" : "todo"}">
  <span class="dot">${item.ready ? "✓" : "○"}</span>
  <div>
    <strong>${escapeHtml(item.label)}</strong>
    <div class="detail">${escapeHtml(item.detail)}</div>
  </div>
</li>`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>🏖️ Boardwalk Factory 🌊 — ${escapeHtml(options.factoryName)}</title>
<style>
  :root {
    --bg: #faf6ee; --fg: #1b2a38; --muted: #556b7a; --border: #e5dac6;
    --card: #ffffff; --badge-bg: #e4f3f6; --badge-fg: #0b5d73; --ok: #137333; --accent: #0f7a94;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #111921; --fg: #e8eff5; --muted: #93a7b8; --border: #223242;
      --card: #16212b; --badge-bg: #16303d; --badge-fg: #7dd3e8; --ok: #6dd58c; --accent: #5ec2db;
    }
  }
  body { margin: 0; font: 14px/1.5 system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--fg); }
  header { display: flex; justify-content: space-between; align-items: center; padding: 0.9rem 1.4rem; border-bottom: 1px solid var(--border); }
  main { max-width: 58rem; margin: 1.5rem auto; padding: 0 1.25rem; }
  .brand { font-weight: 700; font-size: 1.05rem; }
  .pill { display: inline-block; padding: 0.12rem 0.55rem; border-radius: 999px; background: var(--badge-bg); color: var(--badge-fg); font-size: 12px; font-weight: 600; }
  ul { list-style: none; padding: 0; margin: 1rem 0; background: var(--card); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
  li { display: flex; gap: 0.75rem; padding: 0.75rem 1rem; border-bottom: 1px solid var(--border); }
  li:last-child { border-bottom: none; }
  .dot { font-weight: 700; width: 1.25rem; text-align: center; }
  .ok .dot { color: var(--ok); }
  .todo .dot { color: var(--muted); }
  .detail { color: var(--muted); font-size: 13px; }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
</style>
</head>
<body>
<header>
  <div class="brand">🏖️ Boardwalk Factory 🌊 <span class="pill">${escapeHtml(options.factoryName)}</span></div>
  <div>
    <span class="pill">${escapeHtml(options.runner.kind)}/${escapeHtml(options.runner.mode)}</span>
    <span class="pill">${options.readyTaskCount} ready</span>
    <a href="/index.md">index.md</a>
  </div>
</header>
<main>
  <h1>Factory Setup &amp; Status ☀️</h1>
  <p>Channel prefix: <code>${escapeHtml(options.factoryChannel)}/</code></p>
  <ul>
    ${itemsHtml}
  </ul>
</main>
</body>
</html>`;
}

/**
 * Labels a task as dispatched before its runner hears of it, so a cron that
 * runs while the dispatch is in flight does not send it again. The labels come
 * off when no runner took it.
 */
async function stampAndDispatchTask(
  team: Board,
  env: FactoryEnv,
  payload: Parameters<typeof dispatchFactoryTask>[1],
  options: Parameters<typeof dispatchFactoryTask>[2],
): Promise<RunnerDispatchResult> {
  const { kind, mode } = resolveRunnerConfig(env);
  if (kind === "local" && mode === "pull") {
    return dispatchFactoryTask(env, payload, options);
  }
  await team.label(payload.taskId, {
    set: {
      "factory.dispatched": "true",
      "factory.dispatched_at": new Date(options.now()).toISOString(),
    },
  });
  let taken = false;
  try {
    const result = await dispatchFactoryTask(env, payload, options);
    taken = result.dispatched;
    return result;
  } finally {
    if (!taken) {
      await team
        .label(payload.taskId, {
          unset: ["factory.dispatched", "factory.dispatched_at"],
        })
        .catch(() => {});
    }
  }
}

function prefersHtml(request: Request): boolean {
  const accept = request.headers.get("accept") ?? "";
  return accept.includes("text/html");
}

function isDispatchStale(
  msg: MessageView,
  nowMs: number,
  ttlMs: number = STALE_DISPATCH_TTL_MS,
): boolean {
  if (msg.labels["factory.dispatched"] !== "true") return true;
  const raw = msg.labels["factory.dispatched_at"];
  if (!raw) return true;
  const dispatchedMs = Date.parse(raw);
  if (!Number.isFinite(dispatchedMs)) return true;
  return nowMs - dispatchedMs >= ttlMs;
}

/**
 * Creates the standalone Boardwalk Coding Factory Worker (`fetch` + `scheduled`).
 */
export function createFactoryWorker(options: FactoryWorkerOptions = {}): {
  fetch: (request: Request, env: FactoryEnv) => Promise<Response>;
  scheduled: (
    controller: ScheduledControllerLike,
    env: FactoryEnv,
    ctx?: ExecutionContextLike,
  ) => Promise<FactoryCronSummary>;
} {
  const fetchFn: FetchLike =
    options.fetch ??
    ((input: string | URL | Request, init?: RequestInit) =>
      globalThis.fetch(input, init));
  const githubFetch: FetchLike = options.githubFetch ?? fetchFn;
  const now = options.now ?? Date.now;
  // Isolate-level cache of already-registered sync keys per board target so
  // repeated webhook deliveries do not re-call `board.register()` on every request.
  const registeredSyncKeysByBoard = new Map<string, Set<string>>();

  const resolveBoard = (
    env: FactoryEnv,
    publicOrigin: string,
    authenticate: ReturnType<typeof createLayeredAuthenticator>,
  ): {
    team: Board;
    isLocalDo: boolean;
    publicBoardUrl: string;
    cacheKey: string;
  } => {
    const explicitRemoteRaw = env.UPSTREAM_BOARD_URL?.trim();
    if (
      explicitRemoteRaw &&
      parseValidatedBoardUrl(explicitRemoteRaw) === null
    ) {
      throw new Error(
        "UPSTREAM_BOARD_URL must be an HTTPS URL (or loopback HTTP) with no query string, fragment, or credentials",
      );
    }
    const explicitRemote = parseValidatedBoardUrl(explicitRemoteRaw);
    const remoteUrl =
      explicitRemote ??
      (env.BOARD === undefined ? parseValidatedBoardUrl(env.BOARD_URL) : null);

    if (remoteUrl !== null) {
      const token =
        env.UPSTREAM_BOARD_TOKEN?.trim() || env.BOARD_TOKEN?.trim() || "";
      if (token.length === 0) {
        throw new Error(
          "Remote BOARD_URL requires BOARD_TOKEN or UPSTREAM_BOARD_TOKEN",
        );
      }
      return {
        team: createRemoteFactoryBoard(remoteUrl, token, fetchFn),
        isLocalDo: false,
        publicBoardUrl: remoteUrl,
        cacheKey: `remote:${remoteUrl}`,
      };
    }

    if (env.BOARD === undefined) {
      throw new Error(
        "Factory requires either a BOARD Durable Object binding or a valid HTTPS BOARD_URL (or loopback HTTP)",
      );
    }

    const boardName = resolveBoardName(env);
    const publicBoardUrl = `${(env.BOARD_URL?.trim() || publicOrigin).replace(/\/+$/, "")}/board`;
    const team = board({
      backend: cf(env.BOARD, {
        name: boardName,
        uploadBaseUrl: publicBoardUrl,
        ...(options.transportFor
          ? { transport: options.transportFor(boardName) }
          : {}),
      }),
      authenticate,
      url: publicBoardUrl,
    });
    return {
      team,
      isLocalDo: true,
      publicBoardUrl,
      cacheKey: `do:${boardName}`,
    };
  };

  const buildWebhookRouter = (
    env: FactoryEnv,
    team: Board,
    boardCacheKey: string,
  ): {
    router: ReturnType<typeof createSyncWebhookRouter>;
    activeImportKeys: string[];
  } => {
    const factoryChannel = resolveFactoryChannel(env);
    const mode = resolveSyncMode(env);
    const repoMap = parseChannelMapping(env.FACTORY_REPO_CHANNELS);
    const slackMap = parseChannelMapping(env.FACTORY_SLACK_CHANNELS);
    const linearMap = parseChannelMapping(env.FACTORY_LINEAR_TEAMS);

    const githubSecret = env.GITHUB_WEBHOOK_SECRET?.trim() ?? "";
    const projectsSecret =
      env.GITHUB_PROJECTS_WEBHOOK_SECRET?.trim() || githubSecret;
    const slackSecret = env.SLACK_SIGNING_SECRET?.trim() ?? "";
    const linearSecret = env.LINEAR_WEBHOOK_SECRET?.trim() ?? "";

    const alreadyRegistered =
      registeredSyncKeysByBoard.get(boardCacheKey) ?? new Set<string>();
    const activeImportKeys: string[] = [];
    if (mode === "import") {
      if (githubSecret.length > 0) activeImportKeys.push("github");
      if (slackSecret.length > 0) activeImportKeys.push("slack");
      if (linearSecret.length > 0) activeImportKeys.push("linear");
    }

    const router = createSyncWebhookRouter({
      basePath: "/webhooks",
      ...(githubSecret.length > 0
        ? {
            github: {
              secret: githubSecret,
              board: team,
              syncKey: "github",
              mode,
              autoRegister: !alreadyRegistered.has("github"),
              channelForRepo: (repo: string) => {
                if (Object.hasOwn(repoMap, repo)) return repoMap[repo];
                if (Object.keys(repoMap).length > 0) return null;
                const repoPart = repo.split("/")[1] ?? repo;
                return `${factoryChannel}/${sanitizeChannelSegment(repoPart)}`;
              },
            },
          }
        : {}),
      ...(projectsSecret.length > 0
        ? {
            githubProjects: {
              secret: projectsSecret,
              board: team,
              ...(env.GITHUB_PROJECT_ID?.trim()
                ? { projectId: env.GITHUB_PROJECT_ID.trim() }
                : {}),
              ...(env.GITHUB_PROJECT_STATUS_FIELD?.trim()
                ? { statusFieldName: env.GITHUB_PROJECT_STATUS_FIELD.trim() }
                : {}),
              ...(env.GITHUB_BOT_LOGIN?.trim()
                ? { botLogin: env.GITHUB_BOT_LOGIN.trim() }
                : {}),
              logChannel: `${factoryChannel}/projects`,
            },
          }
        : {}),
      ...(slackSecret.length > 0
        ? {
            slack: {
              signingSecret: slackSecret,
              board: team,
              syncKey: "slack",
              mode,
              autoRegister: !alreadyRegistered.has("slack"),
              channelForSlackChannel:
                Object.keys(slackMap).length > 0
                  ? slackMap
                  : (id: string) =>
                      `${factoryChannel}/slack-${sanitizeChannelSegment(id)}`,
              now,
            },
          }
        : {}),
      ...(linearSecret.length > 0
        ? {
            linear: {
              secret: linearSecret,
              board: team,
              syncKey: "linear",
              mode,
              autoRegister: !alreadyRegistered.has("linear"),
              channelForTeam:
                Object.keys(linearMap).length > 0
                  ? linearMap
                  : (teamKey: string) =>
                      `${factoryChannel}/linear-${sanitizeChannelSegment(teamKey)}`,
              now,
            },
          }
        : {}),
    });

    return { router, activeImportKeys };
  };

  return {
    async fetch(request: Request, env: FactoryEnv): Promise<Response> {
      const refused = boardUrlRequired(env.BOARD_URL);
      if (refused) return refused;
      const url = new URL(request.url);
      const publicOrigin = url.origin;
      const authenticate = createLayeredAuthenticator({
        boardToken: env.BOARD_TOKEN,
        cfAccessTeamDomain: env.CF_ACCESS_TEAM_DOMAIN,
        cfAccessAud: env.CF_ACCESS_AUD,
        fetch: options.jwksFetch,
        now,
      });

      // 1. Cryptographically signed webhooks (`/webhooks/{github,github-projects,slack,linear}`).
      // Pre-validate method, config, and signature header format BEFORE touching the DO.
      if (url.pathname.startsWith("/webhooks/")) {
        const preflight = preflightWebhookRequest(request, env);
        if (!preflight.ok) {
          await request.body?.cancel().catch(() => {});
          return preflight.response;
        }
        let resolved: ReturnType<typeof resolveBoard>;
        try {
          resolved = resolveBoard(env, publicOrigin, authenticate);
        } catch (error) {
          return jsonError(
            503,
            "not_configured",
            error instanceof Error
              ? error.message
              : "Factory board not configured",
          );
        }
        const { router, activeImportKeys } = buildWebhookRouter(
          env,
          resolved.team,
          resolved.cacheKey,
        );
        const webhookResponse = await router(request);
        if (webhookResponse !== null) {
          if (webhookResponse.ok && activeImportKeys.length > 0) {
            let cached = registeredSyncKeysByBoard.get(resolved.cacheKey);
            if (!cached) {
              cached = new Set<string>();
              registeredSyncKeysByBoard.set(resolved.cacheKey, cached);
            }
            for (const key of activeImportKeys) {
              cached.add(key);
            }
          }
          return webhookResponse;
        }
        return jsonError(
          404,
          "webhook_not_configured",
          "webhook route not found or signing secret not configured",
        );
      }

      // 2. Fail-closed layered auth on all non-webhook routes.
      const authResult = await authenticate({
        audience: env.BOARD_URL?.trim() || publicOrigin,
        headers: request.headers,
      });
      if (authResult instanceof Response) return authResult;
      const principal: AuthenticatedPrincipal = authResult;

      let resolved: ReturnType<typeof resolveBoard>;
      try {
        resolved = resolveBoard(env, publicOrigin, authenticate);
      } catch (error) {
        return jsonError(
          503,
          "not_configured",
          error instanceof Error
            ? error.message
            : "Factory board not configured",
        );
      }
      const { team, isLocalDo, publicBoardUrl } = resolved;
      const factoryName = resolveFactoryName(env);
      const factoryChannel = resolveFactoryChannel(env);
      const runner = resolveRunnerConfig(env);

      // Optional single-Worker convenience: expose local DO Board API under `/board/*`
      // with same-origin CSRF enforcement on cookie-authenticated mutations.
      if (
        isLocalDo &&
        (url.pathname === "/board" || url.pathname.startsWith("/board/"))
      ) {
        const csrfDenied = checkCookieCsrf(request, principal);
        if (csrfDenied) return csrfDenied;
        const stripped = url.pathname.slice("/board".length) || "/";
        const rewritten = new URL(request.url);
        rewritten.pathname = stripped;
        return team.fetch(new Request(rewritten, request));
      }

      // Every remaining route is a control route acting through the Worker's
      // privileged board handle: require an un-narrowed, same-origin caller
      // holding `manage` on `*`.
      const guardDenied = checkControlRequestGuards(request, principal);
      if (guardDenied !== null) return guardDenied;
      const authzDenied = await authorizeControl(
        request,
        principal,
        isLocalDo ? team : null,
      );
      if (authzDenied !== null) return authzDenied;

      // 3. GET / and GET /index.md — live launcher & setup checklist with content negotiation.
      if (url.pathname === "/" || url.pathname === "/index.md") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return jsonError(405, "method_not_allowed", "method not allowed");
        }
        const checklist = buildChecklist(env, runner);
        let readyTaskCount: number;
        try {
          const readyTasks = await listAllFactoryReadyTasks(
            team,
            factoryChannel,
          );
          readyTaskCount = readyTasks.length;
        } catch {
          readyTaskCount = 0;
        }

        const serveHtml = url.pathname === "/" && prefersHtml(request);
        if (serveHtml) {
          const html = renderLauncherHtml({
            factoryName,
            factoryChannel,
            runner,
            checklist,
            readyTaskCount,
          });
          return new Response(request.method === "HEAD" ? null : html, {
            status: 200,
            headers: {
              ...SECURITY_HEADERS,
              "content-type": "text/html; charset=utf-8",
              "content-security-policy": FACTORY_CSP,
            },
          });
        }

        const md = renderLauncherMarkdown({
          factoryName,
          factoryChannel,
          boardUrl: publicBoardUrl,
          checklist,
          readyTaskCount,
        });
        return new Response(request.method === "HEAD" ? null : md, {
          status: 200,
          headers: {
            ...SECURITY_HEADERS,
            "content-type": "text/markdown; charset=utf-8",
          },
        });
      }

      // 4. POST /api/dispatch — dispatch a thread/task to the active runner.
      if (url.pathname === "/api/dispatch") {
        if (request.method !== "POST") {
          return jsonError(405, "method_not_allowed", "method not allowed");
        }
        const csrfDenied = checkCookieCsrf(request, principal);
        if (csrfDenied) return csrfDenied;

        const parsedBody = await readBoundedJsonObject(request);
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.value;

        // Pre-validate runner config BEFORE creating or promoting any task.
        const runnerConfigError = validateRunnerConfig(env);
        if (runnerConfigError !== null) {
          return jsonError(503, "not_configured", runnerConfigError);
        }

        const existingId =
          typeof body.threadId === "string" && body.threadId.trim().length > 0
            ? body.threadId.trim()
            : typeof body.taskId === "string" && body.taskId.trim().length > 0
              ? body.taskId.trim()
              : null;

        let taskMessage: MessageView;
        try {
          if (existingId !== null) {
            const thread = await team.thread(existingId);
            if (thread.message.task) {
              taskMessage = thread.message;
              if (!OPEN_TASK_STATES.has(thread.message.task.state)) {
                return jsonError(
                  409,
                  "task_not_open",
                  `task ${existingId} is ${thread.message.task.state} and cannot be dispatched`,
                );
              }
            } else {
              const promoted = await team.tasks.create({
                re: thread.message.id,
              });
              taskMessage = promoted.task;
            }
          } else {
            const text = typeof body.text === "string" ? body.text.trim() : "";
            if (text.length === 0) {
              return jsonError(
                400,
                "invalid_request",
                "provide either threadId/taskId or a non-empty text field",
              );
            }
            const channel =
              typeof body.channel === "string" && body.channel.trim().length > 0
                ? body.channel.trim()
                : factoryChannel;
            const labels: Record<string, string> = {};
            if (
              typeof body.labels === "object" &&
              body.labels !== null &&
              !Array.isArray(body.labels)
            ) {
              for (const [k, v] of Object.entries(
                body.labels as Record<string, unknown>,
              )) {
                if (typeof v === "string") labels[k] = v;
              }
            }
            if (typeof body.repo === "string" && body.repo.trim().length > 0) {
              labels["github.repo"] = body.repo.trim();
            }
            const created = await team.tasks.create(channel, {
              text,
              ...(Object.keys(labels).length > 0 ? { labels } : {}),
            });
            taskMessage = created.task;
          }
        } catch (error) {
          return boardErrorResponse(error);
        }

        let dispatch: RunnerDispatchResult;
        try {
          dispatch = await stampAndDispatchTask(
            team,
            env,
            {
              taskId: taskMessage.id,
              channel: taskMessage.channel,
              boardUrl: publicBoardUrl,
              text: taskMessage.text,
              repo:
                typeof body.repo === "string"
                  ? body.repo.trim()
                  : taskMessage.labels["github.repo"],
              source: "api",
            },
            { fetchFn, now, signal: request.signal },
          );
        } catch (error) {
          if (error instanceof HttpError || error instanceof BoardError) {
            return boardErrorResponse(error);
          }
          return jsonError(
            502,
            "runner_dispatch_failed",
            error instanceof Error
              ? error.message
              : "failed to dispatch task to runner",
          );
        }

        return Response.json(
          {
            ok: true,
            taskId: taskMessage.id,
            channel: taskMessage.channel,
            state: taskMessage.task?.state ?? "ready",
            dispatch,
          },
          {
            status: existingId !== null ? 200 : 201,
            headers: SECURITY_HEADERS,
          },
        );
      }

      // 5. POST /api/sync-project — push a Boardwalk task's state to GitHub Projects v2.
      if (url.pathname === "/api/sync-project") {
        if (request.method !== "POST") {
          return jsonError(405, "method_not_allowed", "method not allowed");
        }
        const csrfDenied = checkCookieCsrf(request, principal);
        if (csrfDenied) return csrfDenied;

        const githubToken = env.GITHUB_TOKEN?.trim() ?? "";
        if (githubToken.length === 0) {
          return jsonError(
            503,
            "not_configured",
            "GITHUB_TOKEN secret is required to sync tasks to GitHub Projects v2",
          );
        }

        const parsedBody = await readBoundedJsonObject(request);
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.value;

        const taskId =
          typeof body.taskId === "string" ? body.taskId.trim() : "";
        const projectId =
          (typeof body.projectId === "string" ? body.projectId.trim() : "") ||
          env.GITHUB_PROJECT_ID?.trim() ||
          "";
        if (taskId.length === 0) {
          return jsonError(400, "invalid_request", "taskId is required");
        }
        if (projectId.length === 0) {
          return jsonError(
            400,
            "invalid_request",
            "projectId is required (pass in body or set GITHUB_PROJECT_ID)",
          );
        }

        let thread: ThreadView;
        try {
          thread = await team.thread(taskId);
        } catch (error) {
          return boardErrorResponse(error);
        }
        if (!thread.message.task) {
          return jsonError(
            400,
            "not_a_task",
            `message ${taskId} is not a Boardwalk task`,
          );
        }

        const client = new GitHubProjectsClient({
          token: githubToken,
          fetch: githubFetch,
        });

        try {
          const result = await syncTaskToGitHubProject({
            client,
            projectId,
            task: thread.message.task,
            labels: thread.message.labels,
            itemId:
              typeof body.itemId === "string" ? body.itemId.trim() : undefined,
            contentId:
              typeof body.contentId === "string"
                ? body.contentId.trim()
                : undefined,
            statusFieldName:
              (typeof body.statusFieldName === "string"
                ? body.statusFieldName.trim()
                : "") ||
              env.GITHUB_PROJECT_STATUS_FIELD?.trim() ||
              undefined,
            board: team,
            messageId: thread.message.id,
          });
          return Response.json(
            {
              ok: true,
              taskId,
              projectId,
              sync: result,
            },
            { status: 200, headers: SECURITY_HEADERS },
          );
        } catch (error) {
          if (error instanceof GitHubGraphQLError) {
            return jsonError(
              error.status >= 400 && error.status <= 599 ? error.status : 502,
              "github_graphql_error",
              error.message,
            );
          }
          if (error instanceof HttpError || error instanceof BoardError) {
            return boardErrorResponse(error);
          }
          return jsonError(
            400,
            "sync_failed",
            "failed to sync task to GitHub Projects v2; provide itemId or contentId and check the project's status field",
          );
        }
      }

      return jsonError(404, "not_found", "not found");
    },

    async scheduled(
      _controller: ScheduledControllerLike,
      env: FactoryEnv,
      _ctx?: ExecutionContextLike,
    ): Promise<FactoryCronSummary> {
      if (boardUrlRequired(env.BOARD_URL)) {
        console.error(
          "boardwalk-factory: BOARD_URL is not set, so scheduled dispatch is skipped",
        );
        return {
          gcRan: false,
          gcStatus: null,
          readyTasks: 0,
          dispatchedTaskIds: [],
        };
      }
      const origin =
        env.BOARD_URL?.trim() || "https://boardwalk-factory.internal";
      const boardName = resolveBoardName(env);
      const factoryChannel = resolveFactoryChannel(env);
      const runner = resolveRunnerConfig(env);

      let gcRan = false;
      let gcStatus: number | null = null;

      // 1. Run Durable Object retention GC when hosting a local BOARD DO.
      if (env.BOARD) {
        const gcUrl = "https://boardwalk-cf.do/__admin/gc";
        const headers = {
          "content-type": "application/json",
          "x-boardwalk-board": boardName,
        };
        try {
          const res = options.adminFor
            ? await options.adminFor(boardName)(
                new Request(gcUrl, { method: "POST", headers, body: "{}" }),
              )
            : await env.BOARD.get(env.BOARD.idFromName(boardName)).fetch(
                gcUrl,
                { method: "POST", headers, body: "{}" },
              );
          gcRan = true;
          gcStatus = res.status;
          await res.body?.cancel().catch(() => {});
        } catch {
          gcRan = false;
        }
      }

      // 2. Watcher dispatch for ready tasks (paginated, with stale dispatch recovery).
      const authenticate = createLayeredAuthenticator({
        boardToken: env.BOARD_TOKEN,
        cfAccessTeamDomain: env.CF_ACCESS_TEAM_DOMAIN,
        cfAccessAud: env.CF_ACCESS_AUD,
        fetch: options.jwksFetch,
        now,
      });
      const { team, publicBoardUrl } = resolveBoard(env, origin, authenticate);
      const readyMessages = await listAllFactoryReadyTasks(
        team,
        factoryChannel,
      );

      const nowMs = now();
      const dispatchedTaskIds: string[] = [];
      if (runner.kind === "sandbox" || runner.mode === "push") {
        for (const msg of readyMessages) {
          if (!isDispatchStale(msg, nowMs)) continue;
          const result = await stampAndDispatchTask(
            team,
            env,
            {
              taskId: msg.id,
              channel: msg.channel,
              boardUrl: publicBoardUrl,
              text: msg.text,
              repo: msg.labels["github.repo"],
              source: "cron",
            },
            { fetchFn, now },
          ).catch(() => null);
          if (result?.dispatched) {
            dispatchedTaskIds.push(msg.id);
          }
        }
      }

      return {
        gcRan,
        gcStatus,
        readyTasks: readyMessages.length,
        dispatchedTaskIds,
      };
    },
  };
}
