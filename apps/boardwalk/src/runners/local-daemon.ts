/**
 * Host-side `$0` local runner daemon for Bun / Node machines (macmini, nucbox,
 * laptops, dev boxes). Supports two config-driven modes:
 *
 * - `"pull"` (default): outbound HTTPS poll/long-poll to Boardwalk DO
 *   (`POST /tasks/claim`) with zero inbound ports needed.
 * - `"push"`: lightweight loopback (`127.0.0.1`) HTTP receiver intended behind
 *   a `cloudflared` tunnel + Cloudflare Access Service Token, protected by
 *   constant-time Web Crypto HMAC-SHA256 verification bound to method + path
 *   + body, replay cache, and duplicate-job conflict guards.
 *
 * IMPORTANT: Never import this file from Worker entrypoints (`src/index.ts`,
 * `src/worker.ts`). It relies on Bun/Node filesystem and subprocess APIs.
 */
import { existsSync, realpathSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { readBoundedBody } from "boardwalk-cf/sync";
import {
  BOARDWALK_SIGNATURE_HEADER,
  BOARDWALK_TIMESTAMP_HEADER,
  DEFAULT_PUSH_TOLERANCE_SECONDS,
  normalizePushPathname,
  verifyPushDispatchSignature,
} from "./push.ts";
import {
  isRunnerJob,
  type RunnerJob,
  type RunnerMode,
  type RunnerRunStatus,
} from "./types.ts";

const DEFAULT_LEASE_SECONDS = 180;
const DEFAULT_WAIT_SECONDS = 25;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_IDLE_MS = 1_500;
const DEFAULT_POLL_ERROR_MS = 3_000;
const DEFAULT_PUSH_MAX_BODY_BYTES = 262_144;
const DEFAULT_MAX_OUTPUT_BYTES = 65_536;
const DEFAULT_KILL_GRACE_MS = 2_000;
const DEFAULT_JOB_TIMEOUT_MS = 30 * 60_000;
/** Largest delay `setTimeout` accepts without overflowing to 1 ms. */
const MAX_JOB_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_MAX_TRACKED_RUNS = 500;
const DEFAULT_MAX_REPLAY_ENTRIES = 10_000;
const MAX_REPLY_CHARS = 9_000;
const MAX_SETTLE_CHARS = 900;
/** How often a finished job tells the board so before leaving it to the lease. */
const COMPLETE_ATTEMPTS_MAX = 4;
const COMPLETE_RETRY_BASE_MS = 250;

const SAFE_JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_REPO_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const TERMINAL_RENEW_STATUSES: ReadonlySet<number> = new Set([
  400, 404, 409, 410,
]);

/** Host daemon secrets stripped from `process.env` before spawning agent children. */
const SENSITIVE_HOST_ENV_KEYS: readonly string[] = [
  "RUNNER_PUSH_SECRET",
  "CF_ACCESS_CLIENT_ID",
  "CF_ACCESS_CLIENT_SECRET",
  "RUNNER_CF_ACCESS_CLIENT_ID",
  "RUNNER_CF_ACCESS_CLIENT_SECRET",
  "BOARD_TOKEN",
];

class BoardHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "BoardHttpError";
    this.status = status;
  }
}

export interface LocalAgentExecutionContext {
  job: RunnerJob;
  worktreePath: string;
  signal: AbortSignal;
}

export interface LocalAgentExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** True when the daemon stopped the command for exceeding its job timeout. */
  timedOut?: boolean;
}

export type LocalAgentExecutor = (
  ctx: LocalAgentExecutionContext,
) => Promise<LocalAgentExecutionResult>;

export interface LocalRunnerBaseConfig {
  /** Runner mode (`"pull"` default, or `"push"`). */
  mode?: RunnerMode;
  /** Boardwalk base URL (e.g. `https://boardwalk.example.com`). */
  boardUrl: string;
  /** Boardwalk bearer token (`BOARD_TOKEN`). */
  boardToken: string;
  /** Optional Cloudflare Access Service Token headers when calling Boardwalk. */
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
  /** Optional profile name sent via `x-board-profile`. */
  profile?: string;
  /** Board name recorded in `RunnerJob.board` (defaults to `"general"`). */
  boardName?: string;
  /** Root directory for isolated per-job worktrees (must NOT be inside `/tmp`). */
  worktreesDir: string;
  /** Optional local git repository checkout to branch detached worktrees from. */
  repoDir?: string;
  /** Default `owner/repo` fallback when a claimed task carries no repo label. */
  defaultRepo?: string;
  /**
   * Agent command argv array (NEVER interpolated through a shell).
   * Example: `["claude", "--print"]` or `["bun", "run", "agent.ts"]`.
   */
  command: readonly string[];
  /** Extra environment variables explicitly granted to the agent subprocess. */
  env?: Record<string, string>;
  /** Claim lease length in seconds (defaults to 180). */
  leaseSeconds?: number;
  /** Lease renewal interval override in milliseconds (defaults to half the lease). */
  renewIntervalMs?: number;
  /** Hard byte cap captured per stream (`stdout` / `stderr`, defaults to 65,536). */
  maxOutputBytes?: number;
  /** Grace period in ms between `SIGTERM` and `SIGKILL` escalation (defaults to 2,000). */
  killGraceMs?: number;
  /**
   * Wall-clock limit in ms for each agent subprocess (defaults to 30 minutes).
   * Non-finite or non-positive values fall back to the default, and values are
   * capped at 2,147,483,647 ms (about 24.8 days) for `setTimeout`. When
   * exceeded, the process group receives `SIGTERM`, then `SIGKILL` after
   * `killGraceMs`, and the job settles as failed.
   */
  jobTimeoutMs?: number;
  /** Whether to clean up the worktree directory after job settlement (defaults to `true`). */
  cleanupWorktree?: boolean;
  /** Injectable `fetch` for Boardwalk HTTP calls (used by in-process tests). */
  fetch?: typeof globalThis.fetch;
  /** Injectable clock in ms. */
  now?: () => number;
  /**
   * Budget in ms for each Boardwalk HTTP call, on top of any long-poll `wait`
   * the call asks the server to hold (defaults to 30,000). A stalled
   * connection fails the call instead of hanging the runner.
   */
  requestTimeoutMs?: number;
  /** Optional custom executor overriding `Bun.spawn(command)`. */
  executor?: LocalAgentExecutor;
}

