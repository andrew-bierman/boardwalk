import {
  HttpError,
  type Caller,
  type FollowView,
  type InboxEventView,
  type InboxEventsPage,
  type InboxItemView,
  type InboxPage,
  type MessageView,
  type Protocol,
  type ProtocolMethods,
  type SelfCaller,
} from "@vercel/board";
import { FULL_ACCESS, InvalidCan, parseCan } from "@vercel/board/access";
import type { Access } from "@vercel/board/access";
import { sleepUnheld, WAITER_DEFAULTS } from "../events/waiters.ts";
import { matchesLabels, type LabelCondition } from "../model/filters.ts";
import {
  messageRef,
  parseMessageRef,
  redactTombstone,
} from "../model/messages.ts";
import {
  CHANNEL_FOLLOWS_MAX,
  isItemUnread,
  type InboxStore,
  type StoredInboxItem,
} from "../store/inbox-store.ts";
import type { BoardStore } from "../store/store.ts";

const WAIT_CAP_SECONDS = 300;
const TIMER_MAX_MS = 2 ** 31 - 1;
const INBOX_LIMIT_DEFAULT = 50;
const INBOX_LIMIT_MAX = 100;
const INBOX_LOOK_MAX = 500;
const EVENTS_PAGE = 200;
const REPLIES_PAGE = 500;

const CHANNEL_PATH_MAX = 2048;
const CHANNEL_PATH = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/;

const CLIENT_ACTOR = "board:client";
const MIDDLEWARE_ACTOR = "board:middleware";
const SYNC_ACTOR = "board:sync";
const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface InboxRoutesOptions {
  /** Maximum concurrent held `inboxEvents` long-polls; past it a read sleeps slotless and answers empty. */
  maxWaiters?: number;
  /** How long a read past the cap sleeps before its empty page (ms). */
  saturatedHoldMs?: number;
  /** Maximum per-leg wait duration before re-checking snoozes/aborts (ms). */
  cadenceMs?: number;
}

export type InboxRoutes = Pick<
  ProtocolMethods,
  | "inboxItems"
  | "inboxEvents"
  | "addInboxItem"
  | "removeInboxItem"
  | "markInboxItem"
  | "snoozeInboxItem"
  | "follow"
  | "unfollow"
  | "follows"
>;

interface InboxIdentity {
  actorId: string;
  access: Access;
  narrowed: boolean;
}

function badRequest(message: string, code = "invalid_request"): HttpError {
  return new HttpError(400, code, message);
}

function forbidden(message: string): HttpError {
  return new HttpError(403, "forbidden", message);
}

function messageNotFound(id: string): HttpError {
  return new HttpError(404, "message_not_found", `message not found: #${id}`);
}

function notInInbox(id: string): HttpError {
  return new HttpError(404, "not_in_inbox", `#${id} isn't in your inbox`);
}

function selfIdentity(caller: SelfCaller): InboxIdentity {
  const via = caller.origin.via;
  let actorId: string;
  if (via?.kind === "watcher") {
    actorId = `board:watch:${caller.self}`;
  } else if (via?.kind === "middleware") {
    actorId = MIDDLEWARE_ACTOR;
  } else if (via?.kind === "engine") {
    actorId = SYNC_ACTOR;
  } else if (caller.self === null) {
    actorId = CLIENT_ACTOR;
  } else {
    if (!PROFILE_ID.test(caller.self)) {
      throw badRequest(
        `as: profiles use lowercase letters, numbers, - and _, got: ${caller.self}`,
      );
    }
    actorId = `${CLIENT_ACTOR}:${caller.self}`;
  }
  let access: Access = FULL_ACCESS;
  if (caller.can !== undefined) {
    try {
      access = FULL_ACCESS.narrow(parseCan(caller.can));
    } catch (error) {
      if (error instanceof InvalidCan) {
        throw badRequest(error.message, "invalid_scope");
      }
      throw error;
    }
  }
  return { actorId, access, narrowed: caller.can !== undefined };
}

