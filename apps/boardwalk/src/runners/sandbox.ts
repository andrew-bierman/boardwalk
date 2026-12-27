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
 * probes work across Worker isolates.
 *
 * 100% `workerd`-compatible — zero Node/Bun-only imports.
 */
import type {
  Runner,
  RunnerDispatchResult,
  RunnerJob,
  RunnerKind,
  RunnerMode,
  RunnerRunStatus,
  RunnerStatusResult,
  RunnerStopResult,
} from "./types.ts";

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

export interface CloudflareSandboxInstance {
  exec(
    command: string,
    options?: CloudflareSandboxExecOptions,
  ): Promise<CloudflareSandboxExecResult>;
  writeFile(path: string, content: string): Promise<void>;
  /** Optional file read used to recover durable status across Worker isolates. */
  readFile?(path: string): Promise<string>;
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

function summarizeOutput(stdout: string, stderr: string): string {
  const combined = `${stdout.trim()}\n${stderr.trim()}`.trim();
  if (combined.length === 0) return "completed";
  return combined.length > 500 ? `${combined.slice(0, 497)}...` : combined;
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

export class CloudflareSandboxRunner implements Runner {
  readonly kind: RunnerKind = "sandbox";
  readonly mode: RunnerMode = "push";

  private readonly namespace: CloudflareSandboxNamespace;
  private readonly boardUrl: string;
  private readonly boardToken: string | undefined;
  private readonly agentCommand: string;
  private readonly extraEnv: Record<string, string>;
  private readonly cwd: string;
  private readonly sandboxPrefix: string;
  private readonly execTimeoutMs: number;
  private readonly waitUntil: ((promise: Promise<unknown>) => void) | undefined;
  private readonly runStates = new Map<
    string,
    { status: RunnerRunStatus; detail?: string }
  >();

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
    this.waitUntil = options.waitUntil;
  }

  private statusPath(): string {
    return `${this.cwd}/.boardwalk/status.json`;
  }

  sandboxNameFor(jobId: string): string {
    return `${this.sandboxPrefix}-${sanitizeSandboxSegment(jobId)}`;
  }

  private async persistStatus(
    sandbox: CloudflareSandboxInstance,
    runId: string,
    status: RunnerRunStatus,
    detail?: string,
  ): Promise<void> {
    this.runStates.set(runId, { status, ...(detail ? { detail } : {}) });
    await sandbox
      .writeFile(
        this.statusPath(),
        JSON.stringify({ runId, status, ...(detail ? { detail } : {}) }),
      )
      .catch(() => {});
  }

  async dispatch(
    job: RunnerJob,
    signal?: AbortSignal,
  ): Promise<RunnerDispatchResult> {
    const runId = this.sandboxNameFor(job.id);
    if (signal?.aborted) {
      return {
        ok: false,
        runner: this.kind,
        mode: this.mode,
        runId,
        detail: "dispatch aborted before sandbox start",
      };
    }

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
    }

    try {
      await sandbox.writeFile(
        `${this.cwd}/.boardwalk/job.json`,
        JSON.stringify(safeJobDescriptor, null, 2),
      );
      await this.persistStatus(sandbox, runId, "running", "executing");
    } catch (error) {
      const detail =
        error instanceof Error ? error.message : "sandbox setup failed";
      this.runStates.set(runId, { status: "failed", detail });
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

    const executeInSandbox = async (): Promise<RunnerDispatchResult> => {
      try {
        const result = await sandbox.exec(this.agentCommand, {
          cwd: this.cwd,
          env: scopedEnv,
          timeout: this.execTimeoutMs,
        });
        const stoppedAfterExec = stoppedResult();
        if (stoppedAfterExec !== null) return stoppedAfterExec;
        const ok = result.exitCode === 0 && result.success !== false;
        const detail = summarizeOutput(result.stdout, result.stderr);
        await this.persistStatus(
          sandbox,
          runId,
          ok ? "completed" : "failed",
          detail,
        );
        return {
          ok,
          runner: this.kind,
          mode: this.mode,
          runId,
          detail,
        };
      } catch (error) {
        const detail =
          error instanceof Error ? error.message : "sandbox execution failed";
        const stoppedAfterError = stoppedResult();
        if (stoppedAfterError !== null) return stoppedAfterError;
        await this.persistStatus(sandbox, runId, "failed", detail);
        return {
          ok: false,
          runner: this.kind,
          mode: this.mode,
          runId,
          detail,
        };
      }
    };

    if (this.waitUntil) {
      this.waitUntil(executeInSandbox());
      return {
        ok: true,
        runner: this.kind,
        mode: this.mode,
        runId,
        detail: "sandbox execution started",
      };
    }

    return executeInSandbox();
  }

  async status(runId: string): Promise<RunnerStatusResult> {
    const tracked = this.runStates.get(runId);
    if (tracked) {
      return {
        runId,
        status: tracked.status,
        ...(tracked.detail ? { detail: tracked.detail } : {}),
      };
    }

    const sandbox = this.namespace.get(this.namespace.idFromName(runId));
    if (typeof sandbox.readFile === "function") {
      try {
        const raw = await sandbox.readFile(this.statusPath());
        const parsed = parsePersistedStatus(raw);
        if (parsed) {
          // A run still under way elsewhere moves on without telling this runner.
          if (parsed.status !== "queued" && parsed.status !== "running") {
            this.runStates.set(runId, parsed);
          }
          return {
            runId,
            status: parsed.status,
            ...(parsed.detail ? { detail: parsed.detail } : {}),
          };
        }
      } catch {
        // Status file missing or sandbox not provisioned yet.
      }
    }
    return { runId, status: "unknown" };
  }

  async stop(runId: string): Promise<RunnerStopResult> {
    const sandbox = this.namespace.get(this.namespace.idFromName(runId));
    try {
      await sandbox.destroy();
      this.runStates.set(runId, { status: "stopped", detail: "destroyed" });
      return {
        ok: true,
        runId,
        stopped: true,
        detail: "sandbox destroyed",
      };
    } catch (error) {
      return {
        ok: false,
        runId,
        stopped: false,
        detail:
          error instanceof Error ? error.message : "failed to destroy sandbox",
      };
    }
  }
}
