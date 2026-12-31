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
  type Attachment,
  type Backend,
  type Caller,
  type Method,
  HttpError,
} from "@vercel/board";
import {
  compileAccess,
  InvalidCan,
  parseCan,
  type Access,
} from "@vercel/board/access";
import {
  attachmentMetaFor,
  createBackend,
  type BoardBackend,
} from "../backend.ts";
import type { ManagedCatalog } from "../routes/managed-sync.ts";
import { ATTACHMENT_BYTES_MAX } from "../routes/attachments.ts";
import {
  BlobSizeError,
  dataKey,
  readAllBytes,
  type BlobStore,
} from "../storage/blob.ts";
import {
  assertSynchronous,
  createSqlCursor,
  type AlarmScheduler,
  type SqlRow,
  type SqlValue,
  type Storage,
} from "../storage/interface.ts";
import { AttachmentsStore } from "../store/attachments-store.ts";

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
  "updateSchedule",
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

/** Wire encoding for binary payloads crossing the Worker→DO JSON boundary. */
export interface EncodedBytes {
  readonly __bytes_b64: string;
}

/** Encodes a Uint8Array to base64 safely in chunks (avoids call-stack overflow on multi-MB payloads). */
export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    let chunk = "";
    for (let i = 0; i < slice.byteLength; i++) {
      chunk += String.fromCharCode(slice[i]!);
    }
    parts.push(chunk);
  }
  return btoa(parts.join(""));
}

/** Decodes a base64 string into a Uint8Array. */
export function base64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function isEncodedBytes(value: unknown): value is EncodedBytes {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).__bytes_b64 === "string"
  );
}

/** Prepares method input for JSON transport across the Worker→DO boundary. */
export function serializeInput(
  method: Method,
  input: unknown,
  options: { streamDirect?: boolean } = {},
): unknown {
  if (method === "upload" && isPlainRecord(input)) {
    if (input.data instanceof Uint8Array) {
      return {
        ...input,
        data: { __bytes_b64: bytesToBase64(input.data) } satisfies EncodedBytes,
      };
    }
  }
  if (method === "attachment" && isPlainRecord(input) && options.streamDirect) {
    return { ...input, __stream_direct: true };
  }
  return input;
}

/** Maximum base64 wire string length accepted for a single 4 MB inline upload. */
const MAX_WIRE_BASE64_LEN = Math.ceil(ATTACHMENT_BYTES_MAX / 3) * 4 + 4;

/** Restores binary fields in method input received across the Worker→DO JSON boundary. */
export function rehydrateInput(
  method: Method,
  input: unknown,
): { input: unknown; streamDirect: boolean } {
  if (method === "upload" && isPlainRecord(input)) {
    if (isEncodedBytes(input.data)) {
      if (input.data.__bytes_b64.length > MAX_WIRE_BASE64_LEN) {
        throw new HttpError(
          413,
          "too_large",
          `attachments are at most ${ATTACHMENT_BYTES_MAX / 1024 / 1024} MB`,
        );
      }
      return {
        input: { ...input, data: base64ToBytes(input.data.__bytes_b64) },
        streamDirect: false,
      };
    }
  }
  if (method === "attachment" && isPlainRecord(input)) {
    const streamDirect = input.__stream_direct === true;
    if (Object.hasOwn(input, "__stream_direct")) {
      const { __stream_direct: _ignored, ...clean } = input;
      return { input: clean, streamDirect };
    }
    return { input, streamDirect: false };
  }
  return { input, streamDirect: false };
}

