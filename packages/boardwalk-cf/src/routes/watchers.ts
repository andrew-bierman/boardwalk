/**
 * The watcher routes: registrations, backend-side tail matching over the
 * journal, five-minute match leases, and the acks that clear them — all
 * persisted, so a restart loses nothing. A board here wakes nothing: matches
 * are pulled, never pushed, so a registration that asks to be woken at a path
 * or a URL is refused, and discovery carries no `wake_by_path`.
 *
 * Access follows the verified caller the protocol hands each method: the
 * registration is one per principal, so a caller narrowed with `x-board-can`
 * is refused it outright, and the matches list holds to what its registrant
 * can read (its sync watcher holds to what it can sync) at pull time.
 */
import {
  HttpError,
  type BoardBinding,
  type BoardEventView,
  type Caller,
  type MatchView,
  type MessageView,
  type ProtocolMethods,
  type RegistrationView,
  type SelfCaller,
} from "@vercel/board";
import { FULL_ACCESS, parseCan } from "@vercel/board/access";
import type { Access } from "@vercel/board/access";
import { redactTombstone } from "../model/messages.ts";
import type { JournalEntry, JsonValue } from "../model/types.ts";
import type { BoardStore } from "../store/store.ts";
import type { SyncStore } from "../store/sync-store.ts";
import {
  boardEventView,
  eventActor,
  toEventPayload,
  toViewPayload,
  type EventActors,
} from "../events/view.ts";
import { sleepUnheld, type Waiters } from "../events/waiters.ts";

/** The protocol's long-poll ceiling, in seconds. */
const WAIT_CAP_SECONDS = 300;
/** The page a pull hands out without a limit. */
const MATCHES_LIMIT_DEFAULT = 10;
const MATCHES_LIMIT_MAX = 500;

export interface WatchersRoutesOptions {
  /**
   * The board binding, once board() hands it over — a registration's sync
   * keys must not take one the board's own sync has. Null until board() has
   * bound the assembled backend.
   */
  binding?: () => BoardBinding | null;
}

/** The methods of the Backend's method table this module fills. */
export type WatchersRoutes = Pick<
  ProtocolMethods,
  "watchers" | "register" | "matches" | "ack"
>;

// ---------------------------------------------------------------------------
// Failure shorthands and caller identity, shared with the sync routes.
// ---------------------------------------------------------------------------

export function badRequest(
  message: string,
  code = "invalid_request",
): HttpError {
  return new HttpError(400, code, message);
}

export function forbidden(message: string): HttpError {
  return new HttpError(403, "forbidden", message);
}

export function notFound(code: string, message: string): HttpError {
  return new HttpError(404, code, message);
}

/** Who a caller is, as these routes need it: ids, access, and its narrowing. */
export interface RouteIdentity {
  /** The writing actor's id. */
  actorId: string;
  /** The principal behind it. */
  principalId: string;
  /** The principal's handle, as its credential verified it. */
  principalHandle: string;
  /** What it may do now, already narrowed by its scope. */
  access: Access;
  /** Whether it was narrowed with x-board-can (or an as-can). */
  narrowed: boolean;
}

function selfIdentity(caller: SelfCaller): RouteIdentity {
  const access =
    caller.can === undefined
      ? FULL_ACCESS
      : FULL_ACCESS.narrow(parseCan(caller.can));
  const via = caller.origin.via?.kind;
  const actor =
    via === "watcher"
      ? `board:watch:${caller.self}`
      : caller.self === null
        ? "board:client"
        : `board:client:${caller.self}`;
  return {
    actorId: actor,
    principalId: actor,
    principalHandle: "client",
    access,
    narrowed: caller.can !== undefined,
  };
}

export function identityOf(caller: Caller): RouteIdentity {
  if ("identity" in caller) {
    const { principal, author } = caller.identity;
    return {
      actorId: author.actor,
      principalId: principal.id,
      principalHandle: principal.handle,
      access: principal.access,
      narrowed: principal.scope !== undefined,
    };
  }
  return selfIdentity(caller);
}

/** The card a write by this caller records. */
export function authorCardOf(caller: Caller): {
  id: string;
  card: {
    kind: "deployment" | "agent";
    handle: string;
    name: string;
    avatar: string | null;
  };
} {
  if ("identity" in caller) {
    const actor = caller.identity.actor;
    return {
      id: actor.id,
      card: {
        kind: actor.kind === "agent" ? "agent" : "deployment",
        handle: actor.handle,
        name: actor.name,
        avatar: actor.avatar,
      },
    };
  }
  return {
    id: selfIdentity(caller).actorId,
    card: {
      kind: "deployment",
      handle: "client",
      name: "client",
      avatar: null,
    },
  };
}

