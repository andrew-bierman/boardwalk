// Worker request and cron handler for the Boardwalk Swarm Coordinator template.
// Kept separate from index.ts (which re-exports BoardBackendDO from
// cloudflare:workers) so Bun tests exercise the exact handler in-process.
import {
  board,
  BoardError,
  HttpError,
  type Board,
  type BoardEventView,
  type MessageView,
  type TasksPage,
  type ThreadsPage,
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
import { computeHmacSha256Hex, readBoundedBody } from "boardwalk-cf/sync";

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
export type SwarmScenario = "pipeline" | "review";

export interface SwarmEnv {
  /** Local SQLite Durable Object hosting the swarm's board (`BoardBackendDO`). */
  BOARD?: CfBinding;
  /** Optional `@cloudflare/sandbox` binding used when `RUNNER_KIND="sandbox"`. */
  SANDBOX?: SandboxNamespaceLike;
  /** Shared bearer token for CLI/agent auth (and remote `BOARD_URL` auth). */
  BOARD_TOKEN?: string;
  /** Optional separate token for remote `BOARD_URL` when distinct from `BOARD_TOKEN`. */
  UPSTREAM_BOARD_TOKEN?: string;
  /** Durable Object board name (default `"swarm"`). */
  BOARD_NAME?: string;
  /** Remote Boardwalk URL (when `BOARD` is unbound) or canonical public URL. */
  BOARD_URL?: string;
  /** Explicit remote Boardwalk URL override (takes precedence over local `BOARD`). */
  UPSTREAM_BOARD_URL?: string;
  /** Display name for this swarm (default `"boardwalk-swarm"`). */
  SWARM_NAME?: string;
  /** Root channel prefix for swarm runs and queues (default `"swarm"`). */
  SWARM_CHANNEL?: string;
  /** Runner implementation: `"local"` (default, $0) or `"sandbox"`. */
  RUNNER_KIND?: string;
  /** Local runner delivery mode: `"pull"` (default, zero inbound ports) or `"push"`. */
  RUNNER_MODE?: string;
  /** HTTPS webhook URL for `RUNNER_KIND="local"` + `RUNNER_MODE="push"` (e.g. cloudflared tunnel). */
  RUNNER_PUSH_URL?: string;
  /** Shared HMAC-SHA256 signing secret for `RUNNER_MODE="push"` webhooks. */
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

export interface SwarmWorkerOptions {
  /** Override DO transport for in-process tests against the SQLite shim. */
  transportFor?: (name: string) => CfTransport;
  /** Override outbound HTTP fetch for remote board & push runner tests. */
  fetch?: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
  /** Override JWKS fetch for deterministic Cloudflare Access JWT tests. */
  jwksFetch?: typeof globalThis.fetch;
  /** Override clock in ms. */
  now?: () => number;
  /** Maximum SSE stream duration in ms (default 25_000 for workerd). */
  streamMaxMs?: number;
}

export interface SwarmRunConfig {
  slug: string;
  repo: string;
  goal: string;
  scenario: SwarmScenario;
  agents: number;
  budgetUsd: number | null;
  timeLimitMinutes: number | null;
  areas: string[];
  createdAt: string;
}

export interface SwarmTaskCounts {
  waiting: number;
  ready: number;
  claimed: number;
  blocked: number;
  completed: number;
  failed: number;
  canceled: number;
  total: number;
}

export interface SwarmRunSummary {
  slug: string;
  threadId: string;
  channel: string;
  status: string;
  repo: string;
  goal: string;
  scenario: SwarmScenario;
  agents: number;
  budgetUsd: number | null;
  timeLimitMinutes: number | null;
  createdAt: string;
  tasks: SwarmTaskCounts;
}

export interface RunnerDispatchResult {
  kind: RunnerKind;
  mode: RunnerMode;
  dispatched: boolean;
  status?: number;
  detail: string;
}

export interface ReconcileSummary {
  checkedRuns: number;
  completedRuns: string[];
  timedOutRuns: string[];
  dispatchedRuns: string[];
}

/** Narrow board surface shared by local `Board` (DO) and remote HTTP client. */
interface SwarmBoard {
  post(
    channel: string,
    input: { text: string; labels?: Record<string, string> },
  ): Promise<MessageView>;
  reply(
    id: string,
    input: { text: string; labels?: Record<string, string> },
  ): Promise<MessageView>;
  threads(query?: {
    channel?: string;
    limit?: number;
    before?: string;
  }): Promise<ThreadsPage>;
  thread(id: string): Promise<ThreadView>;
  label(
    id: string,
    change: {
      set?: Record<string, string>;
      unset?: string[];
      if?: Record<string, string | null>;
    },
  ): Promise<{ ok: true }>;
  tasks: {
    list(query?: {
      channel?: string;
      state?:
        | "open"
        | "all"
        | "waiting"
        | "ready"
        | "claimed"
        | "blocked"
        | "completed"
        | "failed"
        | "canceled";
      limit?: number;
      after?: string;
    }): Promise<TasksPage>;
    create(
      channel: string,
      input: {
        text: string;
        labels?: Record<string, string>;
        needs?: string[];
      },
    ): Promise<{ task: MessageView }>;
    cancel(id: string, reason: string): Promise<MessageView>;
  };
  events(
    query?: { channel?: string; after?: string; last?: number },
    opts?: { signal?: AbortSignal },
  ): AsyncGenerator<BoardEventView>;
}

const DEFAULT_SWARM_NAME = "boardwalk-swarm";
const DEFAULT_SWARM_CHANNEL = "swarm";
const DEFAULT_BOARD_NAME = "swarm";
const DEFAULT_STREAM_MAX_MS = 25_000;
const OUTBOUND_TIMEOUT_MS = 10_000;
const LONG_POLL_WAIT_SECONDS = 10;
const LONG_POLL_TIMEOUT_MS = 20_000;
const MUTATION_BODY_MAX_BYTES = 65_536;
const MAX_AREA_LENGTH = 128;
const MAX_TIME_LIMIT_MINUTES = 1_440;
const MAX_PAGINATION_PAGES = 20;
const PAGE_LIMIT = 100;

const RUN_STOP_ROUTE = /^\/api\/runs\/([a-z0-9][a-z0-9-]{0,47})\/stop$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const INTERNAL_HOST_SUFFIX =
  /\.(?:localhost|local|internal|home|lan|corp|intranet)$/;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "localhost",
  "127.0.0.1",
  "[::1]",
  "::1",
]);
const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "stopped",
  "completed",
  "failed",
  "timed_out",
]);

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

