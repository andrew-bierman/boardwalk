/**
 * Boardwalk Factory setup page, markdown agent guide, and dispatch route
 * (`/factory`, `/factory/index.md`, `/factory/dispatch`).
 *
 * 100% `workerd`-compatible — zero Node/Bun-only imports.
 */
import type { Board } from "@vercel/board";
import type { LayeredAuthenticator } from "boardwalk-cf";
import {
  GitHubGraphQLError,
  GitHubProjectsClient,
  syncTaskToGitHubProject,
  type FetchLike,
} from "boardwalk-cf/sync";
import { CloudflareSandboxRunner } from "./runners/sandbox.ts";
import type {
  Runner,
  RunnerDispatchResult,
  RunnerJob,
  RunnerKind,
  RunnerMode,
} from "./runners/types.ts";
import {
  appHtml,
  appJson,
  appJsonError,
  appMarkdown,
  APP_HTML_CSP,
  authorizeAppControl,
  checkAppRequestGuards,
  escapeHtml,
  isValidRepoIdentifier,
  mapAppError,
  readBoundedJsonObject,
  SECURITY_HEADERS,
} from "./security.ts";

export interface FactoryChecklistItem {
  key: string;
  label: string;
  configured: boolean;
  detail: string;
}

export interface FactoryBindingsStatus {
  durableObject: boolean;
  d1Directory: boolean;
  r2Blobs: boolean;
  staticAssets: boolean;
  boardTokenAuth: boolean;
  cfAccessAuth: boolean;
  runnerKind: RunnerKind;
  runnerMode: RunnerMode;
  sandboxBinding: boolean;
  pushConfigured: boolean;
  githubWebhook: boolean;
  githubProjectsWebhook: boolean;
  slackWebhook: boolean;
  linearWebhook: boolean;
}

export interface FactoryHandlerContext {
  board: Board;
  boardName: string;
  boardUrl: string;
  defaultChannel?: string;
  bindings: FactoryBindingsStatus;
  githubToken?: string;
  githubProjectsId?: string;
  githubProjectsStatusField?: string;
  githubFetch?: FetchLike;
  resolveRunner: (kind: RunnerKind, mode: RunnerMode) => Runner;
  authenticate: LayeredAuthenticator;
  now?: () => number;
}

const DEFAULT_FACTORY_CHANNEL = "factory";
const CHANNEL_PATTERN = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/;
const ROLE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,48}$/;
const MAX_PROMPT_LENGTH = 4_000;
const OPEN_TASK_STATES: ReadonlySet<string> = new Set([
  "ready",
  "claimed",
  "waiting",
  "blocked",
]);

