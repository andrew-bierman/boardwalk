/**
 * Cloudflare Sandbox / Containers burst runner (`kind: "sandbox", mode: "push"`).
 *
 * Uses a clean structural interface compatible with `@cloudflare/sandbox`
 * Durable Object bindings (`idFromName` / `get` / `exec` / `writeFile` / `destroy`)
 * so Workers can execute isolated cloud jobs with scoped runtime env vars
 * without baking credentials into source code or files on disk.
 *
 * Supports both awaited execution and non-blocking `waitUntil` background
 * execution, persisting non-secret status metadata in the sandbox so status
 * and heartbeat probes work across Worker isolates.
 *
 * 100% `workerd`-compatible — zero Node/Bun-only imports.
 */
import {
  emitRunnerLog,
  sanitizeText,
  scrubSecrets,
  secretsFromEnv,
  truncateUtf8Bytes,
  utf8ByteLength,
  type Runner,
  type RunnerCapabilities,
  type RunnerDispatchResult,
  type RunnerHeartbeatResult,
  type RunnerJob,
  type RunnerKind,
  type RunnerLogger,
  type RunnerMode,
  type RunnerRunStatus,
  type RunnerStatusResult,
  type RunnerStopResult,
} from "./types.ts";

export const DEFAULT_SANDBOX_MAX_OUTPUT_BYTES = 65_536;
export const DEFAULT_SANDBOX_DETAIL_BYTES = 500;
/** Failed or stopped runs remembered per namespace binding; the oldest is dropped first. */
export const MAX_CACHED_TERMINAL_STATUSES = 500;
const OUTPUT_TRUNCATED_MARKER = "\n[output truncated]";
const DETAIL_TRUNCATED_SUFFIX = "...";

export interface CloudflareSandboxExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeout?: number;
}

export interface CloudflareSandboxExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  success?: boolean;
}

/** The part of the `@cloudflare/sandbox` `readFile()` result this runner uses. */
export interface CloudflareSandboxReadFileResult {
  content: string;
}

export interface CloudflareSandboxInstance {
  exec(
    command: string,
    options?: CloudflareSandboxExecOptions,
  ): Promise<CloudflareSandboxExecResult>;
  writeFile(path: string, content: string): Promise<void>;
  /** Optional file read used to recover durable status across Worker isolates. */
  readFile?(path: string): Promise<CloudflareSandboxReadFileResult>;
  destroy(): Promise<void>;
}

export interface CloudflareSandboxNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): CloudflareSandboxInstance;
}

