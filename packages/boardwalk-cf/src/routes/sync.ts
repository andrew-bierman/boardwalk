/**
 * The sync routes: platform writes imported as their platform authors (through
 * the importer's registration), the records that map platform ids to board
 * ones, delivery receipts, and the inbox with its once-only, in-order leases —
 * all platform-less: nothing here reaches a real platform, and the source
 * routes answer the refusal a board with no sync of its own owes.
 *
 * Access follows the verified caller the protocol hands each method: sync
 * writes hold to the `sync` permission in the channel they land in, and the
 * records they keep are refused outright to a caller narrowed with
 * `x-board-can` — those are its project's sync's to make.
 */
import {
  HttpError,
  type Attachment,
  type BoardBinding,
  type Caller,
  type LeasedSourceEvent,
  type LinkView,
  type ProtocolMethods,
  type SourceEvent,
  type SourceJoin,
  type SourceRead,
  type SyncCopiesView,
  type SyncFindView,
  type SyncThreadView,
  type SyncedView,
  type ThreadView,
} from "@vercel/board";
import { createHash } from "node:crypto";
import { AUTHOR_LABEL_PREFIX, isAuthorLabel } from "../model/labels.ts";

/** How many labels one label write may check, as the label route bounds it. */
const LABEL_CONDITIONS_MAX = 16;

import { messageRef, parseMessageRef } from "../model/messages.ts";
import type { JsonValue, StoreRefusal } from "../model/types.ts";
import type { BoardStore } from "../store/store.ts";
import type { SyncEntry, SyncStore, SyncRefusal } from "../store/sync-store.ts";
import type { SyncImportLinkInput } from "./attachments.ts";
import {
  badRequest,
  forbidden,
  identityOf,
  notFound,
  type RouteIdentity,
} from "./watchers.ts";

/** The longest inbox event id a board takes, per the protocol. */
const INBOX_EVENT_ID_MAX = 300;
/** At most this many events one push holds. */
const INBOX_BATCH_MAX = 50;
/** The page an inbox pull hands out without a limit. */
const INBOX_LIMIT_DEFAULT = 10;
/** The page the debug read answers without a limit. */
const INBOX_LIST_DEFAULT = 50;
const PAGE_LIMIT_MAX = 500;
/** The longest text a message holds, per the protocol. */
const MESSAGE_TEXT_MAX = 10_000;

/** Where a sync's own copy of a platform id lives in the client-id space. */
function importId(principalId: string, id: string): string {
  const hash = createHash("sha256")
    .update(`board-sync\u001f${id}`)
    .digest("hex")
    .slice(0, 32);
  return `sync:${principalId}:${hash}`;
}

/**
 * A platform user's handle as a principal's sync imported them: the
 * principal's name, then theirs, typable — `run/conformance`, at most 128
 * characters — so board mention syntax can reach it.
 */
function importedHandle(
  principalHandle: string,
  author: {
    handle: string;
    id: string;
  },
): string {
  const typable = (value: string): string | null => {
    const normalized = value
      .normalize("NFKD")
      .replace(/\p{M}+/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-");
    const trimmed = normalized.replace(/^[-._]+/, "").replace(/[-._]+$/, "");
    return trimmed.length > 0 ? trimmed : null;
  };
  const part =
    typable(author.handle) ??
    typable(author.id.slice(author.id.indexOf(":") + 1)) ??
    "user";
  const room = 128 - principalHandle.length - 1;
  return `${principalHandle}/${part.length <= room ? part : part.slice(0, Math.max(room, 1)).replace(/^[-._]+/, "")}`;
}

/** Who a platform user acts through: the principal that imported them. */
function viaOf(identity: RouteIdentity): {
  name: string;
  environment: string | null;
} {
  const environment =
    /^vercel:project:[^:]+:([^:]+)$/.exec(identity.principalId)?.[1] ?? null;
  const suffix = `@${environment}`;
  const name =
    environment !== null &&
    identity.principalHandle.endsWith(suffix) &&
    identity.principalHandle.length > suffix.length
      ? identity.principalHandle.slice(0, -suffix.length)
      : identity.principalHandle;
  return { name, environment };
}

/** A platform user's display card, as an imported message's author carries it. */
function externalCard(
  identity: RouteIdentity,
  author: {
    id: string;
    handle: string;
    name: string;
    avatar: string | null;
    person?: string | null;
  },
  platform: string,
): {
  kind: "external";
  handle: string;
  name: string;
  avatar: string | null;
  via: { name: string; environment: string | null };
  platform: string;
  person?: string;
} {
  return {
    kind: "external",
    handle: importedHandle(identity.principalHandle, author),
    name: author.name,
    avatar: author.avatar,
    via: viaOf(identity),
    platform,
    ...(typeof author.person === "string" && author.person.length > 0
      ? { person: author.person }
      : {}),
  };
}

/**
 * `@[<key>:…], named under its key, becomes `@[<principal>+<key>:…]` on the
 * board. Mentions stay as they came where the longer ids would take the text
 * past what a message holds.
 */
function renameMentions(
  text: string,
  keys: readonly string[],
  principalId: string,
): string {
  const named = text.replace(/@\[([^\]\n]+)\]/g, (whole, token: string) =>
    keys.some((key) => token.startsWith(`${key}:`))
      ? `@[${principalId}+${token}]`
      : whole,
  );
  return named.length > MESSAGE_TEXT_MAX ? text : named;
}

