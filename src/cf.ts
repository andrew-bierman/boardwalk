/**
 * `cf(binding, { name })`: a Vercel Board Backend whose storage is a SQLite
 * Durable Object, one per board (`idFromName(name)` in the binding's namespace).
 *
 * Every protocol method crosses the Worker→DO boundary as plain JSON —
 * `{ method, caller, input }` in, the output or a flat
 * `{ ok: false, status, code, message, hint?, retryAfter? }` out — and any flat
 * error comes back a real `HttpError`, so Board's exact status codes (the 409
 * race family, the 404s, the 503 backoffs, the declared 501s) survive a
 * transport that would otherwise flatten them into opaque failures. `trust`
 * stays unset (the template owns the auth story), `bind` is a no-op on the
 * proxy, and `routes` stays empty.
 *
 * `transport` is the seam the tests inject: a transport backed by the DO core's
 * own handler over the shim store runs the whole proxy in-process.
 */
import {
  type Backend,
  type BoardBinding,
  type Caller,
  type Method,
  type ProtocolMethods,
  HttpError,
} from "@vercel/board";
import {
  METHODS,
  serializeCaller,
  type BackendAnswer,
  type BackendRequest,
} from "./do/core.ts";

/** The Durable Object stub cf() posts each request to, structurally. */
export interface CfObjectStub {
  fetch(
    url: string,
    init?: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      signal?: AbortSignal;
    },
  ): Promise<Response>;
}

/** The namespace binding cf() resolves the board's identity through, structurally. */
export interface CfBinding {
  idFromName(name: string): unknown;
  get(id: unknown): CfObjectStub;
}

/**
 * The seam a request crosses by: one protocol call in, the DO's answer out.
 * The default posts JSON to the DO stub; the tests inject one backed by the
 * core handler, so the same code runs without a DO runtime.
 */
export type CfTransport = (
  method: Method,
  caller: Caller,
  input: unknown,
  signal: AbortSignal,
) => Promise<BackendAnswer>;

export interface CfOptions {
  /**
   * The board's name, and the DO's identity: `idFromName(name)` in the binding's
   * namespace. Required — two Workers sharing namespace and name share one board
   * on purpose; distinct namespaces isolate.
   */
  name: string;
  /** The transport to cross by; omitted posts JSON to the DO stub. */
  transport?: CfTransport;
}

/** The DO route each request posts to; the path names the method for the logs. */
const DO_ROUTE = "https://board-cloudflare.do/";

const isBackendAnswer = (value: unknown): value is BackendAnswer => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.ok === true) return true;
  if (record.ok !== false) return false;
  return (
    typeof record.status === "number" &&
    typeof record.code === "string" &&
    typeof record.message === "string" &&
    (record.hint === undefined || typeof record.hint === "string") &&
    (record.retryAfter === undefined || typeof record.retryAfter === "number")
  );
};

const transportError = (response: Response, detail: string): HttpError => {
  const status = response.status >= 400 ? response.status : 502;
  return new HttpError(
    status,
    "do_transport_error",
    `Durable Object returned an unexpected response (HTTP ${response.status}): ${detail}`,
  );
};

/** The default transport: POST `{ method, caller, input }` JSON to the DO stub. */
const fetchTransport =
  (binding: CfBinding, id: unknown): CfTransport =>
  async (method, caller, input, signal) => {
    const body = JSON.stringify({
      method,
      caller: serializeCaller(caller),
      input,
    } satisfies BackendRequest);
    const response = await binding.get(id).fetch(DO_ROUTE + method, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal,
    });
    const text = await response.text();
    let decoded: unknown;
    try {
      decoded = JSON.parse(text);
    } catch {
      const snippet = text.replace(/\s+/g, " ").trim().slice(0, 200);
      throw transportError(
        response,
        snippet.length > 0 ? snippet : "empty non-JSON body",
      );
    }
    if (!isBackendAnswer(decoded)) {
      throw transportError(
        response,
        "response JSON is missing a valid backend answer envelope",
      );
    }
    return decoded;
  };

/** The answer back into protocol terms: the output, or a real HttpError. */
const reconstitute = (answer: BackendAnswer): unknown => {
  if (answer.ok) return answer.output;
  const options: { hint?: string; retryAfter?: number } = {};
  if (answer.hint !== undefined) options.hint = answer.hint;
  if (answer.retryAfter !== undefined) options.retryAfter = answer.retryAfter;
  throw new HttpError(
    answer.status,
    answer.code,
    answer.message,
    Object.keys(options).length > 0 ? options : undefined,
  );
};

/**
 * The board's backend on Cloudflare: a 65-method proxy to the Durable Object
 * named `name`. The identity resolves once, at construction — a missing name
 * throws here, never on the first request.
 */
export function cf(binding: CfBinding, options: CfOptions): Backend {
  const { name } = options;
  if (typeof name !== "string" || name.length === 0) {
    throw new Error(
      "cf() needs a board name: cf(binding, { name }) resolves the Durable Object identity the board lives in",
    );
  }
  const id = binding.idFromName(name);
  const transport = options.transport ?? fetchTransport(binding, id);

  const table = Object.fromEntries(
    METHODS.map((method) => [
      method,
      async (
        caller: Caller,
        input: unknown,
        signal: AbortSignal,
      ): Promise<unknown> =>
        reconstitute(await transport(method, caller, input, signal)),
    ]),
  ) as ProtocolMethods;

  return {
    routes: [],
    keeps: true,
    bind(_boardBinding: BoardBinding) {
      // cf() proxies every protocol method to the Durable Object; the DO owns
      // its own backend instance, so the Worker proxy keeps no local binding.
    },
    ...table,
  } satisfies Backend;
}
