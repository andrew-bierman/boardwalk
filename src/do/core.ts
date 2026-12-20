/**
 * The Durable Object's importable core: the JSON protocol that crosses the
 * Worker→DO boundary, and the assembly of the real backend over the runtime's
 * `ctx.storage`.
 *
 * Everything here runs anywhere — under Bun (the tests inject a transport backed
 * by `handleBackendRequest` over the shim store) and inside workerd (the DO class
 * in board-do.ts is a thin wrapper around it). Only board-do.ts names
 * `cloudflare:workers`, which exists solely inside workerd.
 */
import {
  type Backend,
  type Caller,
  type Method,
  HttpError,
} from "@vercel/board";
import { compileAccess, type Access } from "@vercel/board/access";
import { createBackend, type BoardBackend } from "../backend.ts";
import {
  createSqlCursor,
  type AlarmScheduler,
  type SqlRow,
  type SqlValue,
  type Storage,
} from "../storage/interface.ts";

/** Every protocol method, by name, as Board's own routing lists them. */
export const METHODS: readonly Method[] = [
  "discovery",
  "me",
  "inboxItems",
  "inboxEvents",
  "addInboxItem",
  "removeInboxItem",
  "markInboxItem",
  "snoozeInboxItem",
  "follow",
  "unfollow",
  "follows",
  "channels",
  "createChannel",
  "renameChannel",
  "actors",
  "channelMessages",
  "threads",
  "message",
  "post",
  "posted",
  "edit",
  "delete",
  "react",
  "label",
  "schedule",
  "schedules",
  "cancelSchedule",
  "createSync",
  "syncs",
  "removeSync",
  "tasks",
  "createTask",
  "createTasks",
  "createdTasks",
  "claimReadyTask",
  "claimTask",
  "renewTask",
  "releaseTask",
  "completeTask",
  "failTask",
  "blockTask",
  "unblockTask",
  "reopenTask",
  "assignTask",
  "setTaskNeeds",
  "cancelTask",
  "grants",
  "createGrant",
  "createGrants",
  "updateGrant",
  "explain",
  "revokeGrant",
  "schemas",
  "schema",
  "createSchema",
  "upload",
  "attachment",
  "uploadStart",
  "uploadFinish",
  "watchers",
  "register",
  "matches",
  "ack",
  "events",
  "typing",
  "listTyping",
  "readSource",
  "joinSource",
  "synced",
  "linked",
  "syncImport",
  "syncReceipt",
  "syncThread",
  "syncFind",
  "syncCopies",
  "inboxPush",
  "inboxNext",
  "inboxAck",
  "inbox",
];

const METHOD_NAMES: ReadonlySet<string> = new Set<string>(METHODS);

/** One request crossing the Worker→DO boundary, as the wire carries it. */
export interface BackendRequest {
  method: Method;
  caller: Caller;
  input: unknown;
}

type AccessSummary = ReturnType<Access["summary"]>;

/** Prepares a Caller for JSON transport across the Worker→DO boundary. */
export function serializeCaller(caller: Caller): Caller {
  if (!("identity" in caller)) return caller;
  const { principal } = caller.identity;
  const accessSummary =
    typeof principal.access?.summary === "function"
      ? principal.access.summary()
      : principal.access;
  return {
    ...caller,
    identity: {
      ...caller.identity,
      principal: {
        ...principal,
        access: accessSummary as unknown as Access,
      },
    },
  };
}

/** Restores non-JSON fields on a VerifiedCaller (Access methods and Date expiresAt). */
export function rehydrateCaller(caller: Caller): Caller {
  if (!("identity" in caller)) return caller;
  const { principal } = caller.identity;
  const access =
    typeof principal.access?.can === "function"
      ? principal.access
      : compileAccess((principal.access ?? {}) as unknown as AccessSummary);
  const expiresAt =
    typeof principal.expiresAt === "string"
      ? new Date(principal.expiresAt)
      : principal.expiresAt;
  return {
    ...caller,
    identity: {
      ...caller.identity,
      principal: {
        ...principal,
        access,
        expiresAt,
      },
    },
  };
}