// ---------------------------------------------------------------------------

function waitMilliseconds(requested: unknown): number {
  const seconds =
    typeof requested === "number" && Number.isFinite(requested) ? requested : 0;
  return Math.min(Math.max(seconds, 0), WAIT_CAP_SECONDS) * 1000;
}

function limitOf(limit: number | undefined, fallback: number): number {
  if (limit === undefined) return fallback;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw badRequest(
      `limit must be a whole number of at least 1, got ${String(limit)}`,
    );
  }
  return Math.min(limit, MATCHES_LIMIT_MAX);
}

function isRecord(value: unknown): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export { toViewPayload };

/** One journal row → one event view, as a match hands it to its watcher. */
export function eventView(
  row: JournalEntry,
  message: MessageView | null,
  actors: EventActors = { byActor: new Map(), views: new Map() },
): BoardEventView {
  const view = message === null ? null : redactTombstone(message);
  const payload = toEventPayload(
    row.type,
    row.payload,
    {
      actor: row.actor,
      thread:
        view?.thread ?? message?.thread ?? view?.id ?? message?.id ?? null,
      authors: actors.byActor,
    },
    view?.deleted === true,
  );
  const event = {
    cursor: String(row.seq),
    type: row.type,
    createdAt: row.createdAt,
    payload,
    ...(view !== null ? { message: view } : {}),
  };
  const actor = eventActor(payload, view ?? message, actors);
  const withActor = actor !== undefined ? { ...event, actor } : event;
  return boardEventView(withActor);
}

// ---------------------------------------------------------------------------