/** Prepares method output for JSON transport across the DO→Worker boundary. */
export async function serializeOutput(
  method: Method,
  output: unknown,
  streamDirect = false,
): Promise<unknown> {
  if (method === "attachment" && isPlainRecord(output)) {
    const attachment = output.attachment as Attachment | undefined;
    const data = output.data as
      Uint8Array | ReadableStream<Uint8Array> | undefined;
    if (attachment !== undefined && data !== undefined) {
      if (streamDirect) {
        if (!(data instanceof Uint8Array)) {
          await data.cancel().catch(() => {});
        }
        return {
          attachment,
          __blob_key: dataKey(attachment.id),
        };
      }
      if (attachment.size > ATTACHMENT_BYTES_MAX) {
        if (!(data instanceof Uint8Array)) {
          await data.cancel().catch(() => {});
        }
        throw new HttpError(
          501,
          "no_direct_downloads",
          `attachments larger than ${ATTACHMENT_BYTES_MAX / 1024 / 1024} MB require a BOARD_BLOBS binding on the Worker for direct streaming`,
        );
      }
      let bytes: Uint8Array;
      try {
        bytes = await readAllBytes(data, ATTACHMENT_BYTES_MAX);
      } catch (error) {
        if (error instanceof BlobSizeError) {
          throw new HttpError(
            501,
            "no_direct_downloads",
            `attachments larger than ${ATTACHMENT_BYTES_MAX / 1024 / 1024} MB require a BOARD_BLOBS binding on the Worker for direct streaming`,
          );
        }
        throw error;
      }
      return {
        attachment,
        data: { __bytes_b64: bytesToBase64(bytes) } satisfies EncodedBytes,
      };
    }
  }
  return output;
}

/** Restores binary fields in method output received across the DO→Worker boundary. */
export async function rehydrateOutput(
  method: Method,
  output: unknown,
  blobs?: BlobStore,
): Promise<unknown> {
  if (method === "attachment" && isPlainRecord(output)) {
    if (typeof output.__blob_key === "string" && blobs !== undefined) {
      const found = await blobs.get(output.__blob_key);
      if (found === null) {
        const id = isPlainRecord(output.attachment)
          ? String(output.attachment.id ?? "")
          : "";
        throw new HttpError(
          404,
          "attachment_not_found",
          `no attachment: ${id}`,
        );
      }
      return {
        attachment: output.attachment,
        data: found.data,
      };
    }
    if (isEncodedBytes(output.data)) {
      return {
        ...output,
        data: base64ToBytes(output.data.__bytes_b64),
      };
    }
  }
  return output;
}

/** Answer from the DO's internal direct-upload ticket verification route. */
export type UploadTicketAnswer =
  | {
      ok: true;
      id: string;
      name: string;
      type: string;
      size: number;
      sha256: string | null;
      expiresAt: string;
    }
  | ErrorAnswer;