export function buildFactoryChecklist(
  bindings: FactoryBindingsStatus,
): FactoryChecklistItem[] {
  const authDetail =
    bindings.boardTokenAuth && bindings.cfAccessAuth
      ? "BOARD_TOKEN + Cloudflare Access JWT"
      : bindings.boardTokenAuth
        ? "BOARD_TOKEN bearer auth"
        : bindings.cfAccessAuth
          ? "Cloudflare Access JWT"
          : "Missing auth config (fails closed)";

  const runnerDetail =
    bindings.runnerKind === "sandbox"
      ? bindings.sandboxBinding
        ? "Cloudflare Sandbox binding active (burst execution)"
        : "RUNNER_KIND=sandbox set, waiting for SANDBOX binding"
      : bindings.runnerMode === "push"
        ? bindings.pushConfigured
          ? "Local runner (push mode via HTTPS + HMAC)"
          : "RUNNER_MODE=push set, waiting for RUNNER_PUSH_URL + RUNNER_PUSH_SECRET"
        : "Local runner ($0 pull mode, zero inbound ports)";

  const webhooksEnabled = [
    bindings.githubWebhook ? "GitHub" : null,
    bindings.githubProjectsWebhook ? "GitHub Projects v2" : null,
    bindings.slackWebhook ? "Slack" : null,
    bindings.linearWebhook ? "Linear" : null,
  ].filter((name): name is string => name !== null);

  return [
    {
      key: "do",
      label: "Durable Object SQLite (BOARD)",
      configured: bindings.durableObject,
      detail: bindings.durableObject
        ? "Bound to BoardBackendDO (source of truth)"
        : "Missing BOARD Durable Object binding",
    },
    {
      key: "d1",
      label: "D1 Multi-Board Directory (BOARDS_DB)",
      configured: bindings.d1Directory,
      detail: bindings.d1Directory
        ? "Bound for /boards and /boards/:slug/*"
        : "Optional — running single-board mode at /",
    },
    {
      key: "r2",
      label: "R2 Attachment Blobs (BOARD_BLOBS)",
      configured: bindings.r2Blobs,
      detail: bindings.r2Blobs
        ? "Bound for durable attachments & direct uploads"
        : "Optional — attachments disabled (501 no_files) until BOARD_BLOBS is bound",
    },
    {
      key: "assets",
      label: "Workers Static Assets (ASSETS)",
      configured: bindings.staticAssets,
      detail: bindings.staticAssets
        ? "Bound for /inspect static UI bundles"
        : "Optional — stage assets to enable /inspect UI",
    },
    {
      key: "auth",
      label: "Layered Authentication",
      configured: bindings.boardTokenAuth || bindings.cfAccessAuth,
      detail: authDetail,
    },
    {
      key: "runner",
      label: "Agent Runner",
      configured:
        bindings.runnerKind === "sandbox"
          ? bindings.sandboxBinding
          : bindings.runnerMode === "push"
            ? bindings.pushConfigured
            : true,
      detail: runnerDetail,
    },
    {
      key: "webhooks",
      label: "Sync Webhooks (GitHub / Projects v2 / Slack / Linear)",
      configured: webhooksEnabled.length > 0,
      detail:
        webhooksEnabled.length > 0
          ? `Enabled: ${webhooksEnabled.join(", ")}`
          : "Optional — set webhook secrets to enable /webhooks/*",
    },
  ];
}

export function renderFactoryIndexMarkdown(options: {
  boardName: string;
  boardUrl: string;
  defaultChannel: string;
  bindings: FactoryBindingsStatus;
}): string {
  const url = options.boardUrl.replace(/\/+$/, "");
  const items = buildFactoryChecklist(options.bindings);
  const checklistLines = items.map(
    (item) =>
      `- [${item.configured ? "x" : " "}] **${item.label}** — ${item.detail}`,
  );

  return `# 🏖️ Boardwalk Factory 🌊

Self-hosted Cloudflare Worker control plane for **${options.boardName}** (\`${url}\`).

## ☀️ Live Setup Checklist

${checklistLines.join("\n")}

## 🌴 Onboard a Repository

1. **Point GitHub & GitHub Projects v2 webhooks** at this Worker:
   - Issues & PRs: \`POST ${url}/webhooks/github\` (set \`GITHUB_WEBHOOK_SECRET\`)
   - Projects v2 items: \`POST ${url}/webhooks/github-projects\` (set \`GITHUB_PROJECTS_WEBHOOK_SECRET\`)
   - Optional Slack / Linear: \`/webhooks/slack\`, \`/webhooks/linear\`
2. **Start a $0 local runner** (pull mode, zero inbound ports) on your Mac mini / NUC / dev box:
   \`\`\`bash
   BOARD_URL="${url}" \\
   BOARD_TOKEN="<your-board-token>" \\
   bun run --cwd apps/boardwalk runner:local -- \\
     --mode pull \\
     --channel "${options.defaultChannel}/" \\
     --worktrees-dir "$HOME/.cache/boardwalk/worktrees" \\
     -- <your-agent-command>
   \`\`\`
3. **Dispatch work directly** via \`POST ${url}/factory/dispatch\`:
   \`\`\`bash
   curl -X POST "${url}/factory/dispatch" \\
     -H "Authorization: Bearer $BOARD_TOKEN" \\
     -H "Content-Type: application/json" \\
     -d '{"repo":"owner/repo","channel":"${options.defaultChannel}","prompt":"Investigate failing CI test"}'
   \`\`\`

## 🐚 Useful Endpoints

- Inspector UI: \`${url}/inspect\`
- Swarm Live Dashboard: \`${url}/swarm/live\`
- Swarm Agent Join Guide: \`${url}/swarm/join.md\`
- Admin Health: \`${url}/admin/health\`
`;
}

