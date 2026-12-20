/**
 * Boardwalk Swarm control plane (`/swarm/*`) and cron reconciler (`reconcileSwarm`).
 *
 * Stores all run metadata and task queues directly in the Boardwalk Durable
 * Object (`swarm/runs` + `swarm/<slug>`), serves a live HTML dashboard + SSE
 * stream, and dispatches ready tasks through the pluggable Runner abstraction
 * (`local` pull/push or `@cloudflare/sandbox`).
 *
 * 100% `workerd`-compatible — zero Node/Bun-only imports.
 */
import type { Board, MessageView, ThreadSummaryView } from "@vercel/board";
import type { LayeredAuthenticator } from "boardwalk-cf";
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
  checkMutationGuards,
  escapeHtml,
  readBoundedJsonObject,
  SECURITY_HEADERS,
} from "./security.ts";

export type SwarmScenario = "pipeline" | "review";
export type SwarmRunStatus = "running" | "stopped" | "completed" | "failed";

export interface SwarmRunRecord {
  slug: string;
  threadId: string;
  channel: string;
  repo: string;
  goal: string;
  scenario: SwarmScenario;
  agents: number;
  runner: RunnerKind;
  runnerMode: RunnerMode;
  status: SwarmRunStatus;
  createdAt: string;
  timeLimitMinutes: number;
  startedBy: string;
}

export interface SwarmTaskCounts {
  ready: number;
  claimed: number;
  waiting: number;
  blocked: number;
  completed: number;
  failed: number;
  canceled: number;
}

export interface SwarmRunView extends SwarmRunRecord {
  tasks: SwarmTaskCounts;
}

export interface SwarmTaskItem {
  id: string;
  channel: string;
  state: string;
  role: string;
  repo: string;
  text: string;
  claimActor: string | null;
  dispatched: string | null;
  createdAt: string;
}

export interface SwarmHandlerContext {
  board: Board;
  boardName: string;
  boardUrl: string;
  channelPrefix?: string;
  defaultRunnerKind: RunnerKind;
  defaultRunnerMode: RunnerMode;
  resolveRunner: (kind: RunnerKind, mode: RunnerMode) => Runner;
  authenticate: LayeredAuthenticator;
  now?: () => number;
}

export interface ReconcileSwarmOptions {
  channelPrefix?: string;
  boardName?: string;
  now?: () => number;
  resolveRunner?: (kind: RunnerKind, mode: RunnerMode) => Runner;
}

export interface ReconcileSwarmResult {
  checkedRuns: number;
  dispatched: RunnerDispatchResult[];
  stopped: string[];
  completed: string[];
  errors: string[];
}

const DEFAULT_SWARM_PREFIX = "swarm";
const DEFAULT_TIME_LIMIT_MINUTES = 60;
const MAX_TIME_LIMIT_MINUTES = 1_440;
const MAX_AGENTS = 64;
const MAX_GOAL_LENGTH = 4_000;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{1,40}$/;
const STOP_ROUTE = /^\/api\/runs\/([^/]+)\/stop$/;
const OPEN_TASK_STATES: ReadonlySet<string> = new Set([
  "ready",
  "claimed",
  "waiting",
  "blocked",
]);

function normalizePrefix(raw: string | undefined): string {
  const cleaned = (raw ?? DEFAULT_SWARM_PREFIX)
    .trim()
    .toLowerCase()
    .replace(/^\/+|\/+$/g, "");
  return cleaned.length > 0 ? cleaned : DEFAULT_SWARM_PREFIX;
}

function emptyTaskCounts(): SwarmTaskCounts {
  return {
    ready: 0,
    claimed: 0,
    waiting: 0,
    blocked: 0,
    completed: 0,
    failed: 0,
    canceled: 0,
  };
}

function generateRunSlug(nowMs: number): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  const timePart = (nowMs % 1_000_000).toString(36).padStart(4, "0");
  return `r${timePart}${hex}`;
}

function parseRunStatus(value: unknown): SwarmRunStatus {
  if (
    value === "running" ||
    value === "stopped" ||
    value === "completed" ||
    value === "failed"
  ) {
    return value;
  }
  return "running";
}

