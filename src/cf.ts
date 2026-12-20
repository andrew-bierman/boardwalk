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
 * stays unset (the template owns the auth story), `bind` captures the board
 * binding so `discovery()` projects its `sync` entries, and `routes` stays
 * empty.
 *
 * `transport` is the seam the tests inject: a transport backed by the DO core's
 * own handler over the shim store runs the whole proxy in-process.
 */
import {
  type Backend,
  type BoardBinding,
  type Caller,
  type Method,
  type Protocol,
  type ProtocolMethods,
  type SelfCaller,
  HttpError,
} from "@vercel/board";
import {
  METHODS,
  rehydrateOutput,
  serializeCaller,
  serializeInput,
  type BackendAnswer,
  type BackendRequest,
} from "./do/core.ts";
import type { BlobStore } from "./storage/blob.ts";
import { grantViewToStored } from "./routes/grants.ts";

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
  /** Optional shared blob store (e.g. R2BlobStore) for direct streaming downloads. */
  blobs?: BlobStore;
  /** Optional public base URL for resolving relative direct-upload ticket URLs. */
  uploadBaseUrl?: string;
}

/** The DO route each request posts to; the path names the method for the logs. */
const DO_ROUTE = "https://boardwalk-cf.do/";

const isBackendAnswer = (value: unknown): value is BackendAnswer => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record.ok === true) return Object.hasOwn(record, "output");
  if (record.ok !== false) return false;
  return (
    typeof record.status === "number" &&
    Number.isInteger(record.status) &&
    record.status >= 400 &&
    record.status <= 599 &&
    typeof record.code === "string" &&
    typeof record.message === "string" &&
    (record.hint === undefined || typeof record.hint === "string") &&
    (record.retryAfter === undefined ||
      (typeof record.retryAfter === "number" &&
        Number.isFinite(record.retryAfter) &&
        record.retryAfter >= 0))
  );
};

const isAbortError = (error: unknown, signal: AbortSignal): boolean =>
  signal.aborted ||
  (signal.reason !== undefined && error === signal.reason) ||
  (error instanceof Error && error.name === "AbortError");

const transportError = (response: Response, message: string): HttpError => {
  const status =
    response.status >= 400 && response.status <= 599 ? response.status : 502;
  return new HttpError(status, "do_transport_error", message);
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
    let response: Response;
    let text: string;
    try {
      response = await binding.get(id).fetch(DO_ROUTE + method, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal,
      });
      text = await response.text();
    } catch (error) {
      if (isAbortError(error, signal)) throw error;
      throw new HttpError(
        502,
        "do_transport_error",
        "Durable Object transport request failed",
      );
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(text);
    } catch {
      throw transportError(
        response,
        "Durable Object returned a non-JSON response",
      );
    }
    if (!isBackendAnswer(decoded) || (decoded.ok && !response.ok)) {
      throw transportError(
        response,
        "Durable Object returned a malformed response",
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

/** Internal self caller used by `cf().trust.grants()` to read live grants for Board's policy. */
const TRUST_CALLER: SelfCaller = {
  self: null,
  origin: { via: { kind: "client", name: null } },
};

/**
 * The board's backend on Cloudflare: a protocol proxy to the Durable Object
 * named `name`, with live grant trust for Board's authorization layer.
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

  let bound: BoardBinding | null = null;

  const table = Object.fromEntries(
    METHODS.map((method) => [
      method,
      async (
        caller: Caller,
        input: unknown,
        signal: AbortSignal,
      ): Promise<unknown> => {
        const wireInput = serializeInput(method, input, {
          streamDirect: options.blobs !== undefined,
        });
        const rawOutput = reconstitute(
          await transport(method, caller, wireInput, signal),
        );
        const output = await rehydrateOutput(method, rawOutput, options.blobs);
        if (
          method === "uploadStart" &&
          typeof output === "object" &&
          output !== null &&
          !Array.isArray(output)
        ) {
          const ticket = output as Record<string, unknown>;
          if (typeof ticket.url === "string" && ticket.url.startsWith("/")) {
            const base = (options.uploadBaseUrl ?? bound?.url() ?? "").replace(
              /\/+$/,
              "",
            );
            if (base.length > 0) {
              return { ...ticket, url: `${base}${ticket.url}` };
            }
          }
        }
        if (
          method === "discovery" &&
          bound !== null &&
          bound.sync.length > 0 &&
          typeof output === "object" &&
          output !== null &&
          !Array.isArray(output)
        ) {
          return {
            ...output,
            sync: bound.sync.map((entry) => ({ ...entry })),
          };
        }
        return output;
      },
    ]),
  ) as ProtocolMethods;

  return {
    routes: [],
    keeps: true,
    trust: {
      async grants() {
        const output = reconstitute(
          await transport(
            "grants",
            TRUST_CALLER,
            {},
            new AbortController().signal,
          ),
        ) as Protocol["grants"]["output"];
        return output.grants.map(grantViewToStored);
      },
    },
    bind(boardBinding: BoardBinding) {
      bound = boardBinding;
    },
    ...table,
  } satisfies Backend;
}