function renderFactoryHtml(options: {
  boardName: string;
  boardUrl: string;
  defaultChannel: string;
  bindings: FactoryBindingsStatus;
}): string {
  const items = buildFactoryChecklist(options.bindings);
  const checklistHtml = items
    .map(
      (item) => `<tr>
        <td><span class="badge ${item.configured ? "ok" : "opt"}">${item.configured ? "Ready" : "Optional"}</span></td>
        <td><strong>${escapeHtml(item.label)}</strong></td>
        <td>${escapeHtml(item.detail)}</td>
      </tr>`,
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>🏖️ Boardwalk Factory 🌊</title>
<style>
  :root {
    --bg: #faf6ee;
    --surface: #ffffff;
    --fg: #182735;
    --muted: #586f80;
    --border: #e5dac6;
    --accent: #0f7a94;
    --accent-soft: #e4f3f6;
    --ok-bg: #dff5ec;
    --ok-fg: #13684a;
    --opt-bg: #f4ead6;
    --opt-fg: #75561f;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #101820;
      --surface: #16212c;
      --fg: #e9f0f5;
      --muted: #93a7b8;
      --border: #243545;
      --accent: #5ec2db;
      --accent-soft: #16303d;
      --ok-bg: #12362a;
      --ok-fg: #62dfa9;
      --opt-bg: #29241a;
      --opt-fg: #e8be74;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font: 14px/1.55 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: var(--bg);
    color: var(--fg);
  }
  header {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.75rem;
    padding: 0.8rem 1.25rem;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
  }
  .brand { font-weight: 700; font-size: 16px; }
  .pill {
    display: inline-block;
    padding: 0.15rem 0.55rem;
    border-radius: 999px;
    background: var(--accent-soft);
    color: var(--accent);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
  }
  nav { display: flex; gap: 0.9rem; }
  nav a { color: var(--accent); text-decoration: none; font-weight: 500; }
  nav a:hover { text-decoration: underline; }
  main { max-width: 980px; margin: 0 auto; padding: 1.25rem; display: grid; gap: 1.25rem; }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 1rem 1.2rem;
  }
  h2 { margin: 0 0 0.75rem; font-size: 15px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 0.55rem 0.6rem; border-bottom: 1px solid var(--border); }
  .badge {
    display: inline-block;
    padding: 0.15rem 0.5rem;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
  }
  .badge.ok { background: var(--ok-bg); color: var(--ok-fg); }
  .badge.opt { background: var(--opt-bg); color: var(--opt-fg); }
  pre {
    margin: 0.5rem 0 0;
    padding: 0.75rem;
    border-radius: 8px;
    background: var(--bg);
    border: 1px solid var(--border);
    overflow-x: auto;
    font-size: 12px;
  }
  form.dispatch {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 0.6rem;
    align-items: end;
    margin-bottom: 0.75rem;
  }
  label { display: flex; flex-direction: column; gap: 0.25rem; font-size: 12px; color: var(--muted); }
  input, select, button {
    font: inherit;
    padding: 0.45rem 0.6rem;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--fg);
  }
  button {
    cursor: pointer;
    background: var(--accent);
    color: #fff;
    border-color: transparent;
    font-weight: 600;
  }
  .status-dot { font-size: 12px; color: var(--muted); margin: 0.35rem 0 0; }
</style>
</head>
<body>
<header>
  <div>
    <span class="brand">🏖️ Boardwalk Factory 🌊</span>
    <span class="pill">${escapeHtml(options.boardName)}</span>
    <span class="pill">${escapeHtml(options.bindings.runnerKind)}/${escapeHtml(options.bindings.runnerMode)}</span>
  </div>
  <nav>
    <a href="/inspect">Inspect</a>
    <a href="/swarm/live">Swarm</a>
    <a href="/factory/index.md">index.md</a>
    <a href="/admin/health">Health</a>
  </nav>
