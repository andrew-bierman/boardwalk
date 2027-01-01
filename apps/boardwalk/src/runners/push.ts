/**
 * Worker-side HTTPS push runner (`kind: "local", mode: "push"`) with Web Crypto
 * HMAC-SHA256 dispatch signing bound to HTTP method + pathname + body, replay
 * protection, strict HTTPS & SSRF enforcement, bounded responses, transient
 * retry/backoff, cancellation, heartbeats, and optional Cloudflare Access
 * Service Token headers for `cloudflared` tunnels.
 *
 * 100% `workerd`-compatible — zero Node/Bun-only imports.
 */
import { computeHmacSha256Hex, verifyHmacSha256Hex } from "boardwalk-cf/sync";
import {
  computeRetryDelayMs,
  emitRunnerLog,
  isRetryableHttpStatus,
  parseRetryAfterMs,
  resolveRunnerRetryPolicy,
  scrubSecrets,
  type ResolvedRunnerRetryPolicy,
  type Runner,
  type RunnerCapabilities,
  type RunnerDispatchResult,
  type RunnerHeartbeatResult,
  type RunnerJob,
  type RunnerKind,
  type RunnerLogger,
  type RunnerMode,
  type RunnerRetryPolicy,
  type RunnerRunStatus,
  type RunnerStatusResult,
  type RunnerStopResult,
} from "./types.ts";

export const BOARDWALK_SIGNATURE_HEADER = "x-boardwalk-signature-256";
export const BOARDWALK_TIMESTAMP_HEADER = "x-boardwalk-timestamp";
export const DEFAULT_PUSH_TOLERANCE_SECONDS = 300;
export const DEFAULT_PUSH_TIMEOUT_MS = 15_000;
export const DEFAULT_PUSH_MAX_RESPONSE_BYTES = 1_048_576;

const SIGNATURE_FORMAT = /^sha256=[0-9a-fA-F]{64}$/;
const UNIX_SECONDS_FORMAT = /^\d+$/;
const CONTENT_LENGTH_FORMAT = /^\d+$/;
const HOSTNAME_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const IPV4_LITERAL = /^\d+(?:\.\d+){3}$/;
const INTERNAL_HOST_SUFFIX =
  /(?:^|\.)(?:localhost|local|internal|home|lan|corp|intranet)$/i;
const encoder = new TextEncoder();

export interface PushSignatureOptions {
  /** Override current timestamp in milliseconds (defaults to `Date.now()`). */
  nowMs?: number;
  /** Replay window tolerance in seconds (defaults to 300 = 5 minutes). */
  toleranceSeconds?: number;
  /** HTTP method bound into the HMAC payload (defaults to `"POST"`). */
  method?: string;
  /** Request pathname bound into the HMAC payload (defaults to `"/dispatch"`). */
  pathname?: string;
}

export interface SignedPushHeaders {
  timestamp: string;
  signature: string;
}

export function normalizePushPathname(rawPath: string): string {
  const trimmed = rawPath.trim();
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.length > 1 ? withLeading.replace(/\/+$/, "") : withLeading;
}

function buildSigningBytes(
  timestamp: string,
  method: string,
  pathname: string,
  rawBody: string | Uint8Array,
): Uint8Array {
  const normalizedMethod = method.trim().toUpperCase();
  const normalizedPath = normalizePushPathname(pathname);
  const prefix = encoder.encode(
    `${timestamp}.${normalizedMethod}.${normalizedPath}.`,
  );
  const bodyBytes =
    typeof rawBody === "string" ? encoder.encode(rawBody) : rawBody;
  const combined = new Uint8Array(prefix.byteLength + bodyBytes.byteLength);
  combined.set(prefix, 0);
  combined.set(bodyBytes, prefix.byteLength);
  return combined;
}

/**
 * Computes `X-Boardwalk-Timestamp` (Unix seconds) and
 * `X-Boardwalk-Signature-256` (`sha256=<hex>` over
 * `${timestamp}.${METHOD}.${pathname}.${rawBody}`).
 */
export async function signPushDispatch(
  secret: string,
  rawBody: string | Uint8Array,
  options?: Pick<PushSignatureOptions, "nowMs" | "method" | "pathname">,
): Promise<SignedPushHeaders> {
  if (secret.trim().length === 0) {
    throw new Error("Push runner signing secret must not be empty");
  }
  const nowMs = options?.nowMs ?? Date.now();
  const timestamp = String(Math.floor(nowMs / 1000));
  const method = options?.method ?? "POST";
  const pathname = options?.pathname ?? "/dispatch";
  const signingInput = buildSigningBytes(timestamp, method, pathname, rawBody);
  const digest = await computeHmacSha256Hex(secret, signingInput);
  return {
    timestamp,
    signature: `sha256=${digest}`,
  };
}

