import {
  HttpError,
  type Attachment,
  type BoardBinding,
  type Caller,
  type LinkView,
  type Protocol,
  type ProtocolMethods,
  type UploadTicket,
} from "@vercel/board";
import { accessOf } from "./events.ts";
import { dataKey, sha256Hex, type BlobStore } from "../storage/blob.ts";
import type {
  AttachmentRecord,
  AttachmentsStore,
} from "../store/attachments-store.ts";
import type { BoardStore } from "../store/store.ts";

/** Maximum bytes for a single direct POST `/attachments` upload (4 MB). */
export const ATTACHMENT_BYTES_MAX = 4 * 1024 * 1024;
/** Maximum bytes for a presigned/direct PUT `/uploads/:ticket` upload (100 MB). */
export const DIRECT_UPLOAD_BYTES_MAX = 100 * 1024 * 1024;
/** Direct upload ticket lifetime (30 minutes). */
export const DIRECT_UPLOAD_TTL_MS = 30 * 60 * 1000;
/** Maximum unexpired direct-upload tickets one principal may hold at once. */
export const UPLOAD_TICKETS_LIVE_MAX = 32;
/** Expired tickets reaped per `uploadStart` call, bounding the extra work. */
const UPLOAD_TICKETS_REAP_BATCH = 64;
/** Maximum files carried by one message (direct attachments + link snapshot files). */
export const MESSAGE_ATTACHMENTS_MAX = 10;

const INVISIBLE_FORMAT = /[\p{Cf}\u2028\u2029]/u;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
const ATTACHMENT_ID = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const SHA256_BASE64 = /^[A-Za-z0-9+/]{43}=$/;

export { sha256Hex };

export interface AttachmentsRoutesOptions {
  binding?: () => BoardBinding | null;
  /** Optional explicit public base URL for direct upload tickets. */
  uploadBaseUrl?: string;
  /** Clock in ms; defaults to Date.now(). */
  now?: () => number;
  /**
   * Unexpired direct-upload tickets one principal may hold at once; defaults
   * to `UPLOAD_TICKETS_LIVE_MAX`.
   */
  maxLiveUploadTickets?: number;
}

export type SyncImportLinkInput = NonNullable<
  Extract<Protocol["syncImport"]["input"], { op: "post" }>["links"]
>[number];

export type AttachmentsRoutes = Pick<
  ProtocolMethods,
  "upload" | "attachment" | "uploadStart" | "uploadFinish"
> & {
  /** Authorizes an attachment download and confirms blob existence via HEAD without opening a stream. */
  attachmentMeta(
    caller: Caller,
    input: { id: string },
  ): Promise<{ attachment: Attachment }>;
  resolveAttachments(
    caller: Caller,
    ids: readonly string[] | undefined,
  ): Attachment[];
  resolveLinks(
    caller: Caller,
    links: readonly SyncImportLinkInput[] | undefined,
    carriedCount: number,
    boardStore: BoardStore,
  ): LinkView[] | undefined;
};

/** Mirrors `selfIdentity` from `threads.ts` for consistent principal ownership across all caller kinds. */
export function principalIdOf(caller: Caller): string {
  if ("identity" in caller) return caller.identity.principal.id;
  const via = caller.origin.via;
  if (via?.kind === "watcher") return `board:watch:${caller.self}`;
  if (via?.kind === "middleware") return "board:middleware";
  if (via?.kind === "engine") return "board:sync";
  return caller.self === null ? "board:client" : `board:client:${caller.self}`;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** 128 random bits, base64url, never starting with `-` (which CLIs read as a flag). */
function generateAttachmentId(): string {
  const buf = new Uint8Array(16);
  for (;;) {
    crypto.getRandomValues(buf);
    const id = toBase64Url(buf);
    if (!id.startsWith("-")) return id;
  }
}

/** 256 random bits, base64url, for direct-upload authorization headers. */
function generateUploadToken(): string {
  const buf = new Uint8Array(32);
  crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

/**
 * Validates and normalizes an optional SHA-256 digest to 64 lowercase hex chars.
 * Accepts 64 lowercase hex chars or standard 44-char base64 SHA-256 (per Board's UploadStartBody).
 */
export function normalizeSha256(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  if (SHA256_HEX.test(raw)) return raw;
  if (SHA256_BASE64.test(raw)) {
    const binary = atob(raw);
    if (binary.length === 32) {
      let hex = "";
      for (let i = 0; i < binary.length; i++) {
        hex += binary.charCodeAt(i).toString(16).padStart(2, "0");
      }
      return hex;
    }
  }
  throw new HttpError(
    400,
    "invalid_request",
    "sha256 must be a 64-character lowercase hex or base64 SHA-256 digest",
  );
}

/** Strips ASCII control characters (0x00-0x1F, 0x7F) from a filename segment. */
function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += input[i]!;
  }
  return out;
}