function identityOf(caller: Caller): InboxIdentity {
  if ("identity" in caller) {
    return {
      actorId: caller.identity.actor.id,
      access: caller.identity.principal.access,
      narrowed: caller.identity.principal.scope !== undefined,
    };
  }
  return selfIdentity(caller);
}

function namedChannel(followed: string): string {
  return followed.endsWith("/") ? followed.slice(0, -1) : followed;
}

function ensureFollowChannel(raw: string): string {
  const channelPath = namedChannel(raw);
  if (
    channelPath.length === 0 ||
    channelPath.length > CHANNEL_PATH_MAX ||
    !CHANNEL_PATH.test(channelPath)
  ) {
    throw badRequest(
      `channel: ${JSON.stringify(raw)} isn't a valid channel path`,
    );
  }
  return channelPath;
}

function parseNonNegCursor(raw: string, label: string): number {
  if (!/^\d{1,15}$/.test(raw)) {
    throw badRequest(`${raw} isn't a ${label}`, "invalid_cursor");
  }
  return Number(raw);
}

function parseLimit(requested: number | undefined): number {
  if (requested === undefined) return INBOX_LIMIT_DEFAULT;
  if (!Number.isSafeInteger(requested) || requested < 1) {
    throw badRequest(
      `limit must be a whole number of at least 1, got ${String(requested)}`,
    );
  }
  return Math.min(requested, INBOX_LIMIT_MAX);
}

function waitMilliseconds(requested: number | undefined): number {
  const seconds =
    typeof requested === "number" && Number.isFinite(requested) ? requested : 0;
  return Math.min(Math.max(seconds, 0), WAIT_CAP_SECONDS) * 1000;
}

/**
 * The 9 user inbox protocol methods over `InboxStore` and `BoardStore`.
 */
