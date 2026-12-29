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
import {
  BoardError,
  HttpError,
  type Board,
  type MessageView,
  type ThreadSummaryView,
} from "@vercel/board";
import type { LayeredAuthenticator } from "boardwalk-cf";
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
  authorizeAppControl,
  checkAppRequestGuards,
  escapeHtml,
  isValidRepoIdentifier,
  mapAppError,
  readBoundedJsonObject,
  safeDecodeURIComponent,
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
  /** Maximum age of an unclaimed `swarm.dispatched` label before recovery (default 5 min). */
  dispatchTtlMs?: number;
  resolveRunner?: (kind: RunnerKind, mode: RunnerMode) => Runner;
}

export interface ReconcileSwarmResult {
  checkedRuns: number;
  dispatched: RunnerDispatchResult[];
  recoveredDispatches: string[];
  stopped: string[];
  completed: string[];
  errors: string[];
}

const DEFAULT_SWARM_PREFIX = "swarm";
const DEFAULT_TIME_LIMIT_MINUTES = 60;
const DEFAULT_DISPATCH_TTL_MS = 5 * 60_000;
const MAX_TIME_LIMIT_MINUTES = 1_440;
const MAX_AGENTS = 64;
const MAX_GOAL_LENGTH = 4_000;
const THREADS_PAGE_SIZE = 100;
const TASKS_PAGE_SIZE = 200;
const MAX_PAGES = 25;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{1,40}$/;
const STOP_ROUTE = /^\/api\/runs\/([^/]+)\/stop$/;
const OPEN_TASK_STATES: ReadonlySet<string> = new Set([
  "ready",
  "claimed",
  "waiting",
  "blocked",
]);
const RECOVERABLE_RUNNER_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "stopped",
  "unknown",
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

async function listAllRunThreads(
  board: Board,
  runsChannel: string,
  statusFilter?: SwarmRunStatus,
): Promise<ThreadSummaryView[]> {
  const results: ThreadSummaryView[] = [];
  const seen = new Set<string>();
  let before: string | undefined;

  for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
    const page = await board.threads({
      channel: runsChannel,
      limit: THREADS_PAGE_SIZE,
      ...(before !== undefined ? { before } : {}),
      ...(statusFilter !== undefined
        ? { label: { "swarm.status": statusFilter } }
        : {}),
    });
    for (const thread of page.threads) {
      if (!seen.has(thread.message.id)) {
        seen.add(thread.message.id);
        results.push(thread);
      }
    }
    if (!page.older || page.threads.length === 0) break;
    before = page.older;
  }

  return results;
}

async function listAllTasks(
  board: Board,
  channel: string,
): Promise<ThreadSummaryView[]> {
  const results: ThreadSummaryView[] = [];
  const seen = new Set<string>();
  let after: string | undefined;

  for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
    const page = await board.tasks.list({
      channel,
      state: "all",
      limit: TASKS_PAGE_SIZE,
      ...(after !== undefined ? { after } : {}),
    });
    let added = 0;
    for (const item of page.tasks) {
      if (!seen.has(item.message.id)) {
        seen.add(item.message.id);
        results.push(item);
        added += 1;
      }
    }
    if (page.tasks.length < TASKS_PAGE_SIZE || added === 0 || !page.cursor) {
      break;
    }
    after = page.cursor;
  }

  return results;
}