export interface LocalPullConfig extends LocalRunnerBaseConfig {
  mode?: "pull";
  /** Board channel or subtree to claim from (e.g. `"swarm/"` or `"factory"`). */
  channel: string;
  /** Additional task owner principal IDs allowed for open task claims. */
  from?: readonly string[];
  /** Optional label filter passed to `POST /tasks/claim`. */
  label?: Record<string, string>;
  /** Server-side long-poll wait seconds per claim request (defaults to 25). */
  waitSeconds?: number;
  /** Delay between empty polls in ms (defaults to 1500). */
  idleDelayMs?: number;
  /** Delay after transient errors in ms (defaults to 3000). */
  errorDelayMs?: number;
}

export interface LocalPushConfig extends LocalRunnerBaseConfig {
  mode?: "push";
  /** Shared HMAC-SHA256 signing secret matching the Worker's `RUNNER_PUSH_SECRET`. */
  signingSecret: string;
  /** Replay window tolerance in seconds (defaults to 300). */
  toleranceSeconds?: number;
  /** Max accepted push payload size in bytes (defaults to 262,144). */
  maxBodyBytes?: number;
  /** Max finished run records retained in memory (defaults to 500). */
  maxTrackedRuns?: number;
  /** Hostname to bind when starting `createLocalPushServer` (defaults to `"127.0.0.1"`). */
  hostname?: string;
  /** Port to listen on for `createLocalPushServer` (defaults to `8788`). */
  port?: number;
  /**
   * When `true`, `POST /dispatch` awaits job completion before responding.
   * Defaults to `false` (returns `202 Accepted` immediately while running in background).
   */
  awaitCompletion?: boolean;
}

export interface LocalPullResult {
  claimed: boolean;
  taskId?: string;
  jobId?: string;
  ok?: boolean;
  exitCode?: number;
  worktreePath?: string;
  summary?: string;
  renewals?: number;
  claimLost?: boolean;
}

interface ClaimedTaskPayload {
  task: {
    id: string;
    channel: string;
    text: string;
    labels?: Record<string, string>;
    createdAt?: string;
  };
  claim: {
    epoch: number;
    token: string;
    until: string;
  };
}

function isInsideTmpfs(resolvedPath: string): boolean {
  return (
    resolvedPath === "/tmp" ||
    resolvedPath.startsWith("/tmp/") ||
    resolvedPath === "/private/tmp" ||
    resolvedPath.startsWith("/private/tmp/")
  );
}

/**
 * Resolves the realpath of `targetPath` or its nearest existing ancestor so
 * symlinks pointing into `/tmp` or `/private/tmp` are detected even before
 * leaf directories are created.
 */
function resolveNearestRealpath(targetPath: string): string {
  const absolute = resolve(targetPath);
  const trailing: string[] = [];
  let cursor = absolute;

  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    const base = cursor.slice(
      parent.endsWith(sep) ? parent.length : parent.length + 1,
    );
    trailing.unshift(base);
    cursor = parent;
  }

  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return trailing.length > 0 ? join(realBase, ...trailing) : realBase;
}

/**
 * Computes an isolated worktree directory strictly inside `worktreesDir`,
 * rejecting `/tmp`, `/private/tmp`, symlinked tmpfs paths, and any
 * path-traversal attempts in `repo` or `jobId`.
 */
export function buildWorktreePath(
  worktreesDir: string,
  repo: string,
  jobId: string,
): string {
  const trimmedBase = worktreesDir.trim();
  if (trimmedBase.length === 0) {
    throw new Error("worktreesDir must not be empty");
  }
  const resolvedBase = resolve(trimmedBase);
  if (isInsideTmpfs(resolvedBase)) {
    throw new Error(
      `worktreesDir must not reside in /tmp (tmpfs): ${resolvedBase}`,
    );
  }
  const realBase = resolveNearestRealpath(resolvedBase);
  if (isInsideTmpfs(realBase)) {
    throw new Error(
      `worktreesDir resolves to /tmp (tmpfs) via symlink: ${realBase}`,
    );
  }

  if (
    repo.includes("\0") ||
    repo.includes("\\") ||
    jobId.includes("\0") ||
    jobId.includes("\\")
  ) {
    throw new Error("repo and jobId must not contain NUL bytes or backslashes");
  }

  const repoParts = repo.split("/");
  if (
    repoParts.length === 0 ||
    repoParts.length > 2 ||
    repoParts.some(
      (part) => part === "." || part === ".." || !SAFE_REPO_SEGMENT.test(part),
    )
  ) {
    throw new Error(`Invalid repository identifier for worktree path: ${repo}`);
  }
  const safeRepoSlug = repoParts.join("__");

  if (jobId === "." || jobId === ".." || !SAFE_JOB_ID_PATTERN.test(jobId)) {
    throw new Error(`Invalid jobId for worktree path: ${jobId}`);
  }

  const candidate = resolve(resolvedBase, safeRepoSlug, jobId);
  const expectedPrefix = resolvedBase.endsWith(sep)
    ? resolvedBase
    : `${resolvedBase}${sep}`;
  if (!candidate.startsWith(expectedPrefix)) {
    throw new Error(
      `Resolved worktree path escapes worktreesDir: ${candidate}`,
    );
  }
  return candidate;
}