/** Sanitizes an uploaded filename and refuses dotfiles or invisible formatting chars. */
export function uploadName(name: string | null): string {
  const segment = (name ?? "").split(/[\\/]/).pop() ?? "";
  const cleaned = stripControlChars(segment).trim().slice(0, 255);
  const named = cleaned.length > 0 ? cleaned : "file";
  if (named.startsWith(".")) {
    throw new HttpError(
      400,
      "invalid_attachment",
      `attachment names can't start with a dot: ${JSON.stringify(named)}`,
    );
  }
  if (INVISIBLE_FORMAT.test(named)) {
    throw new HttpError(
      400,
      "invalid_attachment",
      `attachment names can't hold invisible formatting characters: ${JSON.stringify(named)}`,
    );
  }
  return named;
}

/** Normalizes a MIME type header, falling back to `application/octet-stream`. */
export function mediaType(type: string | null): string {
  const value = (type ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return value.length <= 255 && MEDIA_TYPE.test(value)
    ? value
    : "application/octet-stream";
}

function attachmentNotFound(id: string): HttpError {
  return new HttpError(404, "attachment_not_found", `no attachment: ${id}`);
}

function noFiles(): HttpError {
  return new HttpError(501, "no_files", "this board keeps no files");
}

export function createAttachmentsRoutes(
  store: AttachmentsStore,
  blobs: BlobStore | null,
  options: AttachmentsRoutesOptions = {},
): AttachmentsRoutes {
  const now = options.now ?? (() => Date.now());
  const maxLiveUploadTickets =
    options.maxLiveUploadTickets ?? UPLOAD_TICKETS_LIVE_MAX;

  /**
   * Drops a principal's expired upload tickets so abandoned ones do not pile
   * up between retention sweeps. The rows go first, in one transaction, and
   * only then the bytes behind the ones never published: a finish racing this
   * finds no ticket and answers not-found instead of publishing an attachment
   * whose bytes are being deleted. A blob delete that fails leaves an orphan
   * blob, never a broken attachment.
   */
  const reapExpiredTickets = async (
    storeBlobs: BlobStore,
    principalId: string,
  ): Promise<void> => {
    const orphaned = store.reapExpiredTickets(
      principalId,
      UPLOAD_TICKETS_REAP_BATCH,
      now(),
    );
    for (const id of orphaned) {
      await storeBlobs.delete(dataKey(id)).catch(() => {});
    }
  };

  const requireBlobs = (): BlobStore => {
    if (blobs === null) throw noFiles();
    return blobs;
  };

  const isReadable = (
    caller: Caller,
    id: string,
    uploadedBy: string | null,
  ): boolean => {
    const access = accessOf(caller);
    if (access.readsAll) return true;
    if (uploadedBy !== null && uploadedBy === principalIdOf(caller))
      return true;
    const channels = store.channelsWithAttachment(id);
    return channels.some((channel) => access.readable(channel));
  };

  const resolveAttachments = (
    caller: Caller,
    ids: readonly string[] | undefined,
  ): Attachment[] => {
    if (ids === undefined || ids.length === 0) return [];
    requireBlobs();
    const unique = [...new Set(ids)];
    if (unique.length > MESSAGE_ATTACHMENTS_MAX) {
      throw new HttpError(
        400,
        "invalid_request",
        `attachments: a message carries at most ${MESSAGE_ATTACHMENTS_MAX}`,
      );
    }
    return unique.map((id) => {
      if (!ATTACHMENT_ID.test(id)) throw attachmentNotFound(id);
      const record = store.getAttachment(id);
      if (record === null) throw attachmentNotFound(id);
      if (!isReadable(caller, id, record.uploadedBy)) {
        throw attachmentNotFound(id);
      }
      return record.attachment;
    });
  };

  const resolveLinks = (
    caller: Caller,
    links: readonly SyncImportLinkInput[] | undefined,
    carriedCount: number,
    boardStore: BoardStore,
  ): LinkView[] | undefined => {
    if (links === undefined) return undefined;
    const access = accessOf(caller);
    const copiedIds = [
      ...new Set(
        links.flatMap(
          (link) =>
            link.snapshot?.files.flatMap((file) =>
              file.attachment !== undefined ? [file.attachment] : [],
            ) ?? [],
        ),
      ),
    ];
    if (carriedCount + copiedIds.length > MESSAGE_ATTACHMENTS_MAX) {
      throw new HttpError(
        400,
        "invalid_request",
        `links: a message carries at most ${MESSAGE_ATTACHMENTS_MAX} files, its links' among them`,
      );
    }
    const storedMap = new Map<string, Attachment>(
      resolveAttachments(caller, copiedIds).map((att) => [att.id, att]),
    );

    return links.map((input): LinkView => {
      const snapshot =
        input.snapshot === null
          ? null
          : {
              author: input.snapshot.author,
              text: input.snapshot.text,
              createdAt: input.snapshot.createdAt,
              files: input.snapshot.files.map((file) => {
                if (file.attachment === undefined) {
                  return { name: file.name, url: file.url };
                }
                const resolved = storedMap.get(file.attachment);
                return resolved === undefined
                  ? { name: file.name, url: file.url }
                  : { name: file.name, url: file.url, attachment: resolved };
              }),
            };

      if (input.message !== null) {
        const read = boardStore.getMessage(input.message);
        if (
          read.ok &&
          !read.value.deleted &&
          access.readable(read.value.channel)
        ) {
          const found = read.value;
          return {
            url: input.url,
            message: found.id,
            unavailable: null,
            snapshot: {
              author:
                found.author?.name ?? found.author?.handle ?? found.by.actor,
              text: found.text,
              createdAt: found.createdAt,
              files: found.attachments.map((att) => ({
                name: att.name,
                url: null,
              })),
            },
          };
        }
      }

      return {
        url: input.url,
        message: null,
        unavailable: input.unavailable,
        snapshot,
      };
    });
  };

  return {
    resolveAttachments,
    resolveLinks,

    async upload(caller, input): Promise<Protocol["upload"]["output"]> {
      const storeBlobs = requireBlobs();
      const access = accessOf(caller);
      if (!access.anywhere("post") && !access.anywhere("sync")) {
        throw new HttpError(
          403,
          "forbidden",
          "this token can't post anywhere, so it can't upload",
        );
      }
      if (input.data.byteLength === 0) {
        throw new HttpError(400, "invalid_request", "the file is empty");
      }
      if (input.data.byteLength > ATTACHMENT_BYTES_MAX) {
        throw new HttpError(
          413,
          "too_large",
          `attachments are at most ${ATTACHMENT_BYTES_MAX / 1024 / 1024} MB`,
        );
      }
      const name = uploadName(input.name);
      const type = mediaType(input.type);
      const id = generateAttachmentId();
      const sha256 = await sha256Hex(input.data);
      await storeBlobs.put(dataKey(id), input.data, type, {
        sha256,
        maxBytes: ATTACHMENT_BYTES_MAX,
      });
      let record: AttachmentRecord;
      try {
        record = store.putAttachment({
          id,
          name,
          type,
          size: input.data.byteLength,
          sha256,
          uploadedBy: principalIdOf(caller),
        });
      } catch (error) {
        // No row names these bytes (a full database, say), so nothing would ever
        // find or delete them again.
        await storeBlobs.delete(dataKey(id)).catch(() => {});
        throw error;
      }
      return { attachment: record.attachment };
    },

    async attachmentMeta(caller, { id }): Promise<{ attachment: Attachment }> {
      const storeBlobs = requireBlobs();
      if (!ATTACHMENT_ID.test(id)) throw attachmentNotFound(id);
      const record = store.getAttachment(id);
      if (record === null) throw attachmentNotFound(id);
      if (!isReadable(caller, id, record.uploadedBy)) {
        throw attachmentNotFound(id);
      }
      const head = await storeBlobs.head(dataKey(id));
      if (head === null) throw attachmentNotFound(id);
      return { attachment: record.attachment };
    },

    async attachment(
      caller,
      { id },
    ): Promise<Protocol["attachment"]["output"]> {
      const storeBlobs = requireBlobs();
      if (!ATTACHMENT_ID.test(id)) throw attachmentNotFound(id);
      const record = store.getAttachment(id);
      if (record === null) throw attachmentNotFound(id);
      if (!isReadable(caller, id, record.uploadedBy)) {
        throw attachmentNotFound(id);
      }
      const found = await storeBlobs.get(dataKey(id));
      if (found === null) throw attachmentNotFound(id);
      return {
        attachment: record.attachment,
        data: found.data,
      };
    },

    async uploadStart(caller, input): Promise<UploadTicket> {
      const storeBlobs = requireBlobs();
      const access = accessOf(caller);
      if (!access.anywhere("post") && !access.anywhere("sync")) {
        throw new HttpError(
          403,
          "forbidden",
          "this token can't post anywhere, so it can't upload",
        );
      }
      if (
        typeof input.size !== "number" ||
        !Number.isInteger(input.size) ||
        input.size <= 0
      ) {
        throw new HttpError(
          400,
          "invalid_request",
          "size must be a positive integer",
        );
      }
      if (input.size > DIRECT_UPLOAD_BYTES_MAX) {
        throw new HttpError(
          413,
          "too_large",
          `direct uploads are at most ${DIRECT_UPLOAD_BYTES_MAX / 1024 / 1024} MB`,
        );
      }
      const name = uploadName(input.name ?? null);
      const type = mediaType(input.type ?? null);
      const sha256 = normalizeSha256(input.sha256);
      const principalId = principalIdOf(caller);
      await reapExpiredTickets(storeBlobs, principalId);
      const id = generateAttachmentId();
      const token = generateUploadToken();
      const nowMs = now();
      const expiresAt = new Date(nowMs + DIRECT_UPLOAD_TTL_MS).toISOString();
      const created = store.createTicketWithinCap(
        {
          id,
          token,
          name,
          type,
          size: input.size,
          sha256,
          uploadedBy: principalId,
          expiresAt,
        },
        maxLiveUploadTickets,
        nowMs,
      );
      if (!created.ok) {
        const earliestMs =
          created.earliestExpiresAt === null
            ? Number.NaN
            : Date.parse(created.earliestExpiresAt);
        const retryAfter = Number.isFinite(earliestMs)
          ? Math.max(1, Math.ceil((earliestMs - nowMs) / 1000))
          : Math.ceil(DIRECT_UPLOAD_TTL_MS / 1000);
        throw new HttpError(
          429,
          "too_many_uploads",
          `you have ${created.live} unfinished uploads; finish one or wait for it to expire before starting another`,
          { retryAfter },
        );
      }
      const base = (
        options.uploadBaseUrl ??
        options.binding?.()?.url() ??
        ""
      ).replace(/\/+$/, "");
      const url = base.length > 0 ? `${base}/uploads/${id}` : `/uploads/${id}`;
      return {
        id,
        url,
        headers: {
          "x-upload-token": token,
          "content-type": type,
        },
        expiresAt,
      };
    },

    async uploadFinish(
      caller,
      { id },
    ): Promise<Protocol["uploadFinish"]["output"]> {
      const storeBlobs = requireBlobs();
      const principalId = principalIdOf(caller);
      if (!ATTACHMENT_ID.test(id)) {
        throw new HttpError(404, "upload_not_found", `no upload: ${id}`);
      }
      const existing = store.getAttachment(id);
      if (existing !== null && existing.uploadedBy === principalId) {
        return { attachment: existing.attachment };
      }
      const ticket = store.getTicket(id);
      if (ticket === null || ticket.uploadedBy !== principalId) {
        throw new HttpError(404, "upload_not_found", `no upload: ${id}`);
      }
      const stored = await storeBlobs.head(dataKey(id));
      if (stored === null) {
        throw new HttpError(
          409,
          "not_uploaded",
          `nothing's been uploaded for ${id} yet: PUT the file to its URL first`,
        );
      }
      if (stored.size !== ticket.size) {
        throw new HttpError(
          400,
          "size_mismatch",
          `the store has ${stored.size} bytes for ${id}, but its upload said ${ticket.size}`,
        );
      }
      const record = store.finalizeUpload({
        id: ticket.id,
        name: ticket.name,
        type: ticket.type,
        size: stored.size,
        sha256: ticket.sha256,
        uploadedBy: ticket.uploadedBy,
      });
      if (record === null) {
        // The ticket expired and was reaped while the bytes were being checked.
        throw new HttpError(404, "upload_not_found", `no upload: ${id}`);
      }
      return { attachment: record.attachment };
    },
  };
}
