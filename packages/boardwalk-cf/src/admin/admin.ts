import { HttpError } from "@vercel/board";
import {
  compileAccess,
  PERMISSIONS,
  type Can,
  type Permission,
} from "@vercel/board/access";
import { parseMessageRef } from "../model/messages.ts";
import { dataKey, type BlobStore } from "../storage/blob.ts";
import type { SqlRow, SqlValue, Storage } from "../storage/interface.ts";
import { initSchema, SCHEMA_VERSION } from "../store/schema.ts";
import { isBuiltInSchemaName } from "../store/schemas-store.ts";
import { BoardStore } from "../store/store.ts";

/** Per-Durable-Object SQLite storage limit on paid plans (10 GiB). */
export const DO_STORAGE_LIMIT_BYTES = 10_737_418_240;

/** Maximum NDJSON import body size accepted by `POST /admin/import` (8 MB). */
export const ADMIN_IMPORT_BYTES_MAX = 8 * 1024 * 1024;

/** Maximum JSON body size for small admin control payloads (256 KB). */
export const ADMIN_CONTROL_BYTES_MAX = 256 * 1024;

/** Upper bound for retention GC windows (100 years) to prevent invalid Date cutoffs. */
export const MAX_RETENTION_MS = 100 * 365 * 24 * 60 * 60 * 1000;

const DEFAULT_INBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_WATCHER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_DEAD_LETTER_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Bounded keyset page size per streaming NDJSON export chunk. */
const EXPORT_PAGE_SIZE = 500;

const PROTO_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const VALID_PERMISSIONS: ReadonlySet<string> = new Set<string>(PERMISSIONS);

const DEAD_LETTER_DDL = [
  `CREATE TABLE IF NOT EXISTS dead_letters (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    target TEXT NOT NULL,
    payload TEXT NOT NULL,
    error TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'pending',
    last_attempt_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS dead_letters_status_created ON dead_letters (status, created_at)`,
] as const;

const ADMIN_AUDIT_DDL = [
  `CREATE TABLE IF NOT EXISTS admin_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    actor TEXT,
    target TEXT NOT NULL,
    detail TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS admin_audit_created ON admin_audit (created_at)`,
] as const;

const SCHEMAS_DDL = `CREATE TABLE IF NOT EXISTS schemas (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version INTEGER NOT NULL,
  description TEXT,
  schema TEXT NOT NULL,
  by TEXT NOT NULL,
  created_at TEXT NOT NULL
)`;

const GRANTS_DDL = [
  `CREATE TABLE IF NOT EXISTS grants (
    id INTEGER PRIMARY KEY,
    principals TEXT NOT NULL,
    can TEXT NOT NULL,
    by TEXT,
    at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS grants_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
] as const;

const ATTACHMENTS_DDL = `CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT,
  uploaded_by TEXT,
  created_at TEXT NOT NULL
)`;

const SEEDED_GRANT_SIGNATURES: ReadonlyMap<
  number,
  { principals: string; can: string }
> = new Map([
  [
    1,
    {
      principals: JSON.stringify([{ kind: "all-users" }]),
      can: JSON.stringify({ "*": "all" }),
    },
  ],
  [
    2,
    {
      principals: JSON.stringify([
        {
          kind: "all-projects",
          environments: ["production", "preview", "development"],
        },
      ]),
      can: JSON.stringify({ "*": ["read", "post", "react", "label", "sync"] }),
    },
  ],
  [
    3,
    {
      principals: JSON.stringify([{ kind: "all-apps" }]),
      can: JSON.stringify({ "*": ["read", "post", "react", "label"] }),
    },
  ],
]);

const ADMIN_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

const DEAD_LETTER_RETRY_ROUTE = /^\/dead-letters\/([^/]+)\/retry$/;
const MESSAGE_REDACT_ROUTE = /^\/messages\/([^/]+)\/redact$/;

const SENSITIVE_TASK_DATA_KEYS = [
  "result",
  "reason",
  "error",
  "text",
  "labels",
  "origin",
  "attachments",
  "links",
] as const;

export type DeadLetterStatus = "pending" | "retried" | "resolved";

export interface DeadLetterInput {
  id?: string;
  source: string;
  target: string;
  payload: unknown;
  error: string;
  attempts?: number;
  status?: DeadLetterStatus;
}

export interface DeadLetterRecord {
  id: string;
  source: string;
  target: string;
  payload: string;
  error: string;
  attempts: number;
  status: string;
  lastAttemptAt: string;
  createdAt: string;
}

export interface AdminAuditEntry {
  id: number;
  action: string;
  actor: string | null;
  target: string;
  detail: string;
  createdAt: string;
}

export interface RetentionGcOptions {
  nowMs?: number;
  inboxRetentionMs?: number;
  watcherRetentionMs?: number;
  deadLetterRetentionMs?: number;
  /** Optional blob store for best-effort cleanup of expired unfinalized upload blobs. */
  blobs?: BlobStore | null;
}

export interface RetentionGcResult {
  ok: true;
  pruned: {
    uploadTickets: number;
    inboxEvents: number;
    watcherMatches: number;
    deadLetters: number;
  };
}

export interface AdminHealthResponse {
  ok: true;
  board: string;
  schemaVersion: number;
  storage: {
    databaseSizeBytes: number;
    limitBytes: number;
    usageRatio: number;
  };
  counts: {
    channels: number;
    messages: number;
    activeMessages: number;
    tasks: number;
    watchers: number;
    schedules: number;
    grants: number;
    schemas: number;
    attachments: number;
    deadLettersPending: number;
    journalHead: number;
  };
  bindings: {
    d1: boolean;
    r2: boolean;
    assets: boolean;
  };
}

export interface AdminImportResult {
  ok: true;
  imported: {
    channels: number;
    messages: number;
    tasks: number;
    schemas: number;
    grants: number;
    attachments: number;
  };
  skipped: number;
}

export interface AdminHandlerOptions {
  /** Logical board name/slug reported by `/admin/health`. */
  board?: string;
  /** Authenticated admin actor recorded in `admin_audit` entries (e.g. redaction). */
  actor?: string;
  /** Per-board blob store for best-effort R2 deletion on message redaction and GC. */
  blobs?: BlobStore | null;
  /** Worker-level binding availability reported by `/admin/health`. */
  bindings?: {
    d1?: boolean;
    r2?: boolean;
    assets?: boolean;
  };
  /**
   * The store the board's live backend writes through. Redaction goes through it so
   * held event feeds wake at once; omitted, a store is opened over the storage.
   */
  store?: BoardStore;
  /** Clock override in milliseconds since epoch. */
  now?: () => number;
  /** Optional hook invoked by `POST /admin/dead-letters/:id/retry` outside the SQL transaction. */
  onRetry?: (deadLetter: DeadLetterRecord) => Promise<void> | void;
}

interface ParsedChannelImport {
  type: "channel";
  data: {
    path: string;
    messages: number;
    threads: number;
    last_index: number;
  };
}

interface ParsedMessageAttachmentImport {
  position: number;
  attachment_id: string;
  data: string;
}

interface ParsedMessageImport {
  type: "message";
  data: {
    id: number;
    channel: string;
    thread: number;
    parent: number | null;
    after: number | null;
    reply_to: number | null;
    client: string | null;
    author: string;
    text: string;
    labels: string;
    reactions: string;
    origin: string | null;
    from_key: string | null;
    no_sync: number;
    version: number;
    revision: number;
    deleted: number;
    edited_at: string | null;
    created_at: string;
    attachments: ParsedMessageAttachmentImport[];
    links: string | null;
    link_attachments: string[];
  };
}

interface ParsedTaskImport {
  type: "task";
  data: {
    message_id: number;
    state: string;
    epoch: number;
    claim_token: string | null;
    claim_until: string | null;
    claim_holder: string | null;
    assignee: string | null;
    needs_human: number;
    data: string;
    needs: number[];
  };
}

interface ParsedSchemaImport {
  type: "schema";
  data: {
    id: string;
    name: string;
    version: number;
    description: string | null;
    schema: string;
    by: string;
    created_at: string;
  };
}

interface ParsedGrantImport {
  type: "grant";
  data: {
    id: number;
    principals: string;
    can: string;
    by: string | null;
    at: string | null;
  };
}

interface ParsedAttachmentImport {
  type: "attachment";
  data: {
    id: string;
    name: string;
    type: string;
    size: number;
    sha256: string | null;
    uploaded_by: string | null;
    created_at: string;
  };
}

type ParsedImportRecord =
  | ParsedChannelImport
  | ParsedMessageImport
  | ParsedTaskImport
  | ParsedSchemaImport
  | ParsedGrantImport
  | ParsedAttachmentImport;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return Response.json(body, {
    status,
    headers: { ...ADMIN_HEADERS, ...extraHeaders },
  });
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse({ error: { code, message } }, status, extraHeaders);
}

function tableExists(storage: Storage, name: string): boolean {
  return (
    storage.sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        name,
      )
      .toArray().length > 0
  );
}

function countRows(
  storage: Storage,
  table: string,
  whereClause?: string,
  ...args: SqlValue[]
): number {
  if (!tableExists(storage, table)) return 0;
  const query = whereClause
    ? `SELECT COUNT(*) AS n FROM ${table} WHERE ${whereClause}`
    : `SELECT COUNT(*) AS n FROM ${table}`;
  const row = storage.sql.exec(query, ...args).toArray()[0];
  return Number(row?.n ?? 0);
}

function decodeDeadLetter(row: SqlRow): DeadLetterRecord {
  return {
    id: String(row.id),
    source: String(row.source),
    target: String(row.target),
    payload: String(row.payload),
    error: String(row.error),
    attempts: Number(row.attempts),
    status: String(row.status),
    lastAttemptAt: String(row.last_attempt_at),
    createdAt: String(row.created_at),
  };
}

function decodeAuditEntry(row: SqlRow): AdminAuditEntry {
  return {
    id: Number(row.id),
    action: String(row.action),
    actor: row.actor === null ? null : String(row.actor),
    target: String(row.target),
    detail: String(row.detail),
    createdAt: String(row.created_at),
  };
}

function ensureDeadLettersTable(storage: Storage): void {
  for (const ddl of DEAD_LETTER_DDL) {
    storage.sql.exec(ddl);
  }
}

function ensureAdminAuditTable(storage: Storage): void {
  for (const ddl of ADMIN_AUDIT_DDL) {
    storage.sql.exec(ddl);
  }
}

/**
 * Records a dead-letter entry in the board's SQLite store synchronously inside a
 * transaction. Throws `409 conflict` on duplicate `id`. Usable by sync, schedule,
 * and watcher failure paths as well as `POST /admin/dead-letters`.
 */
export function recordDeadLetter(
  storage: Storage,
  entry: DeadLetterInput,
  options: { now?: () => number } = {},
): DeadLetterRecord {
  const source = entry.source.trim();
  const target = entry.target.trim();
  const error = entry.error.trim();
  if (source.length === 0) {
    throw new HttpError(
      400,
      "invalid_request",
      "dead letter source is required",
    );
  }
  if (target.length === 0) {
    throw new HttpError(
      400,
      "invalid_request",
      "dead letter target is required",
    );
  }
  if (error.length === 0) {
    throw new HttpError(
      400,
      "invalid_request",
      "dead letter error is required",
    );
  }
  const attempts = entry.attempts ?? 1;
  if (!Number.isSafeInteger(attempts) || attempts < 1) {
    throw new HttpError(
      400,
      "invalid_request",
      "dead letter attempts must be a positive integer",
    );
  }
  const status = entry.status ?? "pending";
  if (status !== "pending" && status !== "retried" && status !== "resolved") {
    throw new HttpError(
      400,
      "invalid_request",
      "dead letter status must be pending, retried, or resolved",
    );
  }
  const payload =
    typeof entry.payload === "string"
      ? entry.payload
      : JSON.stringify(entry.payload ?? null);
  const id =
    entry.id !== undefined && entry.id.trim().length > 0
      ? entry.id.trim()
      : crypto.randomUUID();
  const nowIso = new Date((options.now ?? Date.now)()).toISOString();

  return storage.transactionSync(() => {
    ensureDeadLettersTable(storage);
    const existing = storage.sql
      .exec("SELECT 1 FROM dead_letters WHERE id = ?", id)
      .toArray();
    if (existing.length > 0) {
      throw new HttpError(409, "conflict", `dead letter already exists: ${id}`);
    }
    storage.sql.exec(
      `INSERT INTO dead_letters (id, source, target, payload, error, attempts, status, last_attempt_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      source,
      target,
      payload,
      error,
      attempts,
      status,
      nowIso,
      nowIso,
    );
    return {
      id,
      source,
      target,
      payload,
      error,
      attempts,
      status,
      lastAttemptAt: nowIso,
      createdAt: nowIso,
    };
  });
}

