import type { Attachment } from "@vercel/board";
import type { SqlRow, Storage } from "../storage/interface.ts";

/** Persisted attachment metadata row. */
export interface AttachmentRecord {
  attachment: Attachment;
  sha256: string | null;
  uploadedBy: string | null;
  createdAt: string;
}

/** Persisted direct-upload ticket row. */
export interface UploadTicketRecord {
  id: string;
  token: string;
  name: string;
  type: string;
  size: number;
  sha256: string | null;
  uploadedBy: string;
  expiresAt: string;
  createdAt: string;
}

export type TicketVerificationResult =
  | { ok: true; ticket: UploadTicketRecord }
  | {
      ok: false;
      code:
        "upload_not_found" | "unauthorized" | "expired" | "already_uploaded";
    };

export interface AttachmentsStoreOptions {
  /** Clock for stored timestamps; defaults to real UTC ISO timestamps. */
  now?: () => string;
}

const ATTACHMENT_TABLES: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT,
    uploaded_by TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS upload_tickets (
    id TEXT PRIMARY KEY,
    token TEXT NOT NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT,
    uploaded_by TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
];

function constantTimeEquals(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const left = enc.encode(a);
  const right = enc.encode(b);
  if (left.byteLength !== right.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < left.byteLength; i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

function decodeAttachment(row: SqlRow): AttachmentRecord {
  return {
    attachment: {
      id: String(row.id),
      name: String(row.name),
      type: String(row.type),
      size: Number(row.size),
    },
    sha256:
      row.sha256 === null || row.sha256 === undefined
        ? null
        : String(row.sha256),
    uploadedBy:
      row.uploaded_by === null || row.uploaded_by === undefined
        ? null
        : String(row.uploaded_by),
    createdAt: String(row.created_at),
  };
}

function decodeTicket(row: SqlRow): UploadTicketRecord {
  return {
    id: String(row.id),
    token: String(row.token),
    name: String(row.name),
    type: String(row.type),
    size: Number(row.size),
    sha256:
      row.sha256 === null || row.sha256 === undefined
        ? null
        : String(row.sha256),
    uploadedBy: String(row.uploaded_by),
    expiresAt: String(row.expires_at),
    createdAt: String(row.created_at),
  };
}

/**
 * Durable SQLite metadata store for board attachments and direct upload tickets
 * on the single Storage seam. All SQL transactions are strictly synchronous.
 */
export class AttachmentsStore {
  private readonly storage: Storage;
  private readonly now: () => string;

  constructor(storage: Storage, options: AttachmentsStoreOptions = {}) {
    this.storage = storage;
    this.now = options.now ?? (() => new Date().toISOString());
    this.init();
  }

  private init(): void {
    this.storage.transactionSync(() => {
      for (const ddl of ATTACHMENT_TABLES) {
        this.storage.sql.exec(ddl);
      }
    });
  }

  /** Records an uploaded attachment's metadata (idempotent on duplicate id). */
  putAttachment(input: {
    id: string;
    name: string;
    type: string;
    size: number;
    sha256: string | null;
    uploadedBy: string | null;
  }): AttachmentRecord {
    const createdAt = this.now();
    return this.storage.transactionSync(() => {
      const existing = this.storage.sql
        .exec(
          "SELECT id, name, type, size, sha256, uploaded_by, created_at FROM attachments WHERE id = ?",
          input.id,
        )
        .toArray()[0];
      if (existing !== undefined) {
        return decodeAttachment(existing);
      }
      this.storage.sql.exec(
        `INSERT INTO attachments (id, name, type, size, sha256, uploaded_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        input.id,
        input.name,
        input.type,
        input.size,
        input.sha256,
        input.uploadedBy,
        createdAt,
      );
      return {
        attachment: {
          id: input.id,
          name: input.name,
          type: input.type,
          size: input.size,
        },
        sha256: input.sha256,
        uploadedBy: input.uploadedBy,
        createdAt,
      };
    });
  }

  /**
   * Atomically publishes an uploaded attachment and deletes its direct-upload
   * ticket in a single transaction so the ticket cannot overwrite live bytes later.
   *
   * The ticket row is the claim on the uploaded bytes: an attachment is only
   * published while it still exists. Once the row is gone and nothing was
   * published (the ticket expired and was reaped, its bytes deleted or about
   * to be), this answers null rather than publish an attachment with no bytes.
   * An upload already published answers its existing attachment.
   */
  finalizeUpload(input: {
    id: string;
    name: string;
    type: string;
    size: number;
    sha256: string | null;
    uploadedBy: string | null;
  }): AttachmentRecord | null {
    const createdAt = this.now();
    return this.storage.transactionSync(() => {
      const existing = this.storage.sql
        .exec(
          "SELECT id, name, type, size, sha256, uploaded_by, created_at FROM attachments WHERE id = ?",
          input.id,
        )
        .toArray()[0];
      const held = this.storage.sql
        .exec("SELECT 1 FROM upload_tickets WHERE id = ?", input.id)
        .toArray();
      this.storage.sql.exec(
        "DELETE FROM upload_tickets WHERE id = ?",
        input.id,
      );
      if (existing !== undefined) {
        return decodeAttachment(existing);
      }
      if (held.length === 0) return null;
      this.storage.sql.exec(
        `INSERT INTO attachments (id, name, type, size, sha256, uploaded_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        input.id,
        input.name,
        input.type,
        input.size,
        input.sha256,
        input.uploadedBy,
        createdAt,
      );
      return {
        attachment: {
          id: input.id,
          name: input.name,
          type: input.type,
          size: input.size,
        },
        sha256: input.sha256,
        uploadedBy: input.uploadedBy,
        createdAt,
      };
    });
  }

  /** Reads an attachment's metadata by id, or null if absent. */
  getAttachment(id: string): AttachmentRecord | null {
    const row = this.storage.sql
      .exec(
        "SELECT id, name, type, size, sha256, uploaded_by, created_at FROM attachments WHERE id = ?",
        id,
      )
      .toArray()[0];
    return row === undefined ? null : decodeAttachment(row);
  }

  /** Records a direct upload ticket before the client PUTs bytes. */
  createTicket(input: {
    id: string;
    token: string;
    name: string;
    type: string;
    size: number;
    sha256: string | null;
    uploadedBy: string;
    expiresAt: string;
  }): UploadTicketRecord {
    return this.storage.transactionSync(() => this.insertTicket(input));
  }

  /** Inserts a ticket row; the caller owns the surrounding transaction. */
  private insertTicket(input: {
    id: string;
    token: string;
    name: string;
    type: string;
    size: number;
    sha256: string | null;
    uploadedBy: string;
    expiresAt: string;
  }): UploadTicketRecord {
    const createdAt = this.now();
    this.storage.sql.exec(
      `INSERT INTO upload_tickets (id, token, name, type, size, sha256, uploaded_by, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.id,
      input.token,
      input.name,
      input.type,
      input.size,
      input.sha256,
      input.uploadedBy,
      input.expiresAt,
      createdAt,
    );
    return { ...input, createdAt };
  }

  /**
   * Records a direct upload ticket only while `uploadedBy` holds fewer than
   * `cap` unexpired tickets, counting and inserting in one transaction. When
   * the cap is reached nothing is written and the earliest expiry among the
   * live tickets is returned so the caller can say when to retry.
   *
   * The count filters on `uploaded_by` without an index; the cap plus expiry
   * reaping keep the table small enough that a scan stays cheap.
   */
  createTicketWithinCap(
    input: {
      id: string;
      token: string;
      name: string;
      type: string;
      size: number;
      sha256: string | null;
      uploadedBy: string;
      expiresAt: string;
    },
    cap: number,
    nowMs: number = Date.parse(this.now()),
  ):
    | { ok: true; ticket: UploadTicketRecord }
    | { ok: false; live: number; earliestExpiresAt: string | null } {
    const nowIso = new Date(nowMs).toISOString();
    return this.storage.transactionSync(() => {
      const row = this.storage.sql
        .exec(
          `SELECT COUNT(*) AS live, MIN(expires_at) AS earliest
             FROM upload_tickets
            WHERE uploaded_by = ? AND expires_at > ?`,
          input.uploadedBy,
          nowIso,
        )
        .toArray()[0];
      const live = Number(row?.live ?? 0);
      if (live >= cap) {
        const earliest = row?.earliest;
        return {
          ok: false as const,
          live,
          earliestExpiresAt:
            earliest === null || earliest === undefined
              ? null
              : String(earliest),
        };
      }
      return { ok: true as const, ticket: this.insertTicket(input) };
    });
  }

  /**
   * Removes up to `limit` expired direct upload tickets held by `uploadedBy`
   * in one transaction, oldest first, and returns the ids whose bytes were
   * never published as an attachment: any blob behind one of those is now an
   * orphan the caller deletes. Because the row goes first, a late finish for a
   * reaped ticket finds nothing to publish and can never outlive its bytes.
   */
  reapExpiredTickets(
    uploadedBy: string,
    limit: number,
    nowMs: number = Date.parse(this.now()),
  ): string[] {
    const nowIso = new Date(nowMs).toISOString();
    return this.storage.transactionSync(() => {
      const expired = this.storage.sql
        .exec(
          `SELECT t.id AS id,
                  EXISTS (SELECT 1 FROM attachments a WHERE a.id = t.id) AS finalized
             FROM upload_tickets t
            WHERE t.uploaded_by = ? AND t.expires_at <= ?
            ORDER BY t.expires_at ASC
            LIMIT ?`,
          uploadedBy,
          nowIso,
          limit,
        )
        .toArray();
      const orphaned: string[] = [];
      for (const row of expired) {
        const id = String(row.id);
        this.storage.sql.exec("DELETE FROM upload_tickets WHERE id = ?", id);
        if (Number(row.finalized) === 0) orphaned.push(id);
      }
      return orphaned;
    });
  }

  /** Reads a direct upload ticket by id, or null if absent. */
  getTicket(id: string): UploadTicketRecord | null {
    const row = this.storage.sql
      .exec(
        "SELECT id, token, name, type, size, sha256, uploaded_by, expires_at, created_at FROM upload_tickets WHERE id = ?",
        id,
      )
      .toArray()[0];
    return row === undefined ? null : decodeTicket(row);
  }

  /** Verifies a direct upload ticket id + token + expiry using constant-time token comparison. */
  verifyTicket(
    id: string,
    token: string,
    nowMs: number = Date.parse(this.now()),
  ): TicketVerificationResult {
    if (this.getAttachment(id) !== null) {
      return { ok: false, code: "already_uploaded" };
    }
    const ticket = this.getTicket(id);
    if (ticket === null) return { ok: false, code: "upload_not_found" };
    if (!constantTimeEquals(ticket.token, token)) {
      return { ok: false, code: "unauthorized" };
    }
    const expiresMs = Date.parse(ticket.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
      return { ok: false, code: "expired" };
    }
    return { ok: true, ticket };
  }

  /**
   * Lists the channels of all non-deleted messages that carry `attachmentId`
   * either directly or inside a link snapshot file.
   */
  channelsWithAttachment(attachmentId: string): string[] {
    const tables = new Set(
      this.storage.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('messages', 'message_attachments', 'message_link_attachments')",
        )
        .toArray()
        .map((row) => String(row.name)),
    );
    if (!tables.has("messages")) return [];
    const channels = new Set<string>();
    if (tables.has("message_attachments")) {
      const direct = this.storage.sql
        .exec(
          `SELECT DISTINCT m.channel
             FROM message_attachments ma
             JOIN messages m ON m.id = ma.message_id
            WHERE ma.attachment_id = ? AND m.deleted = 0`,
          attachmentId,
        )
        .toArray();
      for (const row of direct) channels.add(String(row.channel));
    }
    if (tables.has("message_link_attachments")) {
      const linked = this.storage.sql
        .exec(
          `SELECT DISTINCT m.channel
             FROM message_link_attachments la
             JOIN messages m ON m.id = la.message_id
            WHERE la.attachment_id = ? AND m.deleted = 0`,
          attachmentId,
        )
        .toArray();
      for (const row of linked) channels.add(String(row.channel));
    }
    return [...channels];
  }
}
