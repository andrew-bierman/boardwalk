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
   */
  finalizeUpload(input: {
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
      this.storage.sql.exec(
        "DELETE FROM upload_tickets WHERE id = ?",
        input.id,
      );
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
    const createdAt = this.now();
    return this.storage.transactionSync(() => {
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