function validateRetentionMs(
  value: unknown,
  field: string,
  nowMs: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > MAX_RETENTION_MS ||
    nowMs - value < 0
  ) {
    throw new HttpError(
      400,
      "invalid_request",
      `${field} must be between 0 and ${Math.min(MAX_RETENTION_MS, Math.max(0, nowMs))} ms`,
    );
  }
  return value;
}

/**
 * Prunes expired upload tickets (and deletes any orphaned R2 blobs outside the
 * SQLite transaction), old acknowledged inbox events, old acknowledged watcher
 * matches, and old completed/retried dead letters.
 */
export async function runRetentionGc(
  storage: Storage,
  options: RetentionGcOptions = {},
): Promise<RetentionGcResult> {
  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    throw new HttpError(400, "invalid_request", "invalid clock timestamp");
  }
  const inboxRetentionMs =
    options.inboxRetentionMs !== undefined
      ? validateRetentionMs(options.inboxRetentionMs, "inboxRetentionMs", nowMs)
      : DEFAULT_INBOX_RETENTION_MS;
  const watcherRetentionMs =
    options.watcherRetentionMs !== undefined
      ? validateRetentionMs(
          options.watcherRetentionMs,
          "watcherRetentionMs",
          nowMs,
        )
      : DEFAULT_WATCHER_RETENTION_MS;
  const deadLetterRetentionMs =
    options.deadLetterRetentionMs !== undefined
      ? validateRetentionMs(
          options.deadLetterRetentionMs,
          "deadLetterRetentionMs",
          nowMs,
        )
      : DEFAULT_DEAD_LETTER_RETENTION_MS;

  const nowIso = new Date(nowMs).toISOString();
  const inboxCutoffIso = new Date(nowMs - inboxRetentionMs).toISOString();
  const watcherCutoffIso = new Date(nowMs - watcherRetentionMs).toISOString();
  const deadLetterCutoffIso = new Date(
    nowMs - deadLetterRetentionMs,
  ).toISOString();

  const { result, orphanTicketIds } = storage.transactionSync(() => {
    let uploadTickets = 0;
    const orphanIds: string[] = [];
    if (tableExists(storage, "upload_tickets")) {
      const expiredRows = storage.sql
        .exec("SELECT id FROM upload_tickets WHERE expires_at <= ?", nowIso)
        .toArray();
      uploadTickets = expiredRows.length;
      if (uploadTickets > 0) {
        const hasAttachments = tableExists(storage, "attachments");
        for (const row of expiredRows) {
          const ticketId = String(row.id);
          const isFinalized =
            hasAttachments &&
            storage.sql
              .exec("SELECT 1 FROM attachments WHERE id = ? LIMIT 1", ticketId)
              .toArray().length > 0;
          if (!isFinalized) {
            orphanIds.push(ticketId);
          }
        }
        storage.sql.exec(
          "DELETE FROM upload_tickets WHERE expires_at <= ?",
          nowIso,
        );
      }
    }

    let inboxEvents = 0;
    if (tableExists(storage, "inbox_events")) {
      inboxEvents = countRows(
        storage,
        "inbox_events",
        "acked = 1 AND created_at <= ?",
        inboxCutoffIso,
      );
      if (inboxEvents > 0) {
        storage.sql.exec(
          "DELETE FROM inbox_events WHERE acked = 1 AND created_at <= ?",
          inboxCutoffIso,
        );
      }
    }

    let watcherMatches = 0;
    if (tableExists(storage, "watcher_matches")) {
      watcherMatches = countRows(
        storage,
        "watcher_matches",
        "acked = 1 AND created_at <= ?",
        watcherCutoffIso,
      );
      if (watcherMatches > 0) {
        storage.sql.exec(
          "DELETE FROM watcher_matches WHERE acked = 1 AND created_at <= ?",
          watcherCutoffIso,
        );
      }
    }

    let deadLetters = 0;
    if (tableExists(storage, "dead_letters")) {
      deadLetters = countRows(
        storage,
        "dead_letters",
        "status IN ('retried', 'completed', 'resolved') AND last_attempt_at <= ?",
        deadLetterCutoffIso,
      );
      if (deadLetters > 0) {
        storage.sql.exec(
          "DELETE FROM dead_letters WHERE status IN ('retried', 'completed', 'resolved') AND last_attempt_at <= ?",
          deadLetterCutoffIso,
        );
      }
    }

    return {
      result: {
        ok: true as const,
        pruned: {
          uploadTickets,
          inboxEvents,
          watcherMatches,
          deadLetters,
        },
      },
      orphanTicketIds: orphanIds,
    };
  });

  // Best-effort cleanup of R2 blobs for expired unfinalized upload tickets outside tx.
  if (
    orphanTicketIds.length > 0 &&
    options.blobs !== undefined &&
    options.blobs !== null
  ) {
    for (const ticketId of orphanTicketIds) {
      await options.blobs.delete(dataKey(ticketId)).catch(() => {});
    }
  }

  return result;
}

async function readBoundedText(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; status: number }> {
  const rawLength = request.headers.get("content-length");
  if (rawLength !== null) {
    if (!/^\d+$/.test(rawLength)) return { ok: false, status: 400 };
    if (Number(rawLength) > maxBytes) return { ok: false, status: 413 };
  }
  if (request.body === null) return { ok: true, text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return { ok: false, status: 413 };
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

async function readOptionalJsonObject(
  request: Request,
): Promise<Record<string, unknown>> {
  const read = await readBoundedText(request, ADMIN_CONTROL_BYTES_MAX);
  if (!read.ok) {
    throw new HttpError(
      read.status,
      read.status === 413 ? "too_large" : "invalid_request",
      read.status === 413
        ? "request body exceeds maximum size"
        : "invalid content-length header",
    );
  }
  const trimmed = read.text.trim();
  if (trimmed.length === 0) return {};
  const rawContentType = request.headers.get("content-type");
  const mime = rawContentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime !== "application/json") {
    throw new HttpError(
      415,
      "unsupported_media_type",
      "JSON admin control endpoints require content-type: application/json",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    throw new HttpError(
      400,
      "invalid_request",
      "request body must be valid JSON",
    );
  }
  if (!isPlainRecord(parsed)) {
    throw new HttpError(
      400,
      "invalid_request",
      "request body must be a JSON object",
    );
  }
  return parsed;
}

function invalidImport(line: number, detail: string): HttpError {
  return new HttpError(400, "invalid_request", `line ${line}: ${detail}`);
}

function asNonEmptyString(value: unknown, field: string, line: number): string {
  if (typeof value !== "string" || value.length === 0) {
    throw invalidImport(line, `${field} must be a non-empty string`);
  }
  return value;
}

function asNullableString(
  value: unknown,
  field: string,
  line: number,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw invalidImport(line, `${field} must be a string or null`);
  }
  return value;
}

function asPositiveInt(value: unknown, field: string, line: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw invalidImport(line, `${field} must be a positive integer`);
  }
  return value;
}

function asNonNegativeInt(
  value: unknown,
  field: string,
  line: number,
  defaultValue?: number,
): number {
  if (value === undefined && defaultValue !== undefined) return defaultValue;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw invalidImport(line, `${field} must be a non-negative integer`);
  }
  return value;
}

function asNullablePositiveInt(
  value: unknown,
  field: string,
  line: number,
): number | null {
  if (value === undefined || value === null) return null;
  return asPositiveInt(value, field, line);
}

function asBit(value: unknown, field: string, line: number): number {
  if (value === undefined || value === 0 || value === false) return 0;
  if (value === 1 || value === true) return 1;
  throw invalidImport(line, `${field} must be 0, 1, or boolean`);
}

function parseJsonValue(
  value: unknown,
  field: string,
  line: number,
): { raw: string; parsed: unknown } {
  if (typeof value === "string") {
    try {
      return { raw: value, parsed: JSON.parse(value) as unknown };
    } catch {
      throw invalidImport(line, `${field} must be valid JSON`);
    }
  }
  if (value !== undefined) {
    return { raw: JSON.stringify(value), parsed: value };
  }
  throw invalidImport(line, `${field} is required`);
}

