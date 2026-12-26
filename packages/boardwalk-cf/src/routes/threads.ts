/**
 * The threads and messages routes: Board's core conversation surface over the
 * storage core. Everything here goes through the BoardStore — the routes never
 * touch SQL — and every failure path answers the protocol's exact
 * `{ status, code }` as an `HttpError`; no foreign error escapes a method.
 *
 * Access follows the verified caller the protocol hands each method: reads
 * hold to channels the caller can read (answered as not-found), writes hold to
 * their permission in the message's channel, and edits and deletes hold to the
 * author (a profile owns only what it wrote as itself; the principal behind it
 * owns what its profiles wrote).
 */
import { Buffer } from "node:buffer";
import {
  HttpError,
  type Attachment,
  type BoardBinding,
  type Caller,
  type ChannelsPage,
  type Discovery,
  type Me,
  type MessageView,
  type Protocol,
  type ProtocolMethods,
  type ScheduleView,
  type SelfCaller,
  type ThreadsPage,
  type ThreadView,
} from "@vercel/board";
import { accessOf } from "./events.ts";
import type { Access, Permission } from "@vercel/board/access";
import {
  decodeThreadBoundary,
  encodeThreadBoundary,
  type ThreadBoundary,
} from "../model/cursors.ts";
import {
  AUTHOR_LABEL_PREFIX,
  LABELS_MAX,
  createLabels,
  isAuthorLabel,
} from "../model/labels.ts";
import { matchesMention } from "../model/filters.ts";
import {
  actorAbove,
  isOrUnder,
  matchesActorFilter,
  nameOrUnder,
  nameUnderOwner,
  wroteAsActor,
} from "../model/profiles.ts";
import {
  clientIdRefusal,
  parseMessageRef,
  redactTombstone,
} from "../model/messages.ts";
import type { AuthorBlob, LabelRefusal, StoreRefusal } from "../model/types.ts";
import type { Tx } from "../store/commit.ts";
import type { BoardStore, LimitRefusal } from "../store/store.ts";
import manifest from "../../package.json" with { type: "json" };

/** Where a board reached in-process answers as its URL when nothing else says. */
const IN_PROCESS_URL = "http://in-process.board";

/** A message's text bound, as the protocol holds it. */
const MESSAGE_TEXT_MAX = 10_000;

/** Protocol page sizes: what a read answers without a limit, and at most. */
const CHANNELS_LIMIT_DEFAULT = 100;
const PAGE_LIMIT_MAX = 500;
const THREADS_LIMIT_DEFAULT = 50;
/** At most this many label conditions one label write may check. */
const LABEL_CONDITIONS_MAX = 16;

/** The longest channel path, and its shape: lowercase segments joined by `/`. */
const CHANNEL_PATH_MAX = 2048;
const CHANNEL_PATH = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/;

/** Who this deployment's own code writes as, and the shape of a profile id. */
const CLIENT_ACTOR = "board:client";
const MIDDLEWARE_ACTOR = "board:middleware";
const SYNC_ACTOR = "board:sync";
const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** A boundary before every thread: an empty page's cursor, readable again as `after`. */
const START_BOUNDARY = encodeThreadBoundary({
  updated_at: "1970-01-01T00:00:00.000Z",
  id: "0",
} satisfies ThreadBoundary);

/** An author's display card, as a view carries it. */
type ActorCard = NonNullable<MessageView["author"]>;

const labelApi = createLabels();

/** Who a caller is, normalized across the protocol's two caller shapes. */
interface RouteIdentity {
  /** The writing actor's id. */
  actorId: string;
  /** The principal behind it. */
  principalId: string;
  /** The profile it writes through, or null for itself. */
  profile: string | null;
  /** What it may do now, already narrowed by its scope. */
  access: Access;
  /** When its credential expires, for `me`. */
  expiresAt: string | null;
  /** The display card its writes record. */
  card: ActorCard;
}

export interface ThreadsRoutesOptions {
  /**
   * The board binding, once board() hands it over — discovery's sync entries
   * come from it. Null until board() has bound the assembled backend.
   */
  binding?: () => BoardBinding | null;
  /** Called after a post or reply lands so typing indicators clear automatically. */
  onPost?: (thread: string, actorId: string) => void;
  /** Validates top-level fenced schema blocks in message text, throwing 400 on refusal. */
  validateBlocks?: (text: string) => void;
  /** Returns pending schedules replying in `rootId` for ThreadView inclusion. */
  schedulesForThread?: (rootId: string) => ScheduleView[];
  /**
   * Resolves async context upfront and returns a synchronous hook invoked inside
   * the rename transaction to validate and rewrite affected grants atomically.
   */
  prepareRename?: (
    caller: Caller,
    rename: { from: string; to: string },
  ) => Promise<(tx: Tx) => void>;
  /** Resolves caller-supplied attachment IDs into verified attachment views. */
  resolveAttachments?: (
    caller: Caller,
    ids: readonly string[] | undefined,
  ) => Attachment[];
}