function parseRunFromMessage(
  message: MessageView,
  prefix: string,
): SwarmRunRecord | null {
  const slugLabel = message.labels["swarm.run"];
  if (!slugLabel || !SLUG_PATTERN.test(slugLabel)) return null;

  let parsed: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(message.text) as unknown;
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    // Allow partially labeled threads to still parse gracefully.
  }

  const repo =
    typeof parsed.repo === "string"
      ? parsed.repo
      : (message.labels["swarm.repo"] ?? "unknown/repo");
  const goal =
    typeof parsed.goal === "string" ? parsed.goal : message.text.slice(0, 500);
  const scenario: SwarmScenario =
    parsed.scenario === "review" ||
    message.labels["swarm.scenario"] === "review"
      ? "review"
      : "pipeline";
  const agents =
    typeof parsed.agents === "number" &&
    Number.isInteger(parsed.agents) &&
    parsed.agents >= 1
      ? Math.min(MAX_AGENTS, parsed.agents)
      : 2;
  const runner: RunnerKind =
    parsed.runner === "sandbox" || message.labels["swarm.runner"] === "sandbox"
      ? "sandbox"
      : "local";
  const runnerMode: RunnerMode =
    runner === "sandbox"
      ? "push"
      : parsed.runnerMode === "push" ||
          message.labels["swarm.runner_mode"] === "push"
        ? "push"
        : "pull";
  const timeLimitMinutes =
    typeof parsed.timeLimitMinutes === "number" &&
    Number.isFinite(parsed.timeLimitMinutes) &&
    parsed.timeLimitMinutes > 0
      ? Math.min(MAX_TIME_LIMIT_MINUTES, Math.floor(parsed.timeLimitMinutes))
      : DEFAULT_TIME_LIMIT_MINUTES;
  const status = parseRunStatus(
    message.labels["swarm.status"] ?? parsed.status,
  );
  const createdAt =
    typeof parsed.createdAt === "string" ? parsed.createdAt : message.createdAt;
  const startedBy =
    typeof parsed.startedBy === "string" ? parsed.startedBy : "operator";

  return {
    slug: slugLabel,
    threadId: message.id,
    channel: `${prefix}/${slugLabel}`,
    repo,
    goal,
    scenario,
    agents,
    runner,
    runnerMode,
    status,
    createdAt,
    timeLimitMinutes,
    startedBy,
  };
}

function summarizeTaskView(summary: ThreadSummaryView): SwarmTaskItem {
  const msg = summary.message;
  return {
    id: msg.id,
    channel: msg.channel,
    state: msg.task?.state ?? "unknown",
    role: msg.labels["swarm.role"] ?? "work",
    repo: msg.labels["swarm.repo"] ?? "",
    text: msg.text,
    claimActor: msg.task?.claim?.actor ?? null,
    dispatched: msg.labels["swarm.dispatched"] ?? null,
    createdAt: msg.createdAt,
  };
}

function countTasksByState(
  tasks: readonly ThreadSummaryView[],
): SwarmTaskCounts {
  const counts = emptyTaskCounts();
  for (const item of tasks) {
    const state = item.message.task?.state;
    if (state === "ready") counts.ready += 1;
    else if (state === "claimed") counts.claimed += 1;
    else if (state === "waiting") counts.waiting += 1;
    else if (state === "blocked") counts.blocked += 1;
    else if (state === "completed") counts.completed += 1;
    else if (state === "failed") counts.failed += 1;
    else if (state === "canceled") counts.canceled += 1;
  }
  return counts;
}

export async function listSwarmRuns(
  board: Board,
  channelPrefix = DEFAULT_SWARM_PREFIX,
): Promise<SwarmRunView[]> {
  const prefix = normalizePrefix(channelPrefix);
  const runsChannel = `${prefix}/runs`;
  const [threadsPage, tasksPage] = await Promise.all([
    board.threads({ channel: runsChannel, limit: 100 }),
    board.tasks.list({ channel: `${prefix}/`, state: "all", limit: 500 }),
  ]);

  const tasksByChannel = new Map<string, ThreadSummaryView[]>();
  for (const taskSummary of tasksPage.tasks) {
    const ch = taskSummary.message.channel;
    const list = tasksByChannel.get(ch) ?? [];
    list.push(taskSummary);
    tasksByChannel.set(ch, list);
  }

  const runs: SwarmRunView[] = [];
  for (const summary of threadsPage.threads) {
    const parsed = parseRunFromMessage(summary.message, prefix);
    if (!parsed) continue;
    const channelTasks = tasksByChannel.get(parsed.channel) ?? [];
    runs.push({
      ...parsed,
      tasks: countTasksByState(channelTasks),
    });
  }
  return runs;
}

async function buildLiveSnapshot(board: Board, prefix: string) {
  const [runs, tasksPage, eventsPage] = await Promise.all([
    listSwarmRuns(board, prefix),
    board.tasks.list({ channel: `${prefix}/`, state: "all", limit: 200 }),
    board.poll({ channel: `${prefix}/`, last: 25 }),
  ]);

  const tasksByState: Record<string, SwarmTaskItem[]> = {
    ready: [],
    claimed: [],
    waiting: [],
    blocked: [],
    completed: [],
    failed: [],
    canceled: [],
  };

  for (const summary of tasksPage.tasks) {
    const item = summarizeTaskView(summary);
    const bucket = tasksByState[item.state];
    if (bucket) {
      bucket.push(item);
    }
  }

  return {
    snapshot: {
      runs,
      tasksByState,
      recentEvents: eventsPage.events,
    },
    cursor: eventsPage.cursor,
  };
}