function asJsonString(
  value: unknown,
  field: string,
  line: number,
  expectKind: "object" | "array" | "any",
): string {
  const { raw, parsed } = parseJsonValue(value, field, line);
  if (expectKind === "object" && !isPlainRecord(parsed)) {
    throw invalidImport(line, `${field} must be a JSON object`);
  }
  if (expectKind === "array" && !Array.isArray(parsed)) {
    throw invalidImport(line, `${field} must be a JSON array`);
  }
  return raw;
}

function validateMessageAuthor(value: unknown, line: number): string {
  const { raw, parsed } = parseJsonValue(value, "data.author", line);
  if (!isPlainRecord(parsed)) {
    throw invalidImport(line, "data.author must be a JSON object");
  }
  const byRecord = parsed.by;
  const viewRecord = parsed.view;
  if (!isPlainRecord(byRecord)) {
    throw invalidImport(line, "data.author.by must be an object");
  }
  if (
    typeof byRecord.actor !== "string" ||
    typeof byRecord.principal !== "string"
  ) {
    throw invalidImport(
      line,
      "data.author.by.actor and data.author.by.principal must be strings",
    );
  }
  if (byRecord.profile !== null && typeof byRecord.profile !== "string") {
    throw invalidImport(line, "data.author.by.profile must be string or null");
  }
  if (
    viewRecord !== null &&
    (!isPlainRecord(viewRecord) || typeof viewRecord.handle !== "string")
  ) {
    throw invalidImport(
      line,
      "data.author.view must be an object with a string handle, or null",
    );
  }
  return raw;
}

function validateMessageLabels(value: unknown, line: number): string {
  const { raw, parsed } = parseJsonValue(value, "data.labels", line);
  if (!isPlainRecord(parsed)) {
    throw invalidImport(line, "data.labels must be a JSON object");
  }
  for (const [k, v] of Object.entries(parsed)) {
    if (PROTO_KEYS.has(k) || typeof v !== "string") {
      throw invalidImport(
        line,
        "data.labels must map safe keys to string values",
      );
    }
  }
  return raw;
}

function validateMessageReactions(value: unknown, line: number): string {
  const { raw, parsed } = parseJsonValue(value, "data.reactions", line);
  if (!isPlainRecord(parsed)) {
    throw invalidImport(line, "data.reactions must be a JSON object");
  }
  for (const [k, v] of Object.entries(parsed)) {
    if (
      PROTO_KEYS.has(k) ||
      !Array.isArray(v) ||
      !v.every((entry) => typeof entry === "string")
    ) {
      throw invalidImport(
        line,
        "data.reactions must map safe keys to string arrays",
      );
    }
  }
  return raw;
}

function validateGrantPrincipals(value: unknown, line: number): string {
  const { raw, parsed } = parseJsonValue(value, "data.principals", line);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw invalidImport(line, "data.principals must be a non-empty JSON array");
  }
  for (const item of parsed) {
    if (!isPlainRecord(item) || typeof item.kind !== "string") {
      throw invalidImport(
        line,
        "data.principals entries must be objects with a string kind",
      );
    }
    switch (item.kind) {
      case "user":
        if (typeof item.userId !== "string" || item.userId.length === 0) {
          throw invalidImport(line, "user principal requires string userId");
        }
        break;
      case "project":
        if (
          typeof item.projectId !== "string" ||
          item.projectId.length === 0 ||
          !Array.isArray(item.environments) ||
          !item.environments.every((e) => typeof e === "string")
        ) {
          throw invalidImport(
            line,
            "project principal requires string projectId and string[] environments",
          );
        }
        break;
      case "github":
        if (
          typeof item.repository !== "string" ||
          item.repository.length === 0
        ) {
          throw invalidImport(
            line,
            "github principal requires string repository",
          );
        }
        break;
      case "oidc":
        if (
          typeof item.issuer !== "string" ||
          item.issuer.length === 0 ||
          !isPlainRecord(item.claims)
        ) {
          throw invalidImport(
            line,
            "oidc principal requires string issuer and claims object",
          );
        }
        for (const claim of Object.values(item.claims)) {
          const values: unknown[] = Array.isArray(claim) ? claim : [claim];
          if (!values.every((one) => typeof one === "string")) {
            throw invalidImport(
              line,
              "oidc principal claims must be strings or string arrays",
            );
          }
        }
        break;
      case "all-projects":
        if (
          !Array.isArray(item.environments) ||
          !item.environments.every((e) => typeof e === "string")
        ) {
          throw invalidImport(
            line,
            "all-projects principal requires string[] environments",
          );
        }
        break;
      case "app":
        if (typeof item.clientId !== "string" || item.clientId.length === 0) {
          throw invalidImport(line, "app principal requires string clientId");
        }
        break;
      case "all-users":
      case "all-apps":
      case "everyone":
        break;
      default:
        throw invalidImport(
          line,
          `unsupported grant principal kind: ${JSON.stringify(item.kind)}`,
        );
    }
  }
  return raw;
}

function validateGrantCan(value: unknown, line: number): string {
  const { raw, parsed } = parseJsonValue(value, "data.can", line);
  if (!isPlainRecord(parsed)) {
    throw invalidImport(line, "data.can must be a JSON object");
  }
  const entries = Object.entries(parsed);
  if (entries.length === 0) {
    throw invalidImport(
      line,
      "data.can must specify at least one channel pattern",
    );
  }
  const normalized: Record<string, "all" | Permission[]> = {};
  for (const [pattern, grant] of entries) {
    if (PROTO_KEYS.has(pattern)) {
      throw invalidImport(
        line,
        `invalid pattern key ${JSON.stringify(pattern)}`,
      );
    }
    if (grant === "all") {
      normalized[pattern] = "all";
      continue;
    }
    if (
      !Array.isArray(grant) ||
      !grant.every(
        (perm) => typeof perm === "string" && VALID_PERMISSIONS.has(perm),
      )
    ) {
      throw invalidImport(
        line,
        `data.can[${JSON.stringify(pattern)}] must be "all" or an array of valid permissions`,
      );
    }
    normalized[pattern] = grant as Permission[];
  }
  try {
    compileAccess(normalized as Can);
  } catch (error) {
    const detail =
      error instanceof Error ? error.message : "invalid grant access map";
    throw invalidImport(line, `invalid data.can: ${detail}`);
  }
  return raw;
}

function parseImportLine(
  rawLine: string,
  lineNumber: number,
): ParsedImportRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine) as unknown;
  } catch {
    throw invalidImport(lineNumber, "malformed JSON");
  }
  if (!isPlainRecord(parsed) || typeof parsed.type !== "string") {
    throw invalidImport(
      lineNumber,
      "record must be an object with a string type",
    );
  }
  if (!isPlainRecord(parsed.data)) {
    throw invalidImport(lineNumber, "record data must be an object");
  }
  const d = parsed.data;

  switch (parsed.type) {
    case "channel":
      return {
        type: "channel",
        data: {
          path: asNonEmptyString(d.path, "data.path", lineNumber),
          messages: asNonNegativeInt(
            d.messages,
            "data.messages",
            lineNumber,
            0,
          ),
          threads: asNonNegativeInt(d.threads, "data.threads", lineNumber, 0),
          last_index: asNonNegativeInt(
            d.last_index,
            "data.last_index",
            lineNumber,
            0,
          ),
        },
      };
    case "message": {
      const deleted = asBit(d.deleted, "data.deleted", lineNumber);
      if (typeof d.text !== "string") {
        throw invalidImport(lineNumber, "data.text must be a string");
      }
      const attachments: ParsedMessageAttachmentImport[] = [];
      if (d.attachments !== undefined) {
        if (!Array.isArray(d.attachments)) {
          throw invalidImport(lineNumber, "data.attachments must be an array");
        }
        for (const item of d.attachments) {
          if (!isPlainRecord(item)) {
            throw invalidImport(
              lineNumber,
              "data.attachments entries must be objects",
            );
          }
          attachments.push({
            position: asNonNegativeInt(
              item.position,
              "data.attachments[].position",
              lineNumber,
              attachments.length,
            ),
            attachment_id: asNonEmptyString(
              item.attachment_id,
              "data.attachments[].attachment_id",
              lineNumber,
            ),
            data: asJsonString(
              item.data,
              "data.attachments[].data",
              lineNumber,
              "object",
            ),
          });
        }
      }
      const linkAttachments: string[] = [];
      if (d.link_attachments !== undefined) {
        if (!Array.isArray(d.link_attachments)) {
          throw invalidImport(
            lineNumber,
            "data.link_attachments must be an array",
          );
        }
        for (const item of d.link_attachments) {
          linkAttachments.push(
            asNonEmptyString(item, "data.link_attachments[]", lineNumber),
          );
        }
      }
      const links =
        d.links === undefined || d.links === null
          ? null
          : asJsonString(d.links, "data.links", lineNumber, "any");

      return {
        type: "message",
        data: {
          id: asPositiveInt(d.id, "data.id", lineNumber),
          channel: asNonEmptyString(d.channel, "data.channel", lineNumber),
          thread: asPositiveInt(d.thread, "data.thread", lineNumber),
          parent: asNullablePositiveInt(d.parent, "data.parent", lineNumber),
          after: asNullablePositiveInt(d.after, "data.after", lineNumber),
          reply_to:
            d.reply_to === undefined
              ? (() => {
                  const parent = asNullablePositiveInt(
                    d.parent,
                    "data.parent",
                    lineNumber,
                  );
                  const thread = asPositiveInt(
                    d.thread,
                    "data.thread",
                    lineNumber,
                  );
                  return parent !== null && parent !== thread ? parent : null;
                })()
              : asNullablePositiveInt(d.reply_to, "data.reply_to", lineNumber),
          client: asNullableString(d.client, "data.client", lineNumber),
          author: validateMessageAuthor(d.author, lineNumber),
          text: deleted === 1 ? "" : d.text,
          labels:
            deleted === 1
              ? "{}"
              : validateMessageLabels(d.labels ?? "{}", lineNumber),
          reactions:
            deleted === 1
              ? "{}"
              : validateMessageReactions(d.reactions ?? "{}", lineNumber),
          origin:
            deleted === 1
              ? null
              : asNullableString(d.origin, "data.origin", lineNumber),
          from_key: asNullableString(d.from_key, "data.from_key", lineNumber),
          no_sync: asBit(d.no_sync, "data.no_sync", lineNumber),
          version: asPositiveInt(d.version ?? 1, "data.version", lineNumber),
          revision: asPositiveInt(d.revision ?? 1, "data.revision", lineNumber),
          deleted,
          edited_at: asNullableString(
            d.edited_at,
            "data.edited_at",
            lineNumber,
          ),
          created_at: asNonEmptyString(
            d.created_at,
            "data.created_at",
            lineNumber,
          ),
          attachments: deleted === 1 ? [] : attachments,
          links: deleted === 1 ? null : links,
          link_attachments: deleted === 1 ? [] : linkAttachments,
        },
      };
    }
    case "task": {
      const needs: number[] = [];
      if (d.needs !== undefined) {
        if (!Array.isArray(d.needs)) {
          throw invalidImport(lineNumber, "data.needs must be an array");
        }
        for (const item of d.needs) {
          needs.push(asPositiveInt(item, "data.needs[]", lineNumber));
        }
      }
      return {
        type: "task",
        data: {
          message_id: asPositiveInt(
            d.message_id,
            "data.message_id",
            lineNumber,
          ),
          state: asNonEmptyString(d.state, "data.state", lineNumber),
          epoch: asNonNegativeInt(d.epoch, "data.epoch", lineNumber, 0),
          claim_token: asNullableString(
            d.claim_token,
            "data.claim_token",
            lineNumber,
          ),
          claim_until: asNullableString(
            d.claim_until,
            "data.claim_until",
            lineNumber,
          ),
          claim_holder: asNullableString(
            d.claim_holder,
            "data.claim_holder",
            lineNumber,
          ),
          assignee: asNullableString(d.assignee, "data.assignee", lineNumber),
          needs_human: asBit(d.needs_human, "data.needs_human", lineNumber),
          data: asJsonString(d.data ?? "{}", "data.data", lineNumber, "object"),
          needs,
        },
      };
    }
    case "schema": {
      const id = asNonEmptyString(d.id, "data.id", lineNumber);
      const name = asNonEmptyString(d.name, "data.name", lineNumber);
      const version = asPositiveInt(d.version, "data.version", lineNumber);
      if (id !== `${name}@${version}`) {
        throw invalidImport(
          lineNumber,
          `schema id ${JSON.stringify(id)} must match "${name}@${version}"`,
        );
      }
      if (isBuiltInSchemaName(name)) {
        throw invalidImport(
          lineNumber,
          `schema name ${JSON.stringify(name)} is reserved by a built-in schema`,
        );
      }
      return {
        type: "schema",
        data: {
          id,
          name,
          version,
          description: asNullableString(
            d.description,
            "data.description",
            lineNumber,
          ),
          schema: asJsonString(d.schema, "data.schema", lineNumber, "object"),
          by: asNonEmptyString(d.by, "data.by", lineNumber),
          created_at: asNonEmptyString(
            d.created_at,
            "data.created_at",
            lineNumber,
          ),
        },
      };
    }
    case "grant":
      return {
        type: "grant",
        data: {
          id: asPositiveInt(d.id, "data.id", lineNumber),
          principals: validateGrantPrincipals(d.principals, lineNumber),
          can: validateGrantCan(d.can, lineNumber),
          by: asNullableString(d.by, "data.by", lineNumber),
          at: asNullableString(d.at, "data.at", lineNumber),
        },
      };
    case "attachment":
      return {
        type: "attachment",
        data: {
          id: asNonEmptyString(d.id, "data.id", lineNumber),
          name: asNonEmptyString(d.name, "data.name", lineNumber),
          type: asNonEmptyString(d.type, "data.type", lineNumber),
          size: asNonNegativeInt(d.size, "data.size", lineNumber),
          sha256: asNullableString(d.sha256, "data.sha256", lineNumber),
          uploaded_by: asNullableString(
            d.uploaded_by,
            "data.uploaded_by",
            lineNumber,
          ),
          created_at: asNonEmptyString(
            d.created_at,
            "data.created_at",
            lineNumber,
          ),
        },
      };
    default:
      throw invalidImport(
        lineNumber,
        `unsupported record type ${JSON.stringify(parsed.type)}`,
      );
  }
}