/** The methods of the Backend's method table this module fills. */
export type ThreadsRoutes = Pick<
  ProtocolMethods,
  | "discovery"
  | "me"
  | "channels"
  | "createChannel"
  | "renameChannel"
  | "actors"
  | "channelMessages"
  | "threads"
  | "message"
  | "post"
  | "posted"
  | "edit"
  | "delete"
  | "react"
  | "label"
>;

// ---------------------------------------------------------------------------
// Failure shorthands: every path answers Board's error shape.
// ---------------------------------------------------------------------------

function badRequest(message: string, code = "invalid_request"): HttpError {
  return new HttpError(400, code, message);
}

function forbidden(message: string): HttpError {
  return new HttpError(403, "forbidden", message);
}

function conflict(code: string, message: string): HttpError {
  return new HttpError(409, code, message);
}

function messageNotFound(id: string): HttpError {
  return new HttpError(404, "message_not_found", `message not found: ${id}`);
}

function revisionConflict(revision: number): HttpError {
  return conflict(
    "revision_conflict",
    `the message moved past revision ${revision}`,
  );
}

function labelRefusal(refusal: LabelRefusal): HttpError {
  return badRequest(
    refusal.code === "reserved_label"
      ? `${refusal.label} is a reserved prefix: board.* is Board's, and ${refusal.label.split(".")[0] ?? ""}.* is this backend's`
      : `${JSON.stringify(refusal.label)} isn't a label this board can store`,
    refusal.code,
  );
}

function tooManyLabels(): HttpError {
  return badRequest(
    `a message carries ${LABELS_MAX} labels at most`,
    "too_many_labels",
  );
}

/** Every typed refusal the store answers, as the protocol's exact error. */
function refusalToError(refusal: StoreRefusal | LimitRefusal): HttpError {
  switch (refusal.code) {
    case "too_many_labels":
      return tooManyLabels();
    case "too_many_reactions":
      return badRequest(
        `a message carries ${refusal.limit} different reactions at most`,
        "too_many_reactions",
      );
    case "not_found":
      return messageNotFound("that id");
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
      return labelRefusal(refusal);
    case "invalid_needs":
      return badRequest(
        "that's not a task this board can wait for",
        "invalid_needs",
      );
    case "newer_message":
      return conflict("newer_message", `${refusal.newer} came after it`);
    case "label_conflict":
      return conflict(
        "label_conflict",
        `${refusal.label} isn't as the write said`,
      );
    case "revision_conflict":
      return revisionConflict(refusal.revision);
    case "task_claimed":
      return conflict("task_claimed", "someone holds the task");
    case "claim_lost":
      return conflict("claim_lost", "the claim is over");
    case "task_finished":
      return conflict("task_finished", "the task is finished");
    case "duplicate_id":
      return conflict(
        "duplicate_id",
        "that id was already used for a different write",
      );
    case "already_a_task":
      return conflict("already_a_task", "that thread is a task already");
    case "channel_not_found":
      return new HttpError(
        404,
        "channel_not_found",
        `no channel ${refusal.path}`,
      );
    case "channel_exists":
      return conflict("channel_exists", `${refusal.path} is a channel already`);
  }
}

// ---------------------------------------------------------------------------
// Caller identity, guards, and view mapping.
// ---------------------------------------------------------------------------

function cardOf(actor: {
  kind: ActorCard["kind"];
  handle: string;
  name: string;
  avatar: string | null;
  via?: ActorCard["via"];
  platform?: string;
}): ActorCard {
  return {
    kind: actor.kind,
    handle: actor.handle,
    name: actor.name,
    avatar: actor.avatar ?? null,
    ...(actor.via !== undefined ? { via: actor.via } : {}),
    ...(actor.platform !== undefined ? { platform: actor.platform } : {}),
  };
}

/** Who this deployment's own code is: a handle, a watcher, the middleware, or sync. */
function selfIdentity(caller: SelfCaller): RouteIdentity {
  const via = caller.origin.via;
  let actor: string;
  let handle: string;
  if (via?.kind === "watcher") {
    actor = `board:watch:${caller.self}`;
    handle = caller.self ?? "watch";
  } else if (via?.kind === "middleware") {
    actor = MIDDLEWARE_ACTOR;
    handle = "middleware";
  } else if (via?.kind === "engine") {
    actor = SYNC_ACTOR;
    handle = "sync";
  } else if (caller.self === null) {
    actor = CLIENT_ACTOR;
    handle = "client";
  } else {
    if (!PROFILE_ID.test(caller.self)) {
      throw badRequest(
        `as: profiles use lowercase letters, numbers, - and _, got: ${caller.self}`,
      );
    }
    actor = `${CLIENT_ACTOR}:${caller.self}`;
    handle = caller.self;
  }
  const access = accessOf(caller);
  return {
    actorId: actor,
    principalId: actor,
    profile: null,
    access,
    expiresAt: null,
    card: { kind: "deployment", handle, name: handle, avatar: null },
  };
}