/** Verifies `{ id, token }` against the DO's `upload_tickets` table. */
export function handleUploadTicketRequest(
  storage: Storage,
  body: unknown,
  nowMs?: number,
): UploadTicketAnswer {
  if (
    !isPlainRecord(body) ||
    typeof body.id !== "string" ||
    typeof body.token !== "string"
  ) {
    return {
      ok: false,
      status: 400,
      code: "invalid_request",
      message: "upload ticket verification requires { id, token }",
    };
  }
  const store = new AttachmentsStore(storage);
  const verified = store.verifyTicket(body.id, body.token, nowMs);
  if (!verified.ok) {
    if (verified.code === "already_uploaded") {
      return {
        ok: false,
        status: 409,
        code: "already_uploaded",
        message: `upload already finished: ${body.id}`,
      };
    }
    if (verified.code === "upload_not_found") {
      return {
        ok: false,
        status: 404,
        code: "upload_not_found",
        message: `no upload: ${body.id}`,
      };
    }
    if (verified.code === "expired") {
      return {
        ok: false,
        status: 410,
        code: "upload_expired",
        message: `upload ticket expired: ${body.id}`,
      };
    }
    return {
      ok: false,
      status: 401,
      code: "unauthorized",
      message: "invalid upload token",
    };
  }
  return {
    ok: true,
    id: verified.ticket.id,
    name: verified.ticket.name,
    type: verified.ticket.type,
    size: verified.ticket.size,
    sha256: verified.ticket.sha256,
    expiresAt: verified.ticket.expiresAt,
  };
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
  // A self caller's `can` is parsed by whichever route serves it. One that
  // does not parse is the caller's mistake, so it is refused here, the same
  // way for every method, instead of surfacing as a route's internal error.
  if (!("identity" in caller) && caller.can !== undefined) {
    try {
      parseCan(caller.can);
    } catch (error) {
      return {
        ok: false,
        status: 400,
        code: "invalid_scope",
        message:
          error instanceof InvalidCan ? error.message : "invalid caller scope",
      };
    }
  }
  let hydrated: { input: unknown; streamDirect: boolean };
  try {
    hydrated = rehydrateInput(request.method, request.input);
  } catch (error) {
    if (error instanceof HttpError) {
      return {
        ok: false,
        status: error.status,
        code: error.code,
        message: error.message,
      };
    }
    return {
      ok: false,
      status: 400,
      code: "invalid_request",
      message: "invalid binary payload encoding",
    };
  }
  try {
    if (
      request.method === "attachment" &&
      hydrated.streamDirect &&
      isPlainRecord(hydrated.input) &&
      typeof hydrated.input.id === "string"
    ) {
      const checkMeta = attachmentMetaFor(backend);
      if (checkMeta !== undefined) {
        const { attachment } = await checkMeta(caller, {
          id: hydrated.input.id,
        });
        return {
          ok: true,
          output: {
            attachment,
            __blob_key: dataKey(attachment.id),
          },
        };
      }
    }
    const rawOutput = await handler(caller, hydrated.input, signal);
    const output = await serializeOutput(
      request.method,
      rawOutput,
      hydrated.streamDirect,
    );
    return {
      ok: true,
      output,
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
    if (isStorageFull(error)) {
      return {
        ok: false,
        status: 507,
        code: "storage_full",
        message: "the board's database is at its storage ceiling",
        hint: "reads and deletes still work: export the board, then delete or garbage-collect to free space",
      };
    }
    // The client gets a fixed message; the detail stays in the Worker's logs.
    console.error(
      "[boardwalk-cf] backend method failed",
      request.method,
      error,
    );
    return {
      ok: false,
      status: 500,
      code: "internal",
      message: "internal backend error",
    };
  }
}

/** How far down an error's `cause` chain the storage-ceiling check looks. */
const CAUSE_DEPTH = 5;

/**
 * True when a write failed because the SQLite database is at its size ceiling.
 * The engine reports it by code or by message depending on the runtime, and
 * query layers wrap it, so the `cause` chain is walked too.
 */
export function isStorageFull(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < CAUSE_DEPTH; depth++) {
    if (typeof current !== "object" || current === null) return false;
    const record = current as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (record.code === "SQLITE_FULL") return true;
    if (
      typeof record.message === "string" &&
      /SQLITE_FULL|database or disk is full/i.test(record.message)
    ) {
      return true;
    }
    current = record.cause;
  }
  return false;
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
      readonly databaseSize?: number | (() => number);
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
      ...(typeof sql.databaseSize === "function"
        ? {
            databaseSize: () => {
              const fn = sql.databaseSize as () => number;
              const size = fn.call(sql);
              return typeof size === "number" &&
                Number.isFinite(size) &&
                size >= 0
                ? size
                : 0;
            },
          }
        : typeof sql.databaseSize === "number"
          ? {
              databaseSize: () => {
                const size = sql.databaseSize;
                return typeof size === "number" &&
                  Number.isFinite(size) &&
                  size >= 0
                  ? size
                  : 0;
              },
            }
          : {}),
    },
    transactionSync: <T>(callback: () => T): T =>
      context.storage.transactionSync(() => assertSynchronous(callback())),
  };
}

export interface CreateDoBackendOptions {
  /** Blob store for attachments; `null` disables files (`501 no_files`), `undefined` uses in-memory. */
  blobs?: BlobStore | null;
  uploadBaseUrl?: string;
  /** Connectors and Slack apps this Durable Object can deliver. */
  managed?: ManagedCatalog;
}

/** The real backend, assembled over the Durable Object's own storage. */
export function createDoBackend(
  context: DoStorageContext,
  options: CreateDoBackendOptions = {},
): BoardBackend {
  return createBackend({
    storage: storageFromContext(context),
    ...(options.blobs !== undefined ? { blobs: options.blobs } : {}),
    ...(options.uploadBaseUrl !== undefined
      ? { uploadBaseUrl: options.uploadBaseUrl }
      : {}),
    ...(options.managed !== undefined ? { managed: options.managed } : {}),
  });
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