/** A backend method's failure, serialized: HttpError's exact semantics, flat. */
export interface ErrorAnswer {
  ok: false;
  status: number;
  code: string;
  message: string;
  hint?: string;
  retryAfter?: number;
}

/** What the DO answers for one request: the method's output, or the error flat. */
export type BackendAnswer = { ok: true; output: unknown } | ErrorAnswer;

const isMethod = (value: unknown): value is Method =>
  typeof value === "string" && METHOD_NAMES.has(value);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isAccessPayload = (value: unknown): boolean => {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    if (typeof (value as { can?: unknown }).can === "function") return true;
    for (const entry of Object.values(value)) {
      if (
        !Array.isArray(entry) ||
        !entry.every((item) => typeof item === "string")
      ) {
        return false;
      }
    }
    return true;
  }
  return false;
};

const isExpiresAt = (value: unknown): boolean =>
  value === null ||
  (value instanceof Date && Number.isFinite(value.getTime())) ||
  (typeof value === "string" && Number.isFinite(Date.parse(value)));

const isValidCaller = (value: unknown): value is Caller => {
  if (!isPlainRecord(value)) return false;
  if (!isPlainRecord(value.origin)) return false;
  if (Object.hasOwn(value, "identity")) {
    const identity = value.identity;
    if (!isPlainRecord(identity)) return false;
    const { principal, actor, author } = identity;
    if (
      !isPlainRecord(principal) ||
      !isPlainRecord(actor) ||
      !isPlainRecord(author)
    ) {
      return false;
    }
    if (
      typeof principal.id !== "string" ||
      typeof principal.handle !== "string"
    ) {
      return false;
    }
    if (!isExpiresAt(principal.expiresAt)) return false;
    if (!isAccessPayload(principal.access)) return false;
    return true;
  }
  if (!Object.hasOwn(value, "self")) return false;
  if (value.self !== null && typeof value.self !== "string") return false;
  if (value.can !== undefined && typeof value.can !== "string") return false;
  return true;
};

/**
 * Whether an unknown decoded JSON value has the wire shape of a boundary
 * request: a plain object with a string `method` and a structurally valid
 * `caller`. Unknown `method` names still pass so the handler answers 501
 * `not_supported`.
 */
export function isBackendRequest(value: unknown): value is BackendRequest {
  if (!isPlainRecord(value)) return false;
  if (typeof value.method !== "string") return false;
  if (!isValidCaller(value.caller)) return false;
  return true;
}

/**
 * Answers one boundary request against a backend: invokes the named method with
 * the reconstructed caller and a signal, and returns the output as-is, or the
 * thrown HttpError flattened to
 * `{ ok: false, status, code, message, hint?, retryAfter? }`.
 * Any other thrown value is a backend bug and flattens to 500 `internal` here
 * rather than escaping the protocol as a foreign object.
 */
export async function handleBackendRequest(
  backend: Backend,
  request: BackendRequest,
  signal: AbortSignal = new AbortController().signal,
): Promise<BackendAnswer> {
  if (!isBackendRequest(request)) {
    return {
      ok: false,
      status: 400,
      code: "invalid_request",
      message:
        "the board's Durable Object answers { method, caller, input } JSON",
    };
  }
  const handler = isMethod(request.method)
    ? (backend[request.method] as
        | ((
            caller: Caller,
            input: unknown,
            signal: AbortSignal,
          ) => Promise<unknown>)
        | undefined)
    : undefined;
  if (typeof handler !== "function") {
    return {
      ok: false,
      status: 501,
      code: "not_supported",
      message: `this backend keeps nothing here, so ${String(request.method)} is refused`,
    };
  }
  let caller: Caller;
  try {
    caller = rehydrateCaller(request.caller);
  } catch {
    return {
      ok: false,
      status: 400,
      code: "invalid_request",
      message: "invalid caller access",
    };
  }
  try {
    return {
      ok: true,
      output: await handler(caller, request.input, signal),
    };
  } catch (error) {
    if (error instanceof HttpError) {
      const answer: ErrorAnswer = {
        ok: false,
        status: error.status,
        code: error.code,
        message: error.message,
      };
      if (error.hint !== undefined) answer.hint = error.hint;
      if (error.retryAfter !== undefined) answer.retryAfter = error.retryAfter;
      return answer;
    }
    return {
      ok: false,
      status: 500,
      code: "internal",
      message: "internal backend error",
    };
  }
}