function handleHealth(
  storage: Storage,
  options: AdminHandlerOptions,
): Response {
  initSchema(storage);
  const snapshot = storage.transactionSync(() => {
    const versionRow = storage.sql
      .exec("SELECT value FROM meta WHERE key = 'schema_version'")
      .toArray()[0];
    const parsedVersion = Number(versionRow?.value ?? SCHEMA_VERSION);
    const schemaVersion =
      Number.isSafeInteger(parsedVersion) && parsedVersion > 0
        ? parsedVersion
        : SCHEMA_VERSION;

    const rawDbSize = storage.sql.databaseSize?.() ?? 0;
    const databaseSizeBytes =
      typeof rawDbSize === "number" &&
      Number.isFinite(rawDbSize) &&
      rawDbSize >= 0
        ? rawDbSize
        : 0;

    const headRow = tableExists(storage, "journal")
      ? storage.sql
          .exec("SELECT COALESCE(MAX(seq), 0) AS head FROM journal")
          .toArray()[0]
      : undefined;

    return {
      ok: true as const,
      board: options.board ?? "general",
      schemaVersion,
      storage: {
        databaseSizeBytes,
        limitBytes: DO_STORAGE_LIMIT_BYTES,
        usageRatio: databaseSizeBytes / DO_STORAGE_LIMIT_BYTES,
      },
      counts: {
        channels: countRows(storage, "channels"),
        messages: countRows(storage, "messages"),
        activeMessages: countRows(storage, "messages", "deleted = 0"),
        tasks: countRows(storage, "task_state"),
        watchers: countRows(storage, "watchers"),
        schedules: countRows(storage, "schedules"),
        grants: countRows(storage, "grants"),
        schemas: countRows(storage, "schemas"),
        attachments: countRows(storage, "attachments"),
        deadLettersPending: countRows(
          storage,
          "dead_letters",
          "status = 'pending'",
        ),
        journalHead: Number(headRow?.head ?? 0),
      },
      bindings: {
        d1: Boolean(options.bindings?.d1),
        r2: Boolean(
          options.bindings?.r2 ??
          (options.blobs !== undefined && options.blobs !== null),
        ),
        assets: Boolean(options.bindings?.assets),
      },
    } satisfies AdminHealthResponse;
  });

  return jsonResponse(snapshot);
}