const SWARM_CSP = [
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

function boardErrorResponse(error: unknown): Response {
  if (error instanceof HttpError || error instanceof BoardError) {
    return jsonError(error.status, error.code, error.message);
  }
  // Unknown failures may carry upstream URLs, tokens, or storage detail in
  // their message; never echo them to the caller.
  return jsonError(500, "internal", "internal error");
}

/** A task that can still run: "open" on the board also counts one that failed. */
function isUnsettledTask(task: TasksPage["tasks"][number]): boolean {
  const state = task.message.task?.state;
  return (
    state === "ready" ||
    state === "claimed" ||
    state === "waiting" ||
    state === "blocked"
  );
}

/**
 * Ends a run that is still running. False when something else (an operator's
 * stop, say) ended it first, and that outcome stands.
 */
async function endRunningRun(
  client: SwarmBoard,
  threadId: string,
  status: string,
): Promise<boolean> {
  try {
    await client.label(threadId, {
      set: { "swarm.status": status },
      if: { "swarm.status": "running" },
    });
    return true;
  } catch (error) {
    if (!isConflictError(error)) throw error;
    return false;
  }
}

function isConflictError(error: unknown): boolean {
  if (error instanceof HttpError || error instanceof BoardError) {
    return error.status === 409;
  }
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    (error as { status?: unknown }).status === 409
  );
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
  options: { allowEmpty?: boolean } = {},
): Promise<
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; response: Response }
> {
  const bodyRead = await readBoundedBody(request, MUTATION_BODY_MAX_BYTES);
  if (!bodyRead.ok) {
    return { ok: false, response: bodyRead.response };
  }
  if (bodyRead.bytes.byteLength === 0) {
    if (options.allowEmpty) {
      return { ok: true, value: {} };
    }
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

function resolveSwarmName(env: SwarmEnv): string {
  const trimmed = env.SWARM_NAME?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_SWARM_NAME;
}

function resolveSwarmChannel(env: SwarmEnv): string {
  const trimmed = env.SWARM_CHANNEL?.trim().replace(/^\/+|\/+$/g, "");
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_SWARM_CHANNEL;
}

function resolveBoardName(env: SwarmEnv): string {
  const trimmed = env.BOARD_NAME?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_BOARD_NAME;
}

function resolveRunnerConfig(env: SwarmEnv): {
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

function validateRunnerConfig(env: SwarmEnv): string | null {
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

function createRunSlug(nowMs: number): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const rand = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  const stamp = (nowMs % 1_000_000).toString(36);
  return `r-${stamp}-${rand}`;
}

function emptyTaskCounts(): SwarmTaskCounts {
  return {
    waiting: 0,
    ready: 0,
    claimed: 0,
    blocked: 0,
    completed: 0,
    failed: 0,
    canceled: 0,
    total: 0,
  };
}

function countTasks(
  tasks: readonly TasksPage["tasks"][number][],
): SwarmTaskCounts {
  const counts = emptyTaskCounts();
  for (const item of tasks) {
    const state = item.message.task?.state;
    if (state === "waiting") counts.waiting += 1;
    else if (state === "ready") counts.ready += 1;
    else if (state === "claimed") counts.claimed += 1;
    else if (state === "blocked") counts.blocked += 1;
    else if (state === "completed") counts.completed += 1;
    else if (state === "failed") counts.failed += 1;
    else if (state === "canceled") counts.canceled += 1;
    counts.total += 1;
  }
  return counts;
}

function parseRunConfigFromThread(root: MessageView): SwarmRunConfig | null {
  try {
    const parsed = JSON.parse(root.text) as Record<string, unknown>;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    const slug =
      typeof parsed.slug === "string"
        ? parsed.slug
        : (root.labels["swarm.run"] ?? "");
    const repo =
      typeof parsed.repo === "string"
        ? parsed.repo
        : (root.labels["swarm.repo"] ?? "");
    const goal = typeof parsed.goal === "string" ? parsed.goal : "";
    const scenario: SwarmScenario =
      parsed.scenario === "review" ? "review" : "pipeline";
    const agents =
      typeof parsed.agents === "number" && Number.isFinite(parsed.agents)
        ? parsed.agents
        : 4;
    const budgetUsd =
      typeof parsed.budgetUsd === "number" && Number.isFinite(parsed.budgetUsd)
        ? parsed.budgetUsd
        : null;
    const timeLimitMinutes =
      typeof parsed.timeLimitMinutes === "number" &&
      Number.isFinite(parsed.timeLimitMinutes)
        ? Math.min(MAX_TIME_LIMIT_MINUTES, parsed.timeLimitMinutes)
        : null;
    const areas = Array.isArray(parsed.areas)
      ? parsed.areas.filter((a): a is string => typeof a === "string")
      : [];
    const createdAt =
      typeof parsed.createdAt === "string" ? parsed.createdAt : root.createdAt;
    if (!slug) return null;
    return {
      slug,
      repo,
      goal,
      scenario,
      agents,
      budgetUsd,
      timeLimitMinutes,
      areas,
      createdAt,
    };
  } catch {
    return null;
  }
}

async function listAllTasks(
  client: SwarmBoard,
  query: {
    channel: string;
    state: "open" | "all";
  },
): Promise<TasksPage["tasks"]> {
  const items: TasksPage["tasks"] = [];
  const seen = new Set<string>();
  let after: string | undefined;

  for (let pageIndex = 0; pageIndex < MAX_PAGINATION_PAGES; pageIndex += 1) {
    const page = await client.tasks.list({
      channel: query.channel,
      state: query.state,
      limit: PAGE_LIMIT,
      ...(after ? { after } : {}),
    });
    for (const item of page.tasks) {
      if (seen.has(item.message.id)) continue;
      seen.add(item.message.id);
      items.push(item);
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
  return items;
}

/**
 * Minimal workerd-native remote HTTP Boardwalk client for deployments where
 * `BOARD` DO is unbound and `BOARD_URL` + `BOARD_TOKEN` point to a remote Boardwalk Worker.
 */
function createRemoteSwarmBoard(
  baseUrl: string,
  token: string,
  fetchFn: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>,
): SwarmBoard {
  const requestJson = async <T>(
    path: string,
    init: {
      method?: string;
      body?: unknown;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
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
      signal: combineTimeoutSignal(
        init.signal,
        init.timeoutMs ?? OUTBOUND_TIMEOUT_MS,
      ),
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

  return {
    async post(channel, input) {
      const res = await requestJson<{ message: MessageView }>("/messages", {
        method: "POST",
        body: {
          channel,
          text: input.text,
          ...(input.labels ? { labels: input.labels } : {}),
        },
      });
      return res.message;
    },
    async reply(id, input) {
      const res = await requestJson<{ message: MessageView }>("/messages", {
        method: "POST",
        body: {
          re: id,
          text: input.text,
          ...(input.labels ? { labels: input.labels } : {}),
        },
      });
      return res.message;
    },
    async threads(query = {}) {
      const params = new URLSearchParams();
      if (query.channel) params.set("channel", query.channel);
      if (query.limit !== undefined) params.set("limit", String(query.limit));
      if (query.before) params.set("before", query.before);
      const qs = params.toString();
      return requestJson<ThreadsPage>(`/threads${qs ? `?${qs}` : ""}`);
    },
    async thread(id) {
      return requestJson<ThreadView>(`/messages/${encodeURIComponent(id)}`);
    },
    async label(id, change) {
      return requestJson<{ ok: true }>(
        `/messages/${encodeURIComponent(id)}/labels`,
        {
          method: "POST",
          body: change,
        },
      );
    },
    tasks: {
      async list(query = {}) {
        const params = new URLSearchParams();
        if (query.channel) params.set("channel", query.channel);
        if (query.state) params.set("state", query.state);
        if (query.limit !== undefined) params.set("limit", String(query.limit));
        if (query.after) params.set("after", query.after);
        const qs = params.toString();
        return requestJson<TasksPage>(`/tasks${qs ? `?${qs}` : ""}`);
      },
      async create(channel, input) {
        return requestJson<{ task: MessageView }>("/tasks", {
          method: "POST",
          body: {
            channel,
            text: input.text,
            ...(input.labels ? { labels: input.labels } : {}),
            ...(input.needs ? { needs: input.needs } : {}),
          },
        });
      },
      async cancel(id, reason) {
        const res = await requestJson<{ task?: MessageView } & MessageView>(
          `/tasks/${encodeURIComponent(id)}/cancel`,
          {
            method: "POST",
            body: { reason },
          },
        );
        return res.task ?? res;
      },
    },
    async *events(query = {}, opts = {}) {
      let after = query.after;
      let initial = true;
      while (!opts.signal?.aborted) {
        const params = new URLSearchParams();
        if (query.channel) params.set("channel", query.channel);
        if (after) {
          params.set("after", after);
          params.set("wait", String(LONG_POLL_WAIT_SECONDS));
        } else if (initial && query.last !== undefined) {
          params.set("last", String(query.last));
        } else {
          params.set("wait", String(LONG_POLL_WAIT_SECONDS));
        }
        initial = false;
        const page = await requestJson<{
          events: BoardEventView[];
          cursor?: string;
        }>(`/events?${params.toString()}`, {
          signal: opts.signal,
          timeoutMs: LONG_POLL_TIMEOUT_MS,
        });
        for (const ev of page.events) {
          yield ev;
        }
        if (page.cursor) {
          after = page.cursor;
        }
      }
    },
  };
}

/** Dispatches a swarm event to the configured pluggable runner (`local/pull`, `local/push`, or `sandbox`). */
export async function dispatchToRunner(
  env: SwarmEnv,
  event: "run.started" | "run.reconcile" | "run.stopped",
  payload: Record<string, unknown>,
  options: {
    fetchFn: (
      input: string | URL | Request,
      init?: RequestInit,
    ) => Promise<Response>;
    now: () => number;
    signal?: AbortSignal;
  },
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
    const slug =
      typeof payload.slug === "string" && payload.slug.length > 0
        ? payload.slug
        : "default";
    const stub = env.SANDBOX.get(env.SANDBOX.idFromName(`swarm-${slug}`));
    const response = await stub.fetch(
      "https://sandbox.internal/swarm/dispatch",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-boardwalk-event": event,
        },
        body: JSON.stringify({ event, ...payload }),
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
        ? `dispatched ${event} to Cloudflare Sandbox binding`
        : `sandbox dispatch returned HTTP ${response.status}`,
    };
  }

  if (mode === "pull") {
    return {
      kind: "local",
      mode: "pull",
      dispatched: false,
      detail:
        "queued on Boardwalk DO for outbound local pull daemons (zero inbound ports)",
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
  const body = JSON.stringify({ event, timestamp, ...payload });
  const sigHex = await computeHmacSha256Hex(secret, `${timestamp}.${body}`);

  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-boardwalk-event": event,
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
      ? `pushed signed ${event} webhook to local runner`
      : `push webhook returned HTTP ${response.status}`,
  };
}

async function listSwarmRuns(
  client: SwarmBoard,
  swarmChannel: string,
  opts: { skipTerminalTasks?: boolean } = {},
): Promise<SwarmRunSummary[]> {
  const summaries: SwarmRunSummary[] = [];
  const seenThreads = new Set<string>();
  let before: string | undefined;

  for (let pageIndex = 0; pageIndex < MAX_PAGINATION_PAGES; pageIndex += 1) {
    const runsPage = await client.threads({
      channel: `${swarmChannel}/runs`,
      limit: PAGE_LIMIT,
      ...(before ? { before } : {}),
    });
    for (const summary of runsPage.threads) {
      if (seenThreads.has(summary.message.id)) continue;
      seenThreads.add(summary.message.id);
      const config = parseRunConfigFromThread(summary.message);
      if (!config) continue;
      const runChannel = `${swarmChannel}/${config.slug}`;
      const status = summary.message.labels["swarm.status"] ?? "running";
      const counts =
        opts.skipTerminalTasks && TERMINAL_RUN_STATUSES.has(status)
          ? emptyTaskCounts()
          : countTasks(
              await listAllTasks(client, {
                channel: runChannel,
                state: "all",
              }),
            );
      summaries.push({
        slug: config.slug,
        threadId: summary.message.id,
        channel: runChannel,
        status,
        repo: config.repo,
        goal: config.goal,
        scenario: config.scenario,
        agents: config.agents,
        budgetUsd: config.budgetUsd,
        timeLimitMinutes: config.timeLimitMinutes,
        createdAt: config.createdAt,
        tasks: counts,
      });
    }
    if (!runsPage.older || runsPage.older === before) {
      break;
    }
    before = runsPage.older;
  }
  return summaries;
}

function renderJoinMarkdown(options: {
  swarmName: string;
  swarmChannel: string;
  boardUrl: string;
  runner: { kind: RunnerKind; mode: RunnerMode };
}): string {
  return `# 🏖️ Join ${options.swarmName} 🌊

Connect any local coding agent or daemon to this Boardwalk Swarm queue.
No inbound ports are required in \`local/pull\` mode — your agent connects outbound over HTTPS.

## 1. Point \`vb\` at the swarm board

\`\`\`bash
export BOARD_URL="${options.boardUrl}"
export BOARD_TOKEN="<your-board-token>"
export BOARD_PROFILE="agent-$(hostname -s)"
\`\`\`

## 2. Inspect active runs and claim the next ready task

\`\`\`bash
# List active runs
vb read ${options.swarmChannel}/runs

# Claim the oldest ready task under ${options.swarmChannel}/
vb tasks claim --channel ${options.swarmChannel}/ --ready --lease 300
\`\`\`

## 3. Work, renew lease, and settle

\`\`\`bash
# Post progress in the task thread
vb reply <task-id> "Implementing change and running verification..."

# Renew your lease every 2 minutes while working
vb tasks renew <task-id> --lease 300

# Settle when finished
vb tasks complete <task-id> "Opened PR #123 with passing tests"
# Or release / fail if unable to finish
vb tasks fail <task-id> "Reason the task could not complete"
\`\`\`

---
Active runner mode: **${options.runner.kind}/${options.runner.mode}** · Queue prefix: \`${options.swarmChannel}/\`
`;
}

function renderStatusHtml(options: {
  swarmName: string;
  swarmChannel: string;
  runner: { kind: RunnerKind; mode: RunnerMode };
  runs: readonly SwarmRunSummary[];
}): string {
  const rows =
    options.runs.length === 0
      ? `<tr><td colspan="6" class="empty">No runs yet. Launch one with <code>POST /api/runs</code> 🌴</td></tr>`
      : options.runs
          .map(
            (run) => `<tr>
  <td><code>${escapeHtml(run.slug)}</code></td>
  <td><span class="pill">${escapeHtml(run.status)}</span></td>
  <td>${escapeHtml(run.scenario)}</td>
  <td><code>${escapeHtml(run.repo)}</code></td>
  <td>${escapeHtml(run.goal.slice(0, 120))}</td>
  <td>ready ${run.tasks.ready} · claimed ${run.tasks.claimed} · waiting ${run.tasks.waiting} · done ${run.tasks.completed} · failed ${run.tasks.failed}</td>
</tr>`,
          )
          .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>🏖️ Boardwalk Swarm 🌊 — ${escapeHtml(options.swarmName)}</title>
<style>
  :root {
    --bg: #faf6ee; --fg: #1b2a38; --muted: #556b7a; --border: #e5dac6;
    --card: #ffffff; --badge-bg: #e4f3f6; --badge-fg: #0b5d73; --accent: #0f7a94;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #111921; --fg: #e8eff5; --muted: #93a7b8; --border: #223242;
      --card: #16212b; --badge-bg: #16303d; --badge-fg: #7dd3e8; --accent: #5ec2db;
    }
  }
  body { margin: 0; font: 14px/1.5 system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--fg); }
  header { display: flex; justify-content: space-between; align-items: center; padding: 0.9rem 1.4rem; border-bottom: 1px solid var(--border); }
  main { max-width: 72rem; margin: 1.5rem auto; padding: 0 1.25rem; }
  .brand { font-weight: 700; font-size: 1.05rem; }
  .pill { display: inline-block; padding: 0.12rem 0.55rem; border-radius: 999px; background: var(--badge-bg); color: var(--badge-fg); font-size: 12px; font-weight: 600; }
  nav { display: flex; gap: 1rem; align-items: center; }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  table { width: 100%; border-collapse: collapse; background: var(--card); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
  th, td { text-align: left; padding: 0.65rem 0.85rem; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
  .empty { text-align: center; color: var(--muted); padding: 2rem; }
</style>
</head>
<body>
<header>
  <div class="brand">🏖️ Boardwalk Swarm 🌊 <span class="pill">${escapeHtml(options.swarmName)}</span></div>
  <nav>
    <span class="pill">${escapeHtml(options.runner.kind)}/${escapeHtml(options.runner.mode)}</span>
    <a href="/join.md">join.md</a>
    <a href="/api/runs">api/runs</a>
    <a href="/api/live">api/live</a>
  </nav>
</header>
<main>
  <h1>Active &amp; Recent Runs ☀️</h1>
  <p>Queue channel prefix: <code>${escapeHtml(options.swarmChannel)}/</code></p>
  <table>
    <thead>
      <tr><th>Run</th><th>Status</th><th>Scenario</th><th>Repo</th><th>Goal</th><th>Tasks</th></tr>
    </thead>
    <tbody>
      ${rows}
    </tbody>
  </table>
</main>
</body>
</html>`;
}

/**
 * Creates the standalone Boardwalk Swarm Coordinator Worker (`fetch` + `scheduled`).
 */
export function createSwarmWorker(options: SwarmWorkerOptions = {}): {
  fetch: (request: Request, env: SwarmEnv) => Promise<Response>;
  scheduled: (
    controller: ScheduledControllerLike,
    env: SwarmEnv,
    ctx?: ExecutionContextLike,
  ) => Promise<ReconcileSummary>;
} {
  const fetchFn =
    options.fetch ??
    ((input: string | URL | Request, init?: RequestInit) =>
      globalThis.fetch(input, init));
  const now = options.now ?? Date.now;
  const streamMaxMs = options.streamMaxMs ?? DEFAULT_STREAM_MAX_MS;

  const resolveBoardClient = (
    env: SwarmEnv,
    publicOrigin: string,
    authenticate: ReturnType<typeof createLayeredAuthenticator>,
  ): {
    client: SwarmBoard;
    localTeam: Board | null;
    publicBoardUrl: string;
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
        client: createRemoteSwarmBoard(remoteUrl, token, fetchFn),
        localTeam: null,
        publicBoardUrl: remoteUrl,
      };
    }

    if (env.BOARD === undefined) {
      throw new Error(
        "Swarm requires either a BOARD Durable Object binding or a valid HTTPS BOARD_URL (or loopback HTTP)",
      );
    }

    const boardName = resolveBoardName(env);
    const publicBoardUrl = `${(env.BOARD_URL?.trim() || publicOrigin).replace(/\/+$/, "")}/board`;
    const localTeam = board({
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
      client: localTeam,
      localTeam,
      publicBoardUrl,
    };
  };

  const reconcile = async (
    env: SwarmEnv,
    publicOrigin: string,
  ): Promise<ReconcileSummary> => {
    const authenticate = createLayeredAuthenticator({
      boardToken: env.BOARD_TOKEN,
      cfAccessTeamDomain: env.CF_ACCESS_TEAM_DOMAIN,
      cfAccessAud: env.CF_ACCESS_AUD,
      fetch: options.jwksFetch,
      now,
    });
    const swarmChannel = resolveSwarmChannel(env);
    const { client, publicBoardUrl } = resolveBoardClient(
      env,
      publicOrigin,
      authenticate,
    );
    const runs = await listSwarmRuns(client, swarmChannel, {
      skipTerminalTasks: true,
    });
    const summary: ReconcileSummary = {
      checkedRuns: 0,
      completedRuns: [],
      timedOutRuns: [],
      dispatchedRuns: [],
    };
    const nowMs = now();

    for (const run of runs) {
      if (run.status !== "running") continue;
      summary.checkedRuns += 1;
      // One run's failure (a cancel the board refuses, a reply that errors)
      // must not end the pass for the runs after it: it is tried again on the
      // next scheduled pass.
      try {
        const runTasks = await listAllTasks(client, {
          channel: run.channel,
          state: "all",
        });
        const openTasks = runTasks.filter(isUnsettledTask);

        // 1. Complete runs whose tasks have all settled.
        if (runTasks.length > 0 && openTasks.length === 0) {
          const counts = countTasks(runTasks);
          const finalStatus = counts.failed > 0 ? "failed" : "completed";
          if (!(await endRunningRun(client, run.threadId, finalStatus)))
            continue;
          await client.reply(run.threadId, {
            text: `Run ${run.slug} ${finalStatus}: ${counts.completed} completed, ${counts.failed} failed, ${counts.canceled} canceled.`,
          });
          summary.completedRuns.push(run.slug);
          continue;
        }

        // 2. Enforce time limits on active runs and notify push/sandbox runner to tear down.
        if (run.timeLimitMinutes !== null && run.timeLimitMinutes > 0) {
          const startedMs = Date.parse(run.createdAt);
          if (
            Number.isFinite(startedMs) &&
            nowMs - startedMs >= run.timeLimitMinutes * 60_000
          ) {
            let canceledTasks = 0;
            for (const task of openTasks) {
              try {
                await client.tasks.cancel(
                  task.message.id,
                  "run time limit reached",
                );
                canceledTasks += 1;
              } catch (error) {
                if (!isConflictError(error)) {
                  throw error;
                }
              }
            }
            if (!(await endRunningRun(client, run.threadId, "timed_out"))) {
              continue;
            }
            await client.reply(run.threadId, {
              text: `Run ${run.slug} timed out after ${run.timeLimitMinutes} minutes; canceled ${canceledTasks} open tasks.`,
            });
            await dispatchToRunner(
              env,
              "run.stopped",
              {
                slug: run.slug,
                channel: run.channel,
                reason: "run time limit reached",
                canceledTasks,
              },
              { fetchFn, now },
            ).catch(() => {});
            summary.timedOutRuns.push(run.slug);
            continue;
          }
        }

        // 3. Wake push/sandbox runners when ready tasks are waiting.
        if (run.tasks.ready > 0) {
          const runner = resolveRunnerConfig(env);
          if (runner.kind === "sandbox" || runner.mode === "push") {
            const result = await dispatchToRunner(
              env,
              "run.reconcile",
              {
                slug: run.slug,
                channel: run.channel,
                boardUrl: publicBoardUrl,
                readyTasks: run.tasks.ready,
                agents: run.agents,
              },
              { fetchFn, now },
            ).catch(() => null);
            if (result?.dispatched) {
              summary.dispatchedRuns.push(run.slug);
            }
          }
        }
      } catch (error) {
        console.error(
          `boardwalk-swarm: reconciling run ${run.slug} failed and will be retried: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    return summary;
  };

  const worker = {
    async fetch(request: Request, env: SwarmEnv): Promise<Response> {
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

      // 1. Fail-closed layered authentication across every Swarm route.
      const authResult = await authenticate({
        audience: env.BOARD_URL?.trim() || publicOrigin,
        headers: request.headers,
      });
      if (authResult instanceof Response) return authResult;
      const principal: AuthenticatedPrincipal = authResult;

      let resolved: ReturnType<typeof resolveBoardClient>;
      try {
        resolved = resolveBoardClient(env, publicOrigin, authenticate);
      } catch (error) {
        return jsonError(
          503,
          "not_configured",
          error instanceof Error ? error.message : "Swarm board not configured",
        );
      }
      const { client, localTeam, publicBoardUrl } = resolved;
      const swarmName = resolveSwarmName(env);
      const swarmChannel = resolveSwarmChannel(env);
      const runner = resolveRunnerConfig(env);

      // Optional single-Worker convenience: expose local DO Board API under `/board/*`
      // with same-origin CSRF enforcement on cookie-authenticated mutations.
      if (
        localTeam !== null &&
        (url.pathname === "/board" || url.pathname.startsWith("/board/"))
      ) {
        const csrfDenied = checkCookieCsrf(request, principal);
        if (csrfDenied) return csrfDenied;
        const stripped = url.pathname.slice("/board".length) || "/";
        const rewritten = new URL(request.url);
        rewritten.pathname = stripped;
        return localTeam.fetch(new Request(rewritten, request));
      }

      // Every remaining route is a control route acting through the Worker's
      // privileged board handle: require an un-narrowed, same-origin caller
      // holding `manage` on `*`.
      const guardDenied = checkControlRequestGuards(request, principal);
      if (guardDenied !== null) return guardDenied;
      const authzDenied = await authorizeControl(request, principal, localTeam);
      if (authzDenied !== null) return authzDenied;

      // 2. GET /join.md — agent CLI onboarding instructions.
      if (url.pathname === "/join.md") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return jsonError(405, "method_not_allowed", "method not allowed");
        }
        const md = renderJoinMarkdown({
          swarmName,
          swarmChannel,
          boardUrl: publicBoardUrl,
          runner,
        });
        return new Response(request.method === "HEAD" ? null : md, {
          status: 200,
          headers: {
            ...SECURITY_HEADERS,
            "content-type": "text/markdown; charset=utf-8",
          },
        });
      }

      // 3. GET / and GET /live — live HTML dashboard.
      if (url.pathname === "/" || url.pathname === "/live") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return jsonError(405, "method_not_allowed", "method not allowed");
        }
        const runs = await listSwarmRuns(client, swarmChannel);
        const html = renderStatusHtml({
          swarmName,
          swarmChannel,
          runner,
          runs,
        });
        return new Response(request.method === "HEAD" ? null : html, {
          status: 200,
          headers: {
            ...SECURITY_HEADERS,
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": SWARM_CSP,
          },
        });
      }

      // 4. GET /api/runs and POST /api/runs
      if (url.pathname === "/api/runs") {
        if (request.method === "GET") {
          const runs = await listSwarmRuns(client, swarmChannel);
          return Response.json(
            {
              swarm: swarmName,
              channel: swarmChannel,
              runner,
              runs,
            },
            { status: 200, headers: SECURITY_HEADERS },
          );
        }

        if (request.method === "POST") {
          const csrfDenied = checkCookieCsrf(request, principal);
          if (csrfDenied) return csrfDenied;

          const parsedBody = await readBoundedJsonObject(request);
          if (!parsedBody.ok) return parsedBody.response;
          const body = parsedBody.value;

          const repo = typeof body.repo === "string" ? body.repo.trim() : "";
          const goal = typeof body.goal === "string" ? body.goal.trim() : "";
          const rawScenario =
            typeof body.scenario === "string"
              ? body.scenario.trim().toLowerCase()
              : "pipeline";

          if (!REPO_PATTERN.test(repo)) {
            return jsonError(
              400,
              "invalid_repo",
              'repo must be formatted as "owner/repo"',
            );
          }
          if (goal.length === 0 || goal.length > 4_000) {
            return jsonError(
              400,
              "invalid_goal",
              "goal must be a non-empty string up to 4000 characters",
            );
          }
          // The run's thread holds the goal escaped, but its tasks hold it as it is.
          if (goal.includes("\0") || !goal.isWellFormed()) {
            return jsonError(
              400,
              "invalid_goal",
              "goal must not contain a NUL character or a lone surrogate",
            );
          }
          if (rawScenario !== "pipeline" && rawScenario !== "review") {
            return jsonError(
              400,
              "invalid_scenario",
              'scenario must be "pipeline" or "review"',
            );
          }

          // Pre-validate runner configuration BEFORE writing any run thread or tasks.
          const runnerConfigError = validateRunnerConfig(env);
          if (runnerConfigError !== null) {
            return jsonError(503, "not_configured", runnerConfigError);
          }

          const scenario: SwarmScenario = rawScenario;
          const agents =
            typeof body.agents === "number" &&
            Number.isInteger(body.agents) &&
            body.agents >= 1 &&
            body.agents <= 64
              ? body.agents
              : 4;
          const budgetUsd =
            typeof body.budgetUsd === "number" &&
            Number.isFinite(body.budgetUsd) &&
            body.budgetUsd > 0
              ? body.budgetUsd
              : null;
          if (
            typeof body.timeLimitMinutes === "number" &&
            body.timeLimitMinutes > MAX_TIME_LIMIT_MINUTES
          ) {
            return jsonError(
              400,
              "invalid_time_limit",
              `timeLimitMinutes must be at most ${MAX_TIME_LIMIT_MINUTES}`,
            );
          }
          const timeLimitMinutes =
            typeof body.timeLimitMinutes === "number" &&
            Number.isFinite(body.timeLimitMinutes) &&
            body.timeLimitMinutes > 0
              ? body.timeLimitMinutes
              : 60;
          const rawAreas = Array.isArray(body.areas)
            ? body.areas
                .filter((item): item is string => typeof item === "string")
                .map((s) => s.trim())
                .filter((s) => s.length > 0)
                .slice(0, 16)
            : [];
          if (rawAreas.some((area) => area.length > MAX_AREA_LENGTH)) {
            return jsonError(
              400,
              "invalid_areas",
              `each review area must be at most ${MAX_AREA_LENGTH} characters`,
            );
          }
          // An area is also a label value, which holds no control character.
          if (
            rawAreas.some(
              (area) => /\p{Cc}/u.test(area) || !area.isWellFormed(),
            )
          ) {
            return jsonError(
              400,
              "invalid_areas",
              "review areas must not contain control characters or lone surrogates",
            );
          }
          const areas =
            scenario === "review"
              ? rawAreas.length > 0
                ? rawAreas
                : ["src"]
              : [];

          const nowMs = now();
          const slug = createRunSlug(nowMs);
          const createdAt = new Date(nowMs).toISOString();
          const runConfig: SwarmRunConfig = {
            slug,
            repo,
            goal,
            scenario,
            agents,
            budgetUsd,
            timeLimitMinutes,
            areas,
            createdAt,
          };

          const runThread = await client.post(`${swarmChannel}/runs`, {
            text: JSON.stringify(runConfig, null, 2),
            labels: {
              "swarm.run": slug,
              "swarm.scenario": scenario,
              "swarm.repo": repo,
              "swarm.status": "running",
            },
          });

          const runChannel = `${swarmChannel}/${slug}`;
          const createdTaskIds: string[] = [];

          if (scenario === "pipeline") {
            const { task } = await client.tasks.create(runChannel, {
              text: `[plan] Split goal for ${repo} into up to ${Math.min(agents * 2, 20)} work tasks with paired reviews.\n\nGoal: ${goal}`,
              labels: {
                "swarm.run": slug,
                "swarm.role": "plan",
                "swarm.repo": repo,
              },
            });
            createdTaskIds.push(task.id);
          } else {
            const verifyIds: string[] = [];
            for (const area of areas) {
              const { task: findTask } = await client.tasks.create(runChannel, {
                text: `[find] Inspect area "${area}" in ${repo} for bugs, security issues, or regressions.\n\nGoal: ${goal}`,
                labels: {
                  "swarm.run": slug,
                  "swarm.role": "find",
                  "swarm.area": area,
                  "swarm.repo": repo,
                },
              });
              createdTaskIds.push(findTask.id);

              const { task: verifyTask } = await client.tasks.create(
                runChannel,
                {
                  text: `[verify] Independently verify findings from area "${area}" in ${repo}.`,
                  needs: [findTask.id],
                  labels: {
                    "swarm.run": slug,
                    "swarm.role": "verify",
                    "swarm.area": area,
                    "swarm.repo": repo,
                  },
                },
              );
              createdTaskIds.push(verifyTask.id);
              verifyIds.push(verifyTask.id);
            }
            const { task: reportTask } = await client.tasks.create(runChannel, {
              text: `[report] Synthesize all verified findings across ${areas.join(", ")} for ${repo}.`,
              needs: verifyIds,
              labels: {
                "swarm.run": slug,
                "swarm.role": "report",
                "swarm.repo": repo,
              },
            });
            createdTaskIds.push(reportTask.id);
          }

          let dispatch: RunnerDispatchResult;
          try {
            dispatch = await dispatchToRunner(
              env,
              "run.started",
              {
                slug,
                threadId: runThread.id,
                channel: runChannel,
                boardUrl: publicBoardUrl,
                scenario,
                repo,
                agents,
                taskIds: createdTaskIds,
              },
              { fetchFn, now, signal: request.signal },
            );
          } catch (error) {
            return jsonError(
              502,
              "runner_dispatch_failed",
              error instanceof Error
                ? error.message
                : "failed to dispatch run to configured runner",
            );
          }

          return Response.json(
            {
              ok: true,
              run: {
                ...runConfig,
                threadId: runThread.id,
                channel: runChannel,
                status: "running",
                taskIds: createdTaskIds,
              },
              dispatch,
            },
            { status: 201, headers: SECURITY_HEADERS },
          );
        }

        return jsonError(405, "method_not_allowed", "method not allowed");
      }

      // 5. POST /api/runs/:slug/stop
      const stopMatch = RUN_STOP_ROUTE.exec(url.pathname);
      if (stopMatch) {
        if (request.method !== "POST") {
          return jsonError(405, "method_not_allowed", "method not allowed");
        }
        const csrfDenied = checkCookieCsrf(request, principal);
        if (csrfDenied) return csrfDenied;

        const parsedBody = await readBoundedJsonObject(request, {
          allowEmpty: true,
        });
        if (!parsedBody.ok) return parsedBody.response;

        const slug = stopMatch[1]!;
        let reason = "stopped by operator";
        if (
          typeof parsedBody.value.reason === "string" &&
          parsedBody.value.reason.trim().length > 0
        ) {
          reason = parsedBody.value.reason.trim().slice(0, 500);
        }

        const runs = await listSwarmRuns(client, swarmChannel, {
          skipTerminalTasks: true,
        });
        const target = runs.find((r) => r.slug === slug);
        if (!target) {
          return jsonError(404, "run_not_found", `unknown run "${slug}"`);
        }

        // Guard already-terminal runs as an idempotent no-op.
        if (TERMINAL_RUN_STATUSES.has(target.status)) {
          return Response.json(
            {
              ok: true,
              slug,
              status: target.status,
              alreadyTerminal: true,
              canceledTasks: 0,
            },
            { status: 200, headers: SECURITY_HEADERS },
          );
        }

        const openTasks = (
          await listAllTasks(client, {
            channel: target.channel,
            state: "open",
          })
        ).filter(isUnsettledTask);
        let canceledTasks = 0;
        for (const task of openTasks) {
          try {
            await client.tasks.cancel(task.message.id, reason);
            canceledTasks += 1;
          } catch (error) {
            if (!isConflictError(error)) {
              throw error;
            }
          }
        }
        await client.label(target.threadId, {
          set: { "swarm.status": "stopped" },
        });
        await client.reply(target.threadId, {
          text: `Stopped run ${slug}: ${reason} (${canceledTasks} open tasks canceled).`,
        });

        const dispatch = await dispatchToRunner(
          env,
          "run.stopped",
          {
            slug,
            channel: target.channel,
            reason,
            canceledTasks,
          },
          { fetchFn, now, signal: request.signal },
        ).catch((error: unknown) => ({
          kind: runner.kind,
          mode: runner.mode,
          dispatched: false,
          detail:
            error instanceof Error ? error.message : "stop notification failed",
        }));

        return Response.json(
          {
            ok: true,
            slug,
            status: "stopped",
            canceledTasks,
            dispatch,
          },
          { status: 200, headers: SECURITY_HEADERS },
        );
      }

      // 6. GET /api/live — SSE stream over board.events(...) with Last-Event-ID & abort teardown.
      if (url.pathname === "/api/live") {
        if (request.method !== "GET") {
          return jsonError(405, "method_not_allowed", "method not allowed");
        }
        if (request.signal.aborted) {
          return new Response(null, { status: 499, headers: SECURITY_HEADERS });
        }
        const once = url.searchParams.get("once") === "1";
        const after =
          url.searchParams.get("after") ??
          request.headers.get("last-event-id")?.trim() ??
          undefined;
        const encoder = new TextEncoder();
        const runs = await listSwarmRuns(client, swarmChannel);
        const streamAbort = new AbortController();

        const onRequestAbort = () => streamAbort.abort();
        request.signal.addEventListener("abort", onRequestAbort, {
          once: true,
        });
        if (request.signal.aborted) {
          streamAbort.abort();
        }

        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            const sendEvent = (name: string, data: unknown, id?: string) => {
              const idLine = id ? `id: ${id}\n` : "";
              controller.enqueue(
                encoder.encode(
                  `${idLine}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`,
                ),
              );
            };
            const timer = setTimeout(() => {
              streamAbort.abort();
            }, streamMaxMs);

            let eventStream: AsyncGenerator<BoardEventView> | undefined;
            try {
              if (streamAbort.signal.aborted) return;
              sendEvent("snapshot", {
                swarm: swarmName,
                channel: swarmChannel,
                runner,
                runs,
              });

              eventStream = client.events(
                {
                  channel: `${swarmChannel}/`,
                  ...(after ? { after } : { last: 25 }),
                },
                { signal: streamAbort.signal },
              );

              if (once) {
                const deadline = setTimeout(() => streamAbort.abort(), 150);
                try {
                  for await (const ev of eventStream) {
                    sendEvent("board", ev, ev.cursor);
                  }
                } catch {
                  // Expected when abort fires to end the one-shot stream.
                } finally {
                  clearTimeout(deadline);
                }
                return;
              }

              for await (const ev of eventStream) {
                sendEvent("board", ev, ev.cursor);
              }
            } catch {
              // Stream ended via abort or timeout.
            } finally {
              clearTimeout(timer);
              request.signal.removeEventListener("abort", onRequestAbort);
              await eventStream?.return?.(undefined).catch(() => {});
              try {
                controller.close();
              } catch {
                // Already closed.
              }
            }
          },
          cancel() {
            streamAbort.abort();
          },
        });

        return new Response(body, {
          status: 200,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-store",
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
          },
        });
      }

      return jsonError(404, "not_found", "not found");
    },

    async scheduled(
      _controller: ScheduledControllerLike,
      env: SwarmEnv,
      _ctx?: ExecutionContextLike,
    ): Promise<ReconcileSummary> {
      if (boardUrlRequired(env.BOARD_URL)) {
        console.error(
          "boardwalk-swarm: BOARD_URL is not set, so scheduled reconcile is skipped",
        );
        return {
          checkedRuns: 0,
          completedRuns: [],
          timedOutRuns: [],
          dispatchedRuns: [],
        };
      }
      const origin =
        env.BOARD_URL?.trim() || "https://boardwalk-swarm.internal";
      return reconcile(env, origin);
    },
  };

  return {
    ...worker,
    async fetch(request: Request, env: SwarmEnv): Promise<Response> {
      try {
        return await worker.fetch(request, env);
      } catch (error) {
        return boardErrorResponse(error);
      }
    },
  };
}
