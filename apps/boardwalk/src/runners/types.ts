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

export interface RunnerHeartbeatResult {
  ok: boolean;
  runId: string;
  renewed: boolean;
  status?: RunnerRunStatus;
  detail?: string;
}

export interface RunnerCapabilities {
  readonly heartbeat: boolean;
  readonly retries: boolean;
  readonly cancellation: boolean;
  readonly structuredLogs: boolean;
  readonly maxOutputBytes?: number;
}

export interface Runner {
  readonly kind: RunnerKind;
  readonly mode: RunnerMode;
  readonly capabilities?: RunnerCapabilities;
  dispatch(job: RunnerJob, signal?: AbortSignal): Promise<RunnerDispatchResult>;
  status(runId: string, signal?: AbortSignal): Promise<RunnerStatusResult>;
  stop(runId: string, signal?: AbortSignal): Promise<RunnerStopResult>;
  heartbeat?(
    runId: string,
    signal?: AbortSignal,
  ): Promise<RunnerHeartbeatResult>;
}

export interface RunnerRetryPolicy {
  /** Total attempts including the initial request (defaults to 3). */
  maxAttempts?: number;
  /** Initial exponential backoff delay in milliseconds (defaults to 250). */
  baseDelayMs?: number;
  /** Maximum exponential backoff delay in milliseconds (defaults to 5,000). */
  maxDelayMs?: number;
  /** Fractional jitter applied around the exponential delay, 0..1 (defaults to 0.2). */
  jitter?: number;
  /** Maximum delay honored from a `Retry-After` header (defaults to 30,000 ms). */
  maxRetryAfterMs?: number;
}

export interface ResolvedRunnerRetryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly jitter: number;
  readonly maxRetryAfterMs: number;
}

export const DEFAULT_RUNNER_RETRY_POLICY: Readonly<ResolvedRunnerRetryPolicy> =
  Object.freeze({
    maxAttempts: 3,
    baseDelayMs: 250,
    maxDelayMs: 5_000,
    jitter: 0.2,
    maxRetryAfterMs: 30_000,
  });