/**
 * Fits text to a board limit. The board refuses a NUL or a lone surrogate, and
 * a cut can split a pair, so both are cleaned rather than failing the write.
 */
function truncateText(text: string, maxChars: number): string {
  const trimmed = text.replaceAll("\0", "").trim();
  if (trimmed.length <= maxChars) return trimmed.toWellFormed();
  return `${trimmed.slice(0, Math.max(0, maxChars - 3)).toWellFormed()}...`;
}

function buildSanitizedChildEnv(
  baseEnv: Record<string, string | undefined>,
  explicitEnv: Record<string, string> | undefined,
  jobEnv: Record<string, string>,
): Record<string, string | undefined> {
  const sanitized: Record<string, string | undefined> = { ...baseEnv };
  for (const key of SENSITIVE_HOST_ENV_KEYS) {
    delete sanitized[key];
  }
  return {
    ...sanitized,
    ...explicitEnv,
    ...jobEnv,
  };
}

function createBoardClient(config: LocalRunnerBaseConfig) {
  const baseUrl = config.boardUrl.replace(/\/+$/, "");
  const fetchFn = config.fetch ?? globalThis.fetch.bind(globalThis);

  const buildHeaders = (withJson = true): Headers => {
    const headers = new Headers({
      accept: "application/json",
      authorization: `Bearer ${config.boardToken}`,
    });
    if (withJson) {
      headers.set("content-type", "application/json");
    }
    if (config.profile && config.profile.trim().length > 0) {
      headers.set("x-board-profile", config.profile.trim());
    }
    if (config.cfAccessClientId && config.cfAccessClientSecret) {
      headers.set("cf-access-client-id", config.cfAccessClientId);
      headers.set("cf-access-client-secret", config.cfAccessClientSecret);
    }
    return headers;
  };

  const requestTimeoutMs =
    config.requestTimeoutMs !== undefined &&
    Number.isFinite(config.requestTimeoutMs) &&
    config.requestTimeoutMs > 0
      ? config.requestTimeoutMs
      : DEFAULT_REQUEST_TIMEOUT_MS;

  /**
   * Every call is bounded: the timeout covers the server-side long-poll `wait`
   * (seconds) plus the request budget, and applies through the body read, so
   * a stalled connection rejects rather than hanging the caller forever.
   */
  const requestJson = async <T>(
    path: string,
    body: unknown,
    signal?: AbortSignal,
    waitSeconds = 0,
  ): Promise<T> => {
    const holdMs =
      Number.isFinite(waitSeconds) && waitSeconds > 0 ? waitSeconds * 1000 : 0;
    const timeoutSignal = AbortSignal.timeout(holdMs + requestTimeoutMs);
    const boundedSignal =
      signal === undefined
        ? timeoutSignal
        : AbortSignal.any([signal, timeoutSignal]);
    const response = await fetchFn(`${baseUrl}${path}`, {
      method: "POST",
      headers: buildHeaders(true),
      body: JSON.stringify(body),
      redirect: "manual",
      signal: boundedSignal,
    });
    const text = await response.text();
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!response.ok) {
      const errorMessage =
        typeof parsed === "object" &&
        parsed !== null &&
        typeof (parsed as { error?: { message?: unknown } }).error?.message ===
          "string"
          ? (parsed as { error: { message: string } }).error.message
          : `Boardwalk HTTP ${response.status} on ${path}`;
      throw new BoardHttpError(response.status, errorMessage);
    }
    return parsed as T;
  };

  return {
    async claimReady(
      params: {
        channel: string;
        lease: number;
        wait?: number;
        from?: readonly string[];
        label?: Record<string, string>;
      },
      signal?: AbortSignal,
    ): Promise<ClaimedTaskPayload | null> {
      const payload = await requestJson<{ task: null } | ClaimedTaskPayload>(
        "/tasks/claim",
        {
          channel: params.channel,
          lease: params.lease,
          ...(params.wait !== undefined ? { wait: params.wait } : {}),
          ...(params.from && params.from.length > 0
            ? { from: [...params.from] }
            : {}),
          ...(params.label && Object.keys(params.label).length > 0
            ? { label: params.label }
            : {}),
        },
        signal,
        params.wait,
      );
      if (payload.task === null) return null;
      return payload as ClaimedTaskPayload;
    },

    async claimTask(
      taskId: string,
      lease: number,
      signal?: AbortSignal,
    ): Promise<ClaimedTaskPayload> {
      return requestJson<ClaimedTaskPayload>(
        `/tasks/${encodeURIComponent(taskId)}/claim`,
        { lease },
        signal,
      );
    },

    async renewTask(
      taskId: string,
      epoch: number,
      token: string,
      lease: number,
      signal?: AbortSignal,
    ): Promise<void> {
      await requestJson(
        `/tasks/${encodeURIComponent(taskId)}/renew`,
        { epoch, token, lease },
        signal,
      );
    },

    async reply(
      taskId: string,
      text: string,
      signal?: AbortSignal,
    ): Promise<void> {
      await requestJson("/messages", { re: taskId, text }, signal);
    },

    async completeTask(
      taskId: string,
      epoch: number,
      token: string,
      result?: string,
      signal?: AbortSignal,
    ): Promise<void> {
      await requestJson(
        `/tasks/${encodeURIComponent(taskId)}/complete`,
        {
          epoch,
          token,
          ...(result !== undefined ? { result } : {}),
        },
        signal,
      );
    },

    async failTask(
      taskId: string,
      epoch: number,
      token: string,
      reason: string,
      signal?: AbortSignal,
    ): Promise<void> {
      await requestJson(
        `/tasks/${encodeURIComponent(taskId)}/fail`,
        { epoch, token, reason },
        signal,
      );
    },
  };
}

