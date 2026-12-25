import {
  HttpError,
  type BoardBinding,
  type Caller,
  type ProtocolMethods,
  type TypingPage,
  type TypingResult,
  type TypingView,
} from "@vercel/board";
import type { Access } from "@vercel/board/access";
import { createHash } from "node:crypto";
import { redactTombstone } from "../model/messages.ts";
import type { BoardStore } from "../store/store.ts";
import { accessOf, callerActorOf } from "./events.ts";

const TYPING_LEASE_DEFAULT_S = 120;
const TYPING_LEASE_MAX_S = 120;
const TYPING_WAIT_MAX_S = 300;
const TYPING_STATUS_MAX = 50;
const MAX_TYPING_ENTRIES = 1000;
const MAX_TYPING_WAITERS = 64;
const SATURATED_RETRY_AFTER_S = 2;

interface TypingEntry {
  thread: string;
  channel: string;
  actor: TypingView["actor"];
  status?: string;
  until: number;
  since: number;
}

function typingCallerOf(caller: Caller): {
  access: Access;
  actor: TypingView["actor"];
} {
  if ("identity" in caller) {
    const { principal, actor } = caller.identity;
    return {
      access: principal.access,
      actor: {
        id: actor.id,
        kind: actor.kind,
        handle: actor.handle,
        name: actor.name,
        avatar: actor.avatar ?? null,
        ...(actor.via !== undefined ? { via: actor.via } : {}),
        ...(actor.platform !== undefined ? { platform: actor.platform } : {}),
      },
    };
  }
  // A `can` that does not parse is a 400 `invalid_scope`, as the feed answers it.
  const access = accessOf(caller);
  // The id a post by this caller records, so the post clears this entry.
  const { id, handle } = callerActorOf(caller);
  return {
    access,
    actor: {
      id,
      kind: "deployment",
      handle,
      name: handle,
      avatar: null,
    },
  };
}

export type TypingRoutes = Pick<ProtocolMethods, "typing" | "listTyping">;

export interface TypingTracker {
  routes: TypingRoutes;
  /** Clears an actor's typing entry when they post in `thread`. */
  clearOnPost(thread: string, actorId: string): void;
}

function typingIn(asked: string | undefined, channel: string): boolean {
  if (asked === undefined) return true;
  if (asked.endsWith("/")) {
    return channel === asked.slice(0, -1) || channel.startsWith(asked);
  }
  return channel === asked;
}

function typingCursor(typing: readonly TypingView[]): string {
  return createHash("sha256")
    .update(JSON.stringify(typing))
    .digest("hex")
    .slice(0, 32);
}

/**
 * Ephemeral per-DO typing indicator tracker supporting `POST /messages/:id/typing`
 * (with bounded integer leases up to 120s and auto-clear on post) and `GET /typing`
 * (oldest-first, channel-filtered, long-pollable on start, status change, clear,
 * channel rename, thread deletion, and lease expiry).
 */