function identityOf(caller: Caller): RouteIdentity {
  if ("identity" in caller) {
    const { principal, author, actor } = caller.identity;
    return {
      actorId: actor.id,
      principalId: principal.id,
      profile: author.profile,
      access: principal.access,
      expiresAt:
        principal.expiresAt === null ? null : principal.expiresAt.toISOString(),
      card: cardOf(actor),
    };
  }
  return selfIdentity(caller);
}

/** Whether the author record a message carries is this caller's to change. */
function wroteAs(
  identity: RouteIdentity,
  by: { actor: string; principal: string },
): boolean {
  return wroteAsActor(identity, by);
}

/** Hold a read to the channels the caller can read: out of sight is not-found. */
function ensureReadable(
  identity: RouteIdentity,
  channel: string,
  id: string,
): void {
  if (!identity.access.readable(channel)) throw messageNotFound(id);
}

/** Hold a write to its permission in the message's channel. */
function ensurePermission(
  identity: RouteIdentity,
  permission: Permission,
  channel: string,
): void {
  if (!identity.access.can(permission, channel)) {
    throw forbidden(`this caller can't ${permission} in ${channel}`);
  }
}

/** A channel path the board serves: lowercase segments joined by `/`. */
function ensureChannel(path: string): string {
  if (
    path.length === 0 ||
    path.length > CHANNEL_PATH_MAX ||
    !CHANNEL_PATH.test(path)
  ) {
    throw badRequest(
      `${JSON.stringify(path)} isn't a channel: use lowercase segments joined by /`,
    );
  }
  return path;
}

/** A message's text within the protocol bound, and present at all. */
function ensureText(text: string, hasAttachments = false): void {
  if (text.length > MESSAGE_TEXT_MAX) {
    throw badRequest(
      `A message's text is at most ${MESSAGE_TEXT_MAX.toLocaleString("en-US")} characters.`,
      "text_too_long",
    );
  }
  if (!hasAttachments && text.trim().length === 0) {
    throw badRequest("a message needs text");
  }
}

/** Refuse a client id reserved for the board, another client's key, or sync imports. */
function ensureClientId(
  caller: Caller,
  id: string | undefined,
  principalId: string,
): void {
  const refusal = clientIdRefusal(caller, id, principalId);
  if (refusal !== null) throw badRequest(refusal);
}

