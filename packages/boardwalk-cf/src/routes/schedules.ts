import {
  HttpError,
  type ActorView,
  type Caller,
  type Protocol,
  type ProtocolMethods,
  type ScheduleView,
  type SelfCaller,
} from "@vercel/board";
import { FULL_ACCESS, InvalidCan, parseCan } from "@vercel/board/access";
import type { Access, Permission } from "@vercel/board/access";
import { LABELS_MAX, createLabels } from "../model/labels.ts";
import {
  guardJsonBytes,
  messageRef,
  parseMessageRef,
} from "../model/messages.ts";
import { matchesActorFilter, wroteAsActor } from "../model/profiles.ts";
import type { AuthorBlob, BoardAuthor, LabelRefusal } from "../model/types.ts";
import type { AlarmScheduler } from "../storage/interface.ts";
import {
  parseScheduleRef,
  scheduleRef,
  type ScheduleCreator,
  type ScheduleCreatorPrincipal,
  type ScheduleStore,
  type StoredSchedule,
} from "../store/schedule-store.ts";
import type { BoardStore } from "../store/store.ts";

const MESSAGE_TEXT_MAX = 10_000;
const ATTACHMENTS_MAX = 10;
const MIN_EVERY_MS = 60_000;
/** A year, 366 days so a leap year fits: the furthest a schedule reaches. */
const MAX_SPAN_MS = 366 * 24 * 60 * 60 * 1000;
const PAST_GRACE_MS = 60_000;
const TIMER_MAX_MS = 2 ** 31 - 1;
const PENDING_SCHEDULES_MAX = 500;
const DUE_BATCH_LIMIT = 50;
const TRANSIENT_RETRY_MS = 5_000;
/**
 * How long a schedule whose send threw waits for its next attempt. A thrown
 * send usually means the database is full, which does not clear in seconds, so
 * this is slower than the transient retry to keep a stuck board from waking
 * every 5 s.
 */
const FAILED_PASS_RETRY_MS = 60_000;

const CHANNEL_PATH_MAX = 2048;
const CHANNEL_PATH = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/;

const CLIENT_ACTOR = "board:client";
const MIDDLEWARE_ACTOR = "board:middleware";
const SYNC_ACTOR = "board:sync";
const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const SYSTEM_AUTHOR: BoardAuthor = {
  actor: "board:schedule",
  principal: "board:schedule",
  profile: null,
};

const DURATION_UNITS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

const FENCED_CODE = /```[\s\S]*?```/g;
const INLINE_CODE = /`[^`\n]*`/g;
const EXACT_MENTION = /(?<![\w@.-])@\[([^\]\s]+)\]/g;

const labelApi = createLabels();

export type SchedulesRoutes = Pick<
  ProtocolMethods,
  "schedule" | "schedules" | "cancelSchedule" | "updateSchedule"
>;

export interface SchedulesRoutesOptions {
  /** Durable Object alarm hook; omitted uses an unref'd in-process timer. */
  alarm?: AlarmScheduler;
  /** Clock for testing. Defaults to Date.now. */
  now?: () => number;
  /** Called after a scheduled post/reply lands. */
  onPost?: (thread: string, actorId: string) => void;
  /** Maximum pending schedules per board. Defaults to 500. */
  maxPending?: number;
  /** Maximum due schedules fired per pass. Defaults to 50. */
  batchLimit?: number;
  /** Refuses text whose schema blocks don't validate, as a posted message's are. */
  validateBlocks?: (text: string) => void;
  /**
   * What a schedule's creator may do now, asked at each send: null once it may
   * do nothing, undefined where that can't be worked out (the send goes ahead
   * as it did when the schedule was made). Omitted, no send is re-checked.
   */
  accessFor?: (
    creator: ScheduleCreator,
  ) => Promise<Access | null | undefined> | Access | null | undefined;
}

export interface SchedulesController {
  readonly routes: SchedulesRoutes;
  /** Executes all schedules due at or before `nowMs` and re-arms the next alarm. */
  fireDueSchedules(nowMs?: number): Promise<number>;
  /** Pending schedules replying in `rootId`, for ThreadView inclusion. */
  forThread(rootId: string): ScheduleView[];
  /** Cancels any in-process fallback timer. */
  dispose(): void;
}

interface ScheduleIdentity {
  actorId: string;
  principalId: string;
  profile: string | null;
  access: Access;
  by: BoardAuthor;
  author: ActorView;
  /** The verified principal behind the caller; absent for the board's own callers. */
  principal?: ScheduleCreatorPrincipal;
}

type PostScheduleOutcome =
  | { ok: true; id: number; thread: string }
  | {
      ok: false;
      kind: "thread_deleted" | "dropped" | "transient";
      reason: string;
    };

function badRequest(message: string, code = "invalid_request"): HttpError {
  return new HttpError(400, code, message);
}

function forbidden(message: string): HttpError {
  return new HttpError(403, "forbidden", message);
}

function messageNotFound(id: string): HttpError {
  return new HttpError(404, "message_not_found", `message not found: #${id}`);
}