export function createTypingTracker(
  store: BoardStore,
  options: { binding?: () => BoardBinding | null } = {},
): TypingTracker {
  const binding = options.binding ?? ((): BoardBinding | null => null);
  const kept = new Map<string, TypingEntry>();
  let version = 0;
  let started = 0;
  const waiting = new Set<() => void>();

  const keyOf = (thread: string, actorId: string): string =>
    `${thread}\u001f${actorId}`;

  const wake = (): void => {
    for (const done of [...waiting]) done();
  };

  const changed = (): void => {
    version += 1;
    wake();
  };

  const expire = (now: number): void => {
    for (const [key, entry] of kept) {
      if (entry.until <= now) kept.delete(key);
    }
  };

  // Wake long-pollers when a channel is renamed or a thread root is deleted.
  store.onCommit((seqs) => {
    if (kept.size === 0 || seqs.length === 0) return;
    const first = Math.min(...seqs);
    const rows = store.eventsAfter(first - 1, seqs.length);
    for (const row of rows) {
      if (row.type === "channel.renamed" || row.type === "message.deleted") {
        changed();
        return;
      }
    }
  });

  const clearOnPost = (thread: string, actorId: string): void => {
    if (kept.delete(keyOf(thread, actorId))) changed();
  };

  const snapshot = (): {
    typing: TypingView[];
    changed: (ms: number, signal: AbortSignal) => Promise<void>;
  } => {
    expire(Date.now());
    const readVersion = version;
    const entries = [...kept.values()].sort((a, b) => a.since - b.since);
    const states = store.getThreadStates(entries.map((e) => e.thread));
    const typing: TypingView[] = [];
    for (const entry of entries) {
      const state = states.get(entry.thread);
      if (state !== undefined && state.deleted) continue;
      typing.push({
        thread: entry.thread,
        channel: state?.channel ?? entry.channel,
        actor: entry.actor,
        ...(entry.status !== undefined ? { status: entry.status } : {}),
      });
    }
    return {
      typing,
      changed: (ms: number, signal: AbortSignal) =>
        new Promise<void>((resolve, reject) => {
          if (version !== readVersion || ms <= 0 || signal.aborted) {
            resolve();
            return;
          }
          if (waiting.size >= MAX_TYPING_WAITERS) {
            reject(
              new HttpError(
                503,
                "events_saturated",
                "this board is holding as many typing waits as it will",
                { retryAfter: SATURATED_RETRY_AFTER_S },
              ),
            );
            return;
          }
          const now = Date.now();
          let next = ms;
          for (const entry of kept.values()) {
            const left = entry.until - now;
            if (left < next) next = left;
          }
          const done = (): void => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            waiting.delete(done);
            resolve();
          };
          const timer = setTimeout(done, Math.max(0, next));
          signal.addEventListener("abort", done, { once: true });
          waiting.add(done);
        }),
    };
  };

  const routes: TypingRoutes = {
    async typing(caller: Caller, body): Promise<TypingResult> {
      const { access, actor: actorView } = typingCallerOf(caller);
      const read = store.getMessage(body.id);
      if (
        !read.ok ||
        read.value.deleted ||
        !access.readable(read.value.channel)
      ) {
        throw new HttpError(
          404,
          "message_not_found",
          `message not found: ${body.id}`,
        );
      }
      if (!access.can("post", read.value.channel)) {
        throw new HttpError(
          403,
          "forbidden",
          `this token can't post in ${read.value.channel}`,
        );
      }
      const lease = body.lease ?? TYPING_LEASE_DEFAULT_S;
      if (
        typeof lease !== "number" ||
        !Number.isInteger(lease) ||
        lease < 1 ||
        lease > TYPING_LEASE_MAX_S
      ) {
        throw new HttpError(
          400,
          "invalid_request",
          `lease must be an integer between 1 and ${TYPING_LEASE_MAX_S} seconds`,
        );
      }
      const trimmedStatus = body.status?.trim();
      const status =
        trimmedStatus !== undefined && trimmedStatus.length > 0
          ? // By code point, as the protocol counts it: never half a character.
            [...trimmedStatus].slice(0, TYPING_STATUS_MAX).join("")
          : undefined;
      const thread = read.value.re ?? read.value.id;
      const now = Date.now();
      expire(now);
      const key = keyOf(thread, actorView.id);
      const before = kept.get(key);
      if (before === undefined && kept.size >= MAX_TYPING_ENTRIES) {
        let oldestKey: string | null = null;
        let oldestSince = Number.POSITIVE_INFINITY;
        for (const [k, entry] of kept) {
          if (entry.since < oldestSince) {
            oldestSince = entry.since;
            oldestKey = k;
          }
        }
        if (oldestKey !== null) kept.delete(oldestKey);
      }
      const until = now + lease * 1000;
      kept.set(key, {
        thread,
        channel: read.value.channel,
        actor: actorView,
        ...(status !== undefined ? { status } : {}),
        until,
        since: before?.since ?? ++started,
      });
      if (!before || before.status !== status) {
        changed();
      } else if (until < before.until) {
        wake();
      }

      const bound = binding();
      if (bound !== null) {
        const root =
          thread === read.value.id
            ? read.value
            : (() => {
                const r = store.getMessage(thread);
                return r.ok ? r.value : read.value;
              })();
        const replies = store.getReplies(thread, { limit: 500 });
        const targets = await bound.typing(
          [root, ...replies].map(redactTombstone),
          status,
        );
        return { targets };
      }
      return { targets: [] };
    },

    async listTyping(
      caller: Caller,
      query,
      signal: AbortSignal,
    ): Promise<TypingPage> {
      const { access } = typingCallerOf(caller);
      const waitS =
        typeof query.wait === "number" && Number.isFinite(query.wait)
          ? Math.min(Math.max(query.wait, 0), TYPING_WAIT_MAX_S)
          : 0;
      const until = Date.now() + waitS * 1000;

      for (;;) {
        const now = snapshot();
        const visible = now.typing.filter(
          (one) =>
            access.readable(one.channel) &&
            typingIn(query.channel, one.channel),
        );
        const cursor = typingCursor(visible);
        const left = until - Date.now();
        if (cursor !== query.after || left <= 0 || signal.aborted) {
          return { typing: visible, cursor };
        }
        await now.changed(left, signal);
      }
    },
  };

  return { routes, clearOnPost };
}