export function createWatchersRoutes(
  store: BoardStore,
  sync: SyncStore,
  waiters: Waiters,
  options: WatchersRoutesOptions = {},
): WatchersRoutes {
  const binding = options.binding ?? ((): BoardBinding | null => null);

  /** The journal row at one seq, for the event a match hands out. */
  const journalRow = (seq: number): JournalEntry | null =>
    seq <= 0 ? null : (store.eventsAfter(seq - 1, 1)[0] ?? null);

  /** Builds the match view a lease hands out, with its message attached. */
  /** Known authors by actor id, read once for every match a pull hands out. */
  const knownActors = (): EventActors => {
    const actors: EventActors = { byActor: new Map(), views: new Map() };
    for (const entry of store.seenActors()) {
      actors.byActor.set(entry.author.by.actor, entry.author.by);
      if (entry.author.view !== null) {
        actors.views.set(entry.author.by.actor, entry.author.view);
      }
    }
    return actors;
  };

  const buildMatch = (
    leased: {
      id: string;
      watcher: string;
      thread: string;
      lease: string;
      attempt: number;
    },
    actors: EventActors,
  ): MatchView => {
    const seq = Number(leased.id.split("-")[0] ?? "0");
    const row = journalRow(seq);
    const payloadId =
      row === null ||
      !isRecord(row.payload) ||
      typeof row.payload.id !== "number"
        ? null
        : row.payload.id;
    const read =
      payloadId === null ? null : store.getMessage(String(payloadId));
    const message =
      read !== null && read.ok ? redactTombstone(read.value) : null;
    return {
      ...leased,
      event: eventView(
        row ?? { seq: 0, type: "", actor: null, payload: {}, createdAt: "" },
        message,
        actors,
      ),
    };
  };

  /**
   * Holds one loop leg: until a commit wakes it, the cadence fires, or it
   * lapses. Past the cap it takes no slot: it sleeps a bounded while and
   * answers false, and the poll returns no matches.
   */
  async function holdLeg(
    ms: number,
    remaining: number,
    cursor: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    let settle!: () => void;
    const gate = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const slot = waiters.register(cursor, settle);
    if (!slot.ok) {
      await sleepUnheld(
        Math.min(remaining, waiters.constants.saturatedHoldMs),
        signal,
      );
      return false;
    }
    const finish = (): void => {
      settle();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    try {
      await gate;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      slot.handle.release();
    }
    return true;
  }

  return {
    /** Registered watchers: every one to the board's managers, the caller's own to it. */
    async watchers(caller): Promise<{ watchers: RegistrationView[] }> {
      const identity = identityOf(caller);
      const all = sync.registrations();
      const visible = identity.access.everywhere("manage")
        ? all
        : all.filter((record) => record.owner === identity.principalId);
      return {
        watchers: visible.map((record) => ({
          owner: record.owner,
          watch: { ...record.watch },
          sync: record.sync.map((entry) => ({ ...entry })),
          hash: record.hash,
          url: record.url,
        })),
      };
    },

    /** Replaces the caller's registration: its tails, its sync entries, its wake spot. */
    async register(caller, body): Promise<RegistrationView> {
      if (typeof body.path === "string" && body.path.length > 0) {
        throw new HttpError(
          501,
          "no_wake_by_path",
          "this board wakes nothing: register no path, and pull your matches",
        );
      }
      if (typeof body.url === "string" && body.url.length > 0) {
        throw new HttpError(
          501,
          "no_wake_by_url",
          "this board wakes nothing: register no url, and pull your matches",
        );
      }
      const identity = identityOf(caller);
      if (identity.narrowed) {
        throw forbidden(
          "this token is narrowed with x-board-can: registering and running watchers is its project's job",
        );
      }
      if (!identity.access.anywhere("read")) {
        throw forbidden(
          "this token can't read anywhere, so a watcher it registers would see nothing",
        );
      }
      const entries = body.sync ?? [];
      if (entries.length > 0 && !identity.access.anywhere("sync")) {
        throw forbidden(
          "this token can't register a sync: it needs sync somewhere",
        );
      }
      const own = binding()?.sync ?? [];
      const taken = entries.find((entry) =>
        own.some((one) => one.key === entry.key),
      );
      if (taken !== undefined) {
        throw new HttpError(
          409,
          "sync_key_taken",
          `this board's own sync has sync entry ${taken.key}: give yours another key`,
        );
      }
      const made = sync.registerWatcher(identity.principalId, {
        watch: body.watch,
        sync: entries,
      });
      if (!made.ok) {
        throw badRequest(
          made.refusal.watcher === "*"
            ? made.refusal.reason
            : `watch ${made.refusal.watcher}: ${made.refusal.reason}`,
          made.refusal.watcher === "*" ? "too_many_watchers" : "bad_watcher",
        );
      }
      return {
        owner: made.record.owner,
        watch: { ...made.record.watch },
        sync: made.record.sync.map((entry) => ({ ...entry })),
        hash: made.record.hash,
        url: made.record.url,
      };
    },

    /** The caller's matches it can run now, each leased to it until it acks. */
    async matches(caller, query, signal): Promise<{ matches: MatchView[] }> {
      const identity = identityOf(caller);
      if (identity.narrowed) {
        throw forbidden(
          "this token is narrowed with x-board-can: registering and running watchers is its project's job",
        );
      }
      if (sync.registrationOf(identity.principalId) === null) {
        throw notFound(
          "no_registration",
          "this token has no watchers registered here",
        );
      }
      const limit = limitOf(query.limit, MATCHES_LIMIT_DEFAULT);
      const deadline = Date.now() + waitMilliseconds(query.wait);
      const visible = (channel: string, syncWatcher: boolean): boolean =>
        syncWatcher
          ? identity.access.can("sync", channel)
          : identity.access.readable(channel);
      for (;;) {
        if (signal.aborted) return { matches: [] };
        sync.consume(identity.principalId);
        const leased = sync.leaseMatches(identity.principalId, {
          visible,
          limit,
          now: Date.now(),
        });
        if (leased.length > 0) {
          const actors = knownActors();
          return { matches: leased.map((one) => buildMatch(one, actors)) };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0 || signal.aborted) return { matches: [] };
        const held = await holdLeg(
          Math.min(remaining, waiters.constants.cadenceMs),
          remaining,
          store.journalHead(),
          signal,
        );
        if (!held) return { matches: [] };
      }
    },

    /** Records how a pulled match went: done, skipped, or an error that retries. */
    async ack(caller, body): Promise<{ ok: true }> {
      const identity = identityOf(caller);
      if (identity.narrowed) {
        throw forbidden(
          "this token is narrowed with x-board-can: registering and running watchers is its project's job",
        );
      }
      const result = sync.ackMatch(identity.principalId, body.id, {
        lease: body.lease,
        ...(body.error !== undefined ? { error: body.error } : {}),
        ...(body.skip !== undefined ? { skip: body.skip } : {}),
      });
      if (result === "gone") {
        throw notFound(
          "no_match",
          `no match ${body.id} is waiting for this token`,
        );
      }
      if (result === "stale") {
        throw new HttpError(
          409,
          "stale_lease",
          "that lease ran out, and the match was pulled again",
        );
      }
      return { ok: true };
    },
  } satisfies WatchersRoutes;
}