function handleListAudit(storage: Storage, url: URL): Response {
  initSchema(storage);
  const action = url.searchParams.get("action");
  const actor = url.searchParams.get("actor");

  const rawLimit = url.searchParams.get("limit");
  let limit = 50;
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit)) {
      return errorResponse(
        400,
        "invalid_request",
        "limit must be an integer between 1 and 500",
      );
    }
    limit = Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      return errorResponse(
        400,
        "invalid_request",
        "limit must be an integer between 1 and 500",
      );
    }
  }

  const clauses: string[] = [];
  const params: SqlValue[] = [];
  if (action !== null) {
    clauses.push("action = ?");
    params.push(action);
  }
  if (actor !== null) {
    clauses.push("actor = ?");
    params.push(actor);
  }

  const rawBefore = url.searchParams.get("before");
  if (rawBefore !== null) {
    if (/^\d+$/.test(rawBefore)) {
      const beforeId = Number(rawBefore);
      if (!Number.isSafeInteger(beforeId) || beforeId < 0) {
        return errorResponse(
          400,
          "invalid_request",
          "before must be a non-negative integer or ISO timestamp",
        );
      }
      const anchor = storage.sql
        .exec("SELECT created_at FROM admin_audit WHERE id = ?", beforeId)
        .toArray()[0];
      if (anchor !== undefined) {
        clauses.push("(created_at < ? OR (created_at = ? AND id < ?))");
        params.push(
          String(anchor.created_at),
          String(anchor.created_at),
          beforeId,
        );
      } else {
        clauses.push("id < ?");
        params.push(beforeId);
      }
    } else {
      const parsedMs = Date.parse(rawBefore);
      if (!Number.isFinite(parsedMs)) {
        return errorResponse(
          400,
          "invalid_request",
          "before must be a non-negative integer or ISO timestamp",
        );
      }
      clauses.push("created_at < ?");
      params.push(new Date(parsedMs).toISOString());
    }
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = storage.sql
    .exec(
      `SELECT id, action, actor, target, detail, created_at
       FROM admin_audit
       ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
      ...params,
      limit + 1,
    )
    .toArray();
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const entries = page.map(decodeAuditEntry);
  const last = entries[entries.length - 1];

  return jsonResponse({
    ok: true,
    entries,
    audit: entries,
    next: hasMore && last !== undefined ? String(last.id) : null,
    nextBefore: hasMore && last !== undefined ? last.id : null,
    hasMore,
  });
}

function handleListDeadLetters(storage: Storage, url: URL): Response {
  initSchema(storage);
  const rawStatus = url.searchParams.get("status") ?? "pending";
  if (
    rawStatus !== "pending" &&
    rawStatus !== "retried" &&
    rawStatus !== "resolved" &&
    rawStatus !== "all"
  ) {
    return errorResponse(
      400,
      "invalid_request",
      "status must be pending, retried, resolved, or all",
    );
  }
  const rawLimit = url.searchParams.get("limit");
  let limit = 50;
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit)) {
      return errorResponse(
        400,
        "invalid_request",
        "limit must be an integer between 1 and 500",
      );
    }
    limit = Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      return errorResponse(
        400,
        "invalid_request",
        "limit must be an integer between 1 and 500",
      );
    }
  }

  const rows =
    rawStatus === "all"
      ? storage.sql
          .exec(
            `SELECT id, source, target, payload, error, attempts, status, last_attempt_at, created_at
             FROM dead_letters
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
            limit,
          )
          .toArray()
      : storage.sql
          .exec(
            `SELECT id, source, target, payload, error, attempts, status, last_attempt_at, created_at
             FROM dead_letters
             WHERE status = ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
            rawStatus,
            limit,
          )
          .toArray();

  return jsonResponse({
    ok: true,
    deadLetters: rows.map(decodeDeadLetter),
  });
}

async function handleCreateDeadLetter(
  storage: Storage,
  request: Request,
  options: AdminHandlerOptions,
): Promise<Response> {
  initSchema(storage);
  const body = await readOptionalJsonObject(request);
  if (typeof body.source !== "string" || typeof body.target !== "string") {
    return errorResponse(
      400,
      "invalid_request",
      "dead letter requires string source, target, and error",
    );
  }
  if (typeof body.error !== "string") {
    return errorResponse(
      400,
      "invalid_request",
      "dead letter requires string source, target, and error",
    );
  }
  if (body.id !== undefined && typeof body.id !== "string") {
    return errorResponse(
      400,
      "invalid_request",
      "dead letter id must be a string",
    );
  }
  if (body.attempts !== undefined && typeof body.attempts !== "number") {
    return errorResponse(
      400,
      "invalid_request",
      "dead letter attempts must be a positive integer",
    );
  }
  if (body.status !== undefined && typeof body.status !== "string") {
    return errorResponse(
      400,
      "invalid_request",
      "dead letter status must be a string",
    );
  }

  const deadLetter = recordDeadLetter(
    storage,
    {
      ...(body.id !== undefined ? { id: body.id } : {}),
      source: body.source,
      target: body.target,
      payload: body.payload ?? null,
      error: body.error,
      ...(body.attempts !== undefined ? { attempts: body.attempts } : {}),
      ...(body.status !== undefined
        ? { status: body.status as DeadLetterStatus }
        : {}),
    },
    { now: options.now },
  );
  return jsonResponse({ ok: true, deadLetter }, 201);
}

async function handleRetryDeadLetter(
  storage: Storage,
  rawId: string,
  request: Request,
  options: AdminHandlerOptions,
): Promise<Response> {
  initSchema(storage);
  await readOptionalJsonObject(request);
  let id: string;
  try {
    id = decodeURIComponent(rawId);
  } catch {
    return errorResponse(400, "invalid_request", "invalid dead letter id");
  }
  const nowIso = new Date((options.now ?? Date.now)()).toISOString();

  if (options.onRetry === undefined) {
    const updated = storage.transactionSync(() => {
      const existing = storage.sql
        .exec(
          `SELECT id, source, target, payload, error, attempts, status, last_attempt_at, created_at
           FROM dead_letters WHERE id = ?`,
          id,
        )
        .toArray()[0];
      if (existing === undefined) return null;
      const nextAttempts = Number(existing.attempts) + 1;
      storage.sql.exec(
        `UPDATE dead_letters
         SET attempts = ?, status = 'retried', last_attempt_at = ?
         WHERE id = ?`,
        nextAttempts,
        nowIso,
        id,
      );
      const row = storage.sql
        .exec(
          `SELECT id, source, target, payload, error, attempts, status, last_attempt_at, created_at
           FROM dead_letters WHERE id = ?`,
          id,
        )
        .toArray()[0];
      return row === undefined ? null : decodeDeadLetter(row);
    });
    if (updated === null) {
      return errorResponse(
        404,
        "dead_letter_not_found",
        `no dead letter: ${id}`,
      );
    }
    return jsonResponse({ ok: true, deadLetter: updated });
  }

  // With an async onRetry hook: bump attempts synchronously, invoke hook OUTSIDE
  // transactionSync, then commit the resulting status synchronously.
  const attempting = storage.transactionSync(() => {
    const existing = storage.sql
      .exec(
        `SELECT id, source, target, payload, error, attempts, status, last_attempt_at, created_at
         FROM dead_letters WHERE id = ?`,
        id,
      )
      .toArray()[0];
    if (existing === undefined) return null;
    const nextAttempts = Number(existing.attempts) + 1;
    storage.sql.exec(
      `UPDATE dead_letters SET attempts = ?, last_attempt_at = ? WHERE id = ?`,
      nextAttempts,
      nowIso,
      id,
    );
    const row = storage.sql
      .exec(
        `SELECT id, source, target, payload, error, attempts, status, last_attempt_at, created_at
         FROM dead_letters WHERE id = ?`,
        id,
      )
      .toArray()[0];
    return row === undefined ? null : decodeDeadLetter(row);
  });
  if (attempting === null) {
    return errorResponse(404, "dead_letter_not_found", `no dead letter: ${id}`);
  }

  try {
    await options.onRetry(attempting);
  } catch (err) {
    const failureNote =
      err instanceof HttpError ? err.message : "retry handler failed";
    const failed = storage.transactionSync(() => {
      storage.sql.exec(
        `UPDATE dead_letters SET status = 'pending', error = ?, last_attempt_at = ? WHERE id = ?`,
        failureNote,
        new Date((options.now ?? Date.now)()).toISOString(),
        id,
      );
      const row = storage.sql
        .exec(
          `SELECT id, source, target, payload, error, attempts, status, last_attempt_at, created_at
           FROM dead_letters WHERE id = ?`,
          id,
        )
        .toArray()[0];
      return row === undefined ? attempting : decodeDeadLetter(row);
    });
    return jsonResponse(
      {
        ok: false,
        error: { code: "retry_failed", message: "dead letter retry failed" },
        deadLetter: failed,
      },
      502,
    );
  }

  const completed = storage.transactionSync(() => {
    storage.sql.exec(
      `UPDATE dead_letters SET status = 'retried', last_attempt_at = ? WHERE id = ?`,
      new Date((options.now ?? Date.now)()).toISOString(),
      id,
    );
    const row = storage.sql
      .exec(
        `SELECT id, source, target, payload, error, attempts, status, last_attempt_at, created_at
         FROM dead_letters WHERE id = ?`,
        id,
      )
      .toArray()[0];
    return row === undefined ? attempting : decodeDeadLetter(row);
  });
  return jsonResponse({ ok: true, deadLetter: completed });
}

type ExportStage =
  | "channels"
  | "messages"
  | "tasks"
  | "schemas"
  | "grants"
  | "attachments"
  | "done";

function handleExport(storage: Storage, headOnly = false): Response {
  initSchema(storage);
  const headers = {
    ...ADMIN_HEADERS,
    "content-type": "application/x-ndjson; charset=utf-8",
  };
  if (headOnly) {
    return new Response(null, { status: 200, headers });
  }

  const encoder = new TextEncoder();
  const hasMessageAttachments = tableExists(storage, "message_attachments");
  const hasMessageLinks = tableExists(storage, "message_links");
  const hasMessageLinkAttachments = tableExists(
    storage,
    "message_link_attachments",
  );
  const hasTaskNeeds = tableExists(storage, "task_needs");
  const hasSchemas = tableExists(storage, "schemas");
  const hasGrants = tableExists(storage, "grants");
  const hasAttachments = tableExists(storage, "attachments");

  let stage: ExportStage = "channels";
  let lastStringCursor: string | null = null;
  let lastNumericCursor = 0;

  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      while (stage !== "done") {
        const lines: string[] = [];

        if (stage === "channels") {
          const rows =
            lastStringCursor === null
              ? storage.sql
                  .exec(
                    "SELECT path, messages, threads, last_index FROM channels ORDER BY path ASC LIMIT ?",
                    EXPORT_PAGE_SIZE,
                  )
                  .toArray()
              : storage.sql
                  .exec(
                    "SELECT path, messages, threads, last_index FROM channels WHERE path > ? ORDER BY path ASC LIMIT ?",
                    lastStringCursor,
                    EXPORT_PAGE_SIZE,
                  )
                  .toArray();
          for (const row of rows) {
            const path = String(row.path);
            lastStringCursor = path;
            lines.push(
              JSON.stringify({
                type: "channel",
                data: {
                  path,
                  messages: Number(row.messages),
                  threads: Number(row.threads),
                  last_index: Number(row.last_index),
                },
              }),
            );
          }
          if (rows.length < EXPORT_PAGE_SIZE) {
            stage = "messages";
            lastNumericCursor = 0;
          }
        } else if (stage === "messages") {
          const rows = storage.sql
            .exec(
              `SELECT id, channel, thread, parent, after, reply_to, client, author, text, labels, reactions,
                      origin, from_key, no_sync, version, revision, deleted, edited_at, created_at
               FROM messages
               WHERE id > ?
               ORDER BY id ASC
               LIMIT ?`,
              lastNumericCursor,
              EXPORT_PAGE_SIZE,
            )
            .toArray();
          if (rows.length > 0) {
            const minId = Number(rows[0]!.id);
            const maxId = Number(rows[rows.length - 1]!.id);
            lastNumericCursor = maxId;

            const attachmentsByMsg = new Map<
              number,
              Array<{ position: number; attachment_id: string; data: string }>
            >();
            if (hasMessageAttachments) {
              for (const row of storage.sql
                .exec(
                  `SELECT message_id, position, attachment_id, data
                   FROM message_attachments
                   WHERE message_id BETWEEN ? AND ?
                   ORDER BY message_id ASC, position ASC`,
                  minId,
                  maxId,
                )
                .toArray()) {
                const msgId = Number(row.message_id);
                let list = attachmentsByMsg.get(msgId);
                if (list === undefined) {
                  list = [];
                  attachmentsByMsg.set(msgId, list);
                }
                list.push({
                  position: Number(row.position),
                  attachment_id: String(row.attachment_id),
                  data: String(row.data),
                });
              }
            }

            const linksByMsg = new Map<number, string>();
            if (hasMessageLinks) {
              for (const row of storage.sql
                .exec(
                  "SELECT message_id, links FROM message_links WHERE message_id BETWEEN ? AND ?",
                  minId,
                  maxId,
                )
                .toArray()) {
                linksByMsg.set(Number(row.message_id), String(row.links));
              }
            }

            const linkAttsByMsg = new Map<number, string[]>();
            if (hasMessageLinkAttachments) {
              for (const row of storage.sql
                .exec(
                  `SELECT message_id, attachment_id
                   FROM message_link_attachments
                   WHERE message_id BETWEEN ? AND ?
                   ORDER BY message_id ASC, attachment_id ASC`,
                  minId,
                  maxId,
                )
                .toArray()) {
                const msgId = Number(row.message_id);
                let list = linkAttsByMsg.get(msgId);
                if (list === undefined) {
                  list = [];
                  linkAttsByMsg.set(msgId, list);
                }
                list.push(String(row.attachment_id));
              }
            }

            for (const row of rows) {
              const id = Number(row.id);
              const deleted = Number(row.deleted) === 1;
              const attachments = deleted
                ? []
                : (attachmentsByMsg.get(id) ?? []);
              const links = deleted ? null : (linksByMsg.get(id) ?? null);
              const linkAttachments = deleted
                ? []
                : (linkAttsByMsg.get(id) ?? []);
              lines.push(
                JSON.stringify({
                  type: "message",
                  data: {
                    id,
                    channel: String(row.channel),
                    thread: Number(row.thread),
                    parent: row.parent === null ? null : Number(row.parent),
                    after: row.after === null ? null : Number(row.after),
                    reply_to:
                      row.reply_to === null || row.reply_to === undefined
                        ? null
                        : Number(row.reply_to),
                    client: row.client === null ? null : String(row.client),
                    author: String(row.author),
                    text: deleted ? "" : String(row.text),
                    labels: deleted ? "{}" : String(row.labels),
                    reactions: deleted ? "{}" : String(row.reactions),
                    origin:
                      deleted || row.origin === null
                        ? null
                        : String(row.origin),
                    from_key:
                      row.from_key === null ? null : String(row.from_key),
                    no_sync: Number(row.no_sync),
                    version: Number(row.version),
                    revision: Number(row.revision),
                    deleted: deleted ? 1 : 0,
                    edited_at:
                      row.edited_at === null ? null : String(row.edited_at),
                    created_at: String(row.created_at),
                    ...(attachments.length > 0 ? { attachments } : {}),
                    ...(links !== null ? { links } : {}),
                    ...(linkAttachments.length > 0
                      ? { link_attachments: linkAttachments }
                      : {}),
                  },
                }),
              );
            }
          }
          if (rows.length < EXPORT_PAGE_SIZE) {
            stage = "tasks";
            lastNumericCursor = 0;
          }
        } else if (stage === "tasks") {
          const rows = storage.sql
            .exec(
              `SELECT message_id, state, epoch, claim_token, claim_until, claim_holder,
                      assignee, needs_human, data
               FROM task_state
               WHERE message_id > ?
               ORDER BY message_id ASC
               LIMIT ?`,
              lastNumericCursor,
              EXPORT_PAGE_SIZE,
            )
            .toArray();
          if (rows.length > 0) {
            const minId = Number(rows[0]!.message_id);
            const maxId = Number(rows[rows.length - 1]!.message_id);
            lastNumericCursor = maxId;

            const needsByTask = new Map<number, number[]>();
            if (hasTaskNeeds) {
              for (const row of storage.sql
                .exec(
                  `SELECT message_id, needs_id
                   FROM task_needs
                   WHERE message_id BETWEEN ? AND ?
                   ORDER BY message_id ASC, needs_id ASC`,
                  minId,
                  maxId,
                )
                .toArray()) {
                const msgId = Number(row.message_id);
                let list = needsByTask.get(msgId);
                if (list === undefined) {
                  list = [];
                  needsByTask.set(msgId, list);
                }
                list.push(Number(row.needs_id));
              }
            }

            for (const row of rows) {
              const messageId = Number(row.message_id);
              const needs = needsByTask.get(messageId) ?? [];
              lines.push(
                JSON.stringify({
                  type: "task",
                  data: {
                    message_id: messageId,
                    state: String(row.state),
                    epoch: Number(row.epoch),
                    claim_token:
                      row.claim_token === null ? null : String(row.claim_token),
                    claim_until:
                      row.claim_until === null ? null : String(row.claim_until),
                    claim_holder:
                      row.claim_holder === null
                        ? null
                        : String(row.claim_holder),
                    assignee:
                      row.assignee === null ? null : String(row.assignee),
                    needs_human: Number(row.needs_human),
                    data: String(row.data),
                    ...(needs.length > 0 ? { needs } : {}),
                  },
                }),
              );
            }
          }
          if (rows.length < EXPORT_PAGE_SIZE) {
            stage = hasSchemas
              ? "schemas"
              : hasGrants
                ? "grants"
                : hasAttachments
                  ? "attachments"
                  : "done";
            lastStringCursor = null;
            lastNumericCursor = 0;
          }
        } else if (stage === "schemas") {
          const rows =
            lastStringCursor === null
              ? storage.sql
                  .exec(
                    `SELECT id, name, version, description, schema, by, created_at
                     FROM schemas
                     ORDER BY id ASC
                     LIMIT ?`,
                    EXPORT_PAGE_SIZE,
                  )
                  .toArray()
              : storage.sql
                  .exec(
                    `SELECT id, name, version, description, schema, by, created_at
                     FROM schemas
                     WHERE id > ?
                     ORDER BY id ASC
                     LIMIT ?`,
                    lastStringCursor,
                    EXPORT_PAGE_SIZE,
                  )
                  .toArray();
          for (const row of rows) {
            const id = String(row.id);
            lastStringCursor = id;
            lines.push(
              JSON.stringify({
                type: "schema",
                data: {
                  id,
                  name: String(row.name),
                  version: Number(row.version),
                  description:
                    row.description === null ? null : String(row.description),
                  schema: String(row.schema),
                  by: String(row.by),
                  created_at: String(row.created_at),
                },
              }),
            );
          }
          if (rows.length < EXPORT_PAGE_SIZE) {
            stage = hasGrants
              ? "grants"
              : hasAttachments
                ? "attachments"
                : "done";
            lastStringCursor = null;
            lastNumericCursor = 0;
          }
        } else if (stage === "grants") {
          const rows = storage.sql
            .exec(
              `SELECT id, principals, can, by, at
               FROM grants
               WHERE id > ?
               ORDER BY id ASC
               LIMIT ?`,
              lastNumericCursor,
              EXPORT_PAGE_SIZE,
            )
            .toArray();
          for (const row of rows) {
            const id = Number(row.id);
            lastNumericCursor = id;
            lines.push(
              JSON.stringify({
                type: "grant",
                data: {
                  id,
                  principals: String(row.principals),
                  can: String(row.can),
                  by: row.by === null ? null : String(row.by),
                  at: row.at === null ? null : String(row.at),
                },
              }),
            );
          }
          if (rows.length < EXPORT_PAGE_SIZE) {
            stage = hasAttachments ? "attachments" : "done";
            lastStringCursor = null;
          }
        } else if (stage === "attachments") {
          const rows =
            lastStringCursor === null
              ? storage.sql
                  .exec(
                    `SELECT id, name, type, size, sha256, uploaded_by, created_at
                     FROM attachments
                     ORDER BY id ASC
                     LIMIT ?`,
                    EXPORT_PAGE_SIZE,
                  )
                  .toArray()
              : storage.sql
                  .exec(
                    `SELECT id, name, type, size, sha256, uploaded_by, created_at
                     FROM attachments
                     WHERE id > ?
                     ORDER BY id ASC
                     LIMIT ?`,
                    lastStringCursor,
                    EXPORT_PAGE_SIZE,
                  )
                  .toArray();
          for (const row of rows) {
            const id = String(row.id);
            lastStringCursor = id;
            lines.push(
              JSON.stringify({
                type: "attachment",
                data: {
                  id,
                  name: String(row.name),
                  type: String(row.type),
                  size: Number(row.size),
                  sha256: row.sha256 === null ? null : String(row.sha256),
                  uploaded_by:
                    row.uploaded_by === null ? null : String(row.uploaded_by),
                  created_at: String(row.created_at),
                },
              }),
            );
          }
          if (rows.length < EXPORT_PAGE_SIZE) {
            stage = "done";
          }
        }

        if (lines.length > 0) {
          controller.enqueue(encoder.encode(`${lines.join("\n")}\n`));
          return;
        }
      }
      controller.close();
    },
  });

  return new Response(stream, { status: 200, headers });
}

function hasOnlyUntouchedSeededGrants(storage: Storage): boolean {
  const rows = storage.sql
    .exec("SELECT id, principals, can, by, at FROM grants ORDER BY id ASC")
    .toArray();
  if (rows.length !== SEEDED_GRANT_SIGNATURES.size) return false;
  for (const row of rows) {
    const id = Number(row.id);
    const seed = SEEDED_GRANT_SIGNATURES.get(id);
    if (seed === undefined) return false;
    if (row.by !== null || row.at !== null) return false;
    if (String(row.principals) !== seed.principals) return false;
    if (String(row.can) !== seed.can) return false;
  }
  const nextRow = storage.sql
    .exec("SELECT value FROM grants_meta WHERE key = 'next_id'")
    .toArray()[0];
  if (nextRow !== undefined && Number(nextRow.value) > 4) return false;
  return true;
}

function grantsMatchSeededDefaults(
  grantRecords: readonly ParsedGrantImport[],
): boolean {
  if (grantRecords.length !== SEEDED_GRANT_SIGNATURES.size) return false;
  for (const rec of grantRecords) {
    const seed = SEEDED_GRANT_SIGNATURES.get(rec.data.id);
    if (seed === undefined) return false;
    if (rec.data.by !== null || rec.data.at !== null) return false;
    if (rec.data.principals !== seed.principals) return false;
    if (rec.data.can !== seed.can) return false;
  }
  return true;
}

async function handleImport(
  storage: Storage,
  request: Request,
  url: URL,
): Promise<Response> {
  const rawContentType = request.headers.get("content-type");
  if (rawContentType !== null && rawContentType.trim().length > 0) {
    const mime = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (
      mime !== "application/x-ndjson" &&
      mime !== "application/ndjson" &&
      mime !== "text/plain"
    ) {
      return errorResponse(
        415,
        "unsupported_media_type",
        "import requires application/x-ndjson or text/plain",
      );
    }
  }

  const read = await readBoundedText(request, ADMIN_IMPORT_BYTES_MAX);
  if (!read.ok) {
    return errorResponse(
      read.status,
      read.status === 413 ? "too_large" : "invalid_request",
      read.status === 413
        ? `import body exceeds ${ADMIN_IMPORT_BYTES_MAX / 1024 / 1024} MB limit`
        : "invalid content-length header",
    );
  }

  // Validate every non-empty NDJSON line before mutating storage.
  const records: ParsedImportRecord[] = [];
  const rawLines = read.text.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i]!.trim();
    if (trimmed.length === 0) continue;
    records.push(parseImportLine(trimmed, i + 1));
  }

  const replaceGrantsParam = url.searchParams.get("replaceGrants");
  const forceReplaceGrants =
    replaceGrantsParam === "1" || replaceGrantsParam === "true";

  initSchema(storage);

  const result = storage.transactionSync((): AdminImportResult => {
    const imported = {
      channels: 0,
      messages: 0,
      tasks: 0,
      schemas: 0,
      grants: 0,
      attachments: 0,
    };
    let skipped = 0;
    let maxMessageId = 0;
    let maxGrantId = 0;
    let hasSchemas = false;
    let hasAttachments = false;
    const grantRecords: ParsedGrantImport[] = [];
    const touchedChannels = new Set<string>();

    for (const rec of records) {
      if (rec.type === "schema") hasSchemas = true;
      if (rec.type === "grant") grantRecords.push(rec);
      if (rec.type === "attachment") hasAttachments = true;
    }
    if (hasSchemas) {
      storage.sql.exec(SCHEMAS_DDL);
    }
    if (grantRecords.length > 0) {
      for (const ddl of GRANTS_DDL) {
        storage.sql.exec(ddl);
      }
      // Replace untouched seeded default grants when the backup carries a different
      // grant set (or when `?replaceGrants=1` is explicitly requested).
      if (
        forceReplaceGrants ||
        (hasOnlyUntouchedSeededGrants(storage) &&
          !grantsMatchSeededDefaults(grantRecords))
      ) {
        storage.sql.exec("DELETE FROM grants");
      }
    }
    if (hasAttachments) {
      storage.sql.exec(ATTACHMENTS_DDL);
    }

    for (const record of records) {
      switch (record.type) {
        case "channel": {
          const exists =
            storage.sql
              .exec("SELECT 1 FROM channels WHERE path = ?", record.data.path)
              .toArray().length > 0;
          if (exists) {
            skipped += 1;
            break;
          }
          storage.sql.exec(
            `INSERT INTO channels (path, messages, threads, last_index)
             VALUES (?, ?, ?, ?)`,
            record.data.path,
            record.data.messages,
            record.data.threads,
            record.data.last_index,
          );
          imported.channels += 1;
          break;
        }
        case "message": {
          const d = record.data;
          if (d.id > maxMessageId) maxMessageId = d.id;
          const exists =
            storage.sql
              .exec("SELECT 1 FROM messages WHERE id = ?", d.id)
              .toArray().length > 0;
          if (exists) {
            skipped += 1;
            break;
          }
          storage.sql.exec(
            `INSERT INTO messages
              (id, channel, thread, parent, after, reply_to, client, author, text, labels, reactions,
               origin, from_key, no_sync, version, revision, deleted, edited_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            d.id,
            d.channel,
            d.thread,
            d.parent,
            d.after,
            d.reply_to,
            d.client,
            d.author,
            d.text,
            d.labels,
            d.reactions,
            d.origin,
            d.from_key,
            d.no_sync,
            d.version,
            d.revision,
            d.deleted,
            d.edited_at,
            d.created_at,
          );
          if (d.deleted === 0) {
            storage.sql.exec(
              "INSERT INTO messages_fts (rowid, text) VALUES (?, ?)",
              d.id,
              d.text.toLowerCase(),
            );
            for (const att of d.attachments) {
              storage.sql.exec(
                `INSERT OR IGNORE INTO message_attachments (message_id, position, attachment_id, data)
                 VALUES (?, ?, ?, ?)`,
                d.id,
                att.position,
                att.attachment_id,
                att.data,
              );
            }
            if (d.links !== null) {
              storage.sql.exec(
                `INSERT OR IGNORE INTO message_links (message_id, links)
                 VALUES (?, ?)`,
                d.id,
                d.links,
              );
            }
            for (const linkAttId of d.link_attachments) {
              storage.sql.exec(
                `INSERT OR IGNORE INTO message_link_attachments (message_id, attachment_id)
                 VALUES (?, ?)`,
                d.id,
                linkAttId,
              );
            }
          }
          touchedChannels.add(d.channel);
          imported.messages += 1;
          break;
        }
        case "task": {
          const d = record.data;
          const exists =
            storage.sql
              .exec(
                "SELECT 1 FROM task_state WHERE message_id = ?",
                d.message_id,
              )
              .toArray().length > 0;
          if (exists) {
            skipped += 1;
            break;
          }
          storage.sql.exec(
            `INSERT INTO task_state
              (message_id, state, epoch, claim_token, claim_until, claim_holder,
               assignee, needs_human, data)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            d.message_id,
            d.state,
            d.epoch,
            d.claim_token,
            d.claim_until,
            d.claim_holder,
            d.assignee,
            d.needs_human,
            d.data,
          );
          for (const needsId of d.needs) {
            storage.sql.exec(
              "INSERT OR IGNORE INTO task_needs (message_id, needs_id) VALUES (?, ?)",
              d.message_id,
              needsId,
            );
          }
          imported.tasks += 1;
          break;
        }
        case "schema": {
          const d = record.data;
          const exists =
            storage.sql
              .exec("SELECT 1 FROM schemas WHERE id = ?", d.id)
              .toArray().length > 0;
          if (exists) {
            skipped += 1;
            break;
          }
          storage.sql.exec(
            `INSERT INTO schemas (id, name, version, description, schema, by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            d.id,
            d.name,
            d.version,
            d.description,
            d.schema,
            d.by,
            d.created_at,
          );
          imported.schemas += 1;
          break;
        }
        case "grant": {
          const d = record.data;
          if (d.id > maxGrantId) maxGrantId = d.id;
          const exists =
            storage.sql
              .exec("SELECT 1 FROM grants WHERE id = ?", d.id)
              .toArray().length > 0;
          if (exists) {
            skipped += 1;
            break;
          }
          storage.sql.exec(
            `INSERT INTO grants (id, principals, can, by, at)
             VALUES (?, ?, ?, ?, ?)`,
            d.id,
            d.principals,
            d.can,
            d.by,
            d.at,
          );
          imported.grants += 1;
          break;
        }
        case "attachment": {
          const d = record.data;
          const exists =
            storage.sql
              .exec("SELECT 1 FROM attachments WHERE id = ?", d.id)
              .toArray().length > 0;
          if (exists) {
            skipped += 1;
            break;
          }
          storage.sql.exec(
            `INSERT INTO attachments (id, name, type, size, sha256, uploaded_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            d.id,
            d.name,
            d.type,
            d.size,
            d.sha256,
            d.uploaded_by,
            d.created_at,
          );
          imported.attachments += 1;
          break;
        }
      }
    }

    // Reconcile/upsert channels counts for every channel touched by newly imported messages.
    for (const channelPath of touchedChannels) {
      const stats = storage.sql
        .exec(
          `SELECT COUNT(*) AS messages,
                  COALESCE(SUM(CASE WHEN id = thread THEN 1 ELSE 0 END), 0) AS threads,
                  COALESCE(MAX(id), 0) AS last_index
           FROM messages
           WHERE channel = ?`,
          channelPath,
        )
        .toArray()[0];
      storage.sql.exec(
        `INSERT INTO channels (path, messages, threads, last_index)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET
           messages = excluded.messages,
           threads = excluded.threads,
           last_index = excluded.last_index`,
        channelPath,
        Number(stats?.messages ?? 0),
        Number(stats?.threads ?? 0),
        Number(stats?.last_index ?? 0),
      );
    }

    // Advance ID counters so future allocations never collide with imported IDs.
    if (maxMessageId > 0) {
      const currentRow = storage.sql
        .exec("SELECT value FROM counters WHERE key = 'message'")
        .toArray()[0];
      const current = Number(currentRow?.value ?? 0);
      if (maxMessageId > current) {
        storage.sql.exec(
          `INSERT INTO counters (key, value) VALUES ('message', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          maxMessageId,
        );
      }
    }
    if (maxGrantId > 0) {
      const nextRow = storage.sql
        .exec("SELECT value FROM grants_meta WHERE key = 'next_id'")
        .toArray()[0];
      const currentNext = Number(nextRow?.value ?? 1);
      const requiredNext = maxGrantId + 1;
      const nextValue = forceReplaceGrants
        ? requiredNext
        : Math.max(currentNext, requiredNext);
      if (nextRow === undefined || nextValue !== currentNext) {
        storage.sql.exec(
          `INSERT INTO grants_meta (key, value) VALUES ('next_id', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          String(nextValue),
        );
      }
    }

    return { ok: true, imported, skipped };
  });

  return jsonResponse(result);
}

function scrubJournalPayloadForMessage(
  rawPayload: string,
  numericId: number,
): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPayload) as unknown;
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) return null;
  const targetsMessage =
    parsed.id === numericId ||
    parsed.message_id === numericId ||
    parsed.id === String(numericId);
  if (!targetsMessage) return null;

  let changed = false;
  const scrubbed: Record<string, unknown> = { ...parsed };
  for (const key of ["text", "emoji", "actor"] as const) {
    if (Object.hasOwn(scrubbed, key) && scrubbed[key] !== "") {
      scrubbed[key] = "";
      changed = true;
    }
  }
  for (const key of ["labels", "set"] as const) {
    if (Object.hasOwn(scrubbed, key)) {
      scrubbed[key] = {};
      changed = true;
    }
  }
  if (Object.hasOwn(scrubbed, "was")) {
    delete scrubbed.was;
    changed = true;
  }
  for (const key of ["unset", "mentions"] as const) {
    if (Object.hasOwn(scrubbed, key)) {
      scrubbed[key] = [];
      changed = true;
    }
  }
  if (Object.hasOwn(scrubbed, "by")) {
    const by = scrubbed.by;
    if (
      !isPlainRecord(by) ||
      by.actor !== "" ||
      by.principal !== "" ||
      by.profile !== null
    ) {
      scrubbed.by = { actor: "", principal: "", profile: null };
      changed = true;
    }
  }
  if (Object.hasOwn(scrubbed, "from") && scrubbed.from !== null) {
    scrubbed.from = null;
    changed = true;
  }
  if (Object.hasOwn(scrubbed, "origin")) {
    scrubbed.origin = null;
    changed = true;
  }
  if (Object.hasOwn(scrubbed, "result")) {
    scrubbed.result = null;
    changed = true;
  }
  if (Object.hasOwn(scrubbed, "reason")) {
    scrubbed.reason = null;
    changed = true;
  }
  if (Object.hasOwn(scrubbed, "attachments")) {
    scrubbed.attachments = [];
    changed = true;
  }
  if (Object.hasOwn(scrubbed, "links")) {
    scrubbed.links = [];
    changed = true;
  }
  return changed ? JSON.stringify(scrubbed) : null;
}

function collectPendingScheduleAttachmentIds(storage: Storage): Set<string> {
  const ids = new Set<string>();
  if (!tableExists(storage, "schedules")) return ids;
  const rows = storage.sql
    .exec("SELECT attachments FROM schedules WHERE next_ms IS NOT NULL")
    .toArray();
  for (const row of rows) {
    if (typeof row.attachments !== "string") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.attachments) as unknown;
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    for (const item of parsed) {
      if (typeof item === "string" && item.length > 0) {
        ids.add(item);
      } else if (
        isPlainRecord(item) &&
        typeof item.id === "string" &&
        item.id.length > 0
      ) {
        ids.add(item.id);
      }
    }
  }
  return ids;
}

async function handleRedactMessage(
  storage: Storage,
  rawId: string,
  request: Request,
  options: AdminHandlerOptions,
): Promise<Response> {
  initSchema(storage);
  let decodedId: string;
  try {
    decodedId = decodeURIComponent(rawId);
  } catch {
    return errorResponse(404, "message_not_found", `no message: ${rawId}`);
  }
  const numericId = parseMessageRef(decodedId);
  if (numericId === null) {
    return errorResponse(404, "message_not_found", `no message: ${decodedId}`);
  }

  const body = await readOptionalJsonObject(request);
  if (body.reason !== undefined && typeof body.reason !== "string") {
    return errorResponse(
      400,
      "invalid_request",
      "redact reason must be a string",
    );
  }
  const reason =
    typeof body.reason === "string" && body.reason.trim().length > 0
      ? body.reason.trim()
      : null;

  const nowIso = new Date((options.now ?? Date.now)()).toISOString();
  const actor = options.actor ?? "admin";

  const store = options.store ?? new BoardStore(storage, { now: () => nowIso });
  const redacted = store.together(() => {
    ensureAdminAuditTable(storage);
    const existing = storage.sql
      .exec("SELECT id, thread, deleted FROM messages WHERE id = ?", numericId)
      .toArray()[0];
    if (existing === undefined) return null;

    const attachmentIds = new Set<string>();
    if (tableExists(storage, "message_attachments")) {
      for (const row of storage.sql
        .exec(
          "SELECT attachment_id FROM message_attachments WHERE message_id = ?",
          numericId,
        )
        .toArray()) {
        attachmentIds.add(String(row.attachment_id));
      }
    }
    if (tableExists(storage, "message_link_attachments")) {
      for (const row of storage.sql
        .exec(
          "SELECT attachment_id FROM message_link_attachments WHERE message_id = ?",
          numericId,
        )
        .toArray()) {
        attachmentIds.add(String(row.attachment_id));
      }
    }

    // A redaction is a deletion first: it cancels an open task, dropping its claim,
    // and tells the feed. The scrub below then goes further than a deletion does.
    if (Number(existing.deleted) === 0) {
      const deleted = store.deleteMessage(String(numericId), { actor });
      if (!deleted.ok) {
        throw new Error(`could not delete message ${numericId} to redact it`);
      }
    }
    storage.sql.exec(
      "UPDATE messages SET text = '', labels = '{}', reactions = '{}', origin = NULL WHERE id = ?",
      numericId,
    );
    storage.sql.exec("DELETE FROM messages_fts WHERE rowid = ?", numericId);
    storage.sql.exec(
      "DELETE FROM message_attachments WHERE message_id = ?",
      numericId,
    );
    storage.sql.exec(
      "DELETE FROM message_links WHERE message_id = ?",
      numericId,
    );
    storage.sql.exec(
      "DELETE FROM message_link_attachments WHERE message_id = ?",
      numericId,
    );

    // Scrub plaintext fields from existing journal rows targeting this message.
    if (tableExists(storage, "journal")) {
      const candidateRows = storage.sql
        .exec(
          "SELECT seq, payload FROM journal WHERE payload LIKE ?",
          `%${numericId}%`,
        )
        .toArray();
      for (const row of candidateRows) {
        const scrubbed = scrubJournalPayloadForMessage(
          String(row.payload),
          numericId,
        );
        if (scrubbed !== null) {
          storage.sql.exec(
            "UPDATE journal SET payload = ? WHERE seq = ?",
            scrubbed,
            Number(row.seq),
          );
        }
      }
    }

    // Scrub sensitive plaintext fields from task_state.data if this message is a task.
    if (tableExists(storage, "task_state")) {
      const taskRow = storage.sql
        .exec("SELECT data FROM task_state WHERE message_id = ?", numericId)
        .toArray()[0];
      if (taskRow !== undefined && typeof taskRow.data === "string") {
        try {
          const parsedData = JSON.parse(taskRow.data) as unknown;
          if (isPlainRecord(parsedData)) {
            const cleaned: Record<string, unknown> = { ...parsedData };
            let mutated = false;
            for (const key of SENSITIVE_TASK_DATA_KEYS) {
              if (Object.hasOwn(cleaned, key)) {
                delete cleaned[key];
                mutated = true;
              }
            }
            if (mutated) {
              storage.sql.exec(
                "UPDATE task_state SET data = ? WHERE message_id = ?",
                JSON.stringify(cleaned),
                numericId,
              );
            }
          }
        } catch {
          // Leave malformed task_state.data untouched rather than throwing.
        }
      }
    }

    // Only delete attachments/blobs not referenced by another message OR pending schedule.
    const scheduledAttachmentIds = collectPendingScheduleAttachmentIds(storage);
    const hasAttachmentsTable = tableExists(storage, "attachments");
    const orphanAttachmentIds: string[] = [];
    for (const attId of attachmentIds) {
      if (scheduledAttachmentIds.has(attId)) continue;
      const stillInDirect =
        storage.sql
          .exec(
            "SELECT 1 FROM message_attachments WHERE attachment_id = ? LIMIT 1",
            attId,
          )
          .toArray().length > 0;
      const stillInLinks =
        storage.sql
          .exec(
            "SELECT 1 FROM message_link_attachments WHERE attachment_id = ? LIMIT 1",
            attId,
          )
          .toArray().length > 0;
      if (!stillInDirect && !stillInLinks) {
        orphanAttachmentIds.push(attId);
        if (hasAttachmentsTable) {
          storage.sql.exec("DELETE FROM attachments WHERE id = ?", attId);
        }
      }
    }

    // Record audit entry in dedicated admin_audit table (keeping public journal protocol-pure).
    storage.sql.exec(
      `INSERT INTO admin_audit (action, actor, target, detail, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      "message.redacted",
      actor,
      String(numericId),
      JSON.stringify({
        id: numericId,
        thread: Number(existing.thread),
        reason,
      }),
      nowIso,
    );

    return { orphanAttachmentIds };
  });

  if (redacted === null) {
    return errorResponse(404, "message_not_found", `no message: ${decodedId}`);
  }

  // Best-effort R2 blob cleanup OUTSIDE the synchronous storage transaction.
  if (options.blobs !== undefined && options.blobs !== null) {
    for (const attId of redacted.orphanAttachmentIds) {
      await options.blobs.delete(dataKey(attId)).catch(() => {});
    }
  }

  return jsonResponse({
    ok: true,
    id: String(numericId),
    redacted: true,
  });
}

async function handleGc(
  storage: Storage,
  request: Request,
  options: AdminHandlerOptions,
): Promise<Response> {
  const body = await readOptionalJsonObject(request);
  const gcOptions: RetentionGcOptions = {
    ...(options.now ? { nowMs: options.now() } : {}),
    ...(options.blobs !== undefined ? { blobs: options.blobs } : {}),
    ...(body.inboxRetentionMs !== undefined
      ? { inboxRetentionMs: body.inboxRetentionMs as number }
      : {}),
    ...(body.watcherRetentionMs !== undefined
      ? { watcherRetentionMs: body.watcherRetentionMs as number }
      : {}),
    ...(body.deadLetterRetentionMs !== undefined
      ? { deadLetterRetentionMs: body.deadLetterRetentionMs as number }
      : {}),
  };
  const result = await runRetentionGc(storage, gcOptions);
  return jsonResponse(result);
}

function normalizeAdminPath(pathname: string): string {
  if (pathname === "/__admin" || pathname === "/__admin/") return "/";
  if (pathname.startsWith("/__admin/"))
    return pathname.slice("/__admin".length);
  if (pathname === "/admin" || pathname === "/admin/") return "/";
  if (pathname.startsWith("/admin/")) return pathname.slice("/admin".length);
  return pathname;
}

/**
 * Durable Object core handler for `/admin/*` (and internal `/__admin/*`)
 * operational endpoints: health, dead letters, streaming NDJSON export/import,
 * irreversible message redaction, and retention garbage collection.
 */
export async function handleAdminRequest(
  storage: Storage,
  request: Request,
  options: AdminHandlerOptions = {},
): Promise<Response> {
  try {
    const url = new URL(request.url);
    const subpath = normalizeAdminPath(url.pathname);
    const method = request.method;

    if (subpath === "/health") {
      if (method !== "GET" && method !== "HEAD") {
        return errorResponse(
          405,
          "method_not_allowed",
          `method ${method} not allowed on /admin/health`,
          { allow: "GET, HEAD" },
        );
      }
      const res = handleHealth(storage, options);
      return method === "HEAD"
        ? new Response(null, { status: res.status, headers: res.headers })
        : res;
    }

    if (subpath === "/audit") {
      if (method !== "GET") {
        return errorResponse(
          405,
          "method_not_allowed",
          `method ${method} not allowed on /admin/audit`,
          { allow: "GET" },
        );
      }
      return handleListAudit(storage, url);
    }

    if (subpath === "/dead-letters") {
      if (method === "GET") return handleListDeadLetters(storage, url);
      if (method === "POST") {
        return await handleCreateDeadLetter(storage, request, options);
      }
      return errorResponse(
        405,
        "method_not_allowed",
        `method ${method} not allowed on /admin/dead-letters`,
        { allow: "GET, POST" },
      );
    }

    const retryMatch = DEAD_LETTER_RETRY_ROUTE.exec(subpath);
    if (retryMatch) {
      if (method !== "POST") {
        return errorResponse(
          405,
          "method_not_allowed",
          `method ${method} not allowed on /admin/dead-letters/:id/retry`,
          { allow: "POST" },
        );
      }
      return await handleRetryDeadLetter(
        storage,
        retryMatch[1]!,
        request,
        options,
      );
    }

    if (subpath === "/export") {
      if (method !== "GET" && method !== "HEAD") {
        return errorResponse(
          405,
          "method_not_allowed",
          `method ${method} not allowed on /admin/export`,
          { allow: "GET, HEAD" },
        );
      }
      return handleExport(storage, method === "HEAD");
    }

    if (subpath === "/import") {
      if (method !== "POST") {
        return errorResponse(
          405,
          "method_not_allowed",
          `method ${method} not allowed on /admin/import`,
          { allow: "POST" },
        );
      }
      return await handleImport(storage, request, url);
    }

    const redactMatch = MESSAGE_REDACT_ROUTE.exec(subpath);
    if (redactMatch) {
      if (method !== "POST") {
        return errorResponse(
          405,
          "method_not_allowed",
          `method ${method} not allowed on /admin/messages/:id/redact`,
          { allow: "POST" },
        );
      }
      return await handleRedactMessage(
        storage,
        redactMatch[1]!,
        request,
        options,
      );
    }

    if (subpath === "/gc") {
      if (method !== "POST") {
        return errorResponse(
          405,
          "method_not_allowed",
          `method ${method} not allowed on /admin/gc`,
          { allow: "POST" },
        );
      }
      return await handleGc(storage, request, options);
    }

    return errorResponse(404, "not_found", "unknown admin endpoint");
  } catch (error) {
    if (error instanceof HttpError) {
      return errorResponse(error.status, error.code, error.message);
    }
    return errorResponse(500, "internal", "internal admin error");
  }
}