function finiteNumber(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function resolveRunnerRetryPolicy(
  policy?: RunnerRetryPolicy | null,
): ResolvedRunnerRetryPolicy {
  const maxAttemptsRaw = Math.floor(
    finiteNumber(policy?.maxAttempts, DEFAULT_RUNNER_RETRY_POLICY.maxAttempts),
  );
  const baseDelayMs = Math.max(
    0,
    finiteNumber(policy?.baseDelayMs, DEFAULT_RUNNER_RETRY_POLICY.baseDelayMs),
  );
  const maxDelayMs = Math.max(
    0,
    finiteNumber(policy?.maxDelayMs, DEFAULT_RUNNER_RETRY_POLICY.maxDelayMs),
  );
  const jitter = Math.min(
    1,
    Math.max(
      0,
      finiteNumber(policy?.jitter, DEFAULT_RUNNER_RETRY_POLICY.jitter),
    ),
  );
  const maxRetryAfterMs = Math.max(
    0,
    finiteNumber(
      policy?.maxRetryAfterMs,
      DEFAULT_RUNNER_RETRY_POLICY.maxRetryAfterMs,
    ),
  );
  return {
    maxAttempts: maxAttemptsRaw >= 1 ? maxAttemptsRaw : 1,
    baseDelayMs,
    maxDelayMs,
    jitter,
    maxRetryAfterMs,
  };
}

const RETRY_AFTER_SECONDS = /^\d+(?:\.\d+)?$/;

/**
 * Parses an HTTP `Retry-After` header (delay-seconds or HTTP-date) into
 * milliseconds. Returns `null` for absent or malformed values; past dates
 * yield `0`.
 */
export function parseRetryAfterMs(
  value: string | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (RETRY_AFTER_SECONDS.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isFinite(dateMs)) return null;
  const clock = Number.isFinite(nowMs) ? nowMs : Date.now();
  return Math.max(0, dateMs - clock);
}

/**
 * Computes the delay before the next retry. `attempt` is the 1-based attempt
 * that just failed. `Retry-After` wins when supplied; otherwise the delay is
 * exponential with bounded jitter and capped at `maxDelayMs`.
 */
export function computeRetryDelayMs(
  attempt: number,
  policy?: RunnerRetryPolicy | null,
  retryAfterMs?: number | null,
  random: () => number = Math.random,
): number {
  const resolved = resolveRunnerRetryPolicy(policy);
  if (
    typeof retryAfterMs === "number" &&
    Number.isFinite(retryAfterMs) &&
    retryAfterMs >= 0
  ) {
    return Math.min(resolved.maxRetryAfterMs, Math.round(retryAfterMs));
  }
  const retryIndex = Math.max(0, Math.floor(attempt) - 1);
  const exponential = Math.min(
    resolved.maxDelayMs,
    resolved.baseDelayMs * 2 ** retryIndex,
  );
  if (resolved.jitter === 0 || exponential === 0) {
    return Math.round(exponential);
  }
  const sampleRaw = random();
  const sample = Number.isFinite(sampleRaw)
    ? Math.min(1, Math.max(0, sampleRaw))
    : 0.5;
  const jittered =
    exponential * (1 - resolved.jitter + sample * resolved.jitter * 2);
  return Math.round(Math.min(resolved.maxDelayMs, Math.max(0, jittered)));
}

export const retryDelayMs = computeRetryDelayMs;

export function isRetryableHttpStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

export type RunnerLogLevel = "debug" | "info" | "warn" | "error";

export interface RunnerLogEvent {
  level: RunnerLogLevel;
  event: string;
  timestamp: string;
  runner?: RunnerKind;
  mode?: RunnerMode;
  runId?: string;
  jobId?: string;
  taskId?: string;
  status?: RunnerRunStatus | string;
  operation?: string;
  phase?: string;
  outcome?: string;
  attempt?: number;
  durationMs?: number;
  detail?: string;
  [key: string]: unknown;
}

export type RunnerLogger =
  ((event: RunnerLogEvent) => void) | { log(event: RunnerLogEvent): void };

export interface RunnerLogInput {
  level: RunnerLogLevel;
  event: string;
  timestamp?: string;
  detail?: string;
  [key: string]: unknown;
}

export const noopRunnerLogger: RunnerLogger = () => {};

export function emitRunnerLog(
  logger: RunnerLogger | undefined,
  input: RunnerLogInput,
  secrets?: Iterable<string | null | undefined> | string | null,
): void {
  if (!logger) return;
  const event: RunnerLogEvent = {
    level: input.level,
    event: input.event,
    timestamp: input.timestamp ?? new Date().toISOString(),
  };
  for (const [key, value] of Object.entries(input)) {
    if (key === "level" || key === "event" || key === "timestamp") continue;
    event[key] =
      typeof value === "string" ? scrubSecrets(value, secrets) : value;
  }
  try {
    if (typeof logger === "function") {
      logger(event);
    } else {
      logger.log(event);
    }
  } catch {
    // Logging must never break a runner operation.
  }
}

export const DEFAULT_SCRUB_REPLACEMENT = "[redacted]";

export function scrubSecrets(
  text: string,
  secrets?: Iterable<string | null | undefined> | string | null | undefined,
  replacement: string = DEFAULT_SCRUB_REPLACEMENT,
): string {
  if (text.length === 0) return text;
  const values =
    typeof secrets === "string"
      ? [secrets]
      : secrets
        ? Array.from(secrets)
        : [];
  const unique = Array.from(
    new Set(
      values.filter(
        (value): value is string =>
          typeof value === "string" && value.length > 0,
      ),
    ),
  ).sort((a, b) => b.length - a.length);
  if (unique.length === 0) return text;
  const marker =
    replacement.length > 0 ? replacement : DEFAULT_SCRUB_REPLACEMENT;
  let output = text;
  for (const secret of unique) {
    if (!output.includes(secret)) continue;
    output = output.split(secret).join(marker);
  }
  return output;
}

export const scrubRunnerSecrets = scrubSecrets;

const SENSITIVE_ENV_KEY =
  /(?:secret|token|password|passwd|credential|auth|api[_-]?key|private[_-]?key)/i;

export function secretsFromEnv(
  env: Record<string, string> | undefined,
  extra: Iterable<string | null | undefined> = [],
): string[] {
  const secrets = new Set<string>();
  for (const value of extra) {
    if (typeof value === "string" && value.length > 0) {
      secrets.add(value);
    }
  }
  if (env) {
    for (const [key, value] of Object.entries(env)) {
      if (
        typeof value === "string" &&
        value.length > 0 &&
        SENSITIVE_ENV_KEY.test(key)
      ) {
        secrets.add(value);
      }
    }
  }
  return [...secrets];
}

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let output = "";
  let used = 0;
  for (const char of text) {
    const size = utf8Encoder.encode(char).byteLength;
    if (used + size > maxBytes) break;
    output += char;
    used += size;
  }
  return output;
}

/**
 * Caps text at a UTF-8 byte budget without splitting a code point or leaving
 * lone surrogates. An optional suffix (for example `"..."`) is included inside
 * the budget when truncation occurs.
 */
export function truncateUtf8Bytes(
  text: string,
  maxBytes: number,
  suffix: string = "",
): string {
  const source = text.toWellFormed();
  const limit =
    typeof maxBytes === "number" && Number.isFinite(maxBytes)
      ? Math.max(0, Math.floor(maxBytes))
      : 0;
  if (utf8ByteLength(source) <= limit) return source;
  const safeSuffix = suffix.toWellFormed();
  const suffixBytes = utf8ByteLength(safeSuffix);
  if (suffixBytes >= limit) {
    return sliceUtf8Bytes(safeSuffix, limit);
  }
  return sliceUtf8Bytes(source, limit - suffixBytes) + safeSuffix;
}

export const truncateUtf8 = truncateUtf8Bytes;
export const capUtf8Bytes = truncateUtf8Bytes;

export function sanitizeText(text: string): string {
  return text.replaceAll("\0", "").trim().toWellFormed();
}

/**
 * Default zero-cost runner for `kind: "local", mode: "pull"`.
 * Tasks remain queued as `ready` in the Boardwalk Durable Object so outbound
 * local daemons can claim them with zero inbound ports exposed.
 */
export class PullQueueRunner implements Runner {
  readonly kind: RunnerKind = "local";
  readonly mode: RunnerMode = "pull";
  readonly capabilities: RunnerCapabilities = {
    heartbeat: false,
    retries: false,
    cancellation: true,
    structuredLogs: false,
  };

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
