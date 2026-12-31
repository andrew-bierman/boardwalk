/**
 * Worker-side HTTPS push runner (`kind: "local", mode: "push"`) with Web Crypto
 * HMAC-SHA256 dispatch signing bound to HTTP method + pathname + body, replay
 * protection, strict HTTPS & SSRF enforcement, and optional Cloudflare Access
 * Service Token headers for `cloudflared` tunnels.
 *
 * 100% `workerd`-compatible — zero Node/Bun-only imports.
 */
import { computeHmacSha256Hex, verifyHmacSha256Hex } from "boardwalk-cf/sync";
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

export const BOARDWALK_SIGNATURE_HEADER = "x-boardwalk-signature-256";
export const BOARDWALK_TIMESTAMP_HEADER = "x-boardwalk-timestamp";
export const DEFAULT_PUSH_TOLERANCE_SECONDS = 300;
export const DEFAULT_PUSH_TIMEOUT_MS = 15_000;

const SIGNATURE_FORMAT = /^sha256=[0-9a-fA-F]{64}$/;
const UNIX_SECONDS_FORMAT = /^\d+$/;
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
  /** Injectable `fetch` for tests or custom transports. */
  fetch?: typeof globalThis.fetch;
  /** Injectable clock in ms. */
  now?: () => number;
}

function combineSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([signal, timeoutSignal]);
  }
  return signal;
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

export class PushRunner implements Runner {
  readonly kind: RunnerKind = "local";
  readonly mode: RunnerMode = "push";

  private readonly baseUrl: string;
  private readonly signingSecret: string;
  private readonly cfAccessClientId: string | undefined;
  private readonly cfAccessClientSecret: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly now: () => number;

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
    this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? Date.now;
  }

  private async signedHeaders(
    method: string,
    targetUrl: string,
    rawBody: string,
  ): Promise<Headers> {
    const pathname = new URL(targetUrl).pathname;
    const { timestamp, signature } = await signPushDispatch(
      this.signingSecret,
      rawBody,
      { nowMs: this.now(), method, pathname },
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
    return headers;
  }

  async dispatch(
    job: RunnerJob,
    signal?: AbortSignal,
  ): Promise<RunnerDispatchResult> {
    const rawBody = JSON.stringify({ job });
    const targetUrl = this.baseUrl.endsWith("/dispatch")
      ? this.baseUrl
      : `${this.baseUrl}/dispatch`;
    const headers = await this.signedHeaders("POST", targetUrl, rawBody);
    headers.set("content-type", "application/json");

    let response: Response;
    try {
      response = await this.fetchFn(targetUrl, {
        method: "POST",
        headers,
        body: rawBody,
        redirect: "manual",
        signal: combineSignal(signal, this.timeoutMs),
      });
    } catch (error) {
      return {
        ok: false,
        runner: this.kind,
        mode: this.mode,
        runId: job.id,
        detail:
          error instanceof Error
            ? `push dispatch request failed: ${error.message}`
            : "push dispatch request failed",
      };
    }

    let payload: Record<string, unknown> | null = null;
    try {
      const parsed = (await response.json()) as unknown;
      if (typeof parsed === "object" && parsed !== null) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = null;
    }

    const runId =
      typeof payload?.runId === "string" && payload.runId.length > 0
        ? payload.runId
        : job.id;
    const detail =
      typeof payload?.detail === "string"
        ? payload.detail
        : typeof payload?.error === "string"
          ? payload.error
          : `HTTP ${response.status}`;

    return {
      // Only the daemon's own answer is a dispatch: a proxy or sign-in page
      // can say 200 for a job nobody took.
      ok: response.ok && payload?.ok === true,
      runner: this.kind,
      mode: this.mode,
      runId,
      detail,
    };
  }

  async status(
    runId: string,
    signal?: AbortSignal,
  ): Promise<RunnerStatusResult> {
    const pathBase = this.baseUrl.replace(/\/dispatch$/, "");
    const targetUrl = `${pathBase}/runs/${encodeURIComponent(runId)}`;
    const headers = await this.signedHeaders("GET", targetUrl, "");

    try {
      const response = await this.fetchFn(targetUrl, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: combineSignal(signal, this.timeoutMs),
      });
      if (!response.ok) {
        return {
          runId,
          status: "unknown",
          detail: `HTTP ${response.status}`,
        };
      }
      const parsed = (await response.json()) as Record<string, unknown>;
      return {
        runId,
        status: parseRunStatus(parsed.status),
        ...(typeof parsed.detail === "string" ? { detail: parsed.detail } : {}),
      };
    } catch (error) {
      return {
        runId,
        status: "unknown",
        detail:
          error instanceof Error ? error.message : "status request failed",
      };
    }
  }

  async stop(runId: string, signal?: AbortSignal): Promise<RunnerStopResult> {
    const pathBase = this.baseUrl.replace(/\/dispatch$/, "");
    const targetUrl = `${pathBase}/runs/${encodeURIComponent(runId)}/stop`;
    const rawBody = JSON.stringify({ runId });
    const headers = await this.signedHeaders("POST", targetUrl, rawBody);
    headers.set("content-type", "application/json");

    try {
      const response = await this.fetchFn(targetUrl, {
        method: "POST",
        headers,
        body: rawBody,
        redirect: "manual",
        signal: combineSignal(signal, this.timeoutMs),
      });
      if (!response.ok) {
        return {
          ok: false,
          runId,
          stopped: false,
          detail: `HTTP ${response.status}`,
        };
      }
      const parsed = (await response.json()) as Record<string, unknown>;
      return {
        ok: parsed.ok !== false,
        runId,
        stopped: parsed.stopped === true,
        ...(typeof parsed.detail === "string" ? { detail: parsed.detail } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        runId,
        stopped: false,
        detail: error instanceof Error ? error.message : "stop request failed",
      };
    }
  }
}