/** Clamp a page size to the protocol bounds. */
function pageLimit(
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

/** A tombstone reads as it was left: no text, no labels, no reactions. */
const viewOf = redactTombstone;

// ---------------------------------------------------------------------------
// The routes.
// ---------------------------------------------------------------------------

export function createThreadsRoutes(
  store: BoardStore,
  options: ThreadsRoutesOptions = {},
): ThreadsRoutes {
  const binding = options.binding ?? ((): BoardBinding | null => null);

  /** The message an id names, held to the caller's readability. */
  const readableMessage = (
    identity: RouteIdentity,
    id: string,
  ): MessageView => {
    const read = store.getMessage(id);
    if (!read.ok) throw messageNotFound(id);
    const message = viewOf(read.value);
    ensureReadable(identity, message.channel, id);
    return message;
  };

  /** The caller's own post with a client id, as a retry gets it back. */
  const ownPost = (
    identity: RouteIdentity,
    clientId: string,
    place: { channel: string; re: string | null; replyTo: string | null },
  ): MessageView | null => {
    const found = store.findByClient(clientId);
    if (!found.ok) return null;
    const message = viewOf(found.value);
    const same =
      message.channel === place.channel &&
      message.re === place.re &&
      message.replyTo === place.replyTo;
    if (!same || !wroteAs(identity, message.by)) {
      throw conflict(
        "duplicate_id",
        "that id was already used for a different write",
      );
    }
    return message;
  };

  /** The author blob a write carries: the caller's writing identity. */
  const authorOf = (identity: RouteIdentity, caller: Caller): AuthorBlob => {
    if ("identity" in caller) {
      return { by: caller.identity.author, view: identity.card };
    }
    return {
      by: {
        actor: identity.actorId,
        principal: identity.principalId,
        profile: null,
      },
      view: identity.card,
    };
  };

  return {
    /** Where the board is: this package's version, a URL, and what it syncs. */
    async discovery(): Promise<Discovery> {
      const board = binding();
      return {
        version: manifest.version,
        url: IN_PROCESS_URL,
        audience: IN_PROCESS_URL,
        team_id: null,
        project_id: null,
        sync: board !== null ? board.sync.map((entry) => ({ ...entry })) : [],
      };
    },

    /** Who this caller writes as, and what it may do. */
    async me(caller): Promise<Me> {
      const identity = identityOf(caller);
      return {
        actor: identity.actorId,
        principal: identity.principalId,
        kind: identity.card.kind,
        handle: identity.card.handle,
        name: identity.card.name,
        avatar: identity.card.avatar,
        profile: identity.profile,
        ...(identity.card.via !== undefined ? { via: identity.card.via } : {}),
        expiresAt: identity.expiresAt,
        can: identity.access.summary(),
      };
    },

    /** A page of the board's channels: the ones this caller may read. */
    async channels(caller, query): Promise<ChannelsPage> {
      const identity = identityOf(caller);
      const limit = pageLimit(
        query.limit,
        CHANNELS_LIMIT_DEFAULT,
        PAGE_LIMIT_MAX,
      );
      const paths: string[] = [];
      let cursor = query.after;
      for (;;) {
        const page = store.channelsPage({
          ...(query.prefix !== undefined ? { prefix: query.prefix } : {}),
          ...(cursor !== undefined ? { after: cursor } : {}),
          limit: limit + 1,
        });
        if (!page.ok) throw refusalToError(page.refusal);
        for (const channel of page.value.channels) {
          if (!identity.access.readable(channel.path)) continue;
          paths.push(channel.path);
          if (paths.length > limit) break;
        }
        if (paths.length > limit || page.value.next === null) break;
        cursor = page.value.next;
      }
      const page = paths.slice(0, limit);
      const last = page[page.length - 1];
      const channels = page.map((path) => store.channelView(path) ?? { path });
      return {
        channels,
        cursor: "0",
        next: paths.length > limit && last !== undefined ? last : null,
      };
    },

    /** Makes a channel before anything posts to it, or finds the one that's there. */
    async createChannel(
      caller,
      body,
    ): Promise<Protocol["createChannel"]["output"]> {
      const identity = identityOf(caller);
      const channel = ensureChannel(body.path);
      ensurePermission(identity, "read", channel);
      ensurePermission(identity, "post", channel);
      const made = store.createChannel(channel);
      return { channel: made.channel, created: made.created };
    },

    /** Renames an existing channel atomically with its messages, grants, and metadata. */
    async renameChannel(
      caller,
      body,
    ): Promise<Protocol["renameChannel"]["output"]> {
      const identity = identityOf(caller);
      const from = ensureChannel(body.from);
      const to = ensureChannel(body.to);
      ensurePermission(identity, "manage", from);
      ensurePermission(identity, "manage", to);
      if (from === to) {
        throw badRequest(`${from} is already its path`);
      }
      const onBeforeCommit = options.prepareRename
        ? await options.prepareRename(caller, { from, to })
        : undefined;
      const renamed = store.renameChannel(
        from,
        to,
        authorOf(identity, caller).by,
        onBeforeCommit ? { onBeforeCommit } : {},
      );
      if (!renamed.ok) throw refusalToError(renamed.refusal);
      return { channel: renamed.value };
    },

    /** Who has written here, held to what the caller can read, with pagination & filters. */
    async actors(caller, query): Promise<Protocol["actors"]["output"]> {
      const identity = identityOf(caller);
      const seen = new Map<string, { card: ActorCard; visible: boolean }>();
      for (const row of store.seenActors()) {
        if (row.author.view === null) continue;
        const readable = identity.access.readable(row.channel);
        const entry = seen.get(row.author.by.actor);
        if (entry === undefined) {
          seen.set(row.author.by.actor, {
            card: row.author.view,
            visible: readable,
          });
        } else {
          // Latest author view wins (e.g. updated or cleared `person`), preserving readability.
          entry.card = row.author.view;
          if (readable) entry.visible = true;
        }
      }
      if (seen.has(identity.actorId)) {
        seen.get(identity.actorId)!.visible = true;
      }

      const byHandle = new Map<string, string[]>();
      const byBare = new Map<string, string[]>();
      for (const [id, entry] of seen) {
        const lower = entry.card.handle.toLowerCase();
        const handleList = byHandle.get(lower);
        if (handleList) handleList.push(id);
        else byHandle.set(lower, [id]);

        const bare = nameUnderOwner(lower);
        if (bare !== null) {
          const bareList = byBare.get(bare);
          if (bareList) bareList.push(id);
          else byBare.set(bare, [id]);
        }
      }

      const named =
        query.id !== undefined ||
        query.handle !== undefined ||
        query.bare !== undefined;
      const wantedIds = named
        ? new Set<string>([
            ...(query.id ?? []),
            ...(query.handle ?? []).flatMap(
              (h) => byHandle.get(h.toLowerCase()) ?? [],
            ),
            ...(query.bare ?? []).flatMap(
              (b) => byBare.get(b.toLowerCase()) ?? [],
            ),
          ])
        : null;

      type IndexedActor = {
        id: string;
        handleLower: string;
        card: ActorCard;
        visible: boolean;
      };
      const all: IndexedActor[] = [];
      for (const [id, entry] of seen) {
        if (wantedIds !== null && !wantedIds.has(id)) continue;
        all.push({
          id,
          handleLower: entry.card.handle.toLowerCase(),
          card: entry.card,
          visible: entry.visible || identity.access.readsAll,
        });
      }
      all.sort((a, b) =>
        a.handleLower < b.handleLower
          ? -1
          : a.handleLower > b.handleLower
            ? 1
            : a.id < b.id
              ? -1
              : a.id > b.id
                ? 1
                : 0,
      );

      const prefix = query.prefix?.toLowerCase();
      const limit = pageLimit(query.limit, 100, PAGE_LIMIT_MAX);

      let startIndex = 0;
      if (prefix !== undefined) {
        let end = all.length;
        while (startIndex < end) {
          const mid = (startIndex + end) >> 1;
          if (all[mid]!.handleLower < prefix) startIndex = mid + 1;
          else end = mid;
        }
      }
      if (query.after !== undefined) {
        let afterId: string | null = null;
        if (/^[A-Za-z0-9_-]+$/.test(query.after)) {
          try {
            const decoded = Buffer.from(query.after, "base64url").toString(
              "utf8",
            );
            if (
              decoded.length > 0 &&
              Buffer.from(decoded, "utf8").toString("base64url") === query.after
            ) {
              afterId = decoded;
            }
          } catch {
            afterId = null;
          }
        }
        const pos =
          afterId === null ? -1 : all.findIndex((item) => item.id === afterId);
        if (pos === -1 || !all[pos]!.visible) {
          throw badRequest(
            `after: ${query.after} isn't where a page of actors ended: pass a page's next`,
            "invalid_cursor",
          );
        }
        startIndex = Math.max(startIndex, pos + 1);
      }

      const page: IndexedActor[] = [];
      let next: string | null = null;
      for (let i = startIndex; i < all.length; i += 1) {
        const item = all[i]!;
        if (prefix !== undefined && !item.handleLower.startsWith(prefix)) break;
        if (
          !named &&
          actorAbove(item.id) !== null &&
          !(
            prefix !== undefined &&
            prefix.length > item.handleLower.lastIndexOf("/")
          )
        ) {
          continue;
        }
        if (!item.visible) continue;
        if (page.length === limit) {
          const last = page[page.length - 1]!;
          next = Buffer.from(last.id, "utf8").toString("base64url");
          break;
        }
        page.push(item);
      }

      return {
        actors: page.map((one) => {
          const cardWithPerson = one.card as ActorCard & { person?: string };
          return {
            id: one.id,
            kind: one.card.kind,
            handle: one.card.handle,
            name: one.card.name,
            avatar: one.card.avatar,
            ...(one.card.via !== undefined ? { via: one.card.via } : {}),
            ...(one.card.platform !== undefined
              ? { platform: one.card.platform }
              : {}),
            ...(typeof cardWithPerson.person === "string"
              ? { person: cardWithPerson.person }
              : {}),
          };
        }),
        cursor: String(store.journalHead()),
        next,
      };
    },

    /** One channel's messages across its threads, oldest first. */
    async channelMessages(
      caller,
      query,
    ): Promise<Protocol["channelMessages"]["output"]> {
      const identity = identityOf(caller);
      const channel = ensureChannel(query.channel);
      if (!identity.access.readable(channel)) {
        // The caller's own cursor comes back, so regaining read access later
        // does not replay the channel from the start.
        return { messages: [], cursor: query.after ?? "0" };
      }
      const feed = store.channelFeed(channel, {
        after: query.after,
        limit: pageLimit(query.limit, THREADS_LIMIT_DEFAULT, PAGE_LIMIT_MAX),
      });
      if (!feed.ok) throw refusalToError(feed.refusal);
      return {
        messages: feed.value.messages.map(viewOf),
        cursor: feed.value.cursor,
      };
    },

    /** Threads with a matching message, one summary each, by latest activity. */
    async threads(caller, query): Promise<ThreadsPage> {
      const identity = identityOf(caller);
      if (query.after !== undefined && query.before !== undefined) {
        throw badRequest(
          "before pages backward: a read takes no after with it",
        );
      }
      if (
        query.before !== undefined &&
        !decodeThreadBoundary(query.before).ok
      ) {
        throw badRequest(
          "that cursor isn't one this board gave out",
          "invalid_cursor",
        );
      }
      if (
        query.after !== undefined &&
        !decodeThreadBoundary(query.after).ok &&
        parseMessageRef(query.after) === null
      ) {
        throw badRequest(
          "that cursor isn't one this board gave out",
          "invalid_cursor",
        );
      }
      const limit = pageLimit(
        query.limit,
        THREADS_LIMIT_DEFAULT,
        PAGE_LIMIT_MAX,
      );
      const empty = (): ThreadsPage => ({
        threads: [],
        cursor: query.after ?? START_BOUNDARY,
        ...(query.after === undefined ? { older: null } : {}),
      });

      let channel: string | undefined;
      let channelSubtree = false;
      if (query.channel !== undefined) {
        if (query.channel.endsWith("/")) {
          channel = ensureChannel(query.channel.slice(0, -1));
          channelSubtree = true;
        } else {
          channel = ensureChannel(query.channel);
          if (!identity.access.readable(channel)) {
            return empty();
          }
        }
      }

      if (query.re !== undefined) {
        const target = store.getMessage(query.re);
        if (!target.ok || !identity.access.readable(target.value.channel)) {
          return empty();
        }
        if (channel !== undefined) {
          const inScope = channelSubtree
            ? target.value.channel === channel ||
              target.value.channel.startsWith(`${channel}/`)
            : target.value.channel === channel;
          if (!inScope) return empty();
        }
      }

      const needBy = query.by !== undefined;
      const needMentions =
        query.mentions !== undefined && query.mentions.length > 0;
      const knownHandles = new Map<string, string>();
      if (needBy || needMentions) {
        for (const entry of store.seenActors()) {
          if (entry.author.view === null) continue;
          if (
            !identity.access.readsAll &&
            !identity.access.readable(entry.channel) &&
            entry.author.by.actor !== identity.actorId
          ) {
            continue;
          }
          knownHandles.set(entry.author.by.actor, entry.author.view.handle);
        }
        if (!knownHandles.has(identity.actorId)) {
          knownHandles.set(identity.actorId, identity.card.handle);
        }
      }

      let byMatcher: ((author: AuthorBlob) => boolean) | undefined;
      if (query.by !== undefined) {
        if (query.by === "me") {
          byMatcher = (author) => author.by.actor === identity.actorId;
        } else {
          const filter = query.by;
          const { name, under } = nameOrUnder(filter);
          const wantedLower = name.toLowerCase();
          const resolvedIds = new Set<string>();
          for (const [id, handle] of knownHandles) {
            if (id === name || handle.toLowerCase() === wantedLower) {
              resolvedIds.add(id);
            }
          }
          byMatcher = (author) => {
            const handle =
              author.view?.handle ?? knownHandles.get(author.by.actor) ?? null;
            if (matchesActorFilter(filter, { id: author.by.actor, handle })) {
              return true;
            }
            if (under) {
              for (const id of resolvedIds) {
                if (isOrUnder(id, author.by.actor)) return true;
              }
              return false;
            }
            return resolvedIds.has(author.by.actor);
          };
        }
      }

      let mentionsMatcher: ((text: string) => boolean) | undefined;
      if (query.mentions !== undefined && query.mentions.length > 0) {
        const filter = query.mentions;
        const knownActors = [...knownHandles.entries()].map(([id, handle]) => ({
          id,
          handle,
        }));
        mentionsMatcher = (text) =>
          matchesMention(text, filter, {
            knownActors,
            me: { id: identity.actorId, handle: identity.card.handle },
          });
      }

      const page = store.threadsPage({
        ...(channel !== undefined ? { channel, channelSubtree } : {}),
        ...(!identity.access.readsAll
          ? { readable: (ch: string) => identity.access.readable(ch) }
          : {}),
        ...(query.before !== undefined ? { boundary: query.before } : {}),
        ...(query.after !== undefined ? { after: query.after } : {}),
        ...(query.re !== undefined ? { re: query.re } : {}),
        ...(query.text !== undefined && query.text.length > 0
          ? { text: query.text }
          : {}),
        ...(byMatcher !== undefined ? { by: byMatcher } : {}),
        ...(mentionsMatcher !== undefined ? { mentions: mentionsMatcher } : {}),
        ...(query.from !== undefined ? { from: query.from } : {}),
        ...(query.label !== undefined ? { labels: query.label } : {}),
        limit,
      });
      if (!page.ok) throw refusalToError(page.refusal);
      const threads = page.value.threads.map((summary) => ({
        message: viewOf(summary.message),
        replies: summary.replies,
        last: summary.last === null ? null : viewOf(summary.last),
      }));
      const cursor =
        threads.length === 0 && query.after !== undefined
          ? query.after
          : (page.value.cursor ?? START_BOUNDARY);
      return {
        threads,
        cursor,
        ...(query.after === undefined ? { older: page.value.older } : {}),
      };
    },

    /** The thread around any message: its root, and its replies in order. */
    async message(caller, query): Promise<ThreadView> {
      const identity = identityOf(caller);
      const entry = readableMessage(identity, query.id);
      const rootId = entry.re ?? entry.id;
      const root =
        rootId === entry.id ? entry : readableMessage(identity, rootId);
      if (query.after !== undefined && query.after !== rootId) {
        const named = store.getMessage(query.after);
        if (!named.ok || named.value.re !== rootId) {
          throw badRequest(
            `after: ${query.after} isn't a message of this thread`,
          );
        }
      }
      const replies = store
        .getReplies(rootId, {
          after: query.after,
          // Without a limit the thread reads whole.
          limit:
            query.limit === undefined
              ? "all"
              : pageLimit(query.limit, THREADS_LIMIT_DEFAULT, PAGE_LIMIT_MAX),
        })
        .map(viewOf);
      const last = replies[replies.length - 1];
      const pendingSchedules = options.schedulesForThread?.(rootId);
      return {
        message: root,
        replies,
        cursor: last === undefined ? (query.after ?? rootId) : last.id,
        ...(pendingSchedules !== undefined
          ? { schedules: pendingSchedules }
          : {}),
      };
    },

    /** The caller's own post with a client id, as it landed. */
    async posted(caller, body): Promise<Protocol["posted"]["output"]> {
      const identity = identityOf(caller);
      ensureClientId(caller, body.id, identity.principalId);
      const found = store.findByClient(body.id);
      if (found.ok) {
        const message = viewOf(found.value);
        if (wroteAs(identity, message.by)) {
          ensureReadable(identity, message.channel, body.id);
          return { message };
        }
      }
      throw new HttpError(
        404,
        "post_not_found",
        `no post of yours has id ${body.id}`,
      );
    },

    /** Post or reply: the fences hold while the write lands. */
    async post(caller, input): Promise<Protocol["post"]["output"]> {
      const identity = identityOf(caller);
      const hasAttachments = (input.attachments?.length ?? 0) > 0;
      ensureText(input.text, hasAttachments);
      let attachments: Attachment[] = [];
      if (hasAttachments) {
        if (options.resolveAttachments === undefined) {
          throw new HttpError(
            501,
            "no_files",
            "this board keeps no files: posts carry none",
          );
        }
        attachments = options.resolveAttachments(caller, input.attachments);
      }
      const guarded = labelApi.guardCallerLabels(input.labels ?? {});
      if (!guarded.ok) throw labelRefusal(guarded.error);
      if (Object.keys(input.labels ?? {}).length > LABELS_MAX) {
        throw tooManyLabels();
      }
      const author = authorOf(identity, caller);

      // A reply lands in its root's thread, after the thread's newest message
      // unless the request says which one it follows.
      if (input.re !== undefined) {
        if (input.channel !== undefined) {
          throw badRequest("a post takes channel or re, never both");
        }
        const target = readableMessage(identity, input.re);
        const rootId = target.re ?? target.id;
        const channel = target.channel;
        ensurePermission(identity, "post", channel);
        if (Object.keys(input.labels ?? {}).length > 0) {
          ensurePermission(identity, "label", channel);
        }
        options.validateBlocks?.(input.text);
        let after: string;
        if (input.after !== undefined) {
          if (input.after !== rootId) {
            const named = store.getMessage(input.after);
            if (!named.ok || named.value.re !== rootId) {
              throw badRequest(
                `after: ${input.after} isn't a message of this thread`,
              );
            }
          }
          after = input.after;
        } else {
          const newest = store.getReplies(rootId, { limit: 1 })[0];
          after = newest === undefined ? rootId : newest.id;
        }
        const place = {
          channel,
          re: rootId,
          // The resolved target's own id, never the raw ref: a retry compares
          // against what the store wrote.
          replyTo: target.id === rootId ? null : target.id,
        };
        ensureClientId(caller, input.id, identity.principalId);
        if (input.id !== undefined) {
          const replay = ownPost(identity, input.id, place);
          if (replay !== null) return { message: replay };
        }
        const written = store.reply({
          channel,
          thread: rootId,
          after,
          replyTo: place.replyTo,
          text: input.text,
          labels: input.labels,
          author,
          clientId: input.id ?? null,
          noSync: input.noSync ?? false,
          attachments,
        });
        if (!written.ok) throw refusalToError(written.refusal);
        options.onPost?.(rootId, identity.actorId);
        return { message: viewOf(written.value) };
      }

      // A root starts a thread in the channel it names, which the caller needn't read.
      if (input.channel === undefined)
        throw badRequest("a post needs a channel");
      if (input.after !== undefined) throw badRequest("after is for replies");
      const channel = ensureChannel(input.channel);
      ensurePermission(identity, "post", channel);
      if (Object.keys(input.labels ?? {}).length > 0) {
        ensurePermission(identity, "label", channel);
      }
      options.validateBlocks?.(input.text);
      const place = { channel, re: null, replyTo: null };
      ensureClientId(caller, input.id, identity.principalId);
      if (input.id !== undefined) {
        const replay = ownPost(identity, input.id, place);
        if (replay !== null) return { message: replay };
      }
      const written = store.post({
        channel,
        text: input.text,
        labels: input.labels,
        author,
        clientId: input.id ?? null,
        noSync: input.noSync ?? false,
        attachments,
      });
      if (!written.ok) throw refusalToError(written.refusal);
      options.onPost?.(written.value.id, identity.actorId);
      return { message: viewOf(written.value) };
    },

    /** Edit: the author's own text, fenced at its revision. */
    async edit(caller, input): Promise<{ ok: true }> {
      const identity = identityOf(caller);
      ensureText(input.text);
      const entry = readableMessage(identity, input.id);
      if (!wroteAs(identity, entry.by)) {
        throw forbidden("only the author can edit a message");
      }
      ensurePermission(identity, "post", entry.channel);
      if (entry.deleted) {
        if (input.revision !== undefined && input.revision !== entry.revision) {
          throw revisionConflict(entry.revision);
        }
        throw badRequest("message was deleted", "message_deleted");
      }
      options.validateBlocks?.(input.text);
      const written = store.edit(input.id, {
        text: input.text,
        ...(input.revision !== undefined ? { revision: input.revision } : {}),
        actor: identity.actorId,
        principal: identity.principalId,
        by: authorOf(identity, caller).by,
      });
      if (!written.ok) throw refusalToError(written.refusal);
      return { ok: true };
    },

    /** Delete: a tombstone, never a removal. Deleting again is nothing. */
    async delete(caller, input): Promise<{ ok: true }> {
      const identity = identityOf(caller);
      const entry = readableMessage(identity, input.id);
      if (!wroteAs(identity, entry.by)) {
        throw forbidden("only the author can delete a message");
      }
      ensurePermission(identity, "post", entry.channel);
      const revision = input?.revision;
      if (entry.deleted) {
        if (revision !== undefined && revision !== entry.revision) {
          throw revisionConflict(entry.revision);
        }
        const scrubbed = store.scrubDeletedMessage(input.id);
        if (!scrubbed.ok) throw refusalToError(scrubbed.refusal);
        return { ok: true };
      }
      const written = store.deleteMessage(input.id, {
        ...(revision !== undefined ? { revision } : {}),
        actor: identity.actorId,
      });
      if (!written.ok) throw refusalToError(written.refusal);
      return { ok: true };
    },

    /** React: a version bump on the message, revision untouched. */
    async react(caller, input): Promise<{ ok: true }> {
      const identity = identityOf(caller);
      const entry = readableMessage(identity, input.id);
      ensurePermission(identity, "react", entry.channel);
      if (entry.deleted)
        throw badRequest("message was deleted", "message_deleted");
      const written = store.react(input.id, {
        emoji: input.emoji,
        remove: input.remove ?? false,
        actor: identity.actorId,
        by: authorOf(identity, caller).by,
        capped: true,
      });
      if (!written.ok) throw refusalToError(written.refusal);
      return { ok: true };
    },

    /** Label: set and unset, fenced by the conditions the write checks. */
    async label(caller, input): Promise<{ ok: true }> {
      const identity = identityOf(caller);
      const conditions = Object.entries(input.if ?? {});
      if (conditions.length > LABEL_CONDITIONS_MAX) {
        throw badRequest(
          `a label write checks ${LABEL_CONDITIONS_MAX} labels at most`,
        );
      }
      if (
        Object.keys(input.set ?? {}).length > LABELS_MAX ||
        (input.unset?.length ?? 0) > LABELS_MAX
      ) {
        throw tooManyLabels();
      }
      const entry = readableMessage(identity, input.id);
      ensurePermission(identity, "label", entry.channel);
      const touchedLabels = [
        ...Object.keys(input.set ?? {}),
        ...(input.unset ?? []),
      ];
      if (touchedLabels.some(isAuthorLabel) && !wroteAs(identity, entry.by)) {
        throw forbidden(
          `only the author can change a message's labels under ${AUTHOR_LABEL_PREFIX}`,
        );
      }
      if (entry.deleted)
        throw badRequest("message was deleted", "message_deleted");
      const written = store.setLabels(input.id, {
        set: input.set,
        unset: input.unset,
        if: input.if,
        actor: identity.actorId,
        by: authorOf(identity, caller).by,
        capped: true,
      });
      if (!written.ok) throw refusalToError(written.refusal);
      return { ok: true };
    },
  } satisfies ThreadsRoutes;
}