/**
 * Reads up to `maxBytes` from a stream while continuing to drain any remaining
 * chunks so a noisy child process cannot OOM the host daemon or deadlock on a
 * full pipe buffer. `giveUp` ends the read with what was captured so far.
 */
async function readBoundedStream(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
  maxBytes: number,
  giveUp: AbortSignal,
): Promise<string> {
  if (!stream || typeof stream === "number") return "";
  const reader = stream.getReader();
  giveUp.addEventListener("abort", () => void reader.cancel().catch(() => {}), {
    once: true,
  });
  const chunks: Uint8Array[] = [];
  let captured = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (captured < maxBytes) {
        const remaining = maxBytes - captured;
        if (value.byteLength <= remaining) {
          chunks.push(value);
          captured += value.byteLength;
        } else {
          chunks.push(value.subarray(0, remaining));
          captured += remaining;
          truncated = true;
        }
      } else {
        truncated = true;
      }
    }
  } catch {
    // Stream closed early when process was killed.
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(captured);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const decoded = new TextDecoder().decode(merged);
  return truncated ? `${decoded}\n[output truncated]` : decoded;
}

async function runSubprocessArgv(
  argv: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string | undefined>;
    signal?: AbortSignal;
    maxOutputBytes?: number;
    killGraceMs?: number;
    timeoutMs?: number;
  },
): Promise<LocalAgentExecutionResult> {
  if (argv.length === 0) {
    throw new Error("Agent command argv array must not be empty");
  }
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const timeoutMs =
    options.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.min(MAX_JOB_TIMEOUT_MS, Math.max(1, Math.floor(options.timeoutMs)))
      : undefined;

  // Its own process group, so a signal reaches everything the command started
  // and not only the command itself.
  const proc = Bun.spawn([...argv], {
    cwd: options.cwd,
    env: options.env,
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  const signalGroup = (signal: "SIGTERM" | "SIGKILL"): void => {
    try {
      process.kill(-proc.pid, signal);
    } catch {
      // Nobody is left in the group.
    }
  };

  let killTimer: ReturnType<typeof setTimeout> | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  const beginTermination = () => {
    signalGroup("SIGTERM");
    killTimer ??= setTimeout(() => signalGroup("SIGKILL"), killGraceMs);
  };
  const onAbort = () => {
    beginTermination();
  };
  const onTimeout = () => {
    timedOut = true;
    timeoutTimer = null;
    beginTermination();
  };

  if (options.signal) {
    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  }
  if (timeoutMs !== undefined) {
    timeoutTimer = setTimeout(onTimeout, timeoutMs);
  }

  // The run is over when its command exits. A process it left behind may still
  // hold the output pipes, so the group is ended and the pipes get one grace
  // period to close, which a process outside the group never would.
  const giveUp = new AbortController();
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  const exited = proc.exited.then((exitCode) => {
    if (timeoutTimer !== null) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    signalGroup("SIGTERM");
    drainTimer = setTimeout(() => giveUp.abort(), killGraceMs);
    return exitCode;
  });

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readBoundedStream(proc.stdout, maxOutputBytes, giveUp.signal),
      readBoundedStream(proc.stderr, maxOutputBytes, giveUp.signal),
      exited,
    ]);
    return timedOut
      ? { exitCode, stdout, stderr, timedOut: true }
      : { exitCode, stdout, stderr };
  } finally {
    if (timeoutTimer !== null) {
      clearTimeout(timeoutTimer);
    }
    if (killTimer !== null) {
      clearTimeout(killTimer);
    }
    if (drainTimer !== null) {
      clearTimeout(drainTimer);
    }
    signalGroup("SIGKILL");
    options.signal?.removeEventListener("abort", onAbort);
  }
}

