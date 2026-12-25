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

/** Seconds a caller should wait before retrying a transient transport failure. */
const TRANSPORT_RETRY_AFTER_SECONDS = 1;

/**
 * A transient transport failure: the Durable Object was unreachable or answered
 * outside the envelope (a reset during a deploy, an overloaded object). It is
 * never retried here, because a write without a client id may already have landed.
 */
const transportUnavailable = (message: string): HttpError =>
  new HttpError(503, "do_transport_error", message, {
    retryAfter: TRANSPORT_RETRY_AFTER_SECONDS,
  });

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
    } catch {
      // The caller's own abort reason goes back unchanged so the protocol layer
      // recognizes the disconnect; anything else is a transport failure.
      if (signal.aborted) throw signal.reason;
      throw transportUnavailable("Durable Object transport request failed");
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(text);
    } catch {
      throw transportUnavailable("Durable Object returned a non-JSON response");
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

/**
 * The longest one Durable Object request holds a long poll (seconds). A
 * client's disconnect reaches the object only best-effort, so a longer wait
 * is cut into legs this side of the boundary: a leg nobody is waiting on
 * ends on its own soon after.
 */
export const DO_HOLD_SECONDS = 25;

interface HeldMethod {
  /** True when the leg's answer is the final one: it carries something. */
  settled(
    output: Record<string, unknown>,
    input: Record<string, unknown>,
  ): boolean;
  /** The next leg's input, read on from where this leg's answer stopped. */
  carry(
    input: Record<string, unknown>,
    output: Record<string, unknown>,
  ): Record<string, unknown>;
  /**
   * True when the legs so far carry a position the caller was never given.
   * A transport failure on a later leg then answers the last page in hand, so
   * the caller reads on from it instead of starting over and missing a gap.
   */
  keeps?(
    input: Record<string, unknown>,
    legInput: Record<string, unknown>,
  ): boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmptyList = (value: unknown): boolean =>
  Array.isArray(value) && value.length > 0;

/**
 * A feed. A page with events is final, and so is an empty page whose cursor
 * moved: the caller gets its progress at once instead of losing it to a later
 * leg's failure. An empty page at the same cursor reads on from there. A read
 * "from now" learns its cursor on the first leg, which the caller has not seen.
 */
const FEED: HeldMethod = {
  settled: (output, input) =>
    nonEmptyList(output.events) ||
    (input.after !== undefined && output.cursor !== input.after),
  carry: (input, output) =>
    typeof output.cursor === "string"
      ? { ...input, after: output.cursor }
      : input,
  keeps: (input, legInput) =>
    input.after === undefined && typeof legInput.after === "string",
};

/** The long polls a leg cap applies to, and how each continues. */
const HELD_METHODS: Readonly<Record<string, HeldMethod>> = {
  events: FEED,
  inboxEvents: FEED,
  matches: {
    settled: (output) => nonEmptyList(output.matches),
    carry: (input) => input,
  },
  claimReadyTask: {
    settled: (output) => output.task !== null && output.task !== undefined,
    carry: (input) => input,
  },
  listTyping: {
    settled: (output, input) => output.cursor !== input.after,
    carry: (input) => input,
  },
};

/** The longest wait the protocol's long polls honor (seconds). */
const WAIT_MAX_SECONDS = 300;

/**
 * One protocol call, with a long poll's wait cut into legs of at most
 * `DO_HOLD_SECONDS`. Every other call, and a wait within the cap, crosses once.
 */
async function callHeld(
  transport: CfTransport,
  method: Parameters<CfTransport>[0],
  caller: Caller,
  input: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  const held = Object.hasOwn(HELD_METHODS, method)
    ? HELD_METHODS[method]
    : undefined;
  if (
    held === undefined ||
    !isRecord(input) ||
    typeof input.wait !== "number" ||
    !Number.isFinite(input.wait) ||
    !(input.wait > DO_HOLD_SECONDS)
  ) {
    return reconstitute(await transport(method, caller, input, signal));
  }
  const deadline = Date.now() + Math.min(input.wait, WAIT_MAX_SECONDS) * 1000;
  let legInput: Record<string, unknown> = input;
  let inHand: Record<string, unknown> | null = null;
  for (;;) {
    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    let answer: BackendAnswer;
    try {
      answer = await transport(
        method,
        caller,
        { ...legInput, wait: Math.min(remaining, DO_HOLD_SECONDS) },
        signal,
      );
    } catch (error) {
      // The object went away mid-hold (an eviction, a deploy). A refusal the
      // object answered is not caught here, and neither is the caller's abort.
      if (inHand !== null && !signal.aborted) return inHand;
      throw error;
    }
    const output = reconstitute(answer);
    if (
      !isRecord(output) ||
      held.settled(output, legInput) ||
      signal.aborted ||
      Date.now() >= deadline
    ) {
      return output;
    }
    legInput = held.carry(legInput, output);
    inHand = held.keeps?.(input, legInput) === true ? output : null;
  }
}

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
        const rawOutput = await callHeld(
          transport,
          method,
          caller,
          wireInput,
          signal,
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