/**
 * Constant-time Web Crypto verification for `X-Boardwalk-Signature-256` and
 * `X-Boardwalk-Timestamp` bound to HTTP method + pathname + body, with a
 * 5-minute replay window by default.
 */
export async function verifyPushDispatchSignature(
  secret: string,
  rawBody: string | Uint8Array,
  timestampHeader: string | null | undefined,
  signatureHeader: string | null | undefined,
  options?: PushSignatureOptions,
): Promise<boolean> {
  if (
    secret.trim().length === 0 ||
    typeof timestampHeader !== "string" ||
    typeof signatureHeader !== "string" ||
    !UNIX_SECONDS_FORMAT.test(timestampHeader) ||
    !SIGNATURE_FORMAT.test(signatureHeader)
  ) {
    return false;
  }

  const timestampSeconds = Number(timestampHeader);
  const nowMs = options?.nowMs ?? Date.now();
  const toleranceSeconds =
    options?.toleranceSeconds ?? DEFAULT_PUSH_TOLERANCE_SECONDS;

  if (
    !Number.isSafeInteger(timestampSeconds) ||
    !Number.isFinite(nowMs) ||
    !Number.isFinite(toleranceSeconds) ||
    toleranceSeconds < 0
  ) {
    return false;
  }

  const nowSeconds = Math.floor(nowMs / 1000);
  if (Math.abs(nowSeconds - timestampSeconds) > toleranceSeconds) {
    return false;
  }

  const method = options?.method ?? "POST";
  const pathname = options?.pathname ?? "/dispatch";
  const signingInput = buildSigningBytes(
    timestampHeader,
    method,
    pathname,
    rawBody,
  );
  const expectedHex = signatureHeader.slice("sha256=".length);
  return verifyHmacSha256Hex(secret, signingInput, expectedHex);
}

/**
 * Validates that `pushUrl` is a strict public `https://` URL without embedded
 * credentials, query strings, fragments, IPv4/IPv6 literals, `localhost`, or
 * private/internal suffixes (intended for a `cloudflared` tunnel hostname).
 */
export function validatePushUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid runner pushUrl: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(
      `Runner pushUrl must use https:// (received ${parsed.protocol})`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Runner pushUrl must not contain embedded credentials");
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error(
      "Runner pushUrl must not contain query strings or URL fragments",
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname.length === 0 ||
    hostname.startsWith("[") ||
    hostname.includes(":") ||
    IPV4_LITERAL.test(hostname) ||
    INTERNAL_HOST_SUFFIX.test(hostname) ||
    !HOSTNAME_PATTERN.test(hostname)
  ) {
    throw new Error(
      `Runner pushUrl must target a public DNS hostname (rejected: ${hostname || "empty"})`,
    );
  }
  return parsed;
}

export interface PushRunnerOptions {
  /** HTTPS endpoint exposed by the local push daemon (e.g. via `cloudflared`). */
  pushUrl: string;
  /** Shared HMAC-SHA256 signing secret matching the local push receiver. */
  signingSecret: string;
  /** Optional Cloudflare Access Service Token Client ID. */
  cfAccessClientId?: string;
  /** Optional Cloudflare Access Service Token Client Secret. */
  cfAccessClientSecret?: string;
  /** Request timeout in milliseconds (defaults to 15,000 ms). */
  timeoutMs?: number;
  /** Maximum bytes read from a push response (defaults to 1 MiB). */
  maxResponseBytes?: number;
  /** Transient-error retry policy (429, 5xx, and network/timeout errors). */
  retryPolicy?: RunnerRetryPolicy;
  /** Injectable `fetch` for tests or custom transports. */
  fetch?: typeof globalThis.fetch;
  /** Injectable clock in ms. */
  now?: () => number;
  /** Injectable random source used for retry jitter (returns 0..1). */
  random?: () => number;
  /** Injectable sleep used between retry attempts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void> | void;
  /** Optional structured runner log sink. */
  logger?: RunnerLogger;
  /** Additional secret values to scrub from details and logs. */
  secrets?: readonly string[];
}