</header>
<main>
  <section class="card">
    <h2>🚀 Dispatch a Factory Task</h2>
    <form id="factory-dispatch-form" class="dispatch">
      <label>Repository (owner/repo)
        <input name="repo" placeholder="acme/app" required>
      </label>
      <label>Channel
        <input name="channel" value="${escapeHtml(options.defaultChannel)}" placeholder="factory">
      </label>
      <label>Role
        <input name="role" value="work" placeholder="work">
      </label>
      <label>Prompt
        <input name="prompt" placeholder="Investigate failing CI test" required>
      </label>
      <button type="submit">Dispatch</button>
    </form>
    <p id="dispatch-feedback" class="status-dot"></p>
  </section>
  <section class="card">
    <h2>☀️ Live Setup Checklist</h2>
    <table>
      <thead>
        <tr><th>State</th><th>Component</th><th>Details</th></tr>
      </thead>
      <tbody>${checklistHtml}</tbody>
    </table>
  </section>
  <section class="card">
    <h2>🌴 Onboard a Repo</h2>
    <p>Configure your repository webhooks to post to <code>/webhooks/github</code> and <code>/webhooks/github-projects</code>, or dispatch directly from CLI/agents:</p>
    <pre>curl -X POST "${escapeHtml(options.boardUrl.replace(/\/+$/, ""))}/factory/dispatch" \\
  -H "Authorization: Bearer $BOARD_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"repo":"owner/repo","channel":"${escapeHtml(options.defaultChannel)}","prompt":"Fix flaky test"}'</pre>
  </section>
</main>
<script type="module" src="/factory/factory.js"></script>
</body>
</html>`;
}

const FACTORY_CLIENT_JS = `const formEl = document.getElementById("factory-dispatch-form");
const feedbackEl = document.getElementById("dispatch-feedback");

if (formEl) {
  formEl.addEventListener("submit", async (event) => {
    event.preventDefault();
    const fd = new FormData(formEl);
    const body = {
      repo: String(fd.get("repo") || "").trim(),
      channel: String(fd.get("channel") || "").trim(),
      role: String(fd.get("role") || "work").trim(),
      prompt: String(fd.get("prompt") || "").trim(),
    };
    try {
      const res = await fetch("/factory/dispatch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (feedbackEl) {
        feedbackEl.textContent = res.ok
          ? "Dispatched task " + (data.taskId || "") + " (" + (data.dispatch?.runId || "") + ")"
          : "Dispatch failed: " + (data.error?.message || res.status);
      }
      if (res.ok) {
        formEl.reset();
      }
    } catch {
      if (feedbackEl) {
        feedbackEl.textContent = "Dispatch failed: network error";
      }
    }
  });
}
`;

function prefersHtml(request: Request): boolean {
  const accept = request.headers.get("accept")?.toLowerCase() ?? "";
  if (!accept.includes("text/html")) return false;
  if (accept.includes("text/markdown")) {
    return accept.indexOf("text/html") < accept.indexOf("text/markdown");
  }
  return true;
}

/**
 * Handles all `/factory` and `/factory/*` HTTP requests (fail-closed behind
 * layered auth, `manage` at `*` authorization, and same-origin CSRF protection
 * on non-bearer mutations).
 */