export interface CloudflareSandboxRunnerOptions {
  /** Cloudflare Containers / `@cloudflare/sandbox` Durable Object namespace binding. */
  namespace: CloudflareSandboxNamespace;
  /** Public Boardwalk URL passed via scoped runtime env to the sandbox process. */
  boardUrl: string;
  /** Optional scoped board token passed only through `exec({ env })`, never written to disk. */
  boardToken?: string;
  /** Command run inside the sandbox container to process `/workspace/.boardwalk/job.json`. */
  agentCommand?: string;
  /** Additional scoped env/secrets passed only via `exec({ env })`. */
  env?: Record<string, string>;
  /** Working directory inside the sandbox (defaults to `"/workspace"`). */
  cwd?: string;
  /** Prefix for deterministic sandbox instance names (defaults to `"bw-job"`). */
  sandboxPrefix?: string;
  /** Execution timeout in milliseconds (defaults to 300,000 ms). */
  execTimeoutMs?: number;
  /** Per-stream (`stdout` / `stderr`) output byte cap (defaults to 65,536). */
  maxOutputBytes?: number;
  /**
   * Destroy the sandbox after setup or execution failure (defaults to `true`).
   * Set to `false` to keep failed sandboxes around for inspection.
   */
  destroyOnFailure?: boolean;
  /** Additional secret values scrubbed from output, status, and logs. */
  secrets?: readonly string[];
  /** Optional structured runner log sink. */
  logger?: RunnerLogger;
  /** Injectable clock in ms (used for log duration fields). */
  now?: () => number;
  /**
   * Optional Worker `ctx.waitUntil` callback. When supplied, `dispatch()` writes
   * the job + initial status file and returns promptly with `runId` while
   * `sandbox.exec(...)` runs in the background.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
}

const DEFAULT_AGENT_COMMAND =
  "node /workspace/.boardwalk/run.mjs /workspace/.boardwalk/job.json";
const DEFAULT_CWD = "/workspace";
const DEFAULT_SANDBOX_PREFIX = "bw-job";
const DEFAULT_EXEC_TIMEOUT_MS = 300_000;

function sanitizeSandboxSegment(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 64) : "job";
}

function capStream(
  raw: string,
  maxBytes: number,
  secrets: readonly string[],
): string {
  const cleaned = scrubSecrets(raw, secrets)
    .replaceAll("\0", "")
    .toWellFormed();
  const markerBytes = utf8ByteLength(OUTPUT_TRUNCATED_MARKER);
  const suffix = maxBytes > markerBytes + 8 ? OUTPUT_TRUNCATED_MARKER : "";
  return truncateUtf8Bytes(cleaned, maxBytes, suffix);
}

function summarizeOutput(
  stdout: string,
  stderr: string,
  maxOutputBytes: number,
  secrets: readonly string[],
): string {
  const cappedStdout = capStream(stdout, maxOutputBytes, secrets);
  const cappedStderr = capStream(stderr, maxOutputBytes, secrets);
  const combined = scrubSecrets(
    `${cappedStdout.trim()}\n${cappedStderr.trim()}`.trim(),
    secrets,
  );
  if (combined.length === 0) return "completed";
  return truncateUtf8Bytes(
    combined,
    DEFAULT_SANDBOX_DETAIL_BYTES,
    DETAIL_TRUNCATED_SUFFIX,
  );
}

function parsePersistedStatus(raw: string): {
  status: RunnerRunStatus;
  detail?: string;
} | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    const status = record.status;
    if (
      status !== "queued" &&
      status !== "running" &&
      status !== "completed" &&
      status !== "failed" &&
      status !== "stopped" &&
      status !== "unknown"
    ) {
      return null;
    }
    return {
      status,
      ...(typeof record.detail === "string" ? { detail: record.detail } : {}),
    };
  } catch {
    return null;
  }
}

interface CachedTerminalStatus {
  status: "failed" | "stopped";
  detail?: string;
}

// A destroyed sandbox loses status.json with its container. Keep enough
// terminal failure state in memory per namespace binding so a fresh runner
// instance in the same Worker isolate can still report what happened.
const terminalStatusByNamespace = new WeakMap<
  CloudflareSandboxNamespace,
  Map<string, CachedTerminalStatus>
>();

function rememberTerminalStatus(
  namespace: CloudflareSandboxNamespace,
  runId: string,
  status: RunnerRunStatus,
  detail?: string,
): void {
  if (status !== "failed" && status !== "stopped") return;
  let entries = terminalStatusByNamespace.get(namespace);
  if (!entries) {
    entries = new Map<string, CachedTerminalStatus>();
    terminalStatusByNamespace.set(namespace, entries);
  }
  // Re-inserting moves the run to the end, so map order is oldest first.
  entries.delete(runId);
  entries.set(runId, {
    status,
    ...(detail ? { detail } : {}),
  });
  if (entries.size > MAX_CACHED_TERMINAL_STATUSES) {
    const oldest = entries.keys().next();
    if (!oldest.done) entries.delete(oldest.value);
  }
}

function readCachedTerminalStatus(
  namespace: CloudflareSandboxNamespace,
  runId: string,
): CachedTerminalStatus | undefined {
  return terminalStatusByNamespace.get(namespace)?.get(runId);
}

function clearCachedTerminalStatus(
  namespace: CloudflareSandboxNamespace,
  runId: string,
): void {
  terminalStatusByNamespace.get(namespace)?.delete(runId);
}

type SandboxExecOutcome =
  | { kind: "result"; result: CloudflareSandboxExecResult }
  | { kind: "error"; error: unknown }
  | { kind: "aborted" }
  | { kind: "timeout" };

async function runExecWithLimits(
  sandbox: CloudflareSandboxInstance,
  command: string,
  options: CloudflareSandboxExecOptions,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<SandboxExecOutcome> {
  if (signal?.aborted) return { kind: "aborted" };
  let execPromise: Promise<SandboxExecOutcome>;
  try {
    // `exec` is Durable Object RPC: options must be structured-cloneable, so
    // never pass an AbortSignal. The caller-side race below settles dispatch
    // early and cleanup destroys the sandbox.
    execPromise = Promise.resolve(sandbox.exec(command, options)).then(
      (result): SandboxExecOutcome => ({ kind: "result", result }),
      (error: unknown): SandboxExecOutcome => ({ kind: "error", error }),
    );
  } catch (error) {
    return { kind: "error", error };
  }
  return new Promise<SandboxExecOutcome>((resolve) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (outcome: SandboxExecOutcome): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };
    const onAbort = (): void => finish({ kind: "aborted" });
    const timer = setTimeout(() => finish({ kind: "timeout" }), timeoutMs);
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    void execPromise.then(finish);
  });
}

export class CloudflareSandboxRunner implements Runner {
  readonly kind: RunnerKind = "sandbox";
  readonly mode: RunnerMode = "push";
  readonly capabilities: RunnerCapabilities;

  private readonly namespace: CloudflareSandboxNamespace;
  private readonly boardUrl: string;
  private readonly boardToken: string | undefined;
  private readonly agentCommand: string;
  private readonly extraEnv: Record<string, string>;
  private readonly cwd: string;
  private readonly sandboxPrefix: string;
  private readonly execTimeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly destroyOnFailure: boolean;
  private readonly extraSecrets: readonly string[];
  private readonly logger: RunnerLogger | undefined;
  private readonly now: () => number;
  private readonly waitUntil: ((promise: Promise<unknown>) => void) | undefined;
  private readonly runStates = new Map<
    string,
    { status: RunnerRunStatus; detail?: string }
  >();
  private readonly runSecrets = new Map<string, string[]>();
  private readonly destroyedRuns = new Set<string>();

  constructor(options: CloudflareSandboxRunnerOptions) {
    this.namespace = options.namespace;
    this.boardUrl = options.boardUrl.replace(/\/+$/, "");
    this.boardToken = options.boardToken?.trim() || undefined;
    this.agentCommand = options.agentCommand?.trim() || DEFAULT_AGENT_COMMAND;
    this.extraEnv = options.env ? { ...options.env } : {};
    this.cwd = options.cwd?.trim() || DEFAULT_CWD;
    this.sandboxPrefix = sanitizeSandboxSegment(
      options.sandboxPrefix ?? DEFAULT_SANDBOX_PREFIX,
    );
    this.execTimeoutMs =
      options.execTimeoutMs !== undefined &&
      Number.isFinite(options.execTimeoutMs) &&
      options.execTimeoutMs > 0
        ? options.execTimeoutMs
        : DEFAULT_EXEC_TIMEOUT_MS;
    const rawMaxOutput = options.maxOutputBytes;
    this.maxOutputBytes =
      rawMaxOutput !== undefined &&
      Number.isFinite(rawMaxOutput) &&
      rawMaxOutput > 0
        ? Math.floor(rawMaxOutput)
        : DEFAULT_SANDBOX_MAX_OUTPUT_BYTES;
    this.destroyOnFailure = options.destroyOnFailure !== false;
    this.extraSecrets = (options.secrets ?? []).filter(
      (secret) => typeof secret === "string" && secret.length > 0,
    );
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.waitUntil = options.waitUntil;
    this.capabilities = {
      heartbeat: true,
      retries: false,
      cancellation: true,
      structuredLogs: true,
      maxOutputBytes: this.maxOutputBytes,
    };
  }

  private statusPath(): string {
    return `${this.cwd}/.boardwalk/status.json`;
  }

  private baseSecrets(): string[] {
    const secrets = new Set(
      secretsFromEnv(this.extraEnv, [
        ...this.extraSecrets,
        this.boardToken ?? "",
      ]),
    );
    // Longer explicit env values are treated as credentials too, even when the
    // key name is not obviously sensitive (for example CUSTOM_HEADER_VALUE).
    for (const [key, value] of Object.entries(this.extraEnv)) {
      if (
        !/(?:^|_)(?:flag|mode|env|name|id|url|host|port|path|dir|cwd)$/i.test(
          key,
        ) &&
        typeof value === "string" &&
        value.length >= 6
      ) {
        secrets.add(value);
      }
    }
    return [...secrets].filter((secret) => secret.length > 0);
  }

  private secretsForRun(runId: string): string[] {
    return Array.from(
      new Set([...this.baseSecrets(), ...(this.runSecrets.get(runId) ?? [])]),
    );
  }

  private elapsedSince(startedMs: number): number {
    const elapsed = this.now() - startedMs;
    return Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
  }

  private log(
    level: "debug" | "info" | "warn" | "error",
    event: string,
    fields: Record<string, unknown>,
    secrets: readonly string[],
  ): void {
    emitRunnerLog(
      this.logger,
      {
        level,
        event,
        runner: this.kind,
        mode: this.mode,
        ...fields,
      },
      secrets,
    );
  }

  sandboxNameFor(jobId: string): string {
    return `${this.sandboxPrefix}-${sanitizeSandboxSegment(jobId)}`;
  }

  private async persistStatus(
    sandbox: CloudflareSandboxInstance,
    runId: string,
    status: RunnerRunStatus,
    detail: string | undefined,
    secrets: readonly string[],
  ): Promise<void> {
    if (
      this.runStates.get(runId)?.status === "stopped" &&
      status !== "stopped"
    ) {
      return;
    }
    const safeDetail =
      detail !== undefined
        ? truncateUtf8Bytes(
            scrubSecrets(sanitizeText(detail), secrets),
            DEFAULT_SANDBOX_DETAIL_BYTES,
            DETAIL_TRUNCATED_SUFFIX,
          )
        : undefined;
    this.runStates.set(runId, {
      status,
      ...(safeDetail ? { detail: safeDetail } : {}),
    });
    rememberTerminalStatus(this.namespace, runId, status, safeDetail);
    await sandbox
      .writeFile(
        this.statusPath(),
        JSON.stringify({
          runId,
          status,
          ...(safeDetail ? { detail: safeDetail } : {}),
        }),
      )
      .catch(() => {});
  }

  private async destroySandbox(
    sandbox: CloudflareSandboxInstance,
    runId: string,
    secrets: readonly string[],
  ): Promise<{ ok: boolean; detail?: string }> {
    if (this.destroyedRuns.has(runId)) return { ok: true };
    try {
      await sandbox.destroy();
      this.destroyedRuns.add(runId);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        detail: scrubSecrets(
          error instanceof Error ? error.message : "failed to destroy sandbox",
          secrets,
        ),
      };
    }
  }

  private async cleanupFailedRun(
    sandbox: CloudflareSandboxInstance,
    runId: string,
    jobId: string,
    taskId: string,
    secrets: readonly string[],
  ): Promise<void> {
    if (!this.destroyOnFailure) return;
    const destroyed = await this.destroySandbox(sandbox, runId, secrets);
    if (!destroyed.ok) {
      this.log(
        "warn",
        "cleanup",
        {
          phase: "complete",
          runId,
          jobId,
          taskId,
          outcome: "failed",
          detail: destroyed.detail ?? "failed to destroy sandbox",
        },
        secrets,
      );
    }
  }

  async dispatch(
    job: RunnerJob,
    signal?: AbortSignal,
  ): Promise<RunnerDispatchResult> {
    const startedMs = this.now();
    const runId = this.sandboxNameFor(job.id);
    const secrets = Array.from(
      new Set([
        ...this.secretsForRun(runId),
        ...(job.claimToken ? [job.claimToken] : []),
      ]),
    );

    if (signal?.aborted) {
      const result: RunnerDispatchResult = {
        ok: false,
        runner: this.kind,
        mode: this.mode,
        runId,
        detail: "dispatch aborted before sandbox start",
      };
      this.log(
        "warn",
        "dispatch",
        {
          phase: "complete",
          runId,
          jobId: job.id,
          taskId: job.taskId,
          status: "failed",
          outcome: "failed",
          detail: result.detail,
          durationMs: this.elapsedSince(startedMs),
        },
        secrets,
      );
      return result;
    }

    // Re-dispatching the same job id gets a fresh sandbox lifecycle: clear
    // stale status and the destroyed-run latch from any earlier attempt.
    this.runStates.delete(runId);
    this.runSecrets.delete(runId);
    this.destroyedRuns.delete(runId);
    clearCachedTerminalStatus(this.namespace, runId);

    this.log(
      "info",
      "dispatch",
      {
        phase: "start",
        runId,
        jobId: job.id,
        taskId: job.taskId,
        status: "running",
      },
      secrets,
    );

    const sandbox = this.namespace.get(this.namespace.idFromName(runId));

    // Write only non-secret job metadata to disk; keep credentials strictly in exec env.
    const safeJobDescriptor = {
      id: job.id,
      board: job.board,
      channel: job.channel,
      taskId: job.taskId,
      claimEpoch: job.claimEpoch,
      repo: job.repo,
      prompt: job.prompt,
      role: job.role,
      createdAt: job.createdAt,
    };

    const scopedEnv: Record<string, string> = {
      ...this.extraEnv,
      BOARD_URL: this.boardUrl,
      BOARD_NAME: job.board,
      BOARD_CHANNEL: job.channel,
      BOARD_TASK_ID: job.taskId,
      BOARD_JOB_ID: job.id,
      BOARD_REPO: job.repo,
      BOARD_ROLE: job.role,
    };
    if (this.boardToken) {
      scopedEnv.BOARD_TOKEN = this.boardToken;
    }
    if (job.claimEpoch !== null) {
      scopedEnv.BOARD_CLAIM_EPOCH = String(job.claimEpoch);
    }
    if (job.claimToken !== null) {
      scopedEnv.BOARD_CLAIM_TOKEN = job.claimToken;
      secrets.push(job.claimToken);
    }
    const allSecrets = Array.from(new Set(secrets.filter((s) => s.length > 0)));
    this.runSecrets.set(runId, allSecrets);

    try {
      await sandbox.writeFile(
        `${this.cwd}/.boardwalk/job.json`,
        JSON.stringify(safeJobDescriptor, null, 2),
      );
      await this.persistStatus(
        sandbox,
        runId,
        "running",
        "executing",
        allSecrets,
      );
    } catch (error) {
      const detail = truncateUtf8Bytes(
        scrubSecrets(
          error instanceof Error ? error.message : "sandbox setup failed",
          allSecrets,
        ),
        DEFAULT_SANDBOX_DETAIL_BYTES,
        DETAIL_TRUNCATED_SUFFIX,
      );
      this.runStates.set(runId, { status: "failed", detail });
      rememberTerminalStatus(this.namespace, runId, "failed", detail);
      await this.cleanupFailedRun(
        sandbox,
        runId,
        job.id,
        job.taskId,
        allSecrets,
      );
      this.log(
        "error",
        "dispatch",
        {
          phase: "complete",
          runId,
          jobId: job.id,
          taskId: job.taskId,
          status: "failed",
          outcome: "failed",
          detail,
          durationMs: this.elapsedSince(startedMs),
        },
        allSecrets,
      );
      return {
        ok: false,
        runner: this.kind,
        mode: this.mode,
        runId,
        detail,
      };
    }

    // A stop destroys the sandbox under a running exec, which then fails or
    // finishes late. That must not overwrite the recorded stop.
    const stoppedResult = (): RunnerDispatchResult | null =>
      this.runStates.get(runId)?.status === "stopped"
        ? {
            ok: false,
            runner: this.kind,
            mode: this.mode,
            runId,
            detail: "sandbox stopped",
          }
        : null;

    const failExecution = async (
      rawDetail: string,
      outcome: string,
      execStartedMs: number,
    ): Promise<RunnerDispatchResult> => {
      const stoppedAfterFailure = stoppedResult();
      if (stoppedAfterFailure !== null) return stoppedAfterFailure;
      const detail = truncateUtf8Bytes(
        scrubSecrets(rawDetail, allSecrets),
        DEFAULT_SANDBOX_DETAIL_BYTES,
        DETAIL_TRUNCATED_SUFFIX,
      );
      await this.persistStatus(sandbox, runId, "failed", detail, allSecrets);
      await this.cleanupFailedRun(
        sandbox,
        runId,
        job.id,
        job.taskId,
        allSecrets,
      );
      this.log(
        "warn",
        "exec",
        {
          phase: "complete",
          runId,
          jobId: job.id,
          taskId: job.taskId,
          status: "failed",
          outcome,
          detail,
          durationMs: this.elapsedSince(execStartedMs),
        },
        allSecrets,
      );
      return {
        ok: false,
        runner: this.kind,
        mode: this.mode,
        runId,
        detail,
      };
    };

    const executeInSandbox = async (): Promise<RunnerDispatchResult> => {
      const execStartedMs = this.now();
      if (signal?.aborted) {
        return failExecution(
          "sandbox execution aborted",
          "aborted",
          execStartedMs,
        );
      }
      this.log(
        "info",
        "exec",
        {
          phase: "start",
          runId,
          jobId: job.id,
          taskId: job.taskId,
          status: "running",
        },
        allSecrets,
      );
      const outcome = await runExecWithLimits(
        sandbox,
        this.agentCommand,
        {
          cwd: this.cwd,
          env: scopedEnv,
          timeout: this.execTimeoutMs,
        },
        this.execTimeoutMs,
        signal,
      );

      const stoppedAfterExec = stoppedResult();
      if (stoppedAfterExec !== null) return stoppedAfterExec;

      if (outcome.kind === "aborted") {
        return failExecution(
          "sandbox execution aborted",
          "aborted",
          execStartedMs,
        );
      }
      if (outcome.kind === "timeout") {
        return failExecution(
          `sandbox execution timed out after ${this.execTimeoutMs}ms`,
          "timeout",
          execStartedMs,
        );
      }
      if (outcome.kind === "error") {
        return failExecution(
          outcome.error instanceof Error
            ? outcome.error.message
            : "sandbox execution failed",
          "error",
          execStartedMs,
        );
      }

      const result = outcome.result;
      const ok = result.exitCode === 0 && result.success !== false;
      const detail = summarizeOutput(
        result.stdout,
        result.stderr,
        this.maxOutputBytes,
        allSecrets,
      );
      await this.persistStatus(
        sandbox,
        runId,
        ok ? "completed" : "failed",
        detail,
        allSecrets,
      );
      const finalStopped = stoppedResult();
      if (finalStopped !== null) return finalStopped;
      if (!ok) {
        await this.cleanupFailedRun(
          sandbox,
          runId,
          job.id,
          job.taskId,
          allSecrets,
        );
      }
      this.log(
        ok ? "info" : "warn",
        "exec",
        {
          phase: "complete",
          runId,
          jobId: job.id,
          taskId: job.taskId,
          status: ok ? "completed" : "failed",
          outcome: ok ? "ok" : "failed",
          exitCode: result.exitCode,
          detail,
          durationMs: this.elapsedSince(execStartedMs),
        },
        allSecrets,
      );
      return {
        ok,
        runner: this.kind,
        mode: this.mode,
        runId,
        detail,
      };
    };

    if (this.waitUntil) {
      this.waitUntil(executeInSandbox());
      this.log(
        "info",
        "dispatch",
        {
          phase: "complete",
          runId,
          jobId: job.id,
          taskId: job.taskId,
          status: "running",
          outcome: "accepted",
          detail: "sandbox execution started",
          durationMs: this.elapsedSince(startedMs),
        },
        allSecrets,
      );
      return {
        ok: true,
        runner: this.kind,
        mode: this.mode,
        runId,
        detail: "sandbox execution started",
      };
    }

    const result = await executeInSandbox();
    this.log(
      result.ok ? "info" : "warn",
      "dispatch",
      {
        phase: "complete",
        runId,
        jobId: job.id,
        taskId: job.taskId,
        status: result.ok ? "completed" : "failed",
        outcome: result.ok ? "ok" : "failed",
        detail: result.detail,
        durationMs: this.elapsedSince(startedMs),
      },
      allSecrets,
    );
    return result;
  }

  async status(
    runId: string,
    signal?: AbortSignal,
  ): Promise<RunnerStatusResult> {
    if (signal?.aborted) {
      return {
        runId,
        status: "unknown",
        detail: "status request aborted",
      };
    }
    const secrets = this.secretsForRun(runId);
    const tracked = this.runStates.get(runId);
    if (tracked) {
      return {
        runId,
        status: tracked.status,
        ...(tracked.detail
          ? { detail: scrubSecrets(tracked.detail, secrets) }
          : {}),
      };
    }

    const sandbox = this.namespace.get(this.namespace.idFromName(runId));
    if (typeof sandbox.readFile === "function") {
      try {
        const file = await sandbox.readFile(this.statusPath());
        const parsed = parsePersistedStatus(file.content);
        if (parsed) {
          const detail = parsed.detail
            ? truncateUtf8Bytes(
                scrubSecrets(parsed.detail, secrets),
                DEFAULT_SANDBOX_DETAIL_BYTES,
                DETAIL_TRUNCATED_SUFFIX,
              )
            : undefined;
          // A run still under way elsewhere moves on without telling this runner.
          if (parsed.status !== "queued" && parsed.status !== "running") {
            this.runStates.set(runId, {
              status: parsed.status,
              ...(detail ? { detail } : {}),
            });
          }
          return {
            runId,
            status: parsed.status,
            ...(detail ? { detail } : {}),
          };
        }
      } catch {
        // Status file missing or sandbox not provisioned yet.
      }
    }
    const cached = readCachedTerminalStatus(this.namespace, runId);
    if (cached) {
      const detail = cached.detail
        ? scrubSecrets(cached.detail, secrets)
        : undefined;
      this.runStates.set(runId, {
        status: cached.status,
        ...(detail ? { detail } : {}),
      });
      return {
        runId,
        status: cached.status,
        ...(detail ? { detail } : {}),
      };
    }
    return { runId, status: "unknown" };
  }

  async heartbeat(
    runId: string,
    signal?: AbortSignal,
  ): Promise<RunnerHeartbeatResult> {
    const startedMs = this.now();
    const secrets = this.secretsForRun(runId);
    if (signal?.aborted) {
      const result: RunnerHeartbeatResult = {
        ok: false,
        runId,
        renewed: false,
        status: "unknown",
        detail: "heartbeat aborted",
      };
      this.log(
        "warn",
        "heartbeat",
        {
          phase: "complete",
          runId,
          status: result.status,
          renewed: false,
          outcome: "failed",
          detail: result.detail,
          durationMs: this.elapsedSince(startedMs),
        },
        secrets,
      );
      return result;
    }

    const tracked = this.runStates.get(runId);
    if (tracked) {
      const alive = tracked.status === "running" || tracked.status === "queued";
      const detail = alive
        ? "heartbeat accepted"
        : (tracked.detail ?? `run is ${tracked.status}`);
      const result: RunnerHeartbeatResult = {
        ok: alive,
        runId,
        renewed: alive,
        status: tracked.status,
        detail: scrubSecrets(detail, secrets),
      };
      this.log(
        alive ? "info" : "warn",
        "heartbeat",
        {
          phase: "complete",
          runId,
          status: result.status,
          renewed: result.renewed,
          outcome: result.ok ? "ok" : "failed",
          detail: result.detail,
          durationMs: this.elapsedSince(startedMs),
        },
        secrets,
      );
      return result;
    }

    // Cross-isolate heartbeat: recover the durable status file written by the
    // isolate that started the run.
    const sandbox = this.namespace.get(this.namespace.idFromName(runId));
    if (typeof sandbox.readFile === "function") {
      try {
        const file = await sandbox.readFile(this.statusPath());
        const parsed = parsePersistedStatus(file.content);
        if (parsed) {
          const detail = parsed.detail
            ? truncateUtf8Bytes(
                scrubSecrets(parsed.detail, secrets),
                DEFAULT_SANDBOX_DETAIL_BYTES,
                DETAIL_TRUNCATED_SUFFIX,
              )
            : undefined;
          const alive =
            parsed.status === "running" || parsed.status === "queued";
          if (!alive) {
            this.runStates.set(runId, {
              status: parsed.status,
              ...(detail ? { detail } : {}),
            });
          }
          const result: RunnerHeartbeatResult = {
            ok: alive,
            runId,
            renewed: alive,
            status: parsed.status,
            ...(detail ? { detail } : {}),
          };
          this.log(
            alive ? "info" : "warn",
            "heartbeat",
            {
              phase: "complete",
              runId,
              status: result.status,
              renewed: result.renewed,
              outcome: result.ok ? "ok" : "failed",
              detail: result.detail,
              durationMs: this.elapsedSince(startedMs),
            },
            secrets,
          );
          return result;
        }
      } catch {
        // Missing status file means this isolate cannot confirm the run.
      }
    }

    const cached = readCachedTerminalStatus(this.namespace, runId);
    if (cached) {
      const detail = cached.detail
        ? truncateUtf8Bytes(
            scrubSecrets(cached.detail, secrets),
            DEFAULT_SANDBOX_DETAIL_BYTES,
            DETAIL_TRUNCATED_SUFFIX,
          )
        : undefined;
      const result: RunnerHeartbeatResult = {
        ok: false,
        runId,
        renewed: false,
        status: cached.status,
        ...(detail ? { detail } : {}),
      };
      this.log(
        "warn",
        "heartbeat",
        {
          phase: "complete",
          runId,
          status: result.status,
          renewed: false,
          outcome: "failed",
          detail: result.detail,
          durationMs: this.elapsedSince(startedMs),
        },
        secrets,
      );
      return result;
    }

    const result: RunnerHeartbeatResult = {
      ok: false,
      runId,
      renewed: false,
      status: "unknown",
      detail: "run not found",
    };
    this.log(
      "warn",
      "heartbeat",
      {
        phase: "complete",
        runId,
        status: result.status,
        renewed: false,
        outcome: "failed",
        detail: result.detail,
        durationMs: this.elapsedSince(startedMs),
      },
      secrets,
    );
    return result;
  }

  async stop(runId: string, signal?: AbortSignal): Promise<RunnerStopResult> {
    const startedMs = this.now();
    const secrets = this.secretsForRun(runId);
    if (signal?.aborted) {
      return {
        ok: false,
        runId,
        stopped: false,
        detail: "stop aborted",
      };
    }
    this.log(
      "info",
      "stop",
      {
        phase: "start",
        runId,
      },
      secrets,
    );
    const sandbox = this.namespace.get(this.namespace.idFromName(runId));
    const destroyed = await this.destroySandbox(sandbox, runId, secrets);
    if (destroyed.ok) {
      this.runStates.set(runId, { status: "stopped", detail: "destroyed" });
      rememberTerminalStatus(this.namespace, runId, "stopped", "destroyed");
      this.log(
        "info",
        "stop",
        {
          phase: "complete",
          runId,
          status: "stopped",
          outcome: "stopped",
          detail: "sandbox destroyed",
          durationMs: this.elapsedSince(startedMs),
        },
        secrets,
      );
      return {
        ok: true,
        runId,
        stopped: true,
        detail: "sandbox destroyed",
      };
    }
    const detail = destroyed.detail ?? "failed to destroy sandbox";
    this.log(
      "warn",
      "stop",
      {
        phase: "complete",
        runId,
        outcome: "failed",
        detail,
        durationMs: this.elapsedSince(startedMs),
      },
      secrets,
    );
    return {
      ok: false,
      runId,
      stopped: false,
      detail,
    };
  }
}