function parseRunStatus(value: unknown): RunnerRunStatus {
  if (
    value === "queued" ||
    value === "running" ||
    value === "completed" ||
    value === "failed" ||
    value === "stopped" ||
    value === "unknown"
  ) {
    return value;
  }
  return "unknown";
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const done = (): void => {
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

function createAttemptSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; timedOut: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let timedOut = false;
  const onCallerAbort = (): void => {
    controller.abort(callerSignal?.reason);
  };
  if (callerSignal?.aborted) {
    controller.abort(callerSignal.reason);
  } else if (callerSignal) {
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => {
    if (controller.signal.aborted) return;
    timedOut = true;
    controller.abort(new Error("request timeout"));
  }, timeoutMs);
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

type BoundedResponseRead =
  | { ok: true; text: string }
  | {
      ok: false;
      kind: "too_large" | "aborted" | "read_error";
      detail: string;
    };

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Best-effort release of an unread body.
  }
}

function readChunkWithSignal(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal | undefined,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!signal) return reader.read();
  if (signal.aborted) {
    const error = new Error("The operation was aborted");
    error.name = "AbortError";
    return Promise.reject(error);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const error = new Error("The operation was aborted");
      error.name = "AbortError";
      reject(error);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<BoundedResponseRead> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const trimmed = contentLength.trim();
    if (CONTENT_LENGTH_FORMAT.test(trimmed)) {
      const declared = Number(trimmed);
      if (Number.isSafeInteger(declared) && declared > maxBytes) {
        await cancelBody(response);
        return {
          ok: false,
          kind: "too_large",
          detail: `response exceeded ${maxBytes} bytes`,
        };
      }
    }
  }
  if (response.body === null) {
    try {
      const text = await response.text();
      if (encoder.encode(text).byteLength > maxBytes) {
        return {
          ok: false,
          kind: "too_large",
          detail: `response exceeded ${maxBytes} bytes`,
        };
      }
      return { ok: true, text };
    } catch (error) {
      return {
        ok: false,
        kind: "read_error",
        detail: error instanceof Error ? error.message : "response read failed",
      };
    }
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await readChunkWithSignal(reader, signal);
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return {
          ok: false,
          kind: "too_large",
          detail: `response exceeded ${maxBytes} bytes`,
        };
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      await reader.cancel().catch(() => undefined);
      return { ok: false, kind: "aborted", detail: "response read aborted" };
    }
    return {
      ok: false,
      kind: "read_error",
      detail: error instanceof Error ? error.message : "response read failed",
    };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // A cancelled/aborted stream may still have a pending read.
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(bytes) };
}

type FetchRaceResult =
  | { kind: "response"; response: Response }
  | { kind: "error"; error: unknown }
  | { kind: "aborted" };