function shouldActivelyDispatch(kind: RunnerKind, mode: RunnerMode): boolean {
  return kind === "sandbox" || (kind === "local" && mode === "push");
}

function makeRunnerJob(
  boardName: string,
  run: SwarmRunRecord,
  task: MessageView,
  nowIso: string,
): RunnerJob {
  const role = task.labels["swarm.role"] ?? "work";
  return {
    id: `${run.slug}-${task.id}`,
    board: boardName,
    channel: task.channel,
    taskId: task.id,
    claimEpoch: null,
    claimToken: null,
    repo: run.repo,
    prompt: task.text,
    role,
    createdAt: nowIso,
  };
}

/**
 * Cron-callable reconciler: checks active runs in `${prefix}/runs`, stops runs
 * past their time limit, marks finished runs completed/failed, and dispatches
 * ready tasks to push or sandbox runners up to each run's `agents` limit.
 */
export async function reconcileSwarm(
  board: Board,
  runner: Runner,
  options: ReconcileSwarmOptions = {},
): Promise<ReconcileSwarmResult> {
  const prefix = normalizePrefix(options.channelPrefix);
  const boardName = options.boardName ?? "general";
  const now = options.now ?? Date.now;
  const nowMs = now();
  const nowIso = new Date(nowMs).toISOString();

  const result: ReconcileSwarmResult = {
    checkedRuns: 0,
    dispatched: [],
    stopped: [],
    completed: [],
    errors: [],
  };

  const runs = await listSwarmRuns(board, prefix);
  for (const run of runs) {
    if (run.status !== "running") continue;
    result.checkedRuns += 1;

    const runTasksPage = await board.tasks.list({
      channel: run.channel,
      state: "all",
      limit: 200,
    });
    const runTasks = runTasksPage.tasks;
    const openTasks = runTasks.filter((t) =>
      OPEN_TASK_STATES.has(t.message.task?.state ?? ""),
    );

    const createdMs = Date.parse(run.createdAt);
    const limitMs = run.timeLimitMinutes * 60_000;
    const expired = Number.isFinite(createdMs) && nowMs - createdMs >= limitMs;

    const activeRunner = options.resolveRunner
      ? options.resolveRunner(run.runner, run.runnerMode)
      : runner;

    if (expired) {
      try {
        await board.label(run.threadId, { set: { "swarm.status": "stopped" } });
        for (const taskSummary of openTasks) {
          await board.tasks
            .cancel(
              taskSummary.message.id,
              `swarm run ${run.slug} exceeded its ${run.timeLimitMinutes}m time limit`,
            )
            .catch(() => {});
          const dispatchedRunId =
            taskSummary.message.labels["swarm.dispatched"];
          if (dispatchedRunId) {
            await activeRunner.stop(dispatchedRunId).catch(() => {});
          }
        }
        await board
          .reply(
            run.threadId,
            `Swarm run \`${run.slug}\` stopped automatically after reaching its ${run.timeLimitMinutes}m time limit.`,
          )
          .catch(() => {});
        result.stopped.push(run.slug);
      } catch (error) {
        result.errors.push(
          `stop(${run.slug}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      continue;
    }

    if (runTasks.length > 0 && openTasks.length === 0) {
      const counts = countTasksByState(runTasks);
      const terminalStatus: SwarmRunStatus =
        counts.failed > 0 && counts.completed === 0 ? "failed" : "completed";
      try {
        await board.label(run.threadId, {
          set: { "swarm.status": terminalStatus },
        });
        await board
          .reply(
            run.threadId,
            `Swarm run \`${run.slug}\` finished (${terminalStatus}): ${counts.completed} completed, ${counts.failed} failed, ${counts.canceled} canceled.`,
          )
          .catch(() => {});
        result.completed.push(run.slug);
      } catch (error) {
        result.errors.push(
          `complete(${run.slug}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      continue;
    }

    if (!shouldActivelyDispatch(run.runner, run.runnerMode)) {
      continue;
    }

    const inFlightCount = runTasks.filter(
      (t) =>
        t.message.task?.state === "claimed" ||
        (t.message.task?.state === "ready" &&
          Boolean(t.message.labels["swarm.dispatched"])),
    ).length;

    const capacity = Math.max(0, run.agents - inFlightCount);
    if (capacity === 0) continue;

    const readyUndispatched = runTasks
      .filter(
        (t) =>
          t.message.task?.state === "ready" &&
          !t.message.labels["swarm.dispatched"],
      )
      .slice(0, capacity);

    for (const taskSummary of readyUndispatched) {
      const job = makeRunnerJob(boardName, run, taskSummary.message, nowIso);
      try {
        const dispatchRes = await activeRunner.dispatch(job);
        result.dispatched.push(dispatchRes);
        if (dispatchRes.ok) {
          await board.label(taskSummary.message.id, {
            set: { "swarm.dispatched": dispatchRes.runId },
          });
        }
      } catch (error) {
        result.errors.push(
          `dispatch(${job.id}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  return result;
}

export function renderSwarmJoinMarkdown(options: {
  boardUrl: string;
  boardName: string;
  channelPrefix: string;
}): string {
  const prefix = normalizePrefix(options.channelPrefix);
  const url = options.boardUrl.replace(/\/+$/, "");
  return `# 🏖️ Join the Boardwalk Swarm 🌊

Work tasks from **${options.boardName}** (\`${url}\`) under the \`${prefix}/\` channel prefix.
No inbound ports required — claim tasks over outbound HTTPS!

## 1. Environment

\`\`\`bash
export BOARD_URL="${url}"
export BOARD_TOKEN="<your-board-token>"
\`\`\`

## 2. Join with the \`vb\` CLI

\`\`\`bash
# Claim the oldest ready swarm task (including tasks opened by the Worker):
npx @vercel/board tasks claim ${prefix}/ --from board:client --lease 300 --wait 30

# Read the task thread and work log:
npx @vercel/board read <task-id>

# Post progress updates in the thread:
npx @vercel/board reply <task-id> "🌴 Working on it..."

# Renew the claim lease while working:
npx @vercel/board tasks renew <task-id> --epoch <epoch> --token <token> --lease 300

# Settle when done:
npx @vercel/board tasks complete <task-id> --epoch <epoch> --token <token> --result "Opened PR #..."
# Or fail with a clear reason:
npx @vercel/board tasks fail <task-id> --epoch <epoch> --token <token> --reason "Tests failed: ..."
\`\`\`

## 3. Run the $0 Local Pull Daemon (macmini / nucbox / laptop)

\`\`\`bash
BOARD_URL="${url}" \\
BOARD_TOKEN="<your-board-token>" \\
bun run --cwd apps/boardwalk runner:local -- \\
  --mode pull \\
  --channel "${prefix}/" \\
  --worktrees-dir "$HOME/.cache/boardwalk/worktrees" \\
  -- <your-agent-command> [args...]
\`\`\`

- Zero inbound ports or firewall changes needed.
- Every job runs in an isolated worktree under \`--worktrees-dir\` (never \`/tmp\`).
- Leases renew automatically while your agent runs, and stdout/stderr are posted back to the task thread.
`;
}

function renderSwarmLiveHtml(options: {
  boardName: string;
  channelPrefix: string;
  defaultRunnerKind: RunnerKind;
  defaultRunnerMode: RunnerMode;
}): string {
  const boardEsc = escapeHtml(options.boardName);
  const prefixEsc = escapeHtml(options.channelPrefix);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>🏖️ Boardwalk Swarm 🌊</title>
<style>
  :root {
    --bg: #faf6ee;
    --surface: #ffffff;
    --fg: #182735;
    --muted: #586f80;
    --border: #e5dac6;
    --accent: #0f7a94;
    --accent-soft: #e4f3f6;
    --sand: #f4ead6;
    --ok: #1b7f5a;
    --warn: #b4690e;
    --bad: #c0392b;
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
      --sand: #1c2936;
      --ok: #4cd29d;
      --warn: #f0b052;
      --bad: #ef7467;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font: 14px/1.5 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: var(--bg);
    color: var(--fg);
  }
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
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
  nav { display: flex; gap: 0.9rem; align-items: center; }
  nav a { color: var(--accent); text-decoration: none; font-weight: 500; }
  nav a:hover { text-decoration: underline; }
  main { max-width: 1120px; margin: 0 auto; padding: 1.25rem; display: grid; gap: 1.25rem; }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 1rem 1.15rem;
  }
  h2 { margin: 0 0 0.75rem; font-size: 15px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 0.75rem; }
  .stat {
    background: var(--sand);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 0.7rem 0.85rem;
  }
  .stat-label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
  .stat-value { font-size: 22px; font-weight: 700; margin-top: 0.15rem; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 0.5rem 0.6rem; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); font-weight: 600; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .feed { max-height: 280px; overflow-y: auto; display: flex; flex-direction: column; gap: 0.4rem; }
  .feed-item { padding: 0.45rem 0.6rem; background: var(--sand); border-radius: 8px; font-size: 12px; }
  form.launch { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 0.6rem; align-items: end; }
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
  button.stop { background: var(--bad); font-size: 12px; padding: 0.25rem 0.55rem; }
  .status-dot { font-size: 12px; color: var(--muted); }
</style>
</head>
<body>
<header>
  <div>
    <span class="brand">🏖️ Boardwalk Swarm 🌊</span>
    <span class="pill">${boardEsc}</span>
    <span class="pill">${prefixEsc}/</span>
  </div>
  <nav>
    <span id="sse-status" class="status-dot">☀️ Connecting…</span>
    <a href="/inspect">Inspect</a>
    <a href="/factory">Factory</a>
    <a href="/swarm/join.md">join.md</a>
    <a href="/admin/health">Health</a>
  </nav>
</header>
<main>
  <section class="card">
    <h2>🌴 Launch a Swarm Run</h2>
    <form id="launch-form" class="launch">
      <label>Repository (owner/repo)
        <input name="repo" placeholder="acme/app" required>
      </label>
      <label>Goal
        <input name="goal" placeholder="Audit tests and fix flaky specs" required>
      </label>
      <label>Scenario
        <select name="scenario">
          <option value="pipeline">pipeline</option>
          <option value="review">review</option>
        </select>
      </label>
      <label>Agents
        <input name="agents" type="number" min="1" max="64" value="2">
      </label>
      <label>Runner
        <select name="runner">
          <option value="local"${options.defaultRunnerKind === "local" ? " selected" : ""}>local</option>
          <option value="sandbox"${options.defaultRunnerKind === "sandbox" ? " selected" : ""}>sandbox</option>
        </select>
      </label>
      <label>Mode
        <select name="runnerMode">
          <option value="pull"${options.defaultRunnerMode === "pull" ? " selected" : ""}>pull</option>
          <option value="push"${options.defaultRunnerMode === "push" ? " selected" : ""}>push</option>
        </select>
      </label>
      <button type="submit">🚀 Launch</button>
    </form>
    <p id="launch-feedback" class="status-dot"></p>
  </section>

  <section class="card">
    <h2>🐚 Tasks by State</h2>
    <div id="task-stats" class="grid"></div>
  </section>

  <section class="card">
    <h2>☀️ Active &amp; Recent Runs</h2>
    <table>
      <thead>
        <tr>
          <th>Run</th>
          <th>Repo</th>
          <th>Scenario</th>
          <th>Runner</th>
          <th>Status</th>
          <th>Tasks</th>
          <th>Action</th>
        </tr>
      </thead>
      <tbody id="runs-body">
        <tr><td colspan="7">Loading runs…</td></tr>
      </tbody>
    </table>
  </section>

  <section class="card">
    <h2>🌊 Live Event Stream</h2>
    <div id="event-feed" class="feed"></div>
  </section>
</main>
<script type="module" src="/swarm/live.js"></script>
</body>
</html>`;
}

const SWARM_LIVE_CLIENT_JS = `const statusEl = document.getElementById("sse-status");
const statsEl = document.getElementById("task-stats");
const runsEl = document.getElementById("runs-body");
const feedEl = document.getElementById("event-feed");
const formEl = document.getElementById("launch-form");
const feedbackEl = document.getElementById("launch-feedback");

const STATES = ["ready", "claimed", "waiting", "blocked", "completed", "failed", "canceled"];

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
}

function renderSnapshot(snap) {
  if (statsEl) {
    const byState = snap.tasksByState || {};
    statsEl.innerHTML = STATES.map((state) => {
      const count = Array.isArray(byState[state]) ? byState[state].length : 0;
      return '<div class="stat"><div class="stat-label">' + esc(state) + '</div><div class="stat-value">' + count + '</div></div>';
    }).join("");
  }
  if (runsEl) {
    const runs = Array.isArray(snap.runs) ? snap.runs : [];
    if (runs.length === 0) {
      runsEl.innerHTML = '<tr><td colspan="7">No swarm runs yet — launch one above or join via /swarm/join.md.</td></tr>';
    } else {
      runsEl.innerHTML = runs.map((run) => {
        const t = run.tasks || {};
        const summary = "R:" + (t.ready || 0) + " C:" + (t.claimed || 0) + " D:" + (t.completed || 0) + " F:" + (t.failed || 0);
        const stopBtn = run.status === "running"
          ? '<button class="stop" data-stop="' + esc(run.slug) + '">Stop</button>'
          : "—";
        return '<tr>'
          + '<td class="mono">' + esc(run.slug) + '</td>'
          + '<td class="mono">' + esc(run.repo) + '</td>'
          + '<td>' + esc(run.scenario) + '</td>'
          + '<td class="mono">' + esc(run.runner) + '/' + esc(run.runnerMode) + '</td>'
          + '<td>' + esc(run.status) + '</td>'
          + '<td class="mono">' + esc(summary) + '</td>'
          + '<td>' + stopBtn + '</td>'
          + '</tr>';
      }).join("");
    }
  }
  if (feedEl && Array.isArray(snap.recentEvents)) {
    feedEl.innerHTML = snap.recentEvents.slice(-20).reverse().map((ev) =>
      '<div class="feed-item mono">' + esc(ev.kind || "event") + ' · ' + esc(ev.channel || "") + ' · ' + esc(ev.at || "") + '</div>'
    ).join("");
  }
}

async function refreshRuns() {
  const res = await fetch("/swarm/api/runs", { headers: { accept: "application/json" } });
  if (!res.ok) return;
  const data = await res.json();
  if (runsEl && Array.isArray(data.runs)) {
    renderSnapshot({ runs: data.runs, tasksByState: {} });
  }
}

if (runsEl) {
  runsEl.addEventListener("click", async (event) => {
    const target = event.target;
    if (!(target instanceof HTMLButtonElement)) return;
    const slug = target.dataset.stop;
    if (!slug) return;
    target.disabled = true;
    await fetch("/swarm/api/runs/" + encodeURIComponent(slug) + "/stop", { method: "POST" });
    await refreshRuns();
  });
}

if (formEl) {
  formEl.addEventListener("submit", async (event) => {
    event.preventDefault();
    const fd = new FormData(formEl);
    const body = {
      repo: String(fd.get("repo") || "").trim(),
      goal: String(fd.get("goal") || "").trim(),
      scenario: String(fd.get("scenario") || "pipeline"),
      agents: Number(fd.get("agents") || 2),
      runner: String(fd.get("runner") || "local"),
      runnerMode: String(fd.get("runnerMode") || "pull"),
    };
    const res = await fetch("/swarm/api/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (feedbackEl) {
      feedbackEl.textContent = res.ok
        ? "Launched run " + (data.run?.slug || "")
        : "Launch failed: " + (data.error?.message || res.status);
    }
    if (res.ok) formEl.reset();
  });
}

const source = new EventSource("/swarm/api/live");
source.addEventListener("snapshot", (ev) => {
  if (statusEl) statusEl.textContent = "🌊 Live";
  try { renderSnapshot(JSON.parse(ev.data)); } catch {}
});
source.addEventListener("board", (ev) => {
  if (!feedEl) return;
  try {
    const item = JSON.parse(ev.data);
    const div = document.createElement("div");
    div.className = "feed-item mono";
    div.textContent = (item.kind || "event") + " · " + (item.channel || "") + " · " + (item.at || "");
    feedEl.prepend(div);
  } catch {}
});
source.onerror = () => {
  if (statusEl) statusEl.textContent = "☀️ Reconnecting…";
};
`;

/**
 * Handles all `/swarm` and `/swarm/*` HTTP requests (fail-closed behind
 * layered auth, with same-origin CSRF protection on cookie mutations).
 */
export async function handleSwarmRequest(
  request: Request,
  ctx: SwarmHandlerContext,
): Promise<Response> {
  const authResult = await ctx.authenticate({
    audience: ctx.boardUrl,
    headers: request.headers,
  });
  if (authResult instanceof Response) {
    return authResult;
  }

  const guardDenied = checkMutationGuards(request);
  if (guardDenied !== null) {
    return guardDenied;
  }

  const url = new URL(request.url);
  const subpath =
    url.pathname === "/swarm"
      ? "/"
      : url.pathname.startsWith("/swarm/")
        ? url.pathname.slice("/swarm".length)
        : null;
  if (subpath === null) {
    return appJsonError(404, "not_found", "swarm route not found");
  }

  const prefix = normalizePrefix(ctx.channelPrefix);
  const now = ctx.now ?? Date.now;
  const reading = request.method === "GET" || request.method === "HEAD";

  // GET /swarm, /swarm/, /swarm/live
  if (subpath === "/" || subpath === "/live" || subpath === "/live/") {
    if (!reading) {
      return appJsonError(405, "method_not_allowed", "method not allowed", {
        allow: "GET, HEAD",
      });
    }
    const html = renderSwarmLiveHtml({
      boardName: ctx.boardName,
      channelPrefix: prefix,
      defaultRunnerKind: ctx.defaultRunnerKind,
      defaultRunnerMode: ctx.defaultRunnerMode,
    });
    return appHtml(html, 200, request.method === "HEAD");
  }

  // GET /swarm/live.js
  if (subpath === "/live.js") {
    if (!reading) {
      return appJsonError(405, "method_not_allowed", "method not allowed", {
        allow: "GET, HEAD",
      });
    }
    return new Response(
      request.method === "HEAD" ? null : SWARM_LIVE_CLIENT_JS,
      {
        status: 200,
        headers: {
          ...SECURITY_HEADERS,
          "content-type": "text/javascript; charset=utf-8",
        },
      },
    );
  }

  // GET /swarm/join.md
  if (subpath === "/join.md") {
    if (!reading) {
      return appJsonError(405, "method_not_allowed", "method not allowed", {
        allow: "GET, HEAD",
      });
    }
    const md = renderSwarmJoinMarkdown({
      boardUrl: ctx.boardUrl,
      boardName: ctx.boardName,
      channelPrefix: prefix,
    });
    return appMarkdown(md, 200, request.method === "HEAD");
  }

  // GET /swarm/api/runs & POST /swarm/api/runs
  if (subpath === "/api/runs" || subpath === "/api/runs/") {
    if (request.method === "GET") {
      const runs = await listSwarmRuns(ctx.board, prefix);
      return appJson({ runs });
    }
    if (request.method === "POST") {
      const bodyResult = await readBoundedJsonObject(request);
      if (!bodyResult.ok) return bodyResult.response;
      const body = bodyResult.value;

      const repo = typeof body.repo === "string" ? body.repo.trim() : "";
      if (!REPO_PATTERN.test(repo)) {
        return appJsonError(
          400,
          "invalid_request",
          "repo must be in owner/repo format",
        );
      }

      const goal = typeof body.goal === "string" ? body.goal.trim() : "";
      if (goal.length === 0 || goal.length > MAX_GOAL_LENGTH) {
        return appJsonError(
          400,
          "invalid_request",
          `goal must be a non-empty string up to ${MAX_GOAL_LENGTH} characters`,
        );
      }

      const scenarioRaw = body.scenario ?? "pipeline";
      if (scenarioRaw !== "pipeline" && scenarioRaw !== "review") {
        return appJsonError(
          400,
          "invalid_request",
          'scenario must be "pipeline" or "review"',
        );
      }
      const scenario: SwarmScenario = scenarioRaw;

      const agentsRaw = body.agents ?? 2;
      if (
        typeof agentsRaw !== "number" ||
        !Number.isInteger(agentsRaw) ||
        agentsRaw < 1 ||
        agentsRaw > MAX_AGENTS
      ) {
        return appJsonError(
          400,
          "invalid_request",
          `agents must be an integer between 1 and ${MAX_AGENTS}`,
        );
      }

      const runnerRaw = body.runner ?? ctx.defaultRunnerKind;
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
        (runnerKind === "sandbox" ? "push" : ctx.defaultRunnerMode);
      if (runnerModeRaw !== "pull" && runnerModeRaw !== "push") {
        return appJsonError(
          400,
          "invalid_request",
          'runnerMode must be "pull" or "push"',
        );
      }
      const runnerMode: RunnerMode =
        runnerKind === "sandbox" ? "push" : runnerModeRaw;

      const timeLimitRaw = body.timeLimitMinutes ?? DEFAULT_TIME_LIMIT_MINUTES;
      if (
        typeof timeLimitRaw !== "number" ||
        !Number.isInteger(timeLimitRaw) ||
        timeLimitRaw < 1 ||
        timeLimitRaw > MAX_TIME_LIMIT_MINUTES
      ) {
        return appJsonError(
          400,
          "invalid_request",
          `timeLimitMinutes must be an integer between 1 and ${MAX_TIME_LIMIT_MINUTES}`,
        );
      }

      const nowMs = now();
      const createdAt = new Date(nowMs).toISOString();
      const slug = generateRunSlug(nowMs);
      const runChannel = `${prefix}/${slug}`;
      const runsChannel = `${prefix}/runs`;

      const runConfigPayload = {
        slug,
        channel: runChannel,
        repo,
        goal,
        scenario,
        agents: agentsRaw,
        runner: runnerKind,
        runnerMode,
        status: "running" as const,
        createdAt,
        timeLimitMinutes: timeLimitRaw,
        startedBy: authResult.handle,
      };

      const runThread = await ctx.board.post(runsChannel, {
        text: JSON.stringify(runConfigPayload, null, 2),
        labels: {
          "swarm.run": slug,
          "swarm.status": "running",
          "swarm.scenario": scenario,
          "swarm.runner": runnerKind,
          "swarm.runner_mode": runnerMode,
          "swarm.repo": repo,
        },
      });

      const createdTasks: MessageView[] = [];
      if (scenario === "pipeline") {
        const plan = await ctx.board.tasks.create(runChannel, {
          text: `Plan swarm run \`${slug}\` for \`${repo}\`:\n\n${goal}`,
          labels: {
            "swarm.run": slug,
            "swarm.role": "plan",
            "swarm.repo": repo,
          },
        });
        createdTasks.push(plan.task);
      } else {
        const batch = await ctx.board.tasks.createMany(runChannel, [
          {
            key: "find",
            text: `Review repository \`${repo}\` for goal:\n\n${goal}`,
            labels: {
              "swarm.run": slug,
              "swarm.role": "find",
              "swarm.repo": repo,
            },
          },
          {
            key: "report",
            needs: [{ key: "find" }],
            text: `Synthesize final review report for \`${repo}\` (${slug}).`,
            labels: {
              "swarm.run": slug,
              "swarm.role": "report",
              "swarm.repo": repo,
            },
          },
        ]);
        createdTasks.push(...batch);
      }

      const runRecord: SwarmRunRecord = {
        ...runConfigPayload,
        threadId: runThread.id,
      };

      const dispatches: RunnerDispatchResult[] = [];
      if (shouldActivelyDispatch(runnerKind, runnerMode)) {
        const activeRunner = ctx.resolveRunner(runnerKind, runnerMode);
        const readyTasks = createdTasks
          .filter((task) => task.task?.state === "ready")
          .slice(0, agentsRaw);
        for (const task of readyTasks) {
          const job = makeRunnerJob(ctx.boardName, runRecord, task, createdAt);
          const dispatchRes = await activeRunner.dispatch(job);
          dispatches.push(dispatchRes);
          if (dispatchRes.ok) {
            await ctx.board.label(task.id, {
              set: { "swarm.dispatched": dispatchRes.runId },
            });
          }
        }
      }

      return appJson(
        {
          run: runRecord,
          tasks: createdTasks.map((t) => ({
            id: t.id,
            channel: t.channel,
            state: t.task?.state ?? "ready",
            role: t.labels["swarm.role"] ?? "work",
          })),
          dispatches,
        },
        201,
      );
    }

    return appJsonError(405, "method_not_allowed", "method not allowed", {
      allow: "GET, POST",
    });
  }

  // POST /swarm/api/runs/:slug/stop
  const stopMatch = STOP_ROUTE.exec(subpath);
  if (stopMatch) {
    if (request.method !== "POST") {
      return appJsonError(405, "method_not_allowed", "method not allowed", {
        allow: "POST",
      });
    }
    const slug = decodeURIComponent(stopMatch[1]!);
    if (!SLUG_PATTERN.test(slug)) {
      return appJsonError(400, "invalid_request", "invalid run slug");
    }

    const runs = await listSwarmRuns(ctx.board, prefix);
    const target = runs.find((r) => r.slug === slug);
    if (!target) {
      return appJsonError(404, "run_not_found", `swarm run not found: ${slug}`);
    }

    await ctx.board.label(target.threadId, {
      set: { "swarm.status": "stopped" },
    });

    const tasksPage = await ctx.board.tasks.list({
      channel: target.channel,
      state: "all",
      limit: 200,
    });
    const activeRunner = ctx.resolveRunner(target.runner, target.runnerMode);
    const canceledTasks: string[] = [];

    for (const summary of tasksPage.tasks) {
      const state = summary.message.task?.state ?? "";
      if (!OPEN_TASK_STATES.has(state)) continue;
      await ctx.board.tasks
        .cancel(
          summary.message.id,
          `swarm run ${slug} stopped by ${authResult.handle}`,
        )
        .catch(() => {});
      canceledTasks.push(summary.message.id);
      const dispatchedId = summary.message.labels["swarm.dispatched"];
      if (dispatchedId) {
        await activeRunner.stop(dispatchedId).catch(() => {});
      }
    }

    await ctx.board
      .reply(
        target.threadId,
        `Swarm run \`${slug}\` stopped by ${authResult.handle} (${canceledTasks.length} open task(s) canceled).`,
      )
      .catch(() => {});

    return appJson({
      ok: true,
      slug,
      status: "stopped",
      canceledTasks,
    });
  }

  // GET /swarm/api/live (Server-Sent Events)
  if (subpath === "/api/live" || subpath === "/api/live/") {
    if (request.method !== "GET") {
      return appJsonError(405, "method_not_allowed", "method not allowed", {
        allow: "GET",
      });
    }

    const once = url.searchParams.get("once") === "1";
    const { snapshot, cursor } = await buildLiveSnapshot(ctx.board, prefix);
    const encoder = new TextEncoder();
    const streamAbort = new AbortController();

    const onRequestAbort = () => streamAbort.abort();
    if (request.signal.aborted) {
      streamAbort.abort();
    } else {
      request.signal.addEventListener("abort", onRequestAbort, { once: true });
    }

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const sendEvent = (eventName: string, data: unknown) => {
          if (streamAbort.signal.aborted) return;
          const chunk = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
          controller.enqueue(encoder.encode(chunk));
        };

        sendEvent("snapshot", snapshot);
        if (once || streamAbort.signal.aborted) {
          request.signal.removeEventListener("abort", onRequestAbort);
          controller.close();
          return;
        }

        void (async () => {
          try {
            for await (const ev of ctx.board.events(
              { channel: `${prefix}/`, after: cursor },
              { signal: streamAbort.signal },
            )) {
              if (streamAbort.signal.aborted) break;
              sendEvent("board", ev);
            }
          } catch {
            // Stream aborted or disconnected cleanly.
          } finally {
            request.signal.removeEventListener("abort", onRequestAbort);
            try {
              controller.close();
            } catch {
              // Already closed or errored by cancellation.
            }
          }
        })();
      },
      cancel() {
        streamAbort.abort();
        request.signal.removeEventListener("abort", onRequestAbort);
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      },
    });
  }

  return appJsonError(404, "not_found", `unknown swarm route: ${subpath}`);
}