async function prepareWorktree(
  worktreesDir: string,
  worktreePath: string,
  repoDir: string | undefined,
  keepsWorktrees: boolean,
): Promise<{ usedGitWorktree: boolean }> {
  const realBase = resolveNearestRealpath(worktreesDir);
  if (isInsideTmpfs(realBase)) {
    throw new Error(
      `worktreesDir resolves to /tmp (tmpfs) via symlink: ${realBase}`,
    );
  }
  const realTarget = resolveNearestRealpath(worktreePath);
  if (isInsideTmpfs(realTarget)) {
    throw new Error(
      `worktreePath resolves to /tmp (tmpfs) via symlink: ${realTarget}`,
    );
  }

  const parentDir = resolve(worktreePath, "..");
  await mkdir(parentDir, { recursive: true });
  // A daemon that died mid-run leaves its checkout, and a job keeps its id when
  // it is dispatched again: every run starts from a fresh directory. One kept on
  // purpose may hold work nobody has collected, so it is never removed here.
  if (!keepsWorktrees) {
    await rm(worktreePath, { recursive: true, force: true });
  }

  if (repoDir && repoDir.trim().length > 0) {
    const resolvedRepo = resolve(repoDir.trim());
    const result = await runSubprocessArgv(
      [
        "git",
        "-C",
        resolvedRepo,
        "worktree",
        "add",
        // Git may still have the removed checkout on record.
        "--force",
        "--detach",
        worktreePath,
        "HEAD",
      ],
      { cwd: resolvedRepo, env: process.env },
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `git worktree add failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
      );
    }
    return { usedGitWorktree: true };
  }

  await mkdir(worktreePath, { recursive: true });
  return { usedGitWorktree: false };
}

async function cleanupWorktreeDir(
  worktreePath: string,
  repoDir: string | undefined,
  usedGitWorktree: boolean,
): Promise<void> {
  if (usedGitWorktree && repoDir && repoDir.trim().length > 0) {
    const resolvedRepo = resolve(repoDir.trim());
    await runSubprocessArgv(
      [
        "git",
        "-C",
        resolvedRepo,
        "worktree",
        "remove",
        "--force",
        worktreePath,
      ],
      { cwd: resolvedRepo, env: process.env },
    ).catch(() => {});
  }
  await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
}

/**
 * Records finished work, trying again when the board could not be reached or
 * failed at it. False when it never answered: the work succeeded, so it is not
 * failed over that, and the lease running out makes the task ready again. A
 * refusal throws, unless an earlier try got no answer and may be what landed.
 */
async function completeWithRetry(
  complete: () => Promise<void>,
): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      await complete();
      return true;
    } catch (error) {
      if (error instanceof BoardHttpError && error.status < 500) {
        if (attempt > 1 && error.status === 409) return true;
        throw error;
      }
      if (attempt >= COMPLETE_ATTEMPTS_MAX) return false;
      await Bun.sleep(COMPLETE_RETRY_BASE_MS * 2 ** (attempt - 1));
    }
  }
}

async function executeLocalJob(
  config: LocalRunnerBaseConfig,
  job: RunnerJob,
  claim: { epoch: number; token: string },
  outerSignal: AbortSignal,
): Promise<{
  ok: boolean;
  exitCode: number;
  worktreePath: string | undefined;
  summary: string;
  renewals: number;
  claimLost: boolean;
}> {
  const client = createBoardClient(config);
  const leaseSeconds = config.leaseSeconds ?? DEFAULT_LEASE_SECONDS;
  const renewIntervalMs =
    config.renewIntervalMs ?? Math.max(1_000, Math.floor(leaseSeconds * 500));

  const jobAbort = new AbortController();
  const onOuterAbort = () => jobAbort.abort();
  if (outerSignal.aborted) {
    jobAbort.abort();
  } else {
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }

  let worktreePath: string | null = null;
  let usedGitWorktree = false;
  let renewals = 0;
  let claimLost = false;
  let renewTimer: ReturnType<typeof setInterval> | null = null;
  let renewing = false;

  try {
    worktreePath = buildWorktreePath(config.worktreesDir, job.repo, job.id);
    const prepared = await prepareWorktree(
      config.worktreesDir,
      worktreePath,
      config.repoDir,
      config.cleanupWorktree === false,
    );
    usedGitWorktree = prepared.usedGitWorktree;

    renewTimer = setInterval(() => {
      if (renewing || jobAbort.signal.aborted) return;
      renewing = true;
      void client
        .renewTask(
          job.taskId,
          claim.epoch,
          claim.token,
          leaseSeconds,
          jobAbort.signal,
        )
        .then(() => {
          renewals += 1;
        })
        .catch((error: unknown) => {
          if (
            error instanceof BoardHttpError &&
            TERMINAL_RENEW_STATUSES.has(error.status)
          ) {
            claimLost = true;
            jobAbort.abort();
          }
        })
        .finally(() => {
          renewing = false;
        });
    }, renewIntervalMs);

    const childEnv = buildSanitizedChildEnv(process.env, config.env, {
      BOARD_URL: config.boardUrl,
      BOARD_NAME: job.board,
      BOARD_CHANNEL: job.channel,
      BOARD_TASK_ID: job.taskId,
      BOARD_JOB_ID: job.id,
      BOARD_REPO: job.repo,
      BOARD_ROLE: job.role,
      BOARD_PROMPT: job.prompt,
      BOARD_WORKTREE: worktreePath,
    });

    const jobTimeoutMs =
      config.jobTimeoutMs === undefined ||
      !Number.isFinite(config.jobTimeoutMs) ||
      config.jobTimeoutMs <= 0
        ? DEFAULT_JOB_TIMEOUT_MS
        : Math.min(
            MAX_JOB_TIMEOUT_MS,
            Math.max(1, Math.floor(config.jobTimeoutMs)),
          );
    const execResult = config.executor
      ? await config.executor({ job, worktreePath, signal: jobAbort.signal })
      : await runSubprocessArgv(config.command, {
          cwd: worktreePath,
          env: childEnv,
          signal: jobAbort.signal,
          maxOutputBytes: config.maxOutputBytes,
          killGraceMs: config.killGraceMs,
          timeoutMs: jobTimeoutMs,
        });

    if (renewTimer !== null) {
      clearInterval(renewTimer);
      renewTimer = null;
    }

    if (claimLost) {
      return {
        ok: false,
        exitCode: execResult.exitCode,
        worktreePath,
        summary: "claim lost or task canceled while running",
        renewals,
        claimLost: true,
      };
    }

    const timedOut = execResult.timedOut === true;
    const timeoutDetail = timedOut
      ? `job timed out after ${jobTimeoutMs}ms`
      : undefined;
    const ok =
      !timedOut && execResult.exitCode === 0 && !jobAbort.signal.aborted;
    const rawOutput = [execResult.stdout.trim(), execResult.stderr.trim()]
      .filter((chunk) => chunk.length > 0)
      .join("\n");
    const replyBody = truncateText(
      timeoutDetail !== undefined
        ? `Runner (${job.role}) ${timeoutDetail}${rawOutput.length > 0 ? `:\n\n\`\`\`\n${rawOutput}\n\`\`\`` : "."}`
        : rawOutput.length > 0
          ? `Runner (${job.role}) exited ${execResult.exitCode}:\n\n\`\`\`\n${rawOutput}\n\`\`\``
          : `Runner (${job.role}) exited ${execResult.exitCode} with no output.`,
      MAX_REPLY_CHARS,
    );

    await client.reply(job.taskId, replyBody).catch(() => {});

    const settleSummary = truncateText(
      timeoutDetail !== undefined
        ? rawOutput.length > 0
          ? `${timeoutDetail}\n${rawOutput}`
          : timeoutDetail
        : rawOutput.length > 0
          ? rawOutput
          : ok
            ? `completed (${job.role})`
            : `command exited with code ${execResult.exitCode}`,
      MAX_SETTLE_CHARS,
    );

    if (ok) {
      const recorded = await completeWithRetry(() =>
        client.completeTask(
          job.taskId,
          claim.epoch,
          claim.token,
          settleSummary,
        ),
      );
      if (!recorded) {
        return {
          ok: false,
          exitCode: execResult.exitCode,
          worktreePath,
          summary: "the job finished, but the board could not be told",
          renewals,
          claimLost: false,
        };
      }
    } else {
      const reason =
        timeoutDetail ??
        (jobAbort.signal.aborted
          ? "job stopped by runner"
          : settleSummary || `command exited with code ${execResult.exitCode}`);
      await client.failTask(job.taskId, claim.epoch, claim.token, reason);
    }

    return {
      ok,
      exitCode: execResult.exitCode,
      worktreePath,
      summary: settleSummary,
      renewals,
      claimLost: false,
    };
  } catch (error) {
    if (renewTimer !== null) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
    const reason = truncateText(
      error instanceof Error ? error.message : "local runner execution failed",
      MAX_SETTLE_CHARS,
    );
    if (!claimLost) {
      await client
        .reply(job.taskId, `Runner (${job.role}) failed: ${reason}`)
        .catch(() => {});
      await client
        .failTask(job.taskId, claim.epoch, claim.token, reason)
        .catch(() => {});
    }
    return {
      ok: false,
      exitCode: 1,
      worktreePath: worktreePath ?? undefined,
      summary: reason,
      renewals,
      claimLost,
    };
  } finally {
    outerSignal.removeEventListener("abort", onOuterAbort);
    if (renewTimer !== null) {
      clearInterval(renewTimer);
    }
    if (worktreePath !== null && config.cleanupWorktree !== false) {
      await cleanupWorktreeDir(worktreePath, config.repoDir, usedGitWorktree);
    }
  }
}

