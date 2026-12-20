// Worker request and cron handler for the Boardwalk Swarm Coordinator template.
// Kept separate from index.ts (which re-exports BoardBackendDO from
// cloudflare:workers) so Bun tests exercise the exact handler in-process.
import {
  board,
  type Board,
  type BoardEventView,
  type MessageView,
  type TasksPage,
  type ThreadsPage,
  type ThreadView,
} from "@vercel/board";
import {
  cf,
  createLayeredAuthenticator,
  type CfBinding,
  type CfTransport,
  type ExecutionContextLike,
  type ScheduledControllerLike,
} from "boardwalk-cf";
import { computeHmacSha256Hex } from "boardwalk-cf/sync";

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
  threads(query?: { channel?: string; limit?: number }): Promise<ThreadsPage>;
  thread(id: string): Promise<ThreadView>;
  label(
    id: string,
    change: { set?: Record<string, string>; unset?: string[] },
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
const RUN_STOP_ROUTE = /^\/api\/runs\/([a-z0-9][a-z0-9-]{0,47})\/stop$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BEARER_HEADER = /^bearer\s+\S/i;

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

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function jsonError(status: number, code: string, message: string): Response {
  return Response.json(
    { error: { code, message } },
    { status, headers: SECURITY_HEADERS },
  );
}

function checkCookieCsrf(request: Request): Response | null {
  const reading = request.method === "GET" || request.method === "HEAD";
  if (reading) return null;
  if (BEARER_HEADER.test(request.headers.get("authorization")?.trim() ?? "")) {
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

function parseValidatedUrl(
  raw: string | undefined,
  opts: { requireHttps?: boolean } = {},
): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (opts.requireHttps) {
    if (parsed.protocol !== "https:") return null;
  } else if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") return null;
  return parsed.toString().replace(/\/+$/, "");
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

function countTasks(page: TasksPage): SwarmTaskCounts {
  const counts = emptyTaskCounts();
  for (const item of page.tasks) {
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
        ? parsed.timeLimitMinutes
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
      ...(body !== undefined ? { body } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(
        `Remote Boardwalk request ${init.method ?? "GET"} ${path} failed (${res.status}): ${detail.slice(0, 200)}`,
      );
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
      let first = true;
      while (!opts.signal?.aborted) {
        const params = new URLSearchParams();
        if (query.channel) params.set("channel", query.channel);
        if (after) params.set("after", after);
        if (first && query.last !== undefined) {
          params.set("last", String(query.last));
        }
        first = false;
        const page = await requestJson<{
          events: BoardEventView[];
          cursor?: string;
        }>(`/events?${params.toString()}`, { signal: opts.signal });
        for (const ev of page.events) {
          yield ev;
        }
        if (page.cursor) after = page.cursor;
        if (page.events.length === 0) break;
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

  // Local push mode: signed HTTPS-only webhook + optional Cloudflare Access Service Token headers.
  const pushUrl = parseValidatedUrl(env.RUNNER_PUSH_URL, {
    requireHttps: true,
  });
  if (!pushUrl) {
    throw new Error(
      "RUNNER_MODE=push requires a valid HTTPS RUNNER_PUSH_URL without embedded credentials",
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
    redirect: "error",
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
): Promise<SwarmRunSummary[]> {
  const runsPage = await client.threads({
    channel: `${swarmChannel}/runs`,
    limit: 50,
  });
  const summaries: SwarmRunSummary[] = [];
  for (const summary of runsPage.threads) {
    const config = parseRunConfigFromThread(summary.message);
    if (!config) continue;
    const runChannel = `${swarmChannel}/${config.slug}`;
    const tasksPage = await client.tasks.list({
      channel: runChannel,
      state: "all",
      limit: 200,
    });
    summaries.push({
      slug: config.slug,
      threadId: summary.message.id,
      channel: runChannel,
      status: summary.message.labels["swarm.status"] ?? "running",
      repo: config.repo,
      goal: config.goal,
      scenario: config.scenario,
      agents: config.agents,
      budgetUsd: config.budgetUsd,
      timeLimitMinutes: config.timeLimitMinutes,
      createdAt: config.createdAt,
      tasks: countTasks(tasksPage),
    });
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
    const explicitRemote = parseValidatedUrl(env.UPSTREAM_BOARD_URL);
    const remoteUrl =
      explicitRemote ??
      (env.BOARD === undefined ? parseValidatedUrl(env.BOARD_URL) : null);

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
        "Swarm requires either a BOARD Durable Object binding or a valid BOARD_URL",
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
    const runs = await listSwarmRuns(client, swarmChannel);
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

      const openCount =
        run.tasks.ready +
        run.tasks.waiting +
        run.tasks.claimed +
        run.tasks.blocked;

      // 1. Complete runs whose tasks have all settled.
      if (run.tasks.total > 0 && openCount === 0) {
        const finalStatus = run.tasks.failed > 0 ? "failed" : "completed";
        await client.label(run.threadId, {
          set: { "swarm.status": finalStatus },
        });
        await client.reply(run.threadId, {
          text: `Run ${run.slug} ${finalStatus}: ${run.tasks.completed} completed, ${run.tasks.failed} failed, ${run.tasks.canceled} canceled.`,
        });
        summary.completedRuns.push(run.slug);
        continue;
      }

      // 2. Enforce time limits on active runs.
      if (run.timeLimitMinutes !== null && run.timeLimitMinutes > 0) {
        const startedMs = Date.parse(run.createdAt);
        if (
          Number.isFinite(startedMs) &&
          nowMs - startedMs >= run.timeLimitMinutes * 60_000
        ) {
          const openTasks = await client.tasks.list({
            channel: run.channel,
            state: "open",
            limit: 200,
          });
          for (const task of openTasks.tasks) {
            await client.tasks
              .cancel(task.message.id, "run time limit reached")
              .catch(() => {});
          }
          await client.label(run.threadId, {
            set: { "swarm.status": "timed_out" },
          });
          await client.reply(run.threadId, {
            text: `Run ${run.slug} timed out after ${run.timeLimitMinutes} minutes; canceled remaining open tasks.`,
          });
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
    }

    return summary;
  };

  return {
    async fetch(request: Request, env: SwarmEnv): Promise<Response> {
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

      // Optional single-Worker convenience: expose local DO Board API under `/board/*`.
      if (
        localTeam !== null &&
        (url.pathname === "/board" || url.pathname.startsWith("/board/"))
      ) {
        const stripped = url.pathname.slice("/board".length) || "/";
        const rewritten = new URL(request.url);
        rewritten.pathname = stripped;
        return localTeam.fetch(new Request(rewritten, request));
      }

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
          const csrfDenied = checkCookieCsrf(request);
          if (csrfDenied) return csrfDenied;

          let rawBody: unknown;
          try {
            rawBody = await request.json();
          } catch {
            return jsonError(
              400,
              "invalid_request",
              "request body must be valid JSON",
            );
          }
          if (
            typeof rawBody !== "object" ||
            rawBody === null ||
            Array.isArray(rawBody)
          ) {
            return jsonError(
              400,
              "invalid_request",
              "request body must be a JSON object",
            );
          }
          const body = rawBody as Record<string, unknown>;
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
          if (rawScenario !== "pipeline" && rawScenario !== "review") {
            return jsonError(
              400,
              "invalid_scenario",
              'scenario must be "pipeline" or "review"',
            );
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
              { fetchFn, now },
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
        const csrfDenied = checkCookieCsrf(request);
        if (csrfDenied) return csrfDenied;

        const slug = stopMatch[1]!;
        let reason = "stopped by operator";
        if (request.body !== null) {
          try {
            const parsed = (await request.json()) as Record<string, unknown>;
            if (
              typeof parsed.reason === "string" &&
              parsed.reason.trim().length > 0
            ) {
              reason = parsed.reason.trim().slice(0, 500);
            }
          } catch {
            // Optional JSON body — keep default reason if empty or non-JSON.
          }
        }

        const runs = await listSwarmRuns(client, swarmChannel);
        const target = runs.find((r) => r.slug === slug);
        if (!target) {
          return jsonError(404, "run_not_found", `unknown run "${slug}"`);
        }

        const openTasks = await client.tasks.list({
          channel: target.channel,
          state: "open",
          limit: 200,
        });
        let canceledTasks = 0;
        for (const task of openTasks.tasks) {
          await client.tasks.cancel(task.message.id, reason);
          canceledTasks += 1;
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
          { fetchFn, now },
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

      // 6. GET /api/live — SSE stream over board.events(...)
      if (url.pathname === "/api/live") {
        if (request.method !== "GET") {
          return jsonError(405, "method_not_allowed", "method not allowed");
        }
        const once = url.searchParams.get("once") === "1";
        const after = url.searchParams.get("after") ?? undefined;
        const encoder = new TextEncoder();
        const runs = await listSwarmRuns(client, swarmChannel);
        const streamAbort = new AbortController();

        const onRequestAbort = () => streamAbort.abort();
        request.signal.addEventListener("abort", onRequestAbort, {
          once: true,
        });

        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            const sendEvent = (name: string, data: unknown) => {
              controller.enqueue(
                encoder.encode(
                  `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`,
                ),
              );
            };
            const timer = setTimeout(() => {
              streamAbort.abort();
            }, streamMaxMs);

            try {
              sendEvent("snapshot", {
                swarm: swarmName,
                channel: swarmChannel,
                runner,
                runs,
              });

              const eventStream = client.events(
                {
                  channel: `${swarmChannel}/`,
                  ...(after ? { after } : { last: 25 }),
                },
                { signal: streamAbort.signal },
              );

              if (once) {
                // Emit any immediately buffered recent events and close cleanly.
                const deadline = setTimeout(() => streamAbort.abort(), 150);
                try {
                  for await (const ev of eventStream) {
                    sendEvent("board", ev);
                  }
                } catch {
                  // Expected when abort fires to end the one-shot stream.
                } finally {
                  clearTimeout(deadline);
                }
                return;
              }

              for await (const ev of eventStream) {
                sendEvent("board", ev);
              }
            } catch {
              // Stream ended via abort or timeout.
            } finally {
              clearTimeout(timer);
              request.signal.removeEventListener("abort", onRequestAbort);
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
      const origin =
        env.BOARD_URL?.trim() || "https://boardwalk-swarm.internal";
      return reconcile(env, origin);
    },
  };
}