function raceFetchWithSignal(
  fetchPromise: Promise<Response>,
  signal: AbortSignal,
): Promise<FetchRaceResult> {
  if (signal.aborted) return Promise.resolve({ kind: "aborted" });
  return new Promise((resolve) => {
    let settled = false;
    const cleanup = (): void => {
      signal.removeEventListener("abort", onAbort);
    };
    const finish = (result: FetchRaceResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onAbort = (): void => finish({ kind: "aborted" });
    signal.addEventListener("abort", onAbort, { once: true });
    fetchPromise.then(
      (response) => finish({ kind: "response", response }),
      (error: unknown) => finish({ kind: "error", error }),
    );
  });
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  if (text.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

type PushOperation = "dispatch" | "status" | "stop" | "heartbeat";

interface PushRequestSpec {
  operation: PushOperation;
  method: "GET" | "POST";
  targetUrl: string;
  rawBody?: string;
  runId: string;
  jobId?: string;
  taskId?: string;
  signal?: AbortSignal;
  secrets: readonly string[];
}

type PushAttemptOutcome =
  | {
      kind: "response";
      response: Response;
      payload: Record<string, unknown> | null;
      attempt: number;
    }
  | { kind: "too_large"; detail: string; attempt: number }
  | {
      kind: "network_error";
      detail: string;
      timedOut: boolean;
      attempt: number;
    }
  | { kind: "aborted"; detail: string; attempt: number };

export class PushRunner implements Runner {
  readonly kind: RunnerKind = "local";
  readonly mode: RunnerMode = "push";
  readonly capabilities: RunnerCapabilities = {
    heartbeat: true,
    retries: true,
    cancellation: true,
    structuredLogs: true,
  };

  private readonly baseUrl: string;
  private readonly signingSecret: string;
  private readonly cfAccessClientId: string | undefined;
  private readonly cfAccessClientSecret: string | undefined;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly retryPolicy: ResolvedRunnerRetryPolicy;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleepFn:
    ((ms: number, signal?: AbortSignal) => Promise<void> | void) | undefined;
  private readonly logger: RunnerLogger | undefined;
  private readonly extraSecrets: readonly string[];

  constructor(options: PushRunnerOptions) {
    const validated = validatePushUrl(options.pushUrl);
    if (options.signingSecret.trim().length === 0) {
      throw new Error("PushRunner requires a non-empty signingSecret");
    }
    this.baseUrl = validated.toString().replace(/\/+$/, "");
    this.signingSecret = options.signingSecret;
    this.cfAccessClientId = options.cfAccessClientId?.trim() || undefined;
    this.cfAccessClientSecret =
      options.cfAccessClientSecret?.trim() || undefined;
    this.timeoutMs =
      options.timeoutMs !== undefined &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_PUSH_TIMEOUT_MS;
    this.maxResponseBytes =
      options.maxResponseBytes !== undefined &&
      Number.isFinite(options.maxResponseBytes) &&
      options.maxResponseBytes > 0
        ? Math.floor(options.maxResponseBytes)
        : DEFAULT_PUSH_MAX_RESPONSE_BYTES;
    this.retryPolicy = resolveRunnerRetryPolicy(options.retryPolicy);
    this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.sleepFn = options.sleep;
    this.logger = options.logger;
    this.extraSecrets = (options.secrets ?? []).filter(
      (secret) => typeof secret === "string" && secret.length > 0,
    );
  }

  private baseSecrets(): string[] {
    return [
      this.signingSecret,
      this.cfAccessClientSecret ?? "",
      this.cfAccessClientId ?? "",
      ...this.extraSecrets,
    ].filter((secret) => secret.length > 0);
  }

  private secretsForJob(job?: RunnerJob): string[] {
    const secrets = new Set(this.baseSecrets());
    if (job?.claimToken) secrets.add(job.claimToken);
    return [...secrets];
  }

  private pathBase(): string {
    return this.baseUrl.replace(/\/dispatch$/, "");
  }

  private elapsedSince(startedMs: number): number {
    const elapsed = this.now() - startedMs;
    return Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
  }

  private async signedHeaders(
    method: string,
    targetUrl: string,
    rawBody: string,
    minimumTimestampSeconds: number,
  ): Promise<{ headers: Headers; timestampSeconds: number }> {
    const pathname = new URL(targetUrl).pathname;
    const rawNow = this.now();
    const nowSeconds = Math.max(
      0,
      Math.floor((Number.isFinite(rawNow) ? rawNow : Date.now()) / 1000),
    );
    const timestampSeconds = Math.max(nowSeconds, minimumTimestampSeconds);
    const { timestamp, signature } = await signPushDispatch(
      this.signingSecret,
      rawBody,
      { nowMs: timestampSeconds * 1000, method, pathname },
    );
    const headers = new Headers({
      accept: "application/json",
      [BOARDWALK_TIMESTAMP_HEADER]: timestamp,
      [BOARDWALK_SIGNATURE_HEADER]: signature,
    });
    if (this.cfAccessClientId && this.cfAccessClientSecret) {
      headers.set("cf-access-client-id", this.cfAccessClientId);
      headers.set("cf-access-client-secret", this.cfAccessClientSecret);
    }
    return { headers, timestampSeconds };
  }

  private async waitForRetry(
    ms: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (ms <= 0 || signal?.aborted) return;
    if (!this.sleepFn) {
      await abortableSleep(ms, signal);
      return;
    }
    const sleepFn = this.sleepFn;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      if (signal?.aborted) {
        finish();
        return;
      }
      signal?.addEventListener("abort", finish, { once: true });
      Promise.resolve(sleepFn(ms, signal)).then(finish, finish);
    });
  }

  private shouldRetryHttpStatus(
    operation: PushOperation,
    status: number,
  ): boolean {
    if (!isRetryableHttpStatus(status)) return false;
    // POST /dispatch is not idempotent: the daemon only rejects active ids, so
    // retrying an ambiguous 5xx could run a finished job twice. A 429 is an
    // explicit rejection before execution starts and is safe to retry.
    if (operation === "dispatch") return status === 429;
    return true;
  }

  private canRetryAmbiguousFailure(operation: PushOperation): boolean {
    // A lost response or transport failure after POST /dispatch may mean the
    // daemon already accepted the job (or finished it, in which case a retry
    // would run it again). Only idempotent requests may be retried here.
    return operation !== "dispatch";
  }

  private async requestWithRetry(
    spec: PushRequestSpec,
    startedMs: number,
  ): Promise<PushAttemptOutcome> {
    const policy = this.retryPolicy;
    let lastTimestampSeconds = 0;
    let lastOutcome: PushAttemptOutcome | null = null;

    for (let attempt = 1; attempt <= policy.maxAttempts; attempt += 1) {
      if (spec.signal?.aborted) {
        return {
          kind: "aborted",
          detail: `push ${spec.operation} aborted`,
          attempt,
        };
      }
      const minimumTimestampSeconds =
        lastTimestampSeconds > 0 ? lastTimestampSeconds + 1 : 0;
      const signed = await this.signedHeaders(
        spec.method,
        spec.targetUrl,
        spec.rawBody ?? "",
        minimumTimestampSeconds,
      );
      lastTimestampSeconds = signed.timestampSeconds;
      if (spec.signal?.aborted) {
        return {
          kind: "aborted",
          detail: `push ${spec.operation} aborted`,
          attempt,
        };
      }
      const headers = signed.headers;
      if (spec.rawBody !== undefined) {
        headers.set("content-type", "application/json");
      }

      const attemptSignal = createAttemptSignal(spec.signal, this.timeoutMs);
      let fetchResult: FetchRaceResult;
      try {
        const fetchPromise = Promise.resolve(
          this.fetchFn(spec.targetUrl, {
            method: spec.method,
            headers,
            ...(spec.rawBody !== undefined ? { body: spec.rawBody } : {}),
            redirect: "manual",
            signal: attemptSignal.signal,
          }),
        );
        fetchResult = await raceFetchWithSignal(
          fetchPromise,
          attemptSignal.signal,
        );
      } catch (error) {
        fetchResult = { kind: "error", error };
      }

      if (fetchResult.kind !== "response") {
        const callerAborted = spec.signal?.aborted === true;
        const timedOut = attemptSignal.timedOut();
        attemptSignal.cleanup();
        if (callerAborted) {
          return {
            kind: "aborted",
            detail: `push ${spec.operation} aborted`,
            attempt,
          };
        }
        const rawMessage =
          fetchResult.kind === "error"
            ? fetchResult.error instanceof Error
              ? fetchResult.error.message
              : "network request failed"
            : timedOut
              ? "request aborted"
              : "network request failed";
        const message = timedOut
          ? `timed out after ${this.timeoutMs}ms`
          : rawMessage;
        const detail = scrubSecrets(
          `push ${spec.operation} request failed: ${message}`,
          spec.secrets,
        );
        lastOutcome = {
          kind: "network_error",
          detail,
          timedOut,
          attempt,
        };
        if (
          this.canRetryAmbiguousFailure(spec.operation) &&
          attempt < policy.maxAttempts
        ) {
          const delayMs = computeRetryDelayMs(
            attempt,
            policy,
            null,
            this.random,
          );
          emitRunnerLog(
            this.logger,
            {
              level: "warn",
              event: "retry",
              runner: this.kind,
              mode: this.mode,
              runId: spec.runId,
              ...(spec.jobId ? { jobId: spec.jobId } : {}),
              ...(spec.taskId ? { taskId: spec.taskId } : {}),
              operation: spec.operation,
              attempt,
              nextAttempt: attempt + 1,
              delayMs,
              timedOut,
              detail,
              durationMs: this.elapsedSince(startedMs),
            },
            spec.secrets,
          );
          await this.waitForRetry(delayMs, spec.signal);
          if (spec.signal?.aborted) {
            return {
              kind: "aborted",
              detail: `push ${spec.operation} aborted`,
              attempt: attempt + 1,
            };
          }
          continue;
        }
        return lastOutcome;
      }

      const response = fetchResult.response;
      if (spec.signal?.aborted) {
        await cancelBody(response);
        attemptSignal.cleanup();
        return {
          kind: "aborted",
          detail: `push ${spec.operation} aborted`,
          attempt,
        };
      }

      if (
        this.shouldRetryHttpStatus(spec.operation, response.status) &&
        attempt < policy.maxAttempts
      ) {
        const retryAfterMs = parseRetryAfterMs(
          response.headers.get("retry-after"),
          this.now(),
        );
        await cancelBody(response);
        attemptSignal.cleanup();
        const delayMs = computeRetryDelayMs(
          attempt,
          policy,
          retryAfterMs,
          this.random,
        );
        const detail = scrubSecrets(
          `push ${spec.operation} returned HTTP ${response.status}`,
          spec.secrets,
        );
        emitRunnerLog(
          this.logger,
          {
            level: "warn",
            event: "retry",
            runner: this.kind,
            mode: this.mode,
            runId: spec.runId,
            ...(spec.jobId ? { jobId: spec.jobId } : {}),
            ...(spec.taskId ? { taskId: spec.taskId } : {}),
            operation: spec.operation,
            attempt,
            nextAttempt: attempt + 1,
            delayMs,
            ...(retryAfterMs !== null ? { retryAfterMs } : {}),
            status: response.status,
            detail,
            durationMs: this.elapsedSince(startedMs),
          },
          spec.secrets,
        );
        await this.waitForRetry(delayMs, spec.signal);
        if (spec.signal?.aborted) {
          return {
            kind: "aborted",
            detail: `push ${spec.operation} aborted`,
            attempt: attempt + 1,
          };
        }
        continue;
      }

      const bodyRead = await readBoundedResponseText(
        response,
        this.maxResponseBytes,
        attemptSignal.signal,
      );
      const timedOutDuringRead = attemptSignal.timedOut();
      attemptSignal.cleanup();

      if (!bodyRead.ok) {
        if (spec.signal?.aborted) {
          return {
            kind: "aborted",
            detail: `push ${spec.operation} aborted`,
            attempt,
          };
        }
        if (bodyRead.kind === "too_large") {
          return {
            kind: "too_large",
            detail: scrubSecrets(
              `push ${spec.operation} ${bodyRead.detail}`,
              spec.secrets,
            ),
            attempt,
          };
        }
        const detail = scrubSecrets(
          timedOutDuringRead
            ? `push ${spec.operation} request failed: timed out after ${this.timeoutMs}ms`
            : `push ${spec.operation} response read failed: ${bodyRead.detail}`,
          spec.secrets,
        );
        lastOutcome = {
          kind: "network_error",
          detail,
          timedOut: timedOutDuringRead,
          attempt,
        };
        if (
          this.canRetryAmbiguousFailure(spec.operation) &&
          attempt < policy.maxAttempts
        ) {
          const delayMs = computeRetryDelayMs(
            attempt,
            policy,
            null,
            this.random,
          );
          emitRunnerLog(
            this.logger,
            {
              level: "warn",
              event: "retry",
              runner: this.kind,
              mode: this.mode,
              runId: spec.runId,
              ...(spec.jobId ? { jobId: spec.jobId } : {}),
              ...(spec.taskId ? { taskId: spec.taskId } : {}),
              operation: spec.operation,
              attempt,
              nextAttempt: attempt + 1,
              delayMs,
              timedOut: timedOutDuringRead,
              detail,
              durationMs: this.elapsedSince(startedMs),
            },
            spec.secrets,
          );
          await this.waitForRetry(delayMs, spec.signal);
          if (spec.signal?.aborted) {
            return {
              kind: "aborted",
              detail: `push ${spec.operation} aborted`,
              attempt: attempt + 1,
            };
          }
          continue;
        }
        return lastOutcome;
      }

      return {
        kind: "response",
        response,
        payload: parseJsonObject(bodyRead.text),
        attempt,
      };
    }

    return (
      lastOutcome ?? {
        kind: "network_error",
        detail: `push ${spec.operation} request failed`,
        timedOut: false,
        attempt: policy.maxAttempts,
      }
    );
  }

  private logTransition(
    event: PushOperation,
    phase: "start" | "complete",
    level: "info" | "warn" | "error",
    runId: string,
    startedMs: number,
    secrets: readonly string[],
    extra: Record<string, unknown> = {},
  ): void {
    emitRunnerLog(
      this.logger,
      {
        level,
        event,
        phase,
        runner: this.kind,
        mode: this.mode,
        runId,
        ...extra,
        ...(phase === "complete"
          ? { durationMs: this.elapsedSince(startedMs) }
          : {}),
      },
      secrets,
    );
  }

  async dispatch(
    job: RunnerJob,
    signal?: AbortSignal,
  ): Promise<RunnerDispatchResult> {
    const startedMs = this.now();
    const secrets = this.secretsForJob(job);
    const rawBody = JSON.stringify({ job });
    const targetUrl = this.baseUrl.endsWith("/dispatch")
      ? this.baseUrl
      : `${this.baseUrl}/dispatch`;
    this.logTransition(
      "dispatch",
      "start",
      "info",
      job.id,
      startedMs,
      secrets,
      {
        jobId: job.id,
        taskId: job.taskId,
      },
    );

    const outcome = await this.requestWithRetry(
      {
        operation: "dispatch",
        method: "POST",
        targetUrl,
        rawBody,
        runId: job.id,
        jobId: job.id,
        taskId: job.taskId,
        signal,
        secrets,
      },
      startedMs,
    );

    let result: RunnerDispatchResult;
    if (outcome.kind === "aborted") {
      result = {
        ok: false,
        runner: this.kind,
        mode: this.mode,
        runId: job.id,
        detail: outcome.detail,
      };
    } else if (outcome.kind === "too_large") {
      result = {
        ok: false,
        runner: this.kind,
        mode: this.mode,
        runId: job.id,
        detail: outcome.detail,
      };
    } else if (outcome.kind === "network_error") {
      result = {
        ok: false,
        runner: this.kind,
        mode: this.mode,
        runId: job.id,
        detail: outcome.detail,
      };
    } else {
      const { response, payload } = outcome;
      const runId =
        typeof payload?.runId === "string" && payload.runId.length > 0
          ? payload.runId
          : job.id;
      const rawDetail =
        typeof payload?.detail === "string"
          ? payload.detail
          : typeof payload?.error === "string"
            ? payload.error
            : `HTTP ${response.status}`;
      result = {
        // Only the daemon's own answer is a dispatch: a proxy or sign-in page
        // can say 200 for a job nobody took.
        ok: response.ok && payload?.ok === true,
        runner: this.kind,
        mode: this.mode,
        runId,
        detail: scrubSecrets(rawDetail, secrets),
      };
    }

    this.logTransition(
      "dispatch",
      "complete",
      result.ok ? "info" : "warn",
      result.runId,
      startedMs,
      secrets,
      {
        jobId: job.id,
        taskId: job.taskId,
        outcome: result.ok ? "ok" : "failed",
        attempt: outcome.kind === "aborted" ? undefined : outcome.attempt,
        detail: result.detail,
      },
    );
    return result;
  }

  async status(
    runId: string,
    signal?: AbortSignal,
  ): Promise<RunnerStatusResult> {
    const startedMs = this.now();
    const secrets = this.baseSecrets();
    const targetUrl = `${this.pathBase()}/runs/${encodeURIComponent(runId)}`;
    this.logTransition("status", "start", "info", runId, startedMs, secrets);

    const outcome = await this.requestWithRetry(
      {
        operation: "status",
        method: "GET",
        targetUrl,
        runId,
        signal,
        secrets,
      },
      startedMs,
    );

    let result: RunnerStatusResult;
    if (outcome.kind === "aborted") {
      result = {
        runId,
        status: "unknown",
        detail: outcome.detail,
      };
    } else if (outcome.kind === "too_large") {
      result = {
        runId,
        status: "unknown",
        detail: outcome.detail,
      };
    } else if (outcome.kind === "network_error") {
      result = {
        runId,
        status: "unknown",
        detail: outcome.detail,
      };
    } else {
      const { response, payload } = outcome;
      if (!response.ok) {
        result = {
          runId,
          status: "unknown",
          detail: `HTTP ${response.status}`,
        };
      } else if (payload === null) {
        result = {
          runId,
          status: "unknown",
          detail: "invalid status response",
        };
      } else {
        const rawDetail =
          typeof payload.detail === "string" ? payload.detail : undefined;
        result = {
          runId,
          status: parseRunStatus(payload.status),
          ...(rawDetail !== undefined
            ? { detail: scrubSecrets(rawDetail, secrets) }
            : {}),
        };
      }
    }

    this.logTransition(
      "status",
      "complete",
      result.status === "unknown" ? "warn" : "info",
      runId,
      startedMs,
      secrets,
      {
        status: result.status,
        outcome: result.status,
        attempt: outcome.kind === "aborted" ? undefined : outcome.attempt,
        detail: result.detail,
      },
    );
    return result;
  }

  async stop(runId: string, signal?: AbortSignal): Promise<RunnerStopResult> {
    const startedMs = this.now();
    const secrets = this.baseSecrets();
    const targetUrl = `${this.pathBase()}/runs/${encodeURIComponent(runId)}/stop`;
    const rawBody = JSON.stringify({ runId });
    this.logTransition("stop", "start", "info", runId, startedMs, secrets);

    const outcome = await this.requestWithRetry(
      {
        operation: "stop",
        method: "POST",
        targetUrl,
        rawBody,
        runId,
        signal,
        secrets,
      },
      startedMs,
    );

    let result: RunnerStopResult;
    if (
      outcome.kind === "aborted" ||
      outcome.kind === "too_large" ||
      outcome.kind === "network_error"
    ) {
      result = {
        ok: false,
        runId,
        stopped: false,
        detail: outcome.detail,
      };
    } else {
      const { response, payload } = outcome;
      if (!response.ok) {
        result = {
          ok: false,
          runId,
          stopped: false,
          detail: `HTTP ${response.status}`,
        };
      } else if (payload === null) {
        result = {
          ok: false,
          runId,
          stopped: false,
          detail: "invalid stop response",
        };
      } else {
        const rawDetail =
          typeof payload.detail === "string" ? payload.detail : undefined;
        result = {
          ok: payload.ok !== false,
          runId,
          stopped: payload.stopped === true,
          ...(rawDetail !== undefined
            ? { detail: scrubSecrets(rawDetail, secrets) }
            : {}),
        };
      }
    }

    this.logTransition(
      "stop",
      "complete",
      result.ok ? "info" : "warn",
      runId,
      startedMs,
      secrets,
      {
        outcome: result.ok ? "ok" : "failed",
        stopped: result.stopped,
        attempt: outcome.kind === "aborted" ? undefined : outcome.attempt,
        detail: result.detail,
      },
    );
    return result;
  }

  async heartbeat(
    runId: string,
    signal?: AbortSignal,
  ): Promise<RunnerHeartbeatResult> {
    const startedMs = this.now();
    const secrets = this.baseSecrets();
    const targetUrl = `${this.pathBase()}/runs/${encodeURIComponent(runId)}/heartbeat`;
    const rawBody = JSON.stringify({ runId });
    this.logTransition("heartbeat", "start", "info", runId, startedMs, secrets);

    const outcome = await this.requestWithRetry(
      {
        operation: "heartbeat",
        method: "POST",
        targetUrl,
        rawBody,
        runId,
        signal,
        secrets,
      },
      startedMs,
    );

    let result: RunnerHeartbeatResult;
    if (
      outcome.kind === "aborted" ||
      outcome.kind === "too_large" ||
      outcome.kind === "network_error"
    ) {
      result = {
        ok: false,
        runId,
        renewed: false,
        status: "unknown",
        detail: outcome.detail,
      };
    } else {
      const { response, payload } = outcome;
      const parsedStatus =
        typeof payload?.status === "string"
          ? parseRunStatus(payload.status)
          : undefined;
      const rawDetail =
        typeof payload?.detail === "string"
          ? payload.detail
          : typeof payload?.error === "string"
            ? payload.error
            : undefined;
      // Only the daemon's own JSON acknowledgement is a heartbeat; a proxy or
      // Access sign-in HTML page can return 200 with no payload.
      const ok = response.ok && payload?.ok === true;
      const renewed = ok && payload?.renewed === true;
      result = {
        ok,
        runId:
          typeof payload?.runId === "string" && payload.runId.length > 0
            ? payload.runId
            : runId,
        renewed,
        status: parsedStatus ?? "unknown",
        detail:
          rawDetail !== undefined
            ? scrubSecrets(rawDetail, secrets)
            : !response.ok
              ? `HTTP ${response.status}`
              : payload === null
                ? "invalid heartbeat response"
                : ok
                  ? "heartbeat accepted"
                  : "heartbeat rejected",
      };
    }

    this.logTransition(
      "heartbeat",
      "complete",
      result.ok ? "info" : "warn",
      runId,
      startedMs,
      secrets,
      {
        status: result.status,
        renewed: result.renewed,
        outcome: result.ok ? "ok" : "failed",
        attempt: outcome.kind === "aborted" ? undefined : outcome.attempt,
        detail: result.detail,
      },
    );
    return result;
  }
}