/**
 * Claims at most one ready task from Boardwalk (`POST /tasks/claim`), executes
 * it inside an isolated worktree with periodic lease renewals, posts the output
 * reply, and settles via `complete` or `fail`.
 */
export async function runLocalPullOnce(
  config: LocalPullConfig,
  signal?: AbortSignal,
): Promise<LocalPullResult> {
  const effectiveSignal = signal ?? new AbortController().signal;
  const client = createBoardClient(config);
  const leaseSeconds = config.leaseSeconds ?? DEFAULT_LEASE_SECONDS;
  const fromOwners = config.from ?? [
    "board:client",
    "board:client:swarm",
    "board:client:factory",
  ];

  const claimed = await client.claimReady(
    {
      channel: config.channel,
      lease: leaseSeconds,
      wait: config.waitSeconds ?? DEFAULT_WAIT_SECONDS,
      from: fromOwners,
      label: config.label,
    },
    effectiveSignal,
  );

  if (claimed === null) {
    return { claimed: false };
  }

  const labels = claimed.task.labels ?? {};
  const repo =
    labels["swarm.repo"] ??
    labels["factory.repo"] ??
    config.defaultRepo ??
    "local/workspace";
  const role = labels["swarm.role"] ?? labels["factory.role"] ?? "work";
  const jobId = `pull-${claimed.task.id}-${claimed.claim.epoch}`;

  const job: RunnerJob = {
    id: jobId,
    board: config.boardName ?? "general",
    channel: claimed.task.channel,
    taskId: claimed.task.id,
    claimEpoch: claimed.claim.epoch,
    claimToken: claimed.claim.token,
    repo,
    prompt: claimed.task.text,
    role,
    createdAt:
      claimed.task.createdAt ??
      new Date((config.now ?? Date.now)()).toISOString(),
  };

  const outcome = await executeLocalJob(
    config,
    job,
    { epoch: claimed.claim.epoch, token: claimed.claim.token },
    effectiveSignal,
  );

  return {
    claimed: true,
    taskId: job.taskId,
    jobId: job.id,
    ok: outcome.ok,
    exitCode: outcome.exitCode,
    worktreePath: outcome.worktreePath,
    summary: outcome.summary,
    renewals: outcome.renewals,
    claimLost: outcome.claimLost,
  };
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolvePromise) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolvePromise();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Runs the continuous outbound HTTPS pull loop until `signal` aborts.
 */