export async function listSwarmRuns(
  board: Board,
  channelPrefix = DEFAULT_SWARM_PREFIX,
  options?: {
    statusFilter?: SwarmRunStatus;
    prefetchedTasks?: readonly ThreadSummaryView[];
  },
): Promise<SwarmRunView[]> {
  const prefix = normalizePrefix(channelPrefix);
  const runsChannel = `${prefix}/runs`;
  const [threads, allTasks] = await Promise.all([
    listAllRunThreads(board, runsChannel, options?.statusFilter),
    options?.prefetchedTasks !== undefined
      ? Promise.resolve(options.prefetchedTasks)
      : listAllTasks(board, `${prefix}/`),
  ]);

  const tasksByChannel = new Map<string, ThreadSummaryView[]>();
  for (const taskSummary of allTasks) {
    const ch = taskSummary.message.channel;
    const list = tasksByChannel.get(ch) ?? [];
    list.push(taskSummary);
    tasksByChannel.set(ch, list);
  }

  const runs: SwarmRunView[] = [];
  for (const summary of threads) {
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
  const [allTasks, eventsPage] = await Promise.all([
    listAllTasks(board, `${prefix}/`),
    board.poll({ channel: `${prefix}/`, last: 25 }),
  ]);
  const runs = await listSwarmRuns(board, prefix, {
    prefetchedTasks: allTasks,
  });

  const tasksByState: Record<string, SwarmTaskItem[]> = {
    ready: [],
    claimed: [],
    waiting: [],
    blocked: [],
    completed: [],
    failed: [],
    canceled: [],
  };

  for (const summary of allTasks) {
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

function expectedRunIdFor(runner: Runner, job: RunnerJob): string {
  if (runner instanceof CloudflareSandboxRunner) {
    return runner.sandboxNameFor(job.id);
  }
  return job.id;
}

/** Whether Board refused a conditional write because its `if` no longer held. */
function isConditionFailed(error: unknown): boolean {
  return (
    (error instanceof HttpError || error instanceof BoardError) &&
    error.status === 409
  );
}

/**
 * Stamps `swarm.dispatched` + `swarm.dispatched_at` on the task BEFORE invoking
 * `runner.dispatch(job)` to eliminate double-dispatch races and allow immediate
 * `stop` discovery while dispatch is in flight. The stamp only lands on a task
 * nobody has stamped, so of two callers racing for one task (overlapping crons,
 * or a launch and a cron) exactly one dispatches. Clears the labels if dispatch
 * definitively fails (`ok: false` or throws). Answers null, dispatching nothing,
 * for a task another caller already took, and for a task that stopped being
 * ready since it was listed: a run stopped after the stamp finds it there, and
 * one stopped before it is seen here.
 */
async function stampAndDispatchTask(
  board: Board,
  runner: Runner,
  job: RunnerJob,
  nowIso: string,
): Promise<RunnerDispatchResult | null> {
  const preRunId = expectedRunIdFor(runner, job);
  try {
    await board.label(job.taskId, {
      set: {
        "swarm.dispatched": preRunId,
        "swarm.dispatched_at": nowIso,
      },
      if: { "swarm.dispatched": null },
    });
  } catch (error) {
    if (isConditionFailed(error)) return null;
    throw error;
  }

  let dispatchRes: RunnerDispatchResult;
  try {
    const { message } = await board.thread(job.taskId, { limit: 1 });
    if (message.task?.state !== "ready") {
      await board.label(job.taskId, {
        unset: ["swarm.dispatched", "swarm.dispatched_at"],
        if: { "swarm.dispatched": preRunId },
      });
      return null;
    }
    dispatchRes = await runner.dispatch(job);
  } catch (error) {
    await board
      .label(job.taskId, {
        unset: ["swarm.dispatched", "swarm.dispatched_at"],
      })
      .catch(() => {});
    throw error;
  }

  if (!dispatchRes.ok) {
    await board
      .label(job.taskId, {
        unset: ["swarm.dispatched", "swarm.dispatched_at"],
      })
      .catch(() => {});
    return dispatchRes;
  }

  if (dispatchRes.runId !== preRunId) {
    await board
      .label(job.taskId, {
        set: { "swarm.dispatched": dispatchRes.runId },
      })
      .catch(() => {});
  }
  return dispatchRes;
}

/**
 * Cancels a run's open tasks and stops what was dispatched for them, answering
 * the ids it canceled. A task that settled meanwhile is passed over; any other
 * failure throws, so the caller leaves the run running for a later try.
 */
async function cancelOpenTasks(
  board: Board,
  runner: Runner,
  tasks: readonly ThreadSummaryView[],
  reason: string,
): Promise<string[]> {
  const canceled: string[] = [];
  for (const { message } of tasks) {
    // Read from the canceled task: it may have been dispatched since it was listed.
    let dispatchedRunId = message.labels["swarm.dispatched"];
    try {
      const after = await board.tasks.cancel(message.id, reason);
      dispatchedRunId = after.labels["swarm.dispatched"];
      canceled.push(message.id);
    } catch (error) {
      const settled =
        (error instanceof HttpError || error instanceof BoardError) &&
        error.status === 409;
      if (!settled) throw error;
    }
    if (dispatchedRunId) {
      await runner.stop(dispatchedRunId).catch(() => {});
    }
  }
  return canceled;
}

/**
 * Ends a run that is still running. False when something else (an operator's
 * stop, say) ended it first, and that outcome stands.
 */
async function endRunningRun(
  board: Board,
  threadId: string,
  status: SwarmRunStatus,
): Promise<boolean> {
  try {
    await board.label(threadId, {
      set: { "swarm.status": status },
      if: { "swarm.status": "running" },
    });
    return true;
  } catch (error) {
    const ended =
      (error instanceof HttpError || error instanceof BoardError) &&
      error.status === 409;
    if (!ended) throw error;
    return false;
  }
}

/**
 * Cron-callable reconciler: paginates active runs in `${prefix}/runs`, stops
 * runs past their time limit, marks finished runs completed/failed, recovers
 * stuck/expired dispatches, and dispatches ready tasks to push or sandbox
 * runners up to each run's `agents` limit.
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
  const dispatchTtlMs = options.dispatchTtlMs ?? DEFAULT_DISPATCH_TTL_MS;

  const result: ReconcileSwarmResult = {
    checkedRuns: 0,
    dispatched: [],
    recoveredDispatches: [],
    stopped: [],
    completed: [],
    errors: [],
  };

  const runningRuns = await listSwarmRuns(board, prefix, {
    statusFilter: "running",
  });

  for (const run of runningRuns) {
    if (run.status !== "running") continue;
    result.checkedRuns += 1;

    const runTasks = await listAllTasks(board, run.channel);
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
        await cancelOpenTasks(
          board,
          activeRunner,
          openTasks,
          `swarm run ${run.slug} exceeded its ${run.timeLimitMinutes}m time limit`,
        );
        if (!(await endRunningRun(board, run.threadId, "stopped"))) continue;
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
        if (!(await endRunningRun(board, run.threadId, terminalStatus))) {
          continue;
        }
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

    // Recover stuck/expired dispatches on still-`ready` tasks before computing capacity.
    const clearedTaskIds = new Set<string>();
    for (const taskSummary of runTasks) {
      if (taskSummary.message.task?.state !== "ready") continue;
      const dispatchedId = taskSummary.message.labels["swarm.dispatched"];
      if (!dispatchedId) continue;

      const dispatchedAtRaw = taskSummary.message.labels["swarm.dispatched_at"];
      const dispatchedAtMs = dispatchedAtRaw
        ? Date.parse(dispatchedAtRaw)
        : NaN;
      const ttlExpired =
        Number.isFinite(dispatchedAtMs) &&
        nowMs - dispatchedAtMs >= dispatchTtlMs;

      let statusRecoverable = false;
      if (!ttlExpired) {
        try {
          const st = await activeRunner.status(dispatchedId);
          statusRecoverable = RECOVERABLE_RUNNER_STATUSES.has(st.status);
        } catch {
          statusRecoverable = true;
        }
      }

      if (ttlExpired || statusRecoverable) {
        try {
          await board.label(taskSummary.message.id, {
            unset: ["swarm.dispatched", "swarm.dispatched_at"],
          });
          clearedTaskIds.add(taskSummary.message.id);
          result.recoveredDispatches.push(taskSummary.message.id);
        } catch (error) {
          result.errors.push(
            `recover(${taskSummary.message.id}): ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    const inFlightCount = runTasks.filter((t) => {
      const state = t.message.task?.state;
      if (state === "claimed") return true;
      return (
        state === "ready" &&
        Boolean(t.message.labels["swarm.dispatched"]) &&
        !clearedTaskIds.has(t.message.id)
      );
    }).length;

    const capacity = Math.max(0, run.agents - inFlightCount);
    if (capacity === 0) continue;

    const readyUndispatched = runTasks
      .filter(
        (t) =>
          t.message.task?.state === "ready" &&
          (!t.message.labels["swarm.dispatched"] ||
            clearedTaskIds.has(t.message.id)),
      )
      .slice(0, capacity);

    for (const taskSummary of readyUndispatched) {
      const job = makeRunnerJob(boardName, run, taskSummary.message, nowIso);
      try {
        const dispatchRes = await stampAndDispatchTask(
          board,
          activeRunner,
          job,
          nowIso,
        );
        if (dispatchRes !== null) result.dispatched.push(dispatchRes);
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
const MAX_FEED_ITEMS = 100;

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
}

function eventLine(ev) {
  const channel = ev.message?.channel || ev.payload?.channel || "";
  return (ev.type || "event") + " · " + channel + " · " + (ev.createdAt || "");
}

function renderSnapshot(snap) {
  if (statsEl && snap.tasksByState !== undefined) {
    const byState = snap.tasksByState || {};
    statsEl.innerHTML = STATES.map((state) => {
      const count = Array.isArray(byState[state]) ? byState[state].length : 0;
      return '<div class="stat"><div class="stat-label">' + esc(state) + '</div><div class="stat-value">' + count + '</div></div>';
    }).join("");
  }
  if (runsEl && snap.runs !== undefined) {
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
    feedEl.innerHTML = snap.recentEvents.slice(-MAX_FEED_ITEMS).reverse().map((ev) =>
      '<div class="feed-item mono">' + esc(eventLine(ev)) + '</div>'
    ).join("");
  }
}

async function refreshRuns() {
  const res = await fetch("/swarm/api/runs", { headers: { accept: "application/json" } });
  if (!res.ok) return;
  const data = await res.json();
  if (Array.isArray(data.runs)) {
    renderSnapshot({ runs: data.runs });
  }
}

let refreshTimer = null;
function scheduleLiveRefresh() {
  if (refreshTimer !== null) return;
  refreshTimer = setTimeout(async () => {
    refreshTimer = null;
    try {
      const res = await fetch("/swarm/api/live?once=1", { headers: { accept: "text/event-stream" } });
      if (!res.ok) return;
      const text = await res.text();
      const dataPrefix = "data: ";
      const idx = text.indexOf(dataPrefix);
      if (idx === -1) return;
      const lineEnd = text.indexOf("\\n", idx);
      const raw = lineEnd === -1 ? text.slice(idx + dataPrefix.length) : text.slice(idx + dataPrefix.length, lineEnd);
      renderSnapshot(JSON.parse(raw));
    } catch {}
  }, 150);
}

if (runsEl) {
  runsEl.addEventListener("click", async (event) => {
    const target = event.target;
    if (!(target instanceof HTMLButtonElement)) return;
    const slug = target.dataset.stop;
    if (!slug) return;
    target.disabled = true;
    try {
      const res = await fetch("/swarm/api/runs/" + encodeURIComponent(slug) + "/stop", { method: "POST" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        target.disabled = false;
        if (feedbackEl) {
          feedbackEl.textContent = "Stop failed: " + (data.error?.message || res.status);
        }
        return;
      }
      await refreshRuns();
    } catch {
      target.disabled = false;
      if (feedbackEl) {
        feedbackEl.textContent = "Stop failed: network error";
      }
    }
  });
}

if (formEl) {
  const runnerSelect = formEl.querySelector('select[name="runner"]');
  const modeSelect = formEl.querySelector('select[name="runnerMode"]');
  const syncRunnerMode = () => {
    if (!(runnerSelect instanceof HTMLSelectElement) || !(modeSelect instanceof HTMLSelectElement)) return;
    const isSandbox = runnerSelect.value === "sandbox";
    const pullOption = modeSelect.querySelector('option[value="pull"]');
    if (pullOption instanceof HTMLOptionElement) {
      pullOption.disabled = isSandbox;
    }
    if (isSandbox) {
      modeSelect.value = "push";
    }
  };
  if (runnerSelect) {
    runnerSelect.addEventListener("change", syncRunnerMode);
    syncRunnerMode();
  }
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
    if (res.ok) {
      formEl.reset();
      syncRunnerMode();
      await refreshRuns();
    }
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
    div.textContent = eventLine(item);
    feedEl.prepend(div);
    while (feedEl.children.length > MAX_FEED_ITEMS) {
      feedEl.lastElementChild?.remove();
    }
  } catch {}
  scheduleLiveRefresh();
});
source.onerror = () => {
  if (statusEl) statusEl.textContent = "☀️ Reconnecting…";
};
`;

/**
 * Handles all `/swarm` and `/swarm/*` HTTP requests (fail-closed behind
 * layered auth, `manage` at `*` authorization, and same-origin CSRF protection
 * on non-bearer mutations).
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

  try {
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
        if (!isValidRepoIdentifier(repo)) {
          return appJsonError(
            400,
            "invalid_request",
            "repo must be a valid owner/repo identifier",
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
        // The run's thread holds the goal escaped, but its tasks hold it as it is.
        if (goal.includes("\0") || !goal.isWellFormed()) {
          return appJsonError(
            400,
            "invalid_request",
            "goal must not contain a NUL character or a lone surrogate",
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

        const timeLimitRaw =
          body.timeLimitMinutes ?? DEFAULT_TIME_LIMIT_MINUTES;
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
            const job = makeRunnerJob(
              ctx.boardName,
              runRecord,
              task,
              createdAt,
            );
            // The run and its tasks exist by now, so a runner that throws must not
            // turn the launch into an error: a retry would start a second run. The
            // task stays ready and the reconciler dispatches it on its next pass.
            try {
              const dispatchRes = await stampAndDispatchTask(
                ctx.board,
                activeRunner,
                job,
                createdAt,
              );
              if (dispatchRes !== null) dispatches.push(dispatchRes);
            } catch {
              dispatches.push({
                ok: false,
                runner: runnerKind,
                mode: runnerMode,
                runId: job.id,
                detail: "dispatch failed; the reconciler will retry it",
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
      const slug = safeDecodeURIComponent(stopMatch[1]!);
      if (slug === null || !SLUG_PATTERN.test(slug)) {
        return appJsonError(400, "invalid_request", "invalid run slug");
      }

      const runs = await listSwarmRuns(ctx.board, prefix);
      const target = runs.find((r) => r.slug === slug);
      if (!target) {
        return appJsonError(
          404,
          "run_not_found",
          `swarm run not found: ${slug}`,
        );
      }

      // A run that already ended keeps the outcome it ended with.
      if (target.status !== "running") {
        return appJson({
          ok: true,
          slug,
          status: target.status,
          canceledTasks: [],
        });
      }

      const runTasks = await listAllTasks(ctx.board, target.channel);
      const canceledTasks = await cancelOpenTasks(
        ctx.board,
        ctx.resolveRunner(target.runner, target.runnerMode),
        runTasks.filter((t) =>
          OPEN_TASK_STATES.has(t.message.task?.state ?? ""),
        ),
        `swarm run ${slug} stopped by ${authResult.handle}`,
      );
      // The reconciler may have ended the run since it was read; whatever ended
      // it first stands, and this stop reports that outcome instead.
      if (!(await endRunningRun(ctx.board, target.threadId, "stopped"))) {
        const { message } = await ctx.board.thread(target.threadId, {
          limit: 1,
        });
        return appJson({
          ok: true,
          slug,
          status: parseRunStatus(message.labels["swarm.status"]),
          canceledTasks,
        });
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
        request.signal.addEventListener("abort", onRequestAbort, {
          once: true,
        });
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
  } catch (error) {
    return mapAppError(error);
  }
}