export function createInboxRoutes(
  store: BoardStore,
  inbox: InboxStore,
  options: InboxRoutesOptions = {},
): InboxRoutes {
  const maxWaiters = options.maxWaiters ?? WAITER_DEFAULTS.maxWaiters;
  const cadenceMs = options.cadenceMs ?? WAITER_DEFAULTS.cadenceMs;
  const saturatedHoldMs =
    options.saturatedHoldMs ?? WAITER_DEFAULTS.saturatedHoldMs;
  let activeWaiters = 0;

  function readableMessage(identity: InboxIdentity, id: string): MessageView {
    const numeric = parseMessageRef(id);
    if (numeric === null || numeric === 0) throw messageNotFound(id);
    const read = store.getMessage(id);
    if (!read.ok || !identity.access.readable(read.value.channel)) {
      throw messageNotFound(id);
    }
    return read.value;
  }

  function latestThreadMessage(root: MessageView): MessageView {
    const replies = store.getReplies(root.id, { limit: REPLIES_PAGE });
    for (let i = replies.length - 1; i >= 0; i--) {
      const reply = replies[i];
      if (reply !== undefined && !reply.deleted) {
        return redactTombstone(reply);
      }
    }
    return redactTombstone(root);
  }

  function collectMessagesFrom(
    threadId: number,
    found: MessageView,
  ): MessageView[] {
    const rootRef = messageRef(threadId);
    const collected: MessageView[] = [];
    if (Number(found.id) === threadId) {
      const rootRead = store.getMessage(rootRef);
      if (rootRead.ok) collected.push(rootRead.value);
    } else {
      collected.push(found);
    }

    let after = found.id;
    for (;;) {
      const page = store.getReplies(rootRef, { after, limit: REPLIES_PAGE });
      if (page.length === 0) break;
      collected.push(...page);
      if (page.length < REPLIES_PAGE) break;
      const last = page[page.length - 1];
      if (last === undefined || last.id === after) break;
      after = last.id;
    }
    return collected;
  }

  function buildItemView(
    access: Access,
    item: StoredInboxItem,
  ): { root: MessageView; view: InboxItemView } | null {
    const firstRead = store.getMessage(messageRef(item.threadId));
    if (!firstRead.ok || !access.readable(firstRead.value.channel)) {
      return null;
    }
    const first = redactTombstone(firstRead.value);
    let last: MessageView;
    if (item.messageId !== null) {
      const aloneRead = store.getMessage(messageRef(item.messageId));
      if (!aloneRead.ok) return null;
      last = redactTombstone(aloneRead.value);
    } else {
      last = latestThreadMessage(firstRead.value);
    }
    const firstUnread = item.unreadIds[0];
    return {
      root: first,
      view: {
        thread: messageRef(item.threadId),
        message: item.messageId === null ? null : messageRef(item.messageId),
        reader: item.reader,
        first,
        last,
        unread: item.unreadIds.length,
        unreadFrom: firstUnread === undefined ? null : messageRef(firstUnread),
        unreadTask: item.unreadTask,
        reasons: [...item.reasons],
        snoozed:
          item.snoozedUntil === null
            ? null
            : new Date(item.snoozedUntil).toISOString(),
        at: new Date(item.atMs).toISOString(),
        version: item.version,
      },
    };
  }

  function readChanges(
    identity: InboxIdentity,
    fromSeq: number,
  ): { events: InboxEventView[]; cursor: number; full: boolean } {
    const {
      events: raw,
      cursor,
      full,
    } = inbox.eventsAfter(identity.actorId, fromSeq, EVENTS_PAGE);
    const latestByKey = new Map<string, (typeof raw)[number]>();
    for (const ev of raw) {
      latestByKey.delete(ev.itemKey);
      latestByKey.set(ev.itemKey, ev);
    }

    const told: { at: number; event: InboxEventView }[] = [];
    for (const ev of latestByKey.values()) {
      const current = inbox.getItem(identity.actorId, ev.itemKey);
      if (current === null) {
        if (
          ev.eventType === "removed" &&
          identity.access.readable(ev.channel)
        ) {
          told.push({
            at: ev.seq,
            event: {
              type: "inbox.removed",
              cursor: messageRef(ev.seq),
              version: ev.seq,
              thread: messageRef(ev.threadId),
              message: ev.messageId === null ? null : messageRef(ev.messageId),
              reader: identity.actorId,
            },
          });
        }
        continue;
      }
      if (!identity.access.readable(current.channel)) continue;
      const built = buildItemView(identity.access, current);
      if (built === null) continue;
      const came =
        current.cameVersion !== null &&
        current.cameChange !== null &&
        current.cameVersion > fromSeq &&
        current.cameVersion <= cursor
          ? { version: current.cameVersion, change: current.cameChange }
          : null;
      const at = came?.version ?? ev.seq;
      told.push({
        at,
        event: {
          type: "inbox.item",
          cursor: messageRef(at),
          change: came?.change ?? current.lastChange,
          item: built.view,
        },
      });
    }

    told.sort((a, b) => a.at - b.at);
    return {
      events: told.map((entry) => entry.event),
      cursor,
      full,
    };
  }

  function waitForSignalOrChange(
    reader: string,
    ms: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted || ms <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let unsubStore: (() => void) | null = null;
      let unsubInbox: (() => void) | null = null;

      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        unsubStore?.();
        unsubInbox?.();
        signal.removeEventListener("abort", finish);
        resolve();
      };

      unsubStore = store.onCommit(finish);
      unsubInbox = inbox.onChange(reader, finish);
      signal.addEventListener("abort", finish, { once: true });
      timer = setTimeout(finish, Math.min(ms, TIMER_MAX_MS));
    });
  }

  return {
    async inboxItems(caller, query): Promise<InboxPage> {
      const identity = identityOf(caller);
      if (query.unread === true && query.read === true) {
        throw badRequest("unread and read cannot both be true");
      }
      inbox.takeIn(identity.actorId, identity.access, identity.narrowed);
      inbox.wake(identity.actorId);

      const before =
        query.before === undefined
          ? undefined
          : parseNonNegCursor(query.before, "page of this inbox");
      const limit = parseLimit(query.limit);
      const labels = query.label ?? [];

      const { items: allItems, eventSeq } = inbox.snapshot(identity.actorId);
      const readable = allItems.filter((item) =>
        identity.access.readable(item.channel),
      );
      const listed = readable.filter(
        (item) =>
          (query.snoozed === true) === (item.snoozedUntil !== null) &&
          (query.unread !== true || isItemUnread(item)) &&
          (query.read !== true || !isItemUnread(item)) &&
          (before === undefined || item.orderSeq < before),
      );

      const items: InboxItemView[] = [];
      let reached: StoredInboxItem | undefined;
      let older: string | null = null;
      let looked = 0;

      for (const item of listed) {
        if (items.length === limit || looked === INBOX_LOOK_MAX) {
          if (reached !== undefined) older = messageRef(reached.orderSeq);
          break;
        }
        looked++;
        reached = item;
        const built = buildItemView(identity.access, item);
        if (built === null) continue;
        if (
          !matchesLabels(
            built.root.labels,
            labels as ReadonlyArray<LabelCondition>,
          )
        ) {
          continue;
        }
        items.push(built.view);
      }

      const unread = readable.filter(
        (item) => item.snoozedUntil === null && isItemUnread(item),
      ).length;

      return {
        items,
        cursor: messageRef(eventSeq),
        older,
        unread,
      };
    },

    async inboxEvents(caller, query, signal): Promise<InboxEventsPage> {
      const identity = identityOf(caller);
      const startNow = Date.now();
      inbox.takeIn(identity.actorId, identity.access, identity.narrowed);
      inbox.wake(identity.actorId, startNow);

      const end = inbox.eventHead(identity.actorId);
      const asked =
        query.after === undefined
          ? undefined
          : parseNonNegCursor(query.after, "cursor of this inbox");
      let cursor = asked === undefined || asked > end ? end : asked;

      const deadline = startNow + waitMilliseconds(query.wait);

      const first = readChanges(identity, cursor);
      cursor = first.cursor;
      if (
        first.events.length > 0 ||
        first.full ||
        Date.now() >= deadline ||
        signal.aborted
      ) {
        return {
          events: first.events,
          cursor: messageRef(cursor),
        };
      }

      if (activeWaiters >= maxWaiters) {
        // Past the cap the read takes no slot: it sleeps a bounded while and
        // answers an empty page at its cursor. A refusal would close a
        // streaming client's feed and send it straight back to reconnect.
        await sleepUnheld(
          Math.min(deadline - Date.now(), saturatedHoldMs),
          signal,
        );
        return { events: [], cursor: messageRef(cursor) };
      }

      activeWaiters++;
      try {
        for (;;) {
          const { items } = inbox.snapshot(identity.actorId);
          let earliestSnooze = Number.POSITIVE_INFINITY;
          for (const item of items) {
            if (
              item.snoozedUntil !== null &&
              identity.access.readable(item.channel) &&
              item.snoozedUntil < earliestSnooze
            ) {
              earliestSnooze = item.snoozedUntil;
            }
          }
          const nowMs = Date.now();
          const remaining = Math.min(deadline, earliestSnooze) - nowMs;
          const legMs = Math.min(Math.max(0, remaining), cadenceMs);
          if (legMs > 0) {
            await waitForSignalOrChange(identity.actorId, legMs, signal);
          }

          const afterWaitMs = Date.now();
          if (!signal.aborted) {
            inbox.takeIn(identity.actorId, identity.access, identity.narrowed);
            inbox.wake(identity.actorId, afterWaitMs);
          }

          const read = readChanges(identity, cursor);
          cursor = read.cursor;
          if (
            read.events.length > 0 ||
            read.full ||
            signal.aborted ||
            afterWaitMs >= deadline
          ) {
            return {
              events: read.events,
              cursor: messageRef(cursor),
            };
          }
        }
      } finally {
        activeWaiters--;
      }
    },

    async addInboxItem(
      caller,
      body,
    ): Promise<Protocol["addInboxItem"]["output"]> {
      const identity = identityOf(caller);
      inbox.takeIn(identity.actorId, identity.access, identity.narrowed);

      const found = readableMessage(identity, body.id);
      const foundId = Number(found.id);
      const rootId = found.re === null ? foundId : Number(found.re);
      const messageId = found.re === null ? null : foundId;
      if (messageId !== null && found.deleted) {
        throw messageNotFound(body.id);
      }

      const rootMsg =
        found.re === null
          ? found
          : readableMessage(identity, messageRef(rootId));
      const lastMsgId = messageId ?? Number(latestThreadMessage(rootMsg).id);

      const stored = inbox.addItem({
        reader: identity.actorId,
        threadId: rootId,
        messageId,
        channel: found.channel,
        lastMsgId,
      });

      const built = buildItemView(identity.access, stored);
      if (built === null) throw messageNotFound(body.id);
      return { item: built.view };
    },

    async removeInboxItem(
      caller,
      body,
    ): Promise<Protocol["removeInboxItem"]["output"]> {
      const identity = identityOf(caller);
      inbox.takeIn(identity.actorId, identity.access, identity.narrowed);

      const found = readableMessage(identity, body.id);
      const foundId = Number(found.id);
      const rootId = found.re === null ? foundId : Number(found.re);
      const item = inbox.findItemForMessage(identity.actorId, rootId, foundId);
      if (item === null) return { removed: false };

      const removed = inbox.removeItem(identity.actorId, item.itemKey);
      return { removed };
    },

    async markInboxItem(
      caller,
      body,
    ): Promise<Protocol["markInboxItem"]["output"]> {
      const identity = identityOf(caller);
      const head = store.journalHead();
      const latestMsg = store.latestMessageId();
      inbox.takeIn(identity.actorId, identity.access, identity.narrowed);
      inbox.wake(identity.actorId);

      const found = readableMessage(identity, body.id);
      const foundId = Number(found.id);
      const rootId = found.re === null ? foundId : Number(found.re);
      const item = inbox.findItemForMessage(identity.actorId, rootId, foundId);
      if (item === null) throw notInInbox(body.id);

      let updated: StoredInboxItem | null;
      if (body.unread !== true) {
        const markingWholeThread =
          item.messageId === null && foundId === item.threadId;
        const throughMsgId = markingWholeThread
          ? Math.max(latestMsg, foundId)
          : foundId;
        const throughSeq = markingWholeThread
          ? Math.max(head, store.journalHead())
          : store.messagePostedSeq(foundId);
        updated = inbox.markRead(
          identity.actorId,
          item.itemKey,
          throughMsgId,
          throughSeq,
          markingWholeThread || item.messageId !== null,
        );
      } else {
        let unreadIds: number[];
        if (item.messageId !== null) {
          unreadIds = [foundId];
        } else {
          const allFromFound = collectMessagesFrom(item.threadId, found);
          const since = allFromFound
            .filter(
              (msg) =>
                Number(msg.id) >= foundId &&
                !msg.deleted &&
                msg.by.actor !== identity.actorId,
            )
            .map((msg) => Number(msg.id))
            .sort((a, b) => a - b);
          unreadIds = since.length > 0 ? since : [foundId];
        }
        updated = inbox.markUnread(
          identity.actorId,
          item.itemKey,
          foundId,
          unreadIds,
        );
      }

      if (updated === null) throw notInInbox(body.id);
      const built = buildItemView(identity.access, updated);
      if (built === null) throw notInInbox(body.id);
      return { item: built.view };
    },

    async snoozeInboxItem(
      caller,
      body,
    ): Promise<Protocol["snoozeInboxItem"]["output"]> {
      const identity = identityOf(caller);
      inbox.takeIn(identity.actorId, identity.access, identity.narrowed);
      inbox.wake(identity.actorId);

      const found = readableMessage(identity, body.id);
      const foundId = Number(found.id);
      const rootId = found.re === null ? foundId : Number(found.re);
      const item = inbox.findItemForMessage(identity.actorId, rootId, foundId);
      if (item === null) throw notInInbox(body.id);

      let untilMs: number | null = null;
      if (body.until !== null) {
        const parsed = Date.parse(body.until);
        if (!Number.isFinite(parsed) || parsed <= Date.now()) {
          throw badRequest("until: a snooze ends later than now");
        }
        untilMs = parsed;
      }

      const updated = inbox.snoozeItem(identity.actorId, item.itemKey, untilMs);
      if (updated === null) throw notInInbox(body.id);
      const built = buildItemView(identity.access, updated);
      if (built === null) throw notInInbox(body.id);
      return { item: built.view };
    },

    async follow(caller, body): Promise<Protocol["follow"]["output"]> {
      const identity = identityOf(caller);
      if ("channel" in body) {
        const channelPath = ensureFollowChannel(body.channel);
        if (!identity.access.can("read", channelPath)) {
          throw forbidden(`this caller can't read in ${channelPath}`);
        }
        inbox.takeIn(identity.actorId, identity.access, identity.narrowed);
        const followed = inbox.followChannel(identity.actorId, body.channel);
        if (followed === null) {
          throw new HttpError(
            400,
            "too_many_follows",
            `one reader follows at most ${CHANNEL_FOLLOWS_MAX} channels: unfollow one first`,
          );
        }
        return {
          follow: {
            channel: followed.channel,
            by: followed.by,
            at: new Date(followed.atMs).toISOString(),
          },
        };
      }

      const found = readableMessage(identity, body.thread);
      const rootId = found.re === null ? Number(found.id) : Number(found.re);
      inbox.takeIn(identity.actorId, identity.access, identity.narrowed);
      const followed = inbox.followThread(identity.actorId, rootId);
      return {
        follow: {
          thread: messageRef(followed.threadId),
          by: followed.by,
          at: new Date(followed.atMs).toISOString(),
        },
      };
    },

    async unfollow(caller, body): Promise<Protocol["unfollow"]["output"]> {
      const identity = identityOf(caller);
      if ("channel" in body) {
        const channelPath = ensureFollowChannel(body.channel);
        if (!identity.access.can("read", channelPath)) {
          throw forbidden(`this caller can't read in ${channelPath}`);
        }
        inbox.takeIn(identity.actorId, identity.access, identity.narrowed);
        return {
          unfollowed: inbox.unfollowChannel(identity.actorId, body.channel),
        };
      }

      const found = readableMessage(identity, body.thread);
      const rootId = found.re === null ? Number(found.id) : Number(found.re);
      inbox.takeIn(identity.actorId, identity.access, identity.narrowed);
      return {
        unfollowed: inbox.unfollowThread(identity.actorId, rootId),
      };
    },

    async follows(caller, query): Promise<Protocol["follows"]["output"]> {
      const identity = identityOf(caller);
      inbox.takeIn(identity.actorId, identity.access, identity.narrowed);

      const before =
        query.before === undefined
          ? undefined
          : parseNonNegCursor(query.before, "page of follows on this board");
      const limit = parseLimit(query.limit);
      const { channels, threads } = inbox.listFollows(identity.actorId);

      const listed: FollowView[] = [];
      if (before === undefined) {
        for (const ch of channels) {
          if (identity.access.readable(namedChannel(ch.channel))) {
            listed.push({
              channel: ch.channel,
              by: ch.by,
              at: new Date(ch.atMs).toISOString(),
            });
          }
        }
      }

      const filteredThreads = threads.filter(
        (th) => before === undefined || th.orderSeq < before,
      );
      let older: string | null = null;
      let reached: number | undefined;
      let looked = 0;
      let count = 0;

      for (const th of filteredThreads) {
        if (count === limit || looked === INBOX_LOOK_MAX) {
          if (reached !== undefined) older = String(reached);
          break;
        }
        looked++;
        reached = th.orderSeq;
        const first = store.getMessage(messageRef(th.threadId));
        if (!first.ok || !identity.access.readable(first.value.channel)) {
          continue;
        }
        listed.push({
          thread: messageRef(th.threadId),
          by: th.by,
          at: new Date(th.atMs).toISOString(),
        });
        count++;
      }

      return { follows: listed, older };
    },
  };
}