export async function runLocalPullLoop(
  config: LocalPullConfig,
  signal: AbortSignal,
  onResult?: (result: LocalPullResult) => void,
  onError?: (error: unknown) => void,
): Promise<void> {
  const idleDelayMs = config.idleDelayMs ?? DEFAULT_POLL_IDLE_MS;
  const errorDelayMs = config.errorDelayMs ?? DEFAULT_POLL_ERROR_MS;

  while (!signal.aborted) {
    try {
      const result = await runLocalPullOnce(config, signal);
      onResult?.(result);
      if (!result.claimed) {
        await sleepAbortable(idleDelayMs, signal);
      }
    } catch (error) {
      if (signal.aborted) break;
      onError?.(error);
      await sleepAbortable(errorDelayMs, signal);
    }
  }
}

interface LocalTrackedRun {
  runId: string;
  status: RunnerRunStatus;
  detail?: string;
  controller: AbortController;
}

const RUN_STATUS_ROUTE = /^\/runs\/([^/]+)$/;
const RUN_STOP_ROUTE = /^\/runs\/([^/]+)\/stop$/;

function decodeRouteSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export interface LocalPushHandler {
  (request: Request): Promise<Response>;
  abortAll(): void;
  /** Resolves once every run started so far has ended, settled, and cleaned up. */
  idle(): Promise<void>;
}

/**
 * Creates the HTTP request handler for local `"push"` mode (intended behind
 * `cloudflared` tunnel + Cloudflare Access Service Token). Verifies
 * method+path+body-bound `X-Boardwalk-Signature-256` + `X-Boardwalk-Timestamp`
 * with a bounded body read, replay cache, and active-run conflict protection.
 */