/** Platform locations an import names must start under the sync key it came through. */
/**
 * How a platform thread's lifecycle root names itself as an origin message. A
 * delete of one that was never imported leaves no trace behind.
 */
const LIFECYCLE_ROOT_PREFIX = "root:";

function ensureOriginKey(
  locations: readonly (string | null | undefined)[],
  from: string,
): void {
  for (const location of locations) {
    if (
      location !== null &&
      location !== undefined &&
      !location.startsWith(`${from}:`)
    ) {
      throw badRequest(
        `an import's platform locations belong to its sync key: ${location} isn't ${from}'s`,
      );
    }
  }
}

function limitOf(
  limit: number | undefined,
  fallback: number,
  max: number,
): number {
  if (limit === undefined) return fallback;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw badRequest(
      `limit must be a whole number of at least 1, got ${String(limit)}`,
    );
  }
  return Math.min(limit, max);
}

/** The typed refusals the board store answers, as the protocol's exact error. */
function storeRefusalToError(refusal: StoreRefusal): HttpError {
  switch (refusal.code) {
    case "not_found":
      return notFound("message_not_found", "message not found: that id");
    case "invalid_cursor":
      return badRequest(
        "that cursor isn't one this board gave out",
        "invalid_cursor",
      );
    case "too_large":
      return badRequest(
        `that payload is too large to store (${refusal.bytes} > ${refusal.limit} bytes)`,
        "too_large",
      );
    case "reserved_label":
    case "invalid_label":
      return badRequest(
        refusal.code === "reserved_label"
          ? `${refusal.label} is a reserved prefix: board.* is Board's, and this backend's own namespace is refused too`
          : `${JSON.stringify(refusal.label)} isn't a label this board can store`,
        refusal.code,
      );
    case "invalid_needs":
      return badRequest(
        "that's not a task this board can wait for",
        "invalid_needs",
      );
    case "newer_message":
      return new HttpError(
        409,
        "newer_message",
        `${refusal.newer} came after it`,
      );
    case "label_conflict":
      return new HttpError(
        409,
        "label_conflict",
        `${refusal.label} isn't as the write said`,
      );
    case "revision_conflict":
      return new HttpError(
        409,
        "revision_conflict",
        `the message moved past revision ${refusal.revision}`,
      );
    case "task_claimed":
      return new HttpError(409, "task_claimed", "someone holds the task");
    case "claim_lost":
      return new HttpError(409, "claim_lost", "the claim is over");
    case "task_finished":
      return new HttpError(409, "task_finished", "the task is finished");
    case "duplicate_id":
      return new HttpError(
        409,
        "duplicate_id",
        "that id was already used for a different write",
      );
    case "already_a_task":
      return new HttpError(
        409,
        "already_a_task",
        "that thread is a task already",
      );
    case "channel_not_found":
      return notFound("channel_not_found", `no channel ${refusal.path}`);
    case "channel_exists":
      return new HttpError(
        409,
        "channel_exists",
        `${refusal.path} is a channel already`,
      );
  }
}

function locationRefusal(refusal: SyncRefusal): HttpError {
  switch (refusal.code) {
    case "already_synced":
      return new HttpError(409, "already_synced", refusal.detail);
    case "not_synced":
      return new HttpError(409, "not_synced", refusal.detail);
    case "not_a_target":
      return badRequest(refusal.detail, "not_a_target");
    case "wrong_key":
      return forbidden(refusal.detail);
    case "bad_external":
      return badRequest(refusal.detail);
    case "too_large":
      return badRequest(
        `that payload is too large to store (${refusal.bytes} > ${refusal.limit} bytes)`,
        "too_large",
      );
    case "bad_watcher":
      return badRequest(
        `watch ${refusal.watcher}: ${refusal.reason}`,
        "bad_watcher",
      );
    case "inbox_full":
      return new HttpError(
        429,
        "inbox_full",
        `the ${refusal.key} inbox holds ${refusal.limit} unacked events already: push again once its sync has pulled some`,
      );
    case "not_found":
      return notFound("message_not_found", "message not found: that id");
  }
}

