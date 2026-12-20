/**
 * Cloudflare Sandbox / Containers burst runner (`kind: "sandbox", mode: "push"`).
 *
 * Uses a clean structural interface compatible with `@cloudflare/sandbox`
 * Durable Object bindings (`idFromName` / `get` / `exec` / `writeFile` / `destroy`)
 * so Workers can execute isolated cloud jobs with scoped runtime env vars
 * without baking credentials into source code or files on disk.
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
  }

  private sandboxNameFor(jobId: string): string {
    return `${this.sandboxPrefix}-${sanitizeSandboxSegment(jobId)}`;
  }

  async dispatch(
    job: RunnerJob,
    signal?: AbortSignal,
  ): Promise<RunnerDispatchResult> {
    if (signal?.aborted) {
      return {
        ok: false,
        runner: this.kind,
        mode: this.mode,
        runId: this.sandboxNameFor(job.id),
        detail: "dispatch aborted before sandbox start",
      };
    }

    const runId = this.sandboxNameFor(job.id);
    const sandbox = this.namespace.get(this.namespace.idFromName(runId));
    this.runStates.set(runId, { status: "running" });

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

    try {
      await sandbox.writeFile(
        `${this.cwd}/.boardwalk/job.json`,
        JSON.stringify(safeJobDescriptor, null, 2),
      );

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

      const result = await sandbox.exec(this.agentCommand, {
        cwd: this.cwd,
        env: scopedEnv,
        timeout: this.execTimeoutMs,
      });

      const ok = result.exitCode === 0 && result.success !== false;
      const detail = summarizeOutput(result.stdout, result.stderr);
      this.runStates.set(runId, {
        status: ok ? "completed" : "failed",
        detail,
      });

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
      this.runStates.set(runId, { status: "failed", detail });
      return {
        ok: false,
        runner: this.kind,
        mode: this.mode,
        runId,
        detail,
      };
    }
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