function scheduleNotFound(id: string): HttpError {
  return new HttpError(
    404,
    "schedule_not_found",
    `schedule not found: ${id.startsWith("s") ? id : `s${id}`}`,
  );
}

function labelRefusal(refusal: LabelRefusal): HttpError {
  return badRequest(
    refusal.code === "reserved_label"
      ? `${refusal.label} is a reserved prefix`
      : `${JSON.stringify(refusal.label)} isn't a label this board can store`,
    refusal.code,
  );
}

function parseDuration(value: string): number {
  const match = value.trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/);
  if (!match) {
    throw badRequest(
      `${value} isn't a duration like 30s, 10m, or 1h`,
      "invalid_request",
    );
  }
  const amount = Number(match[1]);
  const unit = DURATION_UNITS[match[2] ?? "ms"];
  if (!Number.isFinite(amount) || unit === undefined) {
    throw badRequest(`${value} isn't a valid duration`, "invalid_request");
  }
  return Math.round(amount * unit);
}

function ensureChannel(raw: string): string {
  if (
    raw.length === 0 ||
    raw.length > CHANNEL_PATH_MAX ||
    !CHANNEL_PATH.test(raw)
  ) {
    throw badRequest(
      `channel: ${JSON.stringify(raw)} isn't a valid channel path`,
    );
  }
  return raw;
}