export function createLocalPushHandler(
  config: LocalPushConfig,
): LocalPushHandler {
  if (config.signingSecret.trim().length === 0) {
    throw new Error("Local push handler requires a non-empty signingSecret");
  }
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_PUSH_MAX_BODY_BYTES;
  const toleranceSeconds =
    config.toleranceSeconds ?? DEFAULT_PUSH_TOLERANCE_SECONDS;
  const maxTrackedRuns = config.maxTrackedRuns ?? DEFAULT_MAX_TRACKED_RUNS;
  const now = config.now ?? Date.now;
  const runs = new Map<string, LocalTrackedRun>();
  // Runs whose process or worktree may still be there, a stopped one included.
  const active = new Map<string, Promise<void>>();
  const seenSignatures = new Map<string, number>();
  const client = createBoardClient(config);

  const pruneReplayCache = (nowSeconds: number): void => {
    const cutoff = nowSeconds - toleranceSeconds;
    for (const [sig, ts] of seenSignatures) {
      if (ts < cutoff) {
        seenSignatures.delete(sig);
      }
    }
    while (seenSignatures.size > DEFAULT_MAX_REPLAY_ENTRIES) {
      const oldestKey = seenSignatures.keys().next().value;
      if (oldestKey === undefined) break;
      seenSignatures.delete(oldestKey);
    }
  };

  const pruneFinishedRuns = (): void => {
    if (runs.size <= maxTrackedRuns) return;
    for (const [id, entry] of runs) {
      if (runs.size <= maxTrackedRuns) break;
      if (entry.status !== "running" && !active.has(id)) {
        runs.delete(id);
      }
    }
  };

  const handler = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const pathname = normalizePushPathname(url.pathname);

    const bodyRead =
      request.method === "GET" || request.method === "HEAD"
        ? ({ ok: true, bytes: new Uint8Array(0) } as const)
        : await readBoundedBody(request, maxBodyBytes);
    if (!bodyRead.ok) {
      return bodyRead.response;
    }

    const timestampHeader = request.headers.get(BOARDWALK_TIMESTAMP_HEADER);
    const signatureHeader = request.headers.get(BOARDWALK_SIGNATURE_HEADER);
    const nowMs = now();

    const valid = await verifyPushDispatchSignature(
      config.signingSecret,
      bodyRead.bytes,
      timestampHeader,
      signatureHeader,
      {
        nowMs,
        toleranceSeconds,
        method: request.method,
        pathname,
      },
    );
    if (!valid) {
      return Response.json(
        { ok: false, error: "invalid_signature" },
        { status: 401 },
      );
    }

    // Replay cache for mutating signed requests (POST /dispatch, POST /runs/:id/stop).
    if (request.method !== "GET" && request.method !== "HEAD") {
      const nowSeconds = Math.floor(nowMs / 1000);
      pruneReplayCache(nowSeconds);
      const replayKey = `${request.method.toUpperCase()}:${pathname}:${timestampHeader ?? ""}:${signatureHeader ?? ""}`;
      if (seenSignatures.has(replayKey)) {
        return Response.json(
          { ok: false, error: "replayed_signature" },
          { status: 401 },
        );
      }
      seenSignatures.set(replayKey, Number(timestampHeader));
    }

    // GET /runs/:runId
    const statusMatch = RUN_STATUS_ROUTE.exec(pathname);
    if (statusMatch && request.method === "GET") {
      const runId = decodeRouteSegment(statusMatch[1]!);
      if (runId === null) {
        return Response.json(
          { ok: false, error: "invalid_request" },
          { status: 400 },
        );
      }
      const tracked = runs.get(runId);
      if (!tracked) {
        return Response.json(
          { ok: false, runId, status: "unknown", error: "run_not_found" },
          { status: 404 },
        );
      }
      return Response.json({
        ok: true,
        runId,
        status: tracked.status,
        ...(tracked.detail ? { detail: tracked.detail } : {}),
      });
    }

    // POST /runs/:runId/stop
    const stopMatch = RUN_STOP_ROUTE.exec(pathname);
    if (stopMatch && request.method === "POST") {
      const runId = decodeRouteSegment(stopMatch[1]!);
      if (runId === null) {
        return Response.json(
          { ok: false, error: "invalid_request" },
          { status: 400 },
        );
      }
      let stopBody: unknown;
      try {
        stopBody = JSON.parse(new TextDecoder().decode(bodyRead.bytes));
      } catch {
        return Response.json(
          { ok: false, error: "invalid_json" },
          { status: 400 },
        );
      }
      if (
        typeof stopBody !== "object" ||
        stopBody === null ||
        (stopBody as { runId?: unknown }).runId !== runId
      ) {
        return Response.json(
          { ok: false, error: "run_id_mismatch" },
          { status: 400 },
        );
      }
      const tracked = runs.get(runId);
      if (!tracked) {
        return Response.json({ ok: true, runId, stopped: false });
      }
      if (tracked.status !== "running" && tracked.status !== "stopped") {
        return Response.json({
          ok: true,
          runId,
          stopped: false,
          detail: `run already ${tracked.status}`,
        });
      }
      tracked.controller.abort();
      tracked.status = "stopped";
      tracked.detail = "stopped by Worker request";
      return Response.json({
        ok: true,
        runId,
        stopped: true,
        detail: tracked.detail,
      });
    }

    // POST /dispatch (or POST /)
    if (pathname !== "/" && pathname !== "/dispatch") {
      return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    }
    if (request.method !== "POST") {
      return Response.json(
        { ok: false, error: "method_not_allowed" },
        { status: 405, headers: { allow: "POST" } },
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bodyRead.bytes));
    } catch {
      return Response.json(
        { ok: false, error: "invalid_json" },
        { status: 400 },
      );
    }
    const rawJob =
      typeof parsed === "object" && parsed !== null && "job" in parsed
        ? (parsed as { job: unknown }).job
        : parsed;
    if (!isRunnerJob(rawJob)) {
      return Response.json(
        { ok: false, error: "invalid_runner_job" },
        { status: 400 },
      );
    }

    // Reject duplicate active run ID so we never overwrite an active AbortController or delete its worktree.
    if (active.has(rawJob.id)) {
      return Response.json(
        {
          ok: false,
          runId: rawJob.id,
          error: "conflict",
          detail: "run is already active",
        },
        { status: 409 },
      );
    }

    // Validate worktree path up front before acknowledging dispatch.
    try {
      buildWorktreePath(config.worktreesDir, rawJob.repo, rawJob.id);
    } catch (error) {
      return Response.json(
        {
          ok: false,
          error:
            error instanceof Error ? error.message : "invalid_worktree_path",
        },
        { status: 400 },
      );
    }

    pruneFinishedRuns();
    const controller = new AbortController();
    const record: LocalTrackedRun = {
      runId: rawJob.id,
      status: "running",
      controller,
    };
    runs.set(rawJob.id, record);

    const runPipeline = async (): Promise<void> => {
      try {
        let claim: { epoch: number; token: string };
        if (rawJob.claimEpoch !== null && rawJob.claimToken !== null) {
          claim = { epoch: rawJob.claimEpoch, token: rawJob.claimToken };
        } else {
          const leaseSeconds = config.leaseSeconds ?? DEFAULT_LEASE_SECONDS;
          const claimed = await client.claimTask(
            rawJob.taskId,
            leaseSeconds,
            controller.signal,
          );
          claim = { epoch: claimed.claim.epoch, token: claimed.claim.token };
        }
        const outcome = await executeLocalJob(
          config,
          rawJob,
          claim,
          controller.signal,
        );
        if (record.status !== "stopped") {
          record.status = outcome.ok ? "completed" : "failed";
          record.detail = outcome.summary;
        }
      } catch (error) {
        if (record.status !== "stopped") {
          record.status = "failed";
          record.detail =
            error instanceof Error ? error.message : "push job failed";
        }
      } finally {
        active.delete(rawJob.id);
        pruneFinishedRuns();
      }
    };

    const pipeline = runPipeline();
    active.set(rawJob.id, pipeline);

    if (config.awaitCompletion) {
      await pipeline;
      return Response.json({
        ok: record.status === "completed",
        runId: record.runId,
        status: record.status,
        detail: record.detail ?? record.status,
      });
    }

    return Response.json(
      {
        ok: true,
        runId: record.runId,
        status: "running",
        detail: "accepted for local execution",
      },
      { status: 202 },
    );
  };

  return Object.assign(handler, {
    abortAll(): void {
      for (const tracked of runs.values()) {
        if (tracked.status === "running") {
          tracked.controller.abort();
          tracked.status = "stopped";
          tracked.detail = "server shutting down";
        }
      }
    },
    async idle(): Promise<void> {
      await Promise.all(active.values());
    },
  });
}

/**
 * Starts a loopback (`127.0.0.1`) Bun HTTP server for `"push"` mode, intended
 * to sit behind a `cloudflared` tunnel + Cloudflare Access Service Token.
 * `stop()` aborts what is running and resolves once those runs have ended,
 * settled their tasks, and removed their worktrees.
 */
export function createLocalPushServer(config: LocalPushConfig): {
  server: ReturnType<typeof Bun.serve>;
  url: string;
  stop: () => Promise<void>;
} {
  const hostname = config.hostname ?? "127.0.0.1";
  const port = config.port ?? 8788;
  const handler = createLocalPushHandler(config);
  const server = Bun.serve({
    hostname,
    port,
    fetch: handler,
  });
  return {
    server,
    url: `http://${server.hostname}:${server.port}`,
    stop: async () => {
      handler.abortAll();
      await server.stop(true);
      await handler.idle();
    },
  };
}
