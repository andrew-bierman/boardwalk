/**
 * Pluggable runner interfaces shared across the Boardwalk Worker (`workerd`)
 * and host-side local runner daemons. Zero Node/Bun-only imports.
 */

export type RunnerMode = "pull" | "push";
export type RunnerKind = "local" | "sandbox";

export interface RunnerJob {
  id: string;
  board: string;
  channel: string;
  taskId: string;
  claimEpoch: number | null;
  claimToken: string | null;
  repo: string;
  prompt: string;
  role: string;
  createdAt: string;
}

export interface RunnerDispatchResult {
  ok: boolean;
  runner: RunnerKind;
  mode: RunnerMode;
  runId: string;
  detail?: string;
}

export type RunnerRunStatus =
  "queued" | "running" | "completed" | "failed" | "stopped" | "unknown";

export interface RunnerStatusResult {
  runId: string;
  status: RunnerRunStatus;
  detail?: string;
}

export interface RunnerStopResult {
  ok: boolean;
  runId: string;
  stopped: boolean;
  detail?: string;
}

export interface Runner {
  readonly kind: RunnerKind;
  readonly mode: RunnerMode;
  dispatch(job: RunnerJob, signal?: AbortSignal): Promise<RunnerDispatchResult>;
  status(runId: string, signal?: AbortSignal): Promise<RunnerStatusResult>;
  stop(runId: string, signal?: AbortSignal): Promise<RunnerStopResult>;
}

/**
 * Default zero-cost runner for `kind: "local", mode: "pull"`.
 * Tasks remain queued as `ready` in the Boardwalk Durable Object so outbound
 * local daemons can claim them with zero inbound ports exposed.
 */
export class PullQueueRunner implements Runner {
  readonly kind: RunnerKind = "local";
  readonly mode: RunnerMode = "pull";

  async dispatch(job: RunnerJob): Promise<RunnerDispatchResult> {
    return {
      ok: true,
      runner: this.kind,
      mode: this.mode,
      runId: job.id,
      detail: `queued in channel ${job.channel} for outbound local pull runner`,
    };
  }

  async status(runId: string): Promise<RunnerStatusResult> {
    return {
      runId,
      status: "queued",
      detail: "tracked via Boardwalk task state for outbound local pull runner",
    };
  }

  async stop(runId: string): Promise<RunnerStopResult> {
    return {
      ok: true,
      runId,
      stopped: true,
      detail: "cancel the Boardwalk task to stop pull-mode execution",
    };
  }
}

export function isRunnerJob(value: unknown): value is RunnerJob {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    record.id.trim().length > 0 &&
    typeof record.board === "string" &&
    record.board.trim().length > 0 &&
    typeof record.channel === "string" &&
    record.channel.trim().length > 0 &&
    typeof record.taskId === "string" &&
    record.taskId.trim().length > 0 &&
    (record.claimEpoch === null ||
      (typeof record.claimEpoch === "number" &&
        Number.isInteger(record.claimEpoch) &&
        record.claimEpoch >= 0)) &&
    (record.claimToken === null ||
      (typeof record.claimToken === "string" &&
        record.claimToken.length > 0)) &&
    typeof record.repo === "string" &&
    record.repo.trim().length > 0 &&
    typeof record.prompt === "string" &&
    record.prompt.trim().length > 0 &&
    typeof record.role === "string" &&
    record.role.trim().length > 0 &&
    typeof record.createdAt === "string" &&
    record.createdAt.trim().length > 0
  );
}