export async function handleFactoryRequest(
  request: Request,
  ctx: FactoryHandlerContext,
): Promise<Response> {
  const authResult = await ctx.authenticate({
    audience: ctx.boardUrl,
    headers: request.headers,
  });
  if (authResult instanceof Response) {
    return authResult;
  }

  const guardDenied = checkAppRequestGuards(request, authResult);
  if (guardDenied !== null) {
    return guardDenied;
  }

  const authzDenied = await authorizeAppControl(request, ctx.board);
  if (authzDenied !== null) {
    return authzDenied;
  }

  const url = new URL(request.url);
  const subpath =
    url.pathname === "/factory"
      ? "/"
      : url.pathname.startsWith("/factory/")
        ? url.pathname.slice("/factory".length)
        : null;
  if (subpath === null) {
    return appJsonError(404, "not_found", "factory route not found");
  }

  const defaultChannel = ctx.defaultChannel?.trim() || DEFAULT_FACTORY_CHANNEL;
  const reading = request.method === "GET" || request.method === "HEAD";

  try {
    // GET /factory/factory.js -> client script for interactive dispatch form
    if (subpath === "/factory.js") {
      if (!reading) {
        return appJsonError(405, "method_not_allowed", "method not allowed", {
          allow: "GET, HEAD",
        });
      }
      return new Response(
        request.method === "HEAD" ? null : FACTORY_CLIENT_JS,
        {
          status: 200,
          headers: {
            ...SECURITY_HEADERS,
            "content-security-policy": APP_HTML_CSP,
            "content-type": "text/javascript; charset=utf-8",
          },
        },
      );
    }

    // GET /factory/index.md -> always markdown
    if (subpath === "/index.md") {
      if (!reading) {
        return appJsonError(405, "method_not_allowed", "method not allowed", {
          allow: "GET, HEAD",
        });
      }
      const md = renderFactoryIndexMarkdown({
        boardName: ctx.boardName,
        boardUrl: ctx.boardUrl,
        defaultChannel,
        bindings: ctx.bindings,
      });
      return appMarkdown(md, 200, request.method === "HEAD");
    }

    // GET /factory (and /factory/) -> HTML to browsers, markdown to non-browsers
    if (subpath === "/") {
      if (!reading) {
        return appJsonError(405, "method_not_allowed", "method not allowed", {
          allow: "GET, HEAD",
        });
      }
      if (prefersHtml(request)) {
        const html = renderFactoryHtml({
          boardName: ctx.boardName,
          boardUrl: ctx.boardUrl,
          defaultChannel,
          bindings: ctx.bindings,
        });
        return appHtml(html, 200, request.method === "HEAD");
      }
      const md = renderFactoryIndexMarkdown({
        boardName: ctx.boardName,
        boardUrl: ctx.boardUrl,
        defaultChannel,
        bindings: ctx.bindings,
      });
      return appMarkdown(md, 200, request.method === "HEAD");
    }

    // POST /factory/dispatch
    if (subpath === "/dispatch" || subpath === "/dispatch/") {
      if (request.method !== "POST") {
        return appJsonError(405, "method_not_allowed", "method not allowed", {
          allow: "POST",
        });
      }

      const bodyResult = await readBoundedJsonObject(request);
      if (!bodyResult.ok) return bodyResult.response;
      const body = bodyResult.value;

      const repo = typeof body.repo === "string" ? body.repo.trim() : "";
      if (!isValidRepoIdentifier(repo)) {
        return appJsonError(
          400,
          "invalid_request",
          "repo must be a valid owner/repo identifier",
        );
      }

      const channel =
        typeof body.channel === "string" && body.channel.trim().length > 0
          ? body.channel.trim()
          : defaultChannel;
      if (!CHANNEL_PATTERN.test(channel)) {
        return appJsonError(400, "invalid_request", "invalid channel path");
      }

      const namedRole =
        typeof body.role === "string" && body.role.trim().length > 0
          ? body.role.trim()
          : null;
      let role = namedRole ?? "work";
      if (!ROLE_PATTERN.test(role)) {
        return appJsonError(400, "invalid_request", "invalid role name");
      }

      const runnerRaw = body.runner ?? ctx.bindings.runnerKind;
      if (runnerRaw !== "local" && runnerRaw !== "sandbox") {
        return appJsonError(
          400,
          "invalid_request",
          'runner must be "local" or "sandbox"',
        );
      }
      const runnerKind: RunnerKind = runnerRaw;

      const runnerModeRaw =
        body.runnerMode ??
        (runnerKind === "sandbox" ? "push" : ctx.bindings.runnerMode);
      if (runnerModeRaw !== "pull" && runnerModeRaw !== "push") {
        return appJsonError(
          400,
          "invalid_request",
          'runnerMode must be "pull" or "push"',
        );
      }
      const runnerMode: RunnerMode =
        runnerKind === "sandbox" ? "push" : runnerModeRaw;

      const existingTaskId =
        typeof body.taskId === "string" && body.taskId.trim().length > 0
          ? body.taskId.trim()
          : null;
      const threadId =
        typeof body.threadId === "string" && body.threadId.trim().length > 0
          ? body.threadId.trim()
          : null;
      let prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      if (prompt.length > MAX_PROMPT_LENGTH) {
        return appJsonError(
          400,
          "invalid_request",
          `prompt must be at most ${MAX_PROMPT_LENGTH} characters`,
        );
      }

      let taskId: string;
      let taskChannel: string;

      if (existingTaskId !== null) {
        const thread = await ctx.board.thread(existingTaskId);
        if (!thread.message.task) {
          return appJsonError(
            400,
            "invalid_request",
            `message ${existingTaskId} is not a task`,
          );
        }
        if (!OPEN_TASK_STATES.has(thread.message.task.state)) {
          return appJsonError(
            409,
            "task_not_open",
            `task ${existingTaskId} is ${thread.message.task.state} and cannot be dispatched`,
          );
        }
        taskId = thread.message.id;
        taskChannel = thread.message.channel;
        if (prompt.length === 0) {
          prompt = thread.message.text.slice(0, MAX_PROMPT_LENGTH);
        }
        // A task keeps the role it has unless this dispatch names one.
        const heldRole = thread.message.labels["factory.role"];
        if (
          namedRole === null &&
          heldRole !== undefined &&
          ROLE_PATTERN.test(heldRole)
        ) {
          role = heldRole;
        }
        // A pull runner claims the task itself: its labels are all it knows.
        await ctx.board.label(taskId, {
          set: { "factory.repo": repo, "factory.role": role },
        });
      } else if (threadId !== null) {
        const promoted = await ctx.board.tasks.create({ re: threadId });
        taskId = promoted.task.id;
        taskChannel = promoted.task.channel;
        if (prompt.length === 0) {
          prompt = promoted.task.text.slice(0, MAX_PROMPT_LENGTH);
        }
        await ctx.board.label(taskId, {
          set: {
            "factory.repo": repo,
            "factory.role": role,
          },
        });
      } else {
        if (prompt.length === 0) {
          return appJsonError(
            400,
            "invalid_request",
            `prompt must be a non-empty string up to ${MAX_PROMPT_LENGTH} characters`,
          );
        }
        const created = await ctx.board.tasks.create(channel, {
          text: prompt,
          labels: {
            "factory.repo": repo,
            "factory.role": role,
            "factory.runner": runnerKind,
            "factory.runner_mode": runnerMode,
          },
        });
        taskId = created.task.id;
        taskChannel = created.task.channel;
      }

      const nowMs = (ctx.now ?? Date.now)();
      const createdAt = new Date(nowMs).toISOString();
      const job: RunnerJob = {
        id: `factory-${taskId}-${nowMs.toString(36)}`,
        board: ctx.boardName,
        channel: taskChannel,
        taskId,
        claimEpoch: null,
        claimToken: null,
        repo,
        prompt,
        role,
        createdAt,
      };

      const activeRunner: Runner = ctx.resolveRunner(runnerKind, runnerMode);
      const activeDispatch =
        runnerKind === "sandbox" ||
        (runnerKind === "local" && runnerMode === "push");

      const preRunId =
        activeRunner instanceof CloudflareSandboxRunner
          ? activeRunner.sandboxNameFor(job.id)
          : job.id;

      if (activeDispatch) {
        await ctx.board.label(taskId, {
          set: {
            "factory.dispatched": preRunId,
            "factory.dispatched_at": createdAt,
          },
        });
      }

      let dispatch: RunnerDispatchResult;
      try {
        dispatch = await activeRunner.dispatch(job);
      } catch (error) {
        if (activeDispatch) {
          await ctx.board
            .label(taskId, {
              unset: ["factory.dispatched", "factory.dispatched_at"],
            })
            .catch(() => {});
        }
        throw error;
      }

      if (activeDispatch) {
        if (!dispatch.ok) {
          await ctx.board
            .label(taskId, {
              unset: ["factory.dispatched", "factory.dispatched_at"],
            })
            .catch(() => {});
        } else if (dispatch.runId !== preRunId) {
          await ctx.board
            .label(taskId, { set: { "factory.dispatched": dispatch.runId } })
            .catch(() => {});
        }
      }

      return appJson(
        {
          ok: dispatch.ok,
          taskId,
          channel: taskChannel,
          runner: runnerKind,
          runnerMode,
          dispatch,
        },
        dispatch.ok ? 201 : 502,
      );
    }

    // POST /factory/sync-project -> outbound GitHub Projects v2 status sync
    if (subpath === "/sync-project" || subpath === "/sync-project/") {
      if (request.method !== "POST") {
        return appJsonError(405, "method_not_allowed", "method not allowed", {
          allow: "POST",
        });
      }

      const token = ctx.githubToken?.trim() ?? "";
      if (token.length === 0) {
        return appJsonError(
          501,
          "github_token_not_configured",
          "GITHUB_TOKEN is required for outbound GitHub Projects v2 sync",
        );
      }

      const bodyResult = await readBoundedJsonObject(request);
      if (!bodyResult.ok) return bodyResult.response;
      const body = bodyResult.value;

      const taskId = typeof body.taskId === "string" ? body.taskId.trim() : "";
      if (taskId.length === 0) {
        return appJsonError(
          400,
          "invalid_request",
          "taskId must be a non-empty string",
        );
      }

      const projectId =
        typeof body.projectId === "string" && body.projectId.trim().length > 0
          ? body.projectId.trim()
          : (ctx.githubProjectsId?.trim() ?? "");
      if (projectId.length === 0) {
        return appJsonError(
          400,
          "invalid_request",
          "projectId (or GITHUB_PROJECTS_ID) is required",
        );
      }

      const thread = await ctx.board.thread(taskId);
      if (!thread.message.task) {
        return appJsonError(
          400,
          "invalid_request",
          `message ${taskId} is not a task`,
        );
      }
      const hasItemId =
        typeof body.itemId === "string" && body.itemId.trim().length > 0;
      const hasContentId =
        typeof body.contentId === "string" && body.contentId.trim().length > 0;
      const hasStoredItemId =
        thread.message.labels["github.project_item_id"] !== undefined ||
        thread.message.labels["gh_project_item"] !== undefined;
      if (!hasItemId && !hasContentId && !hasStoredItemId) {
        return appJsonError(
          400,
          "invalid_request",
          "itemId, contentId, or a stored project item label is required",
        );
      }

      const client = new GitHubProjectsClient({
        token,
        ...(ctx.githubFetch ? { fetch: ctx.githubFetch } : {}),
      });
      const statusFieldName =
        typeof body.statusFieldName === "string" &&
        body.statusFieldName.trim().length > 0
          ? body.statusFieldName.trim()
          : ctx.githubProjectsStatusField?.trim() || undefined;

      try {
        const result = await syncTaskToGitHubProject({
          client,
          projectId,
          task: thread.message.task,
          labels: thread.message.labels,
          board: ctx.board,
          messageId: thread.message.id,
          ...(typeof body.itemId === "string" && body.itemId.trim().length > 0
            ? { itemId: body.itemId.trim() }
            : {}),
          ...(typeof body.contentId === "string" &&
          body.contentId.trim().length > 0
            ? { contentId: body.contentId.trim() }
            : {}),
          ...(statusFieldName ? { statusFieldName } : {}),
        });
        return appJson({
          ok: true,
          taskId: thread.message.id,
          state: thread.message.task.state,
          result,
        });
      } catch (error) {
        if (error instanceof GitHubGraphQLError) {
          return appJsonError(502, "github_graphql_error", error.message);
        }
        if (error instanceof Error) {
          return appJsonError(502, "github_sync_error", error.message);
        }
        throw error;
      }
    }

    return appJsonError(404, "not_found", `unknown factory route: ${subpath}`);
  } catch (error) {
    return mapAppError(error);
  }
}