/**
 * The slice of the Durable Object runtime the core reads: the SQLite storage
 * `ctx.storage` presents. Structural, so the DO class passes its `ctx` as-is
 * and no test needs the workerd types to assemble the same shape.
 */
export interface DoSqlCursorLike {
  toArray(): unknown[];
  raw?: () => Iterable<unknown[]> & { toArray?: () => unknown[][] };
  next?: () => { done?: boolean; value?: unknown };
  [Symbol.iterator]?: () => IterableIterator<unknown>;
}

export interface DoStorageContext {
  storage: {
    sql: {
      exec(query: string, ...bindings: unknown[]): DoSqlCursorLike;
    };
    transactionSync<T>(callback: () => T): T;
    setAlarm?(scheduledTime: number | Date): Promise<void> | void;
    deleteAlarm?(): Promise<void> | void;
  };
}

/** The DO's `ctx.storage` as this package's Storage seam, mapped one-to-one. */
export function storageFromContext(context: DoStorageContext): Storage {
  const sql = context.storage.sql;
  const setAlarm = context.storage.setAlarm;
  const deleteAlarm = context.storage.deleteAlarm;
  const alarm: AlarmScheduler | undefined =
    typeof setAlarm === "function" && typeof deleteAlarm === "function"
      ? {
          setAlarm: (atMs) => setAlarm.call(context.storage, atMs),
          deleteAlarm: () => deleteAlarm.call(context.storage),
        }
      : undefined;
  return {
    ...(alarm !== undefined ? { alarm } : {}),
    sql: {
      exec: (query, ...bindings) => {
        const cursor = sql.exec(query, ...bindings);
        if (typeof cursor.raw === "function") {
          let fallback: ReturnType<typeof createSqlCursor> | null = null;
          const getFallback = (): ReturnType<typeof createSqlCursor> => {
            if (fallback === null) {
              fallback = createSqlCursor(cursor.toArray() as SqlRow[]);
            }
            return fallback;
          };
          return {
            toArray: () => cursor.toArray() as SqlRow[],
            raw: () => {
              const rawIter = cursor.raw!();
              const rows = (
                typeof rawIter.toArray === "function"
                  ? rawIter.toArray()
                  : Array.from(rawIter)
              ) as SqlValue[][];
              return {
                toArray: () => rows,
                [Symbol.iterator]: () => rows[Symbol.iterator](),
              };
            },
            next: (): IteratorResult<SqlRow> => {
              if (typeof cursor.next === "function") {
                const step = cursor.next();
                return step.done
                  ? { value: undefined, done: true }
                  : { value: step.value as SqlRow, done: false };
              }
              return getFallback().next();
            },
            [Symbol.iterator]: () =>
              typeof cursor[Symbol.iterator] === "function"
                ? (cursor[Symbol.iterator]!() as IterableIterator<SqlRow>)
                : getFallback()[Symbol.iterator](),
          };
        }
        return createSqlCursor(cursor.toArray() as SqlRow[]);
      },
    },
    transactionSync: <T>(callback: () => T): T =>
      context.storage.transactionSync(callback),
  };
}

/** The real backend, assembled over the Durable Object's own storage. */
export function createDoBackend(context: DoStorageContext): BoardBackend {
  return createBackend({ storage: storageFromContext(context) });
}

/**
 * Executes due schedules when the Durable Object's `alarm()` fires, then re-arms
 * the next pending alarm if any schedules remain.
 */
export async function handleAlarm(
  backend: Backend & { fireDueSchedules?: (nowMs?: number) => Promise<number> },
  nowMs?: number,
): Promise<number> {
  if (typeof backend.fireDueSchedules !== "function") return 0;
  return backend.fireDueSchedules(nowMs);
}