/** The board's own sync entries, once board() has bound the backend. */
function ownSyncKeys(binding: () => BoardBinding | null): readonly string[] {
  return (binding()?.sync ?? []).map((entry) => entry.key);
}

// ---------------------------------------------------------------------------

export interface SyncRoutesOptions {
  /** The board binding, once board() hands it over. Null until then. */
  binding?: () => BoardBinding | null;
  /** Resolves attachment IDs on imported messages. */
  resolveAttachments?: (
    caller: Caller,
    ids: readonly string[] | undefined,
  ) => Attachment[];
  /** Resolves imported links and any copied snapshot file attachments. */
  resolveLinks?: (
    caller: Caller,
    links: readonly SyncImportLinkInput[] | undefined,
    carriedCount: number,
    boardStore: BoardStore,
  ) => LinkView[] | undefined;
}

export type SyncRoutes = Pick<
  ProtocolMethods,
  | "syncImport"
  | "syncReceipt"
  | "syncThread"
  | "syncFind"
  | "syncCopies"
  | "inboxPush"
  | "inboxNext"
  | "inboxAck"
  | "inbox"
  | "readSource"
  | "joinSource"
  | "synced"
  | "linked"
>;

export function createSyncRoutes(
  store: BoardStore,
  sync: SyncStore,
  options: SyncRoutesOptions = {},
): SyncRoutes {
  const binding = options.binding ?? ((): BoardBinding | null => null);

  /** Every sync route's gate: sync somewhere, and records stay unnarrowed. */
  const needSync = (
    identity: RouteIdentity,
    what: string,
    records: boolean,
  ): void => {
    if (!identity.access.anywhere("sync")) {
      throw forbidden(`this token can't ${what}: it needs sync`);
    }
    if (records && identity.narrowed) {
      throw forbidden(
        `this token is narrowed with x-board-can, so it can't ${what}: that's its project's sync's job`,
      );
    }
  };

  /** The sync entries the caller registered here. */
  const entriesOf = (identity: RouteIdentity): SyncEntry[] =>
    sync.registrationOf(identity.principalId)?.sync ?? [];

  return {
    /** A platform's write as its platform author, idempotent per platform event. */
    async syncImport(caller, body): Promise<{ message: string | null }> {
      const identity = identityOf(caller);
      needSync(identity, "import", true);
      const entries = entriesOf(identity);
      const entry = entries.find((one) => one.key === body.from);
      if (entry === undefined) {
        throw forbidden(
          `this token doesn't sync ${body.from} here: its board registers its sync entries`,
        );
      }
      const actorId = `${identity.principalId}+${body.author.id}`;
      const card = externalCard(identity, body.author, entry.platform);
      const authorBlob = {
        by: {
          actor: actorId,
          principal: identity.principalId,
          profile: body.author.id,
        },
        view: card,
      } as const;

      if (body.from === null) {
        throw badRequest(
          "an import names the sync key it came through: pass `from`",
        );
      }
      const mentioned =
        body.op === "post" || body.op === "edit" ? (body.mentioned ?? []) : [];
      for (const user of [body.author, ...mentioned]) {
        if (!user.id.startsWith(`${body.from}:`)) {
          throw forbidden(
            `${user.id} isn't a user of ${body.from}: their ID starts with its key`,
          );
        }
      }
      if (body.op === "post") {
        if ((body.channel === undefined) === (body.re === undefined)) {
          throw badRequest("an import needs `channel`; a reply needs `re`");
        }
        let re: string | null = null;
        let replyTo: string | null = null;
        let channel: string;
        if (body.re !== undefined) {
          const read = store.getMessage(body.re);
          if (!read.ok || !identity.access.readable(read.value.channel)) {
            throw notFound(
              "message_not_found",
              `message not found: ${body.re}`,
            );
          }
          re = read.value.re ?? read.value.id;
          replyTo = read.value.re === null ? null : body.re;
          channel = read.value.channel;
        } else {
          channel = body.channel!;
        }
        if (!identity.access.can("sync", channel)) {
          throw forbidden(`this token can't sync in ${channel}`);
        }
        const origin = body.origin ?? null;
        if (origin !== null) {
          ensureOriginKey(
            [origin.channel, origin.thread, origin.subthread],
            body.from,
          );
          // A subthread is the exact place inside its thread, never another's.
          if (
            origin.subthread !== null &&
            origin.subthread !== undefined &&
            !origin.subthread.startsWith(`${origin.thread}:`)
          ) {
            throw badRequest(
              `an import's subthread is in its thread: ${origin.subthread} isn't in ${origin.thread}`,
            );
          }
        }
        const clientId =
          body.id === undefined
            ? null
            : importId(identity.principalId, body.id);
        if (clientId !== null) {
          const replay = store.findByClient(clientId);
          if (replay.ok) {
            if (!identity.access.can("sync", replay.value.channel)) {
              throw forbidden(
                `this token can't sync in ${replay.value.channel}`,
              );
            }
            // A replay answers only the same import, in the same channel.
            if (
              replay.value.channel !== channel ||
              replay.value.from !== body.from ||
              replay.value.by.principal !== authorBlob.by.principal ||
              replay.value.by.actor !== authorBlob.by.actor ||
              replay.value.by.profile !== authorBlob.by.profile
            ) {
              throw new HttpError(
                409,
                "duplicate_id",
                "that id was already used for a different write",
              );
            }
            // A retry after a crash between the message write and its records
            // converges here: only the message's own origin and sync key may
            // be (re-)recorded, and only when no other message owns it.
            if (origin !== null && origin.message !== undefined) {
              const sameOrigin =
                replay.value.origin !== null &&
                replay.value.origin.thread === origin.thread &&
                replay.value.origin.message === origin.message;
              if (sameOrigin && replay.value.from === body.from) {
                const replayThread = Number(replay.value.thread);
                const claimThread =
                  replay.value.re === null &&
                  sync.ownedThread(origin.thread) === null
                    ? null
                    : replayThread;
                if (
                  sync.claimOrigin(
                    {
                      thread: origin.thread,
                      message: origin.message,
                      boardThread: claimThread,
                    },
                    body.from,
                  ).ok
                ) {
                  sync.recordImport({
                    externalThread: origin.thread,
                    externalMessage: origin.message,
                    boardThread: replayThread,
                    messageId: Number(replay.value.id),
                    channel: replay.value.channel,
                    asThread: replay.value.re === null,
                  });
                }
              }
            }
            return { message: replay.value.id };
          }
        }
        // A platform message deleted before it was ever imported stays gone:
        // its late or redelivered create lands nothing.
        if (
          origin !== null &&
          origin.message !== undefined &&
          sync.originDeleted(origin.thread, origin.message)
        ) {
          return { message: null };
        }
        if (origin !== null) {
          let boardThread: number | null = null;
          if (re !== null) {
            const root = store.getMessage(re);
            if (root.ok) boardThread = Number(root.value.thread);
          }
          const claimed = sync.claimOrigin(
            {
              thread: origin.thread,
              message: origin.message ?? "",
              boardThread,
            },
            body.from,
          );
          if (!claimed.ok) throw locationRefusal(claimed.refusal);
        }
        const text = renameMentions(
          body.text,
          entries.map((one) => one.key),
          identity.principalId,
        );
        const attachments =
          body.attachments !== undefined && body.attachments.length > 0
            ? (options.resolveAttachments?.(caller, body.attachments) ?? [])
            : [];
        const links =
          body.links !== undefined
            ? options.resolveLinks?.(
                caller,
                body.links,
                attachments.length,
                store,
              )
            : undefined;
        const written =
          re === null
            ? store.post({
                channel,
                text,
                labels: body.labels,
                author: authorBlob,
                clientId,
                fromKey: body.from,
                origin,
                noSync: body.noSync,
                attachments,
                links,
              })
            : store.reply({
                channel,
                thread: re,
                after:
                  body.after !== undefined
                    ? body.after
                    : (store.getReplies(re, { limit: 1 })[0]?.id ?? re),
                replyTo,
                text,
                labels: body.labels,
                author: authorBlob,
                clientId,
                fromKey: body.from,
                origin,
                noSync: body.noSync,
                attachments,
                links,
              });
        if (!written.ok) throw storeRefusalToError(written.refusal);
        store.refreshActor(authorBlob);
        if (body.mentioned && body.mentioned.length > 0) {
          const mentionedBlobs = body.mentioned.map((user) => ({
            by: {
              actor: `${identity.principalId}+${user.id}`,
              principal: identity.principalId,
              profile: user.id,
            },
            view: externalCard(identity, user, entry.platform),
          }));
          store.recordMentionedActors(channel, mentionedBlobs);
          for (const blob of mentionedBlobs) store.refreshActor(blob);
        }
        if (origin !== null && origin.message !== undefined) {
          sync.recordImport({
            externalThread: origin.thread,
            externalMessage: origin.message,
            boardThread: Number(written.value.thread),
            messageId: Number(written.value.id),
            channel: written.value.channel,
            asThread: written.value.re === null,
          });
        }
        return { message: written.value.id };
      }

      // An edit, a delete, or the other changes: the change names its message.
      const origin = body.origin ?? null;
      if ((origin === null) === (body.message === undefined)) {
        throw badRequest(
          "a change names its message by `origin` or by `message`, one or the other",
        );
      }
      if (origin !== null) ensureOriginKey([origin.thread], body.from);
      const id =
        origin !== null
          ? sync.locate({
              thread: origin.thread,
              message: origin.message,
            })
          : parseMessageRef(body.message!);
      const read = id === null ? null : store.getMessage(String(id));
      if (read === null || !read.ok) {
        // A delete that outran its message's create is remembered, so the
        // create can't bring back what the platform already removed.
        // Only where a delete of it could have landed: its platform thread
        // is already on the board, in a channel this token can sync and post
        // in. A lifecycle root is never remembered, so a restored issue's
        // next lifecycle event can open its thread again.
        if (
          id === null &&
          body.op === "delete" &&
          origin !== null &&
          origin.message !== undefined &&
          !origin.message.startsWith(LIFECYCLE_ROOT_PREFIX)
        ) {
          const boardThread = sync.ownedThread(origin.thread);
          const root =
            boardThread === null ? null : store.getMessage(String(boardThread));
          if (
            root !== null &&
            root.ok &&
            identity.access.can("sync", root.value.channel) &&
            identity.access.can("post", root.value.channel)
          ) {
            sync.recordDeletedOrigin(origin.thread, origin.message);
          }
        }
        return { message: null };
      }
      const isEditOrDelete = body.op === "edit" || body.op === "delete";
      if (!identity.access.can("sync", read.value.channel)) {
        if (isEditOrDelete) {
          throw forbidden(`this token can't sync in ${read.value.channel}`);
        }
        return { message: null };
      }
      if (isEditOrDelete) {
        const verb = body.op === "edit" ? "edit" : "delete";
        const samePrincipal = read.value.by.principal === identity.principalId;
        if (origin !== null) {
          // A platform edit can carry a different collaborator author under
          // the same importer, but another principal never owns its origin.
          if (!samePrincipal || read.value.from !== body.from) {
            throw forbidden(
              `only this sync's principal can ${verb} a message by origin`,
            );
          }
        } else {
          const authored =
            samePrincipal &&
            read.value.by.actor === actorId &&
            read.value.by.profile === body.author.id;
          if (!authored) {
            throw forbidden(`only the author can ${verb} a message`);
          }
        }
        if (!identity.access.can("post", read.value.channel)) {
          throw forbidden(`this token can't post in ${read.value.channel}`);
        }
      }
      if (body.op === "edit" && read.value.deleted) {
        throw badRequest("message was deleted", "message_deleted");
      }
      const text =
        body.op === "edit"
          ? renameMentions(
              body.text,
              entries.map((one) => one.key),
              identity.principalId,
            )
          : undefined;
      const revision = "revision" in body ? body.revision : undefined;
      if (body.op === "edit") {
        const written = store.edit(String(id), {
          text: text!,
          ...(revision !== undefined ? { revision } : {}),
          actor: actorId,
          by: authorBlob.by,
          from: body.from,
        });
        if (!written.ok) throw storeRefusalToError(written.refusal);
        store.refreshActor(authorBlob);
        if (body.mentioned && body.mentioned.length > 0) {
          const mentionedBlobs = body.mentioned.map((user) => ({
            by: {
              actor: `${identity.principalId}+${user.id}`,
              principal: identity.principalId,
              profile: user.id,
            },
            view: externalCard(identity, user, entry.platform),
          }));
          store.recordMentionedActors(read.value.channel, mentionedBlobs);
          for (const blob of mentionedBlobs) store.refreshActor(blob);
        }
        return { message: String(id) };
      }
      if (body.op === "delete") {
        const written = store.deleteMessage(String(id), {
          ...(revision !== undefined ? { revision } : {}),
          actor: actorId,
          from: body.from,
        });
        if (written.ok || written.refusal.code === "not_found") {
          store.refreshActor(authorBlob);
          return { message: String(id) };
        }
        throw storeRefusalToError(written.refusal);
      }
      if (body.op === "react") {
        const written = store.react(String(id), {
          emoji: body.emoji,
          remove: body.remove ?? false,
          actor: actorId,
          by: authorBlob.by,
          from: body.from ?? null,
        });
        if (!written.ok) {
          if (written.refusal.code === "not_found") return { message: null };
          throw storeRefusalToError(written.refusal);
        }
        store.refreshActor(authorBlob);
        return { message: String(id) };
      }
      if (body.op === "labels") {
        if (!identity.access.can("label", read.value.channel)) {
          throw forbidden(`this token can't label in ${read.value.channel}`);
        }
        if (Object.keys(body.if ?? {}).length > LABEL_CONDITIONS_MAX) {
          throw badRequest(
            `a label write checks ${LABEL_CONDITIONS_MAX} labels at most`,
          );
        }
        if (read.value.deleted) {
          throw badRequest("message was deleted", "message_deleted");
        }
        const touched = [...Object.keys(body.set ?? {}), ...(body.unset ?? [])];
        const authored =
          read.value.by.principal === identity.principalId &&
          read.value.by.actor === actorId;
        if (touched.some(isAuthorLabel) && !authored) {
          throw forbidden(
            `only the author can change a message's labels under ${AUTHOR_LABEL_PREFIX}`,
          );
        }
        const written = store.setLabels(String(id), {
          ...(body.set !== undefined ? { set: body.set } : {}),
          ...(body.unset !== undefined ? { unset: body.unset } : {}),
          ...(body.if !== undefined ? { if: body.if } : {}),
          actor: actorId,
          by: authorBlob.by,
        });
        if (!written.ok) {
          if (written.refusal.code === "not_found") return { message: null };
          throw storeRefusalToError(written.refusal);
        }
        store.refreshActor(authorBlob);
        return { message: String(id) };
      }
      if (body.op === "links") {
        const resolvedLinks =
          options.resolveLinks?.(
            caller,
            body.links,
            read.value.attachments.length,
            store,
          ) ?? [];
        const written = store.setMessageLinks(String(id), resolvedLinks);
        if (!written.ok) {
          if (written.refusal.code === "not_found") return { message: null };
          throw storeRefusalToError(written.refusal);
        }
      }
      // Refresh the actor's card across messages and directory so updated or cleared `person`
      // from react / labels / links / delete imports takes effect immediately.
      store.refreshActor(authorBlob);
      return { message: String(id) };
    },

    /** A delivery, its files, a failure, or a thread's new target. */
    async syncReceipt(caller, body): Promise<{ ok: true; attached?: boolean }> {
      const identity = identityOf(caller);
      if (identity.narrowed) {
        throw forbidden(
          "this token is narrowed with x-board-can, so it can't record what it synced: that's its project's sync's job",
        );
      }
      const read = store.getMessage(body.message);
      // A message out of the caller's reach reads as absent: a refusal naming
      // its channel would say that both are there.
      if (!read.ok || !identity.access.readable(read.value.channel))
        throw notFound(
          "message_not_found",
          `message not found: ${body.message}`,
        );
      if (!identity.access.can("sync", read.value.channel)) {
        throw forbidden(
          `this token can't sync in ${read.value.channel}, so it can't record a receipt there`,
        );
      }
      if (body.kind === "thread") {
        const attached = sync.attachTarget(
          Number(read.value.thread),
          read.value.channel,
          body.target,
          body.targetKind,
        );
        if (!attached.ok) throw locationRefusal(attached.refusal);
        return { ok: true, attached: attached.attached };
      }
      const made = sync.recordReceipt({
        kind: body.kind,
        boardThread: Number(read.value.thread),
        messageId: Number(read.value.id),
        target: body.target,
        entries: entriesOf(identity).map((one) => one.key),
        external: body.kind === "message" ? body.external : null,
        files:
          body.kind === "files"
            ? (body.files ?? null)
            : body.kind === "message"
              ? body.files
              : undefined,
        error: body.kind === "failed" ? body.error : undefined,
      });
      if (!made.ok) throw locationRefusal(made.refusal);
      return { ok: true };
    },

    /** A thread's sync: its root, where it lives, its targets, its platform threads. */
    async syncThread(caller, body): Promise<SyncThreadView> {
      const identity = identityOf(caller);
      needSync(identity, "look up a sync", false);
      const boardThread = parseMessageRef(body.thread);
      const record =
        boardThread === null ? null : sync.threadRecord(boardThread);
      if (record === null || !identity.access.can("sync", record.channel)) {
        throw notFound(
          "thread_not_found",
          `no thread ${body.thread} on this board`,
        );
      }
      return {
        thread: body.thread,
        root: record.root,
        channel: record.channel,
        targets: [...record.targets],
        external: { ...record.external },
      };
    },

    /** What a platform id is on the board. Each answers only when it was asked. */
    async syncFind(caller, body): Promise<SyncFindView> {
      const identity = identityOf(caller);
      needSync(identity, "look up a sync", false);
      let thread: string | null = null;
      let message: string | null = null;
      if (body.post !== undefined) {
        const found = store.findByClient(
          importId(identity.principalId, body.post),
        );
        if (found.ok && identity.access.can("sync", found.value.channel)) {
          message = found.value.id;
        }
      }
      if (body.thread !== undefined) {
        const owned = sync.ownedThread(body.thread);
        if (owned !== null) {
          // The thread's channel is its root's, whether or not a receipt has
          // made its sync record yet.
          const root = store.getMessage(messageRef(owned));
          if (root.ok && identity.access.can("sync", root.value.channel)) {
            thread = messageRef(owned);
          }
        }
        if (body.message !== undefined) {
          const found = sync.findMessageId(body.thread, body.message);
          if (found !== null) {
            const read = store.getMessage(String(found));
            if (read.ok && identity.access.can("sync", read.value.channel)) {
              message = read.value.id;
            }
          }
        }
      }
      return { thread, message };
    },

    /** Messages' copies on platforms the caller's sync recorded, by target. */
    async syncCopies(caller, body): Promise<SyncCopiesView> {
      const identity = identityOf(caller);
      needSync(identity, "look up a sync", false);
      const entries = entriesOf(identity).map((one) => one.key);
      const everywhere = identity.access.everywhere("sync");
      const ids: number[] = [];
      for (const ref of body.message) {
        const id = parseMessageRef(ref);
        if (id === null) continue;
        if (!everywhere) {
          const read = store.getMessage(ref);
          if (!read.ok || !identity.access.can("sync", read.value.channel))
            continue;
        }
        ids.push(id);
      }
      return { copies: sync.copiesOf(ids, entries, identity.principalId) };
    },

    /** Platform events into the caller's inbox, deduplicated by their platform ids. */
    async inboxPush(caller, body): Promise<{ ok: true }> {
      const identity = identityOf(caller);
      needSync(identity, "push to an inbox", true);
      if (body.events.length > INBOX_BATCH_MAX) {
        throw badRequest(
          `a push holds at most ${INBOX_BATCH_MAX} events, got ${body.events.length}`,
        );
      }
      for (const event of body.events) {
        if (event.id.length > INBOX_EVENT_ID_MAX) {
          throw badRequest(
            `an inbox event id is ${INBOX_EVENT_ID_MAX} characters at most, got ${event.id.length}`,
          );
        }
        for (const location of [
          event.event.channel,
          event.event.thread,
          "subthread" in event.event ? event.event.subthread : null,
        ]) {
          if (
            location !== null &&
            location !== undefined &&
            !location.startsWith(`${body.key}:`)
          ) {
            throw badRequest(
              `an inbox's platform locations belong to its sync key: ${location} isn't ${body.key}'s`,
            );
          }
        }
      }
      const made = sync.pushInbox(
        identity.principalId,
        body.key,
        body.events.map((event) => ({
          id: event.id,
          event: event.event as unknown as JsonValue,
          raw: event.raw as JsonValue | null,
        })),
      );
      if (!made.ok) throw locationRefusal(made.refusal);
      return { ok: true };
    },

    /** The caller's next inbox events, leased, one platform thread at a time and in order. */
    async inboxNext(caller, body): Promise<{ items: LeasedSourceEvent[] }> {
      const identity = identityOf(caller);
      needSync(identity, "pull from an inbox", true);
      const anywhere = identity.access.anywhere("sync");
      const items = sync.nextInbox(identity.principalId, body.key, {
        visible: () => anywhere,
        limit: limitOf(body.limit, INBOX_LIMIT_DEFAULT, PAGE_LIMIT_MAX),
        now: Date.now(),
      });
      return {
        items: items.map((item) => ({
          id: item.id,
          key: body.key,
          thread: item.thread,
          lease: item.lease,
          attempt: item.attempt,
          event: item.event as LeasedSourceEvent["event"],
          raw: item.raw,
        })),
      };
    },

    /** Records how a leased inbox event went: done, or an error that retries. */
    async inboxAck(caller, body): Promise<{ ok: true }> {
      const identity = identityOf(caller);
      needSync(identity, "ack an inbox event", true);
      const result = sync.ackInbox(identity.principalId, body.key, body.id, {
        lease: body.lease,
        ...(body.error !== undefined ? { error: body.error } : {}),
      });
      if (result === "gone") {
        throw notFound(
          "no_item",
          `no inbox event ${body.id} is waiting for this token`,
        );
      }
      if (result === "stale") {
        throw new HttpError(
          409,
          "stale_lease",
          "that lease ran out, and the event was pulled again",
        );
      }
      return { ok: true };
    },

    /** Raw platform events, newest first, for debugging sync. */
    async inbox(caller, body): Promise<{ events: SourceEvent[] }> {
      const identity = identityOf(caller);
      needSync(identity, "read an inbox", true);
      const rows = sync.listInbox(identity.principalId, body.key, {
        ...(body.channel !== undefined ? { channel: body.channel } : {}),
        limit: limitOf(body.limit, INBOX_LIST_DEFAULT, PAGE_LIMIT_MAX),
      });
      return {
        events: rows.map((row) => ({
          id: row.id,
          channel: row.channel,
          createdAt: row.createdAt,
          sync: body.key,
          event: row.event as SourceEvent["event"],
          raw: row.raw,
        })),
      };
    },

    /** A platform channel or thread, read with sync entry key's app. */
    async readSource(caller, body): Promise<SourceRead> {
      if (!ownSyncKeys(binding).includes(body.key)) {
        throw notFound(
          "not_synced_here",
          `this board doesn't run sync entry ${body.key}: read it where its sync runs`,
        );
      }
      const identity = identityOf(caller);
      if (!identity.access.everywhere("manage")) {
        throw forbidden(
          "this token can't read a source: it needs manage in every channel",
        );
      }
      if (identity.narrowed) {
        throw forbidden(
          "this token is narrowed with x-board-can, so it can't read a source: that's its project's sync's job",
        );
      }
      throw new HttpError(
        501,
        "not_supported",
        "no platform sync runs here to read through",
      );
    },

    /** Adds sync entry key's app to a public channel, where that sync runs. */
    async joinSource(caller, body): Promise<SourceJoin> {
      if (!ownSyncKeys(binding).includes(body.key)) {
        throw notFound(
          "not_synced_here",
          `this board doesn't run sync entry ${body.key}: join it where its sync runs`,
        );
      }
      const identity = identityOf(caller);
      if (!identity.access.everywhere("manage")) {
        throw forbidden(
          "this token can't join a source: it needs manage in every channel",
        );
      }
      if (identity.narrowed) {
        throw forbidden(
          "this token is narrowed with x-board-can, so it can't join a source: that's its project's sync's job",
        );
      }
      throw new HttpError(
        501,
        "not_supported",
        "no platform sync runs here to join through",
      );
    },

    /** Where a message's thread is synced, and its copy on each target. */
    async synced(caller, body): Promise<SyncedView> {
      const identity = identityOf(caller);
      const read = store.getMessage(body.id);
      if (!read.ok || !identity.access.readable(read.value.channel)) {
        throw notFound("message_not_found", `message not found: ${body.id}`);
      }
      const entries = entriesOf(identity).map((one) => one.key);
      const record = sync.threadRecord(Number(read.value.thread));
      const copies =
        sync.copiesOf([Number(read.value.id)], entries, identity.principalId)[
          read.value.id
        ] ?? {};
      return {
        targets: (record?.targets ?? []).map((target) => {
          const keyAt = target.indexOf(":");
          const copy = copies[target];
          return {
            target,
            key: keyAt === -1 ? target : target.slice(0, keyAt),
            thread: copy?.thread ?? record?.external[target] ?? null,
            message: copy?.message ?? null,
            url: null,
            undelivered: null,
          };
        }),
      };
    },

    /** The thread of the board message a platform link names, from sync's records. */
    async linked(caller, body): Promise<ThreadView> {
      void caller;
      void body;
      // No platform sync runs here, so no link resolves: the board's answer
      // for a link it didn't sync is the same as one it can't read.
      throw notFound(
        "message_not_found",
        "no message on this board for that link",
      );
    },
  } satisfies SyncRoutes;
}