function selfIdentity(caller: SelfCaller): ScheduleIdentity {
  const via = caller.origin.via;
  let actorId: string;
  let handle: string;
  if (via?.kind === "watcher") {
    actorId = `board:watch:${caller.self}`;
    handle = caller.self ?? "watch";
  } else if (via?.kind === "middleware") {
    actorId = MIDDLEWARE_ACTOR;
    handle = "middleware";
  } else if (via?.kind === "engine") {
    actorId = SYNC_ACTOR;
    handle = "sync";
  } else if (caller.self === null) {
    actorId = CLIENT_ACTOR;
    handle = "client";
  } else {
    if (!PROFILE_ID.test(caller.self)) {
      throw badRequest(
        `as: profiles use lowercase letters, numbers, - and _, got: ${caller.self}`,
      );
    }
    actorId = `${CLIENT_ACTOR}:${caller.self}`;
    handle = caller.self;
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
  return {
    actorId,
    principalId: actorId,
    profile: null,
    access,
    by: { actor: actorId, principal: actorId, profile: null },
    author: { kind: "deployment", handle, name: handle, avatar: null },
  };
}

function identityOf(caller: Caller): ScheduleIdentity {
  if ("identity" in caller) {
    const { principal, author, actor } = caller.identity;
    return {
      actorId: actor.id,
      principalId: principal.id,
      profile: author.profile,
      access: principal.access,
      by: {
        actor: author.actor,
        principal: author.principal,
        profile: author.profile,
      },
      author: {
        kind: actor.kind,
        handle: actor.handle,
        name: actor.name,
        avatar: actor.avatar ?? null,
        ...(actor.via !== undefined ? { via: actor.via } : {}),
        ...(actor.platform !== undefined ? { platform: actor.platform } : {}),
      },
      principal: {
        id: principal.id,
        kind: principal.kind,
        handle: principal.handle,
        ...(principal.facts !== undefined ? { facts: principal.facts } : {}),
        ...(principal.scope !== undefined ? { scope: principal.scope } : {}),
      },
    };
  }
  return selfIdentity(caller);
}

function ensurePermission(
  identity: ScheduleIdentity,
  permission: Permission,
  channel: string,
): void {
  if (!identity.access.can(permission, channel)) {
    throw forbidden(`this caller can't ${permission} in ${channel}`);
  }
}

function createdBy(
  schedule: StoredSchedule,
  channel: string,
  identity: ScheduleIdentity,
): boolean {
  return (
    wroteAsActor(identity, schedule.as.by) &&
    identity.access.can("post", channel) &&
    (schedule.as.blind || identity.access.readable(channel))
  );
}

/** Redacts exact `@[actor]` mentions other than `ownActorId` outside code spans. */
function blindText(text: string, ownActorId: string): string {
  const maskedRanges: { start: number; end: number }[] = [];
  for (const re of [FENCED_CODE, INLINE_CODE]) {
    for (const match of text.matchAll(re)) {
      if (match.index !== undefined) {
        maskedRanges.push({
          start: match.index,
          end: match.index + match[0].length,
        });
      }
    }
  }
  const insideCode = (index: number): boolean =>
    maskedRanges.some((r) => index >= r.start && index < r.end);

  return text.replace(EXACT_MENTION, (whole, actor: string, offset: number) => {
    if (insideCode(offset) || actor === ownActorId) return whole;
    return "@…";
  });
}

function toScheduleView(
  schedule: StoredSchedule,
  channelNow: string,
): ScheduleView {
  return {
    id: scheduleRef(schedule.id),
    channel: channelNow,
    re: schedule.re === null ? null : messageRef(schedule.re),
    text: schedule.text,
    labels: { ...schedule.labels },
    noSync: schedule.noSync,
    attachments: schedule.attachments.map((att) => ({ ...att })),
    first: new Date(schedule.firstMs).toISOString(),
    every: schedule.everyMs,
    until:
      schedule.untilMs === null
        ? null
        : new Date(schedule.untilMs).toISOString(),
    times: schedule.times,
    sent: schedule.sent,
    next:
      schedule.nextMs === null ? null : new Date(schedule.nextMs).toISOString(),
    last: schedule.lastMsgId === null ? null : messageRef(schedule.lastMsgId),
    state:
      schedule.canceled !== null
        ? "canceled"
        : schedule.nextMs === null
          ? "done"
          : "pending",
    canceled:
      schedule.canceled === null
        ? null
        : {
            by: { ...schedule.canceled.by },
            reason: schedule.canceled.reason,
          },
    by: { ...schedule.as.by },
    author: { ...schedule.as.author },
    createdAt: schedule.createdAt,
  };
}

function blindScheduleView(
  view: ScheduleView,
  access: Access,
  ownActorId: string,
): ScheduleView {
  return access.readable(view.channel)
    ? view
    : { ...view, text: blindText(view.text, ownActorId) };
}

/** The next send slot after `at`, skipping any missed slots during downtime. */
function nextSendMs(
  schedule: StoredSchedule,
  n: number,
  dueMs: number,
  nowMs: number,
): number | null {
  if (schedule.everyMs === null) return null;
  if (schedule.times !== null && n + 1 >= schedule.times) return null;
  // Count from the time this send was due, snapped to the anchor grid, so
  // a send put off past its own time keeps the slots after it, and an
  // `every` update re-anchors the grid at its new next send instead of
  // snapping to the first send's grid.
  const at =
    schedule.anchorMs +
    Math.floor((dueMs - schedule.anchorMs) / schedule.everyMs) *
      schedule.everyMs;
  const steps = Math.max(1, Math.floor((nowMs - at) / schedule.everyMs) + 1);
  const next = at + schedule.everyMs * steps;
  return schedule.untilMs !== null && next > schedule.untilMs ? null : next;
}

function classifyStoreRefusal(
  code: string,
): "thread_deleted" | "dropped" | "transient" {
  if (code === "not_found") return "thread_deleted";
  if (
    code === "too_large" ||
    code === "invalid_label" ||
    code === "reserved_label"
  ) {
    return "dropped";
  }
  return "transient";
}

/**
 * Delayed and repeating schedule routes + alarm driver over `ScheduleStore` and `BoardStore`.
 */
export function createSchedulesRoutes(
  store: BoardStore,
  scheduleStore: ScheduleStore,
  options: SchedulesRoutesOptions = {},
): SchedulesController {
  const now = options.now ?? Date.now;
  const maxPending = options.maxPending ?? PENDING_SCHEDULES_MAX;
  const batchLimit = options.batchLimit ?? DUE_BATCH_LIMIT;
  let inProcessTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<number> | null = null;

  function clearInProcessTimer(): void {
    if (inProcessTimer !== null) {
      clearTimeout(inProcessTimer);
      inProcessTimer = null;
    }
  }

  /** Arms the alarm (or the in-process timer) for `nextMs`, or clears it on null. */
  async function armAlarm(nextMs: number | null): Promise<void> {
    if (options.alarm !== undefined) {
      if (nextMs !== null) {
        await options.alarm.setAlarm(Math.max(nextMs, now()));
      } else {
        await options.alarm.deleteAlarm();
      }
      return;
    }
    clearInProcessTimer();
    if (nextMs !== null) {
      const delay = Math.max(0, Math.min(nextMs - now(), TIMER_MAX_MS));
      inProcessTimer = setTimeout(() => {
        inProcessTimer = null;
        void fireDueSchedules().catch(() => {});
      }, delay);
      const timerWithUnref = inProcessTimer as ReturnType<typeof setTimeout> & {
        unref?: () => void;
      };
      timerWithUnref.unref?.();
    }
  }

  /** Arms the next alarm from what is pending. */
  async function syncAlarm(): Promise<void> {
    await armAlarm(scheduleStore.nextAlarmMs());
  }

  /**
   * Arms the alarm when a failed send could not be moved to its retry time, so
   * it still looks due: no later than `retryAtMs`, sooner when another pending
   * schedule comes due first, and never for a time already past, which would
   * fire the alarm in a tight loop against the send that keeps failing.
   */
  async function armAfterStuckFailure(
    retryAtMs: number,
    afterMs: number,
  ): Promise<void> {
    let upcoming: number | null;
    try {
      upcoming = scheduleStore.nextAlarmMsAfter(afterMs);
    } catch {
      upcoming = null;
    }
    await armAlarm(
      upcoming === null ? retryAtMs : Math.min(retryAtMs, upcoming),
    );
  }

  function channelNowOf(schedule: StoredSchedule): string {
    if (schedule.re === null) return schedule.channel;
    const root = store.getMessage(messageRef(schedule.re));
    return root.ok ? root.value.channel : schedule.channel;
  }

  function findOwnedClientPost(
    clientId: string,
    actorId: string,
    channel: string,
  ): { id: number; thread: string } | null {
    const existing = store.findByClient(clientId);
    if (
      existing.ok &&
      existing.value.by.actor === actorId &&
      existing.value.channel === channel
    ) {
      return { id: Number(existing.value.id), thread: existing.value.thread };
    }
    return null;
  }

  function postScheduledMessage(
    schedule: StoredSchedule,
    channel: string,
    clientId: string,
  ): PostScheduleOutcome {
    const replay = findOwnedClientPost(clientId, schedule.as.by.actor, channel);
    if (replay !== null) {
      return { ok: true, id: replay.id, thread: replay.thread };
    }
    const author: AuthorBlob = {
      by: { ...schedule.as.by },
      view: { ...schedule.as.author },
    };

    if (schedule.re === null) {
      const posted = store.post({
        channel,
        text: schedule.text,
        labels: schedule.labels,
        author,
        clientId,
        noSync: schedule.noSync,
      });
      if (posted.ok) {
        return {
          ok: true,
          id: Number(posted.value.id),
          thread: posted.value.thread,
        };
      }
      if (posted.refusal.code === "duplicate_id") {
        const landed = findOwnedClientPost(
          clientId,
          schedule.as.by.actor,
          channel,
        );
        if (landed !== null) {
          return { ok: true, id: landed.id, thread: landed.thread };
        }
        return { ok: false, kind: "dropped", reason: "duplicate_id" };
      }
      return {
        ok: false,
        kind: classifyStoreRefusal(posted.refusal.code),
        reason: posted.refusal.code,
      };
    }

    const rootId = messageRef(schedule.re);
    const newest = store.getReplies(rootId, { limit: 1 })[0];
    let after = newest === undefined ? rootId : newest.id;

    for (let attempt = 0; attempt < 5; attempt++) {
      const replied = store.reply({
        channel,
        thread: rootId,
        after,
        replyTo: null,
        text: schedule.text,
        labels: schedule.labels,
        author,
        clientId,
        noSync: schedule.noSync,
      });
      if (replied.ok) {
        return {
          ok: true,
          id: Number(replied.value.id),
          thread: replied.value.thread,
        };
      }
      if (replied.refusal.code === "newer_message") {
        after = replied.refusal.newer;
        continue;
      }
      if (replied.refusal.code === "duplicate_id") {
        const landed = findOwnedClientPost(
          clientId,
          schedule.as.by.actor,
          channel,
        );
        if (landed !== null) {
          return { ok: true, id: landed.id, thread: landed.thread };
        }
        return { ok: false, kind: "dropped", reason: "duplicate_id" };
      }
      return {
        ok: false,
        kind: classifyStoreRefusal(replied.refusal.code),
        reason: replied.refusal.code,
      };
    }
    return { ok: false, kind: "transient", reason: "newer_message" };
  }

  /** What the creator may do now, or undefined where the send isn't re-checked. */
  async function creatorAccessNow(
    creator: ScheduleCreator,
  ): Promise<Access | null | undefined> {
    if (
      options.accessFor === undefined ||
      creator.principal === undefined ||
      creator.principal.id.startsWith("board:")
    ) {
      return undefined;
    }
    return options.accessFor(creator);
  }

  function mayStillSend(
    access: Access | null,
    schedule: StoredSchedule,
    channel: string,
  ): boolean {
    if (access === null || !access.can("post", channel)) return false;
    if (schedule.re !== null && !access.readable(channel)) return false;
    return (
      Object.keys(schedule.labels).length === 0 || access.can("label", channel)
    );
  }

  /** Sends one due schedule. True when a message landed; throws leave it due. */
  async function fireCandidate(
    candidate: StoredSchedule,
    targetNow: number,
  ): Promise<boolean> {
    // The only await: everything after it reads and writes the schedule in one turn.
    const access = await creatorAccessNow(candidate.as);

    const current = scheduleStore.get(candidate.id);
    if (
      current === null ||
      current.nextMs === null ||
      current.nextMs > targetNow
    ) {
      return false;
    }

    let channel = current.channel;
    if (current.re !== null) {
      const root = store.getMessage(messageRef(current.re));
      if (!root.ok || root.value.deleted) {
        scheduleStore.cancel(current.id, SYSTEM_AUTHOR, "thread_deleted");
        return false;
      }
      channel = root.value.channel;
    }

    if (access !== undefined && !mayStillSend(access, current, channel)) {
      scheduleStore.cancel(current.id, SYSTEM_AUTHOR, "revoked");
      return false;
    }

    const clientId = `bc-schedule-${current.nonce}-${current.sent}`;
    const posted = postScheduledMessage(current, channel, clientId);
    if (!posted.ok) {
      if (posted.kind === "thread_deleted") {
        scheduleStore.cancel(current.id, SYSTEM_AUTHOR, "thread_deleted");
      } else if (posted.kind === "dropped") {
        scheduleStore.cancel(current.id, SYSTEM_AUTHOR, "dropped");
      } else {
        const retryAt = Math.max(targetNow, now()) + TRANSIENT_RETRY_MS;
        scheduleStore.deferNext(current.id, current.sent, retryAt);
      }
      return false;
    }

    const next = nextSendMs(current, current.sent, current.nextMs, targetNow);
    scheduleStore.recordFired(current.id, current.sent, posted.id, next);
    options.onPost?.(posted.thread, current.as.by.actor);
    return true;
  }

  async function runDuePass(targetNow: number): Promise<number> {
    let fired = 0;
    // True while a failed send may still look due: the list of due schedules
    // could not be read, or a failed one could not be moved to its retry time.
    let stuck = true;
    try {
      const dueList = scheduleStore.due(targetNow, batchLimit);
      stuck = false;
      for (const candidate of dueList) {
        try {
          if (await fireCandidate(candidate, targetNow)) fired++;
        } catch (error) {
          // One schedule's failure (a full database, say) neither ends the pass
          // for the rest nor loses the alarm: it is tried again later, behind
          // the schedules that are due meanwhile, so it cannot starve them.
          console.error(
            `[boardwalk] schedule ${scheduleRef(candidate.id)} failed to send and will be retried: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          try {
            // Fenced on the count the pass read: a send that did land (and
            // threw afterwards) keeps the next slot it recorded.
            scheduleStore.deferNext(
              candidate.id,
              candidate.sent,
              Math.max(targetNow, now()) + FAILED_PASS_RETRY_MS,
            );
          } catch {
            stuck = true;
          }
        }
      }
    } finally {
      if (stuck) {
        const from = Math.max(targetNow, now());
        await armAfterStuckFailure(from + FAILED_PASS_RETRY_MS, from);
      } else {
        await syncAlarm();
      }
    }
    return fired;
  }

  async function fireDueSchedules(nowMs: number = now()): Promise<number> {
    while (inFlight !== null) {
      await inFlight.catch(() => {});
    }
    const run = runDuePass(nowMs);
    inFlight = run;
    try {
      return await run;
    } finally {
      if (inFlight === run) inFlight = null;
    }
  }

  // Re-arm fallback timer on startup when reopening an existing database in-process.
  if (options.alarm === undefined && scheduleStore.nextAlarmMs() !== null) {
    void syncAlarm();
  }

  const routes: SchedulesRoutes = {
    async schedule(caller, input): Promise<Protocol["schedule"]["output"]> {
      const identity = identityOf(caller);
      const text = input.text ?? "";
      if (text.length > MESSAGE_TEXT_MAX) {
        throw badRequest(
          `A message's text is at most ${MESSAGE_TEXT_MAX.toLocaleString("en-US")} characters.`,
          "text_too_long",
        );
      }
      if (text.trim().length === 0) {
        throw badRequest("a scheduled message needs text");
      }
      options.validateBlocks?.(text);
      if ((input.attachments?.length ?? 0) > ATTACHMENTS_MAX) {
        throw badRequest(
          `attachments: a message carries at most ${ATTACHMENTS_MAX}`,
        );
      }
      if ((input.attachments?.length ?? 0) > 0) {
        throw new HttpError(
          501,
          "no_files",
          "this board keeps no files: scheduled posts carry none",
        );
      }

      const labels = input.labels ?? {};
      const guarded = labelApi.guardCallerLabels(labels);
      if (!guarded.ok) throw labelRefusal(guarded.error);
      if (Object.keys(labels).length > LABELS_MAX) {
        throw badRequest(
          `a message carries ${LABELS_MAX} labels at most`,
          "too_many_labels",
        );
      }

      const oversized = guardJsonBytes({ text, labels });
      if (oversized !== null) {
        throw badRequest(
          `that payload is too large to store (${oversized.bytes} > ${oversized.limit} bytes)`,
          "too_large",
        );
      }

      if (input.channel !== undefined && input.re !== undefined) {
        throw badRequest("a schedule takes channel or re, never both");
      }
      if (input.channel === undefined && input.re === undefined) {
        throw badRequest("a schedule needs a channel or re");
      }

      let channel: string;
      let re: number | null = null;
      if (input.re !== undefined) {
        const numeric = parseMessageRef(input.re);
        if (numeric === null || numeric === 0) throw messageNotFound(input.re);
        const target = store.getMessage(input.re);
        if (
          !target.ok ||
          target.value.deleted ||
          !identity.access.readable(target.value.channel)
        ) {
          throw messageNotFound(input.re);
        }
        channel = target.value.channel;
        re =
          target.value.re === null
            ? Number(target.value.id)
            : Number(target.value.re);
        ensurePermission(identity, "post", channel);
      } else {
        channel = ensureChannel(input.channel!);
        ensurePermission(identity, "post", channel);
      }

      if (Object.keys(labels).length > 0) {
        ensurePermission(identity, "label", channel);
      }

      if (input.at !== undefined && input.in !== undefined) {
        throw badRequest("specify at or in, not both");
      }
      if (input.until !== undefined && input.for !== undefined) {
        throw badRequest("specify until or for, not both");
      }
      if (
        (input.until !== undefined ||
          input.for !== undefined ||
          input.times !== undefined) &&
        input.every === undefined
      ) {
        throw badRequest("until, for, and times require every");
      }

      const nowMs = now();
      const everyMs =
        input.every === undefined ? null : parseDuration(input.every);
      if (everyMs !== null && everyMs < MIN_EVERY_MS) {
        throw badRequest("`every` is at least 1m");
      }
      if (everyMs !== null && everyMs > MAX_SPAN_MS) {
        throw badRequest("`every` is at most a year");
      }

      let firstMs: number;
      if (input.at !== undefined) {
        firstMs = Date.parse(input.at);
        if (!Number.isFinite(firstMs)) {
          throw badRequest("`at` is not a valid timestamp");
        }
      } else if (input.in !== undefined) {
        firstMs = nowMs + parseDuration(input.in);
      } else if (everyMs !== null) {
        firstMs = nowMs + everyMs;
      } else {
        throw badRequest("specify `in`, `at`, or `every`");
      }

      if (firstMs < nowMs - PAST_GRACE_MS) {
        throw badRequest("`at` is in the past");
      }

      let untilMs: number | null = null;
      if (input.until !== undefined) {
        untilMs = Date.parse(input.until);
        if (!Number.isFinite(untilMs)) {
          throw badRequest("`until` is not a valid timestamp");
        }
      } else if (input.for !== undefined) {
        untilMs = firstMs + parseDuration(input.for);
      }

      if (untilMs !== null && untilMs < firstMs) {
        throw badRequest("the schedule stops before its first send");
      }
      if (
        firstMs > nowMs + MAX_SPAN_MS ||
        (untilMs !== null && untilMs > nowMs + MAX_SPAN_MS)
      ) {
        throw badRequest(
          "a schedule reaches at most a year out: its first send and its stop",
        );
      }

      const times = input.times ?? null;
      if (times !== null && (!Number.isInteger(times) || times < 1)) {
        throw badRequest("`times` must be a positive integer");
      }

      if (scheduleStore.pendingCount() >= maxPending) {
        throw badRequest(
          `this board keeps at most ${maxPending} pending schedules`,
          "too_many_schedules",
        );
      }

      const created = scheduleStore.create({
        channel,
        re,
        text,
        labels,
        noSync: input.noSync ?? false,
        firstMs,
        everyMs,
        untilMs,
        times,
        as: {
          by: identity.by,
          author: identity.author,
          blind: !identity.access.readable(channel),
          ...(identity.principal !== undefined
            ? { principal: identity.principal }
            : {}),
        },
      });

      await syncAlarm();
      const view = toScheduleView(created, channel);
      return {
        schedule: blindScheduleView(view, identity.access, identity.actorId),
      };
    },

    async schedules(caller, query): Promise<Protocol["schedules"]["output"]> {
      const identity = identityOf(caller);
      // Listing is a read: it still answers when the sends it would have
      // caught up on can't be written. They stay due for the next alarm.
      await fireDueSchedules().catch(() => {});

      let rootFilter: number | undefined;
      if (query.re !== undefined) {
        const numeric = parseMessageRef(query.re);
        if (numeric === null || numeric === 0) throw messageNotFound(query.re);
        const found = store.getMessage(query.re);
        if (!found.ok || !identity.access.readable(found.value.channel)) {
          throw messageNotFound(query.re);
        }
        rootFilter =
          found.value.re === null
            ? Number(found.value.id)
            : Number(found.value.re);
      }

      const byFilter = query.by === "me" ? identity.actorId : query.by;
      const listed = scheduleStore.list({
        ...(query.all === true ? { all: true } : {}),
        ...(rootFilter !== undefined ? { re: rootFilter } : {}),
      });

      const views: ScheduleView[] = [];
      for (const entry of listed) {
        if (
          byFilter !== undefined &&
          !matchesActorFilter(byFilter, {
            id: entry.as.by.actor,
            handle: entry.as.author.handle,
          })
        ) {
          continue;
        }
        const channelNow = channelNowOf(entry);
        const canSee =
          identity.access.readable(channelNow) ||
          createdBy(entry, channelNow, identity);
        if (!canSee) continue;
        if (query.channel !== undefined && channelNow !== query.channel) {
          continue;
        }
        views.push(
          blindScheduleView(
            toScheduleView(entry, channelNow),
            identity.access,
            identity.actorId,
          ),
        );
      }

      return { schedules: views };
    },

    async updateSchedule(
      caller,
      { id, every },
    ): Promise<Protocol["updateSchedule"]["output"]> {
      const identity = identityOf(caller);
      const numericId = parseScheduleRef(id);
      if (numericId === null) throw scheduleNotFound(id);
      const existing = scheduleStore.get(numericId);
      if (existing === null) throw scheduleNotFound(id);
      const channelNow = channelNowOf(existing);
      if (!createdBy(existing, channelNow, identity)) {
        if (!identity.access.readable(channelNow)) {
          throw scheduleNotFound(id);
        }
        throw forbidden("only its creator may update a schedule");
      }
      if (Object.keys(existing.labels).length > 0) {
        ensurePermission(identity, "label", channelNow);
      }
      if (existing.nextMs === null) {
        throw new HttpError(
          409,
          "schedule_ended",
          "this schedule is already done or canceled",
        );
      }
      if (existing.everyMs === null) {
        throw badRequest(
          "only repeating schedules have an `every` interval to update",
        );
      }
      const everyMs = parseDuration(every);
      if (everyMs < MIN_EVERY_MS) {
        throw badRequest("`every` is at least 1m");
      }
      if (everyMs > MAX_SPAN_MS) {
        throw badRequest("`every` is at most a year");
      }
      if (everyMs === existing.everyMs) {
        return {
          schedule: blindScheduleView(
            toScheduleView(existing, channelNow),
            identity.access,
            identity.actorId,
          ),
        };
      }
      const nextMs = now() + everyMs;
      if (existing.untilMs !== null && nextMs > existing.untilMs) {
        throw badRequest("the schedule stops before its next send");
      }
      const updated = scheduleStore.updateEvery(numericId, everyMs, nextMs);
      if (updated === null) {
        // The checks above saw it pending and repeating, so a null now means
        // it ended or was deleted while the update was landing: an ended
        // schedule is 409, a gone one is 404, as upstream reports after
        // appending its update.
        if (scheduleStore.get(numericId) === null) {
          throw scheduleNotFound(id);
        }
        throw new HttpError(
          409,
          "schedule_ended",
          "this schedule is already done or canceled",
        );
      }
      await syncAlarm();
      return {
        schedule: blindScheduleView(
          toScheduleView(updated, channelNow),
          identity.access,
          identity.actorId,
        ),
      };
    },

    async cancelSchedule(
      caller,
      { id },
    ): Promise<Protocol["cancelSchedule"]["output"]> {
      const identity = identityOf(caller);
      const numericId = parseScheduleRef(id);
      if (numericId === null) throw scheduleNotFound(id);

      const existing = scheduleStore.get(numericId);
      if (existing === null) throw scheduleNotFound(id);

      const channelNow = channelNowOf(existing);
      if (!createdBy(existing, channelNow, identity)) {
        if (!identity.access.readable(channelNow)) {
          throw scheduleNotFound(id);
        }
        ensurePermission(identity, "manage", channelNow);
      }

      const result = scheduleStore.cancel(numericId, identity.by, "canceled");
      if (result === null) throw scheduleNotFound(id);
      if (result.canceled) {
        await syncAlarm();
      }
      const view = toScheduleView(result.schedule, channelNow);
      return {
        schedule: blindScheduleView(view, identity.access, identity.actorId),
        canceled: result.canceled,
      };
    },
  };

  return {
    routes,
    fireDueSchedules,
    forThread(rootId: string): ScheduleView[] {
      const numeric = parseMessageRef(rootId);
      if (numeric === null) return [];
      return scheduleStore
        .list({ re: numeric })
        .map((entry) => toScheduleView(entry, channelNowOf(entry)));
    },
    dispose: clearInProcessTimer,
  };
}
