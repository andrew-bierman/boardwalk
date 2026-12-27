/**
 * The tasks routes: Board's task surface as fenced writes over the storage
 * core. Every verb goes through the BoardStore — the routes never touch SQL —
 * and every failure answers the protocol's exact `{ status, code }` as an
 * `HttpError`; no foreign error escapes a method.
 *
 * A claim is a lease: seconds inside this board's bounds, stamped by the
 * store, fenced by `{epoch, token, until}`. Expiry is derived on read — a
 * lease whose end has passed reads as no claim and the task claims again —
 * so there are no alarms and no write-on-read. `claimReadyTask` long-polls:
 * a candidate scan and its fenced claim are one synchronous turn of the
 * single-threaded store, so of the claims that race exactly one lands, and
 * a held wait wakes on task-relevant commits or re-reads on the safety
 * cadence, whichever comes first.
 *
 * Access follows the verified caller the protocol hands each method: reads
 * hold to channels the caller can read, a claim needs `label` where it
 * claims, and the owner's verbs (block, unblock, reopen, assign, needs,
 * cancel) hold to the task's owner or `manage` in its channel and need
 * `post` or `label` there.
 */
import {
  HttpError,
  type Attachment,
  type Caller,
  type MessageView,
  type Protocol,
  type ProtocolMethods,
  type SelfCaller,
  type TaskView,
  type TasksPage,
  type ThreadSummaryView,
} from "@vercel/board";
import { accessOf } from "./events.ts";
import type { Access, Permission } from "@vercel/board/access";
import { matchesLabels, type LabelCondition } from "../model/filters.ts";
import { LABELS_MAX, createLabels } from "../model/labels.ts";
import {
  clientIdRefusal,
  messageRef,
  parseMessageRef,
  redactTombstone,
} from "../model/messages.ts";
import {
  actorParts,
  canClaimAssigned,
  isOrUnder,
  matchesActorFilter,
  wroteAsActor,
} from "../model/profiles.ts";
import type { AuthorBlob, LabelRefusal, StoreRefusal } from "../model/types.ts";
import { createWaiters, type Waiters } from "../events/waiters.ts";
import type { BoardStore, CreateTaskInput } from "../store/store.ts";
import {
  CLAIM_CADENCE_MS,
  LEASE_MAX_SECONDS,
  LEASE_MIN_SECONDS,
  claimWaitMs,
  newClaimToken,
  resolveLease,
} from "../tasks/leases.ts";

/** A message's text bound, as the protocol holds it. */
const MESSAGE_TEXT_MAX = 10_000;

/** Protocol page sizes: what a read answers without a limit, and at most. */
const TASKS_LIMIT_DEFAULT = 50;
const PAGE_LIMIT_MAX = 500;

/** The batch: at most this many tasks in one write, and needs per task. */
const TASK_BATCH_MAX = 100;
const TASK_NEEDS_MAX = 20;

/** A task's ending words, a hold's kind, and how many owners a claim may name. */
const TASK_WORD_MAX = 1000;
const BLOCK_KIND_MAX = 64;
const FROM_MAX = 32;

/** The longest channel path, and its shape: lowercase segments joined by `/`. */
const CHANNEL_PATH_MAX = 2048;
const CHANNEL_PATH = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/;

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
  /** The display card its writes record. */
  card: NonNullable<MessageView["author"]>;
}

/** The methods of the Backend's method table this module fills. */
export type TasksRoutes = Pick<
  ProtocolMethods,
  | "tasks"
  | "createTask"
  | "createTasks"
  | "createdTasks"
  | "claimReadyTask"
  | "claimTask"
  | "renewTask"
  | "releaseTask"
  | "completeTask"
  | "failTask"
  | "blockTask"
  | "unblockTask"
  | "reopenTask"
  | "assignTask"
  | "setTaskNeeds"
  | "cancelTask"
>;

export interface TasksRoutesOptions {
  /**
   * How often a held claim wait re-evaluates lease expiry on its own, in
   * milliseconds. Commits wake it sooner; this bounds the rest.
   */
  claimCadenceMs?: number;
  /** Validates top-level fenced schema blocks in message text, throwing 400 on refusal. */
  validateBlocks?: (text: string) => void;
  /** Resolves caller-supplied attachment IDs into verified attachment views. */
  resolveAttachments?: (
    caller: Caller,
    ids: readonly string[] | undefined,
  ) => Attachment[];
}

// ---------------------------------------------------------------------------
// Failure shorthands: every path answers Board's error shape.
// ---------------------------------------------------------------------------

function badRequest(message: string, code = "invalid_request"): HttpError {
  return new HttpError(400, code, message);
}

function tooManyLabels(): HttpError {
  return badRequest(
    `a message carries ${LABELS_MAX} labels at most`,
    "too_many_labels",
  );
}

function forbidden(message: string): HttpError {
  return new HttpError(403, "forbidden", message);
}

function conflictError(code: string, message: string): HttpError {
  return new HttpError(409, code, message);
}

function messageNotFound(id: string): HttpError {
  return new HttpError(404, "message_not_found", `message not found: ${id}`);
}

function notATask(id: string): HttpError {
  return new HttpError(404, "not_a_task", `not a task: ${id}`);
}

/** An actor's ID, as against a handle, which several can share. */
const ACTOR_ID = /^[^\s:]+:\S+$/;

/**
 * The handle a task's owner goes by: their own, or the one a profile of theirs
 * shows before its first `/` when they only ever wrote through profiles.
 */
function ownerHandleOf(
  root: MessageView,
  owner: string,
  knownHandles: ReadonlyMap<string, string>,
): string | undefined {
  const known = knownHandles.get(owner);
  if (known !== undefined || root.by.principal !== owner) return known;
  const handle = root.author?.handle;
  return root.by.actor === owner ? handle : handle?.split("/")[0];
}

function batchNotFound(id: string): HttpError {
  return new HttpError(
    404,
    "batch_not_found",
    `no batch of yours has id ${id}`,
  );
}

function taskNotOwned(): HttpError {
  return new HttpError(
    403,
    "task_not_owned",
    "only the task's owner, or manage in its channel, changes it",
  );
}

function invalidNeeds(why: string): HttpError {
  return badRequest(why, "invalid_needs");
}

function labelRefusal(refusal: LabelRefusal): HttpError {
  return badRequest(
    refusal.code === "reserved_label"
      ? `${refusal.label} is a reserved prefix: board.* is Board's, and ${refusal.label.split(".")[0] ?? ""}.* is this backend's`
      : `${JSON.stringify(refusal.label)} isn't a label this board can store`,
    refusal.code,
  );
}

/** Every typed refusal the store answers, as the protocol's exact error. */
function refusalToError(refusal: StoreRefusal): HttpError {
  switch (refusal.code) {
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
      return invalidNeeds("that's not a task this board can wait for");
    case "already_a_task":
      return conflictError("already_a_task", "that thread is a task already");
    case "channel_not_found":
      return new HttpError(
        404,
        "channel_not_found",
        `no channel ${refusal.path}`,
      );
    case "channel_exists":
      return conflictError(
        "channel_exists",
        `${refusal.path} is a channel already`,
      );
    case "task_claimed": {
      const who = refusal.holder === null ? "" : `, held by ${refusal.holder}`;
      return conflictError("task_claimed", `someone holds the task${who}`);
    }
    case "claim_lost":
      return conflictError("claim_lost", "the claim is over");
    case "task_finished":
      return conflictError("task_finished", "the task is finished");
    case "duplicate_id":
      return conflictError(
        "duplicate_id",
        "that id was already used for a different write",
      );
    case "newer_message":
      return conflictError("newer_message", `${refusal.newer} came after it`);
    case "label_conflict":
      return conflictError(
        "label_conflict",
        `${refusal.label} isn't as the write said`,
      );
    case "revision_conflict":
      return conflictError(
        "revision_conflict",
        `the message moved past revision ${refusal.revision}`,
      );
  }
}

// ---------------------------------------------------------------------------
// Caller identity, guards, and view mapping — the same rules the threads
// routes apply, held to the task surface.
// ---------------------------------------------------------------------------

function cardOf(actor: {
  kind: NonNullable<MessageView["author"]>["kind"];
  handle: string;
  name: string;
  avatar: string | null;
  via?: NonNullable<MessageView["author"]>["via"];
  platform?: string;
}): NonNullable<MessageView["author"]> {
  return {
    kind: actor.kind,
    handle: actor.handle,
    name: actor.name,
    avatar: actor.avatar ?? null,
    ...(actor.via !== undefined ? { via: actor.via } : {}),
    ...(actor.platform !== undefined ? { platform: actor.platform } : {}),
  };
}

function selfIdentity(caller: SelfCaller): RouteIdentity {
  const via = caller.origin.via;
  const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
  let actor: string;
  let handle: string;
  if (via?.kind === "watcher") {
    actor = `board:watch:${caller.self}`;
    handle = caller.self ?? "watch";
  } else if (via?.kind === "middleware") {
    actor = "board:middleware";
    handle = "middleware";
  } else if (via?.kind === "engine") {
    actor = "board:sync";
    handle = "sync";
  } else if (caller.self === null) {
    actor = "board:client";
    handle = "client";
  } else {
    if (!PROFILE_ID.test(caller.self)) {
      throw badRequest(
        `as: profiles use lowercase letters, numbers, - and _, got: ${caller.self}`,
      );
    }
    actor = `board:client:${caller.self}`;
    handle = caller.self;
  }
  const access = accessOf(caller);
  return {
    actorId: actor,
    principalId: actor,
    profile: null,
    access,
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

/** A task's text within the protocol bound, and present at all. */
function ensureText(text: string | undefined): string {
  if (text === undefined) throw badRequest("a task needs text");
  if (text.length > MESSAGE_TEXT_MAX) {
    throw badRequest(
      `A message's text is at most ${MESSAGE_TEXT_MAX.toLocaleString("en-US")} characters.`,
      "text_too_long",
    );
  }
  if (text.trim().length === 0) throw badRequest("a task needs text");
  return text;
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

/** A channel pattern (`work`, or the subtree `work/`) against a channel. */
function channelMatches(channel: string, pattern: string): boolean {
  if (pattern.endsWith("/")) {
    return channel === pattern.slice(0, -1) || channel.startsWith(pattern);
  }
  return channel === pattern;
}

/** The lease seconds a claim asks for, or the protocol's exact 400. */
function leaseOrThrow(requested: number | undefined): number {
  const resolved = resolveLease(requested);
  if (!resolved.ok) {
    throw badRequest(
      `a lease is ${LEASE_MIN_SECONDS} to ${LEASE_MAX_SECONDS} seconds`,
    );
  }
  return resolved.seconds;
}

/** A claim needs label where it claims — a channel, or a subtree pattern. */
function ensureClaimPermission(identity: RouteIdentity, pattern: string): void {
  const allowed = pattern.endsWith("/")
    ? identity.access.at("label", pattern)
    : identity.access.can("label", pattern);
  if (!allowed) throw forbidden(`this caller can't claim in ${pattern}`);
}

/**
 * Whether the task's owner, or manage in its channel, is this caller and may
 * write there by post or label.
 */
function ensureTaskOwner(
  identity: RouteIdentity,
  task: TaskView,
  channel: string,
): void {
  const owns =
    task.owner === identity.principalId &&
    (identity.profile === null || isOrUnder(identity.actorId, task.by));
  const actsInChannel =
    identity.access.can("post", channel) ||
    identity.access.can("label", channel);
  if ((!owns && !identity.access.can("manage", channel)) || !actsInChannel) {
    throw taskNotOwned();
  }
}

/**
 * Why a claim of this task, as it stands, is refused — null when it may
 * claim. The view's state is lease-adjusted: an expired claim reads as
 * ready, so a lapsed lease never refuses here.
 */
function claimRefusalOf(task: TaskView, actorId: string): HttpError | null {
  switch (task.state) {
    case "waiting":
      return conflictError("task_waiting", "the task waits for what it needs");
    case "blocked":
      return conflictError("task_blocked", "the task is held");
    case "completed":
    case "failed":
    case "canceled":
      return conflictError("task_finished", "the task is finished");
    case "claimed":
      return conflictError("task_claimed", "someone holds the task");
    case "ready":
      break;
  }
  if (task.for !== null && !canClaimAssigned(actorId, task.for)) {
    return conflictError(
      "task_assigned",
      "the task is assigned to another actor",
    );
  }
  return null;
}

/** A task's root as a summary carries it, with its reply count and latest reply. */
function asSummary(
  root: MessageView,
  replies: number,
  last: MessageView | null,
): ThreadSummaryView {
  return { message: root, replies, last };
}

/** The actor a task's words bind to, or the typed 400 past the bound. */
function ensureWord(
  kind: string,
  value: string | undefined,
  max: number,
): void {
  if (value !== undefined && value.length > max) {
    throw badRequest(`a task's ${kind} is at most ${max} characters`);
  }
}

/** Who the task is for: an actor of its owner's, or null for anyone who may. */
function ensureFor(
  forWho: string | null | undefined,
  owner: string,
): string | null {
  if (forWho === undefined || forWho === null) return null;
  if (forWho.trim().length === 0)
    throw badRequest("for: name an actor, or null");
  if (
    forWho !== owner &&
    !forWho.startsWith(`${owner}+`) &&
    !forWho.startsWith(`${owner}:`)
  ) {
    throw badRequest("for: actor must belong to the task's owner");
  }
  return forWho;
}

// ---------------------------------------------------------------------------
// The routes.
// ---------------------------------------------------------------------------

export function createTasksRoutes(
  store: BoardStore,
  options: TasksRoutesOptions = {},
): TasksRoutes {
  const cadenceMs = options.claimCadenceMs ?? CLAIM_CADENCE_MS;

  // The claim waits' own registry: a task-relevant commit wakes every held
  // claim at once — the wake is a nudge, the rescan is the truth.
  const waiters: Waiters = createWaiters();
  store.onCommit((seqs) => {
    if (waiters.size === 0 || seqs.length === 0) return;
    const first = Math.min(...seqs);
    const rows = store.eventsAfter(first - 1, seqs.length);
    // A renewal never makes a task claimable, so it wakes nobody; a lapsed
    // lease is caught by the cadence re-check.
    if (
      rows.some(
        (row) => row.type.startsWith("task.") && row.type !== "task.renewed",
      )
    ) {
      waiters.wake(seqs);
    }
  });

  /** The message an id names, held to the caller's readability and tasks. */
  const readableTask = (
    identity: RouteIdentity,
    id: string,
  ): { message: MessageView; task: TaskView } => {
    const read = store.getMessage(id);
    if (!read.ok) throw messageNotFound(id);
    const message = viewOf(read.value);
    ensureReadable(identity, message.channel, id);
    if (message.task === undefined) throw notATask(id);
    return { message, task: message.task };
  };

  /** The task a `needs` entry names, checked as a new task's are. */
  const checkNeed = (identity: RouteIdentity, ref: string): void => {
    const read = store.getMessage(ref);
    if (!read.ok) throw invalidNeeds(`${ref} isn't a message on this board`);
    if (!identity.access.readable(read.value.channel)) {
      throw invalidNeeds(`${ref} isn't a task this caller can read`);
    }
    if (read.value.task === undefined)
      throw invalidNeeds(`${ref} isn't a task`);
    if (read.value.task.state === "canceled") {
      throw invalidNeeds(`${ref} was canceled, so it can never complete`);
    }
  };

  /** A task's needs, deduplicated and checked, each naming a readable open task. */
  const checkedNeeds = (
    identity: RouteIdentity,
    refs: readonly string[],
    self: string | null,
  ): string[] => {
    if (refs.length > TASK_NEEDS_MAX) {
      throw badRequest(`a task waits for ${TASK_NEEDS_MAX} tasks at most`);
    }
    const needs: string[] = [];
    for (const ref of refs) {
      if (ref === self) throw invalidNeeds("a task can't wait for itself");
      if (needs.includes(ref)) continue;
      checkNeed(identity, ref);
      needs.push(ref);
    }
    return needs;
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

  /**
   * One thread's summary as the task list carries it: the store's own thread
   * read, so the reply count and latest reply are the thread's truth.
   */
  const summaryOf = (root: MessageView): ThreadSummaryView => {
    const page = store.threadsPage({
      channel: root.channel,
      thread: root.id,
      limit: 1,
    });
    if (page.ok && page.value.threads.length > 0) {
      const found = page.value.threads[0];
      if (found !== undefined) return found;
    }
    return asSummary(root, 0, null);
  };

  return {
    /**
     * Tasks, oldest first, each as its thread's summary. Open ones unless
     * `state` says `all` or names one; a claim whose lease ran out counts
     * as ready.
     */
    async tasks(caller, query): Promise<TasksPage> {
      const identity = identityOf(caller);
      if (query.latest === true && query.after !== undefined) {
        throw badRequest(
          "latest pages by activity: a read takes no after with it",
        );
      }
      const limit = pageLimit(query.limit, TASKS_LIMIT_DEFAULT, PAGE_LIMIT_MAX);
      let afterId: number | null = null;
      if (query.after !== undefined) {
        const parsed = parseMessageRef(query.after);
        if (parsed === null) {
          throw badRequest(
            `after: ${JSON.stringify(query.after)} isn't a tasks cursor`,
            "invalid_cursor",
          );
        }
        afterId = parsed;
      }
      const wanted = query.state ?? "open";
      const pool =
        wanted === "ready"
          ? store.tasksByState("ready")
          : store.tasksByState(
              wanted === "all" || wanted === "open" ? undefined : wanted,
            );

      const knownHandles = new Map<string, string>();
      if (
        query.by !== undefined ||
        query.owner !== undefined ||
        query.for !== undefined
      ) {
        for (const entry of store.seenActors()) {
          if (entry.author.view !== null) {
            knownHandles.set(entry.author.by.actor, entry.author.view.handle);
          }
        }
      }
      const candidates: MessageView[] = [];
      for (const message of pool) {
        const root = viewOf(message);
        const task = root.task;
        if (task === undefined) continue;
        const id = parseMessageRef(root.id);
        if (id === null || (afterId !== null && id <= afterId)) continue;
        if (!identity.access.readable(root.channel)) continue;
        if (
          query.channel !== undefined &&
          !channelMatches(root.channel, query.channel)
        ) {
          continue;
        }
        if (
          wanted === "open" &&
          (task.state === "completed" || task.state === "canceled")
        ) {
          continue;
        }
        if (wanted !== "all" && wanted !== "open" && task.state !== wanted) {
          continue;
        }
        if (
          query.label !== undefined &&
          !matchesLabels(
            root.labels,
            query.label as ReadonlyArray<LabelCondition>,
          )
        ) {
          continue;
        }
        if (query.by !== undefined) {
          const matched = matchesActorFilter(query.by, {
            id: root.by.actor,
            handle: root.author?.handle ?? knownHandles.get(root.by.actor),
          });
          if (!matched) continue;
        }
        if (query.owner !== undefined) {
          const matched = matchesActorFilter(query.owner, {
            id: task.owner,
            handle: ownerHandleOf(root, task.owner, knownHandles),
          });
          if (!matched) continue;
        }
        if (query.for !== undefined) {
          let forHandle: string | undefined;
          if (task.for !== null) {
            forHandle =
              (root.by.actor === task.for ? root.author?.handle : undefined) ??
              knownHandles.get(task.for);
            if (forHandle === undefined) {
              const parts = actorParts(task.for);
              if (parts.profile !== null) {
                const principalHandle = knownHandles.get(parts.principal);
                if (principalHandle !== undefined) {
                  forHandle = `${principalHandle}/${parts.profile}`;
                }
              }
            }
          }
          const matched =
            task.for !== null &&
            matchesActorFilter(query.for, {
              id: task.for,
              handle: forHandle,
            });
          if (!matched) continue;
        }
        if (query.needs !== undefined && !task.needs.includes(query.needs)) {
          continue;
        }
        candidates.push(root);
      }

      // With latest, the last active task comes last: activity is the thread's
      // newest word, breaking ties by latest message id ascending, taking the
      // trailing `limit` entries.
      if (query.latest === true) {
        const ranked = candidates.map((root) => {
          const summary = summaryOf(root);
          const activity =
            summary.last !== null
              ? (summary.last.editedAt ?? summary.last.createdAt)
              : (root.editedAt ?? root.createdAt);
          const latestId = parseMessageRef((summary.last ?? root).id) ?? 0;
          return {
            summary,
            activity,
            latestId,
            id: parseMessageRef(root.id) ?? 0,
          };
        });
        ranked.sort(
          (a, b) =>
            (a.activity < b.activity ? -1 : a.activity > b.activity ? 1 : 0) ||
            a.latestId - b.latestId ||
            a.id - b.id,
        );
        const page = (limit <= 0 ? [] : ranked.slice(-limit)).map(
          (one) => one.summary,
        );
        const last = page[page.length - 1];
        return {
          tasks: page,
          cursor: last === undefined ? "0" : last.message.id,
        };
      }

      const page = candidates.slice(0, limit).map((root) => summaryOf(root));
      const last = page[page.length - 1];
      return {
        tasks: page,
        cursor: last === undefined ? (query.after ?? "0") : last.message.id,
      };
    },

    /**
     * A new thread that is a task — or, with `claim`, one that starts held.
     * Making a task of a thread that's already there is refused as its own
     * thing; the storage core keeps no op to adopt one, so that ask answers
     * 501 until it has one.
     */
    async createTask(caller, input): Promise<Protocol["createTask"]["output"]> {
      const identity = identityOf(caller);
      const author = authorOf(identity, caller);
      if (input.re !== undefined) {
        if (input.channel !== undefined || input.text !== undefined) {
          throw badRequest("a task takes channel and text, or re, never both");
        }
        if ((input.attachments?.length ?? 0) > 0) {
          throw badRequest(
            "a task made from an existing thread takes no attachments",
          );
        }
        const target = store.getMessage(input.re);
        if (!target.ok) throw messageNotFound(input.re);
        ensureReadable(identity, target.value.channel, input.re);
        ensurePermission(identity, "label", target.value.channel);
        if (target.value.re !== null) {
          throw badRequest("only a thread's root can become a task");
        }
        if (target.value.deleted) {
          throw badRequest("message was deleted", "message_deleted");
        }
        if (target.value.task !== undefined) {
          throw conflictError(
            "already_a_task",
            "that thread is a task already",
          );
        }
        const claiming = input.claim === true;
        if (claiming) ensureClaimPermission(identity, target.value.channel);
        const needs = checkedNeeds(
          identity,
          input.needs ?? [],
          target.value.id,
        );
        const forWho = ensureFor(input.for ?? null, identity.principalId);
        if (
          claiming &&
          forWho !== null &&
          !canClaimAssigned(identity.actorId, forWho)
        ) {
          throw conflictError(
            "task_assigned",
            "the task is assigned to another actor",
          );
        }
        const leaseSeconds = claiming ? leaseOrThrow(input.lease) : 0;
        if (claiming) {
          for (const ref of needs) {
            const read = store.getMessage(ref);
            const state = read.ok ? (read.value.task?.state ?? null) : null;
            if (state !== null && state !== "completed") {
              throw conflictError(
                "task_waiting",
                "the task would wait for what it needs",
              );
            }
          }
        }
        const threadId = input.re;
        return store.together(() => {
          const adopted = store.adoptTask(threadId, {
            owner: identity.principalId,
            actor: identity.actorId,
            by: author.by,
            needs,
            for: forWho,
          });
          if (!adopted.ok) throw refusalToError(adopted.refusal);
          if (!claiming) return { task: viewOf(adopted.value) };
          const taken = store.claimTask(adopted.value.id, {
            token: newClaimToken(input.token),
            actor: identity.actorId,
            leaseSeconds,
            by: author.by,
          });
          if (!taken.ok) throw refusalToError(taken.refusal);
          return {
            task: viewOf(taken.value.message),
            claim: taken.value.claim,
          };
        });
      }
      if (input.channel === undefined) {
        throw badRequest("a task needs a channel, or a thread to make one of");
      }
      const channel = ensureChannel(input.channel);
      const text = ensureText(input.text);
      let attachments: Attachment[] = [];
      if ((input.attachments?.length ?? 0) > 0) {
        if (options.resolveAttachments === undefined) {
          throw new HttpError(
            501,
            "no_files",
            "this board keeps no files: tasks carry none",
          );
        }
        attachments = options.resolveAttachments(caller, input.attachments);
      }
      ensurePermission(identity, "post", channel);
      if (Object.keys(input.labels ?? {}).length > 0) {
        ensurePermission(identity, "label", channel);
      }
      const guarded = labelApi.guardCallerLabels(input.labels ?? {});
      if (!guarded.ok) throw labelRefusal(guarded.error);
      if (Object.keys(input.labels ?? {}).length > LABELS_MAX) {
        throw tooManyLabels();
      }
      options.validateBlocks?.(text);
      const claiming = input.claim === true;
      if (claiming) ensureClaimPermission(identity, channel);
      ensureClientId(caller, input.id, identity.principalId);
      // A retry of one that landed gets the task, whatever became since of
      // what it needs. The claim it took comes with it while the token the
      // retry names still holds it: without one, nothing says it's the same
      // claimant, and a retry never takes the task again.
      if (input.id !== undefined) {
        const found = store.findByClient(input.id);
        if (found.ok) {
          const message = viewOf(found.value);
          if (
            wroteAs(identity, message.by) &&
            message.re === null &&
            message.task !== undefined &&
            message.channel === channel
          ) {
            const token = claiming ? input.token : undefined;
            const held =
              token === undefined ? null : store.liveClaim(message.id, token);
            return held === null
              ? { task: message }
              : { task: message, claim: held };
          }
          throw conflictError(
            "duplicate_id",
            "that id was already used for a different write",
          );
        }
      }

      const needs = checkedNeeds(identity, input.needs ?? [], null);
      const forWho = ensureFor(input.for ?? null, identity.principalId);
      if (
        claiming &&
        forWho !== null &&
        !canClaimAssigned(identity.actorId, forWho)
      ) {
        throw conflictError(
          "task_assigned",
          "the task is assigned to another actor",
        );
      }
      const leaseSeconds = claiming ? leaseOrThrow(input.lease) : 0;
      // A claim lands in the same write or not at all: a task that would
      // wait for what it needs can't be claimed, so nothing is made.
      if (claiming) {
        for (const ref of needs) {
          const read = store.getMessage(ref);
          const state = read.ok ? (read.value.task?.state ?? null) : null;
          if (state !== null && state !== "completed") {
            throw conflictError(
              "task_waiting",
              "the task would wait for what it needs",
            );
          }
        }
      }

      const base: CreateTaskInput = {
        channel,
        text,
        labels: input.labels,
        author,
        clientId: input.id ?? null,
        noSync: input.noSync ?? false,
        attachments,
        owner: identity.principalId,
        needs,
        for: forWho,
      };
      // A claim rides its own fenced write, so its journal row and epoch are
      // the claim's own: made ready first, claimed second, both or neither.
      return store.together(() => {
        const made = store.createTask({ ...base, claim: false });
        if (!made.ok) throw refusalToError(made.refusal);
        if (!claiming) return { task: viewOf(made.value.message) };
        const taken = store.claimTask(made.value.message.id, {
          token: newClaimToken(input.token),
          actor: identity.actorId,
          leaseSeconds,
          by: author.by,
        });
        if (!taken.ok) throw refusalToError(taken.refusal);
        return { task: viewOf(taken.value.message), claim: taken.value.claim };
      });
    },

    /**
     * Several tasks in one channel, all of them or none. The plan is checked
     * whole — keys, refs, cycles, bounds — before anything is made, and each
     * task's needs land in a second pass once every root of the batch exists,
     * so a task may wait for one named after it. A retry under the same `id`
     * answers the tasks the first made; anything else under it is refused.
     */
    async createTasks(
      caller,
      input,
    ): Promise<Protocol["createTasks"]["output"]> {
      const identity = identityOf(caller);
      const author = authorOf(identity, caller);
      const channel = ensureChannel(input.channel);
      ensurePermission(identity, "post", channel);
      const plan = input.tasks;
      if (plan.some((entry) => Object.keys(entry.labels ?? {}).length > 0)) {
        ensurePermission(identity, "label", channel);
      }
      if (plan.length === 0)
        throw badRequest("a batch makes at least one task");
      if (plan.length > TASK_BATCH_MAX) {
        throw badRequest(
          `a batch makes at most ${TASK_BATCH_MAX} tasks in one write: send it in parts`,
          "batch_too_large",
        );
      }
      ensureClientId(caller, input.id, identity.principalId);

      // The ids the batch's keys name, resolved against the batch's order.
      const keyOf = new Map<string, number>();
      for (const [at, entry] of plan.entries()) {
        if (entry.key === undefined) continue;
        if (keyOf.has(entry.key)) {
          throw invalidNeeds(
            `two tasks of the batch go by the key ${JSON.stringify(entry.key)}`,
          );
        }
        keyOf.set(entry.key, at);
      }
      const refsOf = plan.map((entry) => {
        if ((entry.needs?.length ?? 0) > TASK_NEEDS_MAX) {
          throw badRequest(`a task waits for ${TASK_NEEDS_MAX} tasks at most`);
        }
        return (entry.needs ?? []).map((ref) => {
          if (typeof ref === "string") return { kind: "id" as const, ref };
          return { kind: "key" as const, ref: ref.key };
        });
      });
      // Edges task → task over the batch's own keys: the graph a cycle
      // refuses the whole batch in.
      const edges = refsOf.map((refs) =>
        refs
          .filter(
            (ref): ref is { kind: "key"; ref: string } => ref.kind === "key",
          )
          .map((ref) => {
            const at = keyOf.get(ref.ref);
            if (at === undefined) {
              throw invalidNeeds(
                `no task of the batch goes by the key ${JSON.stringify(ref.ref)}`,
              );
            }
            return at;
          }),
      );
      refsOf.forEach((refs, at) => {
        for (const ref of refs) {
          if (ref.kind === "key" && keyOf.get(ref.ref) === at) {
            throw invalidNeeds("a task of the batch can't wait for itself");
          }
        }
      });
      const cyclic = (start: number): boolean => {
        const seen = new Set<number>();
        const stack = [...(edges[start] ?? [])];
        while (stack.length > 0) {
          const at = stack.pop();
          if (at === undefined) continue;
          if (at === start) return true;
          if (seen.has(at)) continue;
          seen.add(at);
          for (const next of edges[at] ?? []) stack.push(next);
        }
        return false;
      };
      for (const at of keyOf.values()) {
        if (cyclic(at)) {
          throw invalidNeeds("tasks of the batch can't wait for each other");
        }
      }

      // A retry of a batch that landed answers its tasks, whatever became since
      // of what they need or carry; the store says whether it is the same write.
      const landed = input.id !== undefined && store.findBatch(input.id).ok;

      // The plan is good: validate every entry and land the whole batch atomically.
      const resolvedAttachments: Attachment[][] = [];
      refsOf.forEach((refs, at) => {
        const entry = plan[at];
        if (entry === undefined) return;
        ensureText(entry.text);
        options.validateBlocks?.(entry.text);
        const guarded = labelApi.guardCallerLabels(entry.labels ?? {});
        if (!guarded.ok) throw labelRefusal(guarded.error);
        if (Object.keys(entry.labels ?? {}).length > LABELS_MAX) {
          throw tooManyLabels();
        }
        for (const ref of refs) {
          if (ref.kind === "id" && !landed) checkNeed(identity, ref.ref);
        }
        ensureFor(entry.for ?? null, identity.principalId);
        if (!landed && (entry.attachments?.length ?? 0) > 0) {
          if (options.resolveAttachments === undefined) {
            throw new HttpError(
              501,
              "no_files",
              "this board keeps no files: tasks carry none",
            );
          }
          resolvedAttachments[at] = options.resolveAttachments(
            caller,
            entry.attachments,
          );
        } else {
          resolvedAttachments[at] = [];
        }
      });

      const made = store.createTasks({
        channel,
        author,
        owner: identity.principalId,
        clientId: input.id ?? null,
        request: input.request ?? null,
        tasks: plan.map((entry, at) => ({
          text: entry.text,
          labels: entry.labels,
          noSync: entry.noSync ?? false,
          attachments: resolvedAttachments[at],
          for: ensureFor(entry.for ?? null, identity.principalId),
          needs: (refsOf[at] ?? []).map((ref) =>
            ref.kind === "id"
              ? { kind: "id" as const, ref: ref.ref }
              : { kind: "key" as const, index: keyOf.get(ref.ref)! },
          ),
        })),
      });
      if (!made.ok) throw refusalToError(made.refusal);
      const roots = made.value.tasks.map(viewOf);
      if (made.value.reused && input.request === undefined) {
        if (roots.length !== plan.length) {
          throw conflictError(
            "duplicate_id",
            "that id was already used for a different write",
          );
        }
        const same = plan.every((entry, at) => {
          const root = roots[at];
          if (root === undefined) return false;
          const labels = { ...root.labels };
          delete labels["board.task"];
          if (root.text !== entry.text) return false;
          if (root.channel !== channel) return false;
          if ((root.noSync ?? false) !== (entry.noSync ?? false)) return false;
          const storedLabels = Object.entries(labels).sort();
          const askedLabels = Object.entries(entry.labels ?? {}).sort();
          if (JSON.stringify(storedLabels) !== JSON.stringify(askedLabels))
            return false;
          if ((root.task?.for ?? null) !== (entry.for ?? null)) return false;
          const storedAttachments = root.attachments.map((att) => att.id);
          const askedAttachments = [...new Set(entry.attachments ?? [])];
          if (
            JSON.stringify(storedAttachments) !==
            JSON.stringify(askedAttachments)
          ) {
            return false;
          }
          const storedNeeds = [...(root.task?.needs ?? [])].sort();
          const resolved = (refsOf[at] ?? []).map((ref) =>
            ref.kind === "id"
              ? ref.ref
              : (roots[keyOf.get(ref.ref) ?? -1]?.id ?? null),
          );
          if (resolved.some((one) => one === null)) return false;
          // A need named twice is stored once, so it is compared once.
          return (
            JSON.stringify(storedNeeds) ===
            JSON.stringify([...new Set(resolved)].sort())
          );
        });
        if (!same) {
          throw conflictError(
            "duplicate_id",
            "that id was already used for a different write",
          );
        }
      }
      return { tasks: roots };
    },

    /** The caller's own batch made under an id, its roots as they are now. */
    async createdTasks(
      caller,
      input,
    ): Promise<Protocol["createdTasks"]["output"]> {
      const identity = identityOf(caller);
      const found = store.findBatch(input.id);
      if (
        !found.ok ||
        !wroteAs(identity, {
          actor: found.value.actor ?? found.value.principal,
          principal: found.value.principal,
        })
      ) {
        throw batchNotFound(input.id);
      }
      if (
        input.request !== undefined &&
        found.value.request !== input.request
      ) {
        throw conflictError(
          "duplicate_id",
          "that id was already used for a different write",
        );
      }
      // One batch is in one channel: a caller narrowed out of it sees no batch.
      if (
        found.value.tasks.some(
          (task) => !identity.access.readable(task.channel),
        )
      ) {
        throw batchNotFound(input.id);
      }
      return { tasks: found.value.tasks.map(viewOf) };
    },

    /**
     * The oldest ready task in a channel or its subtree with the labels
     * asked for: one assigned to the caller first, then an unassigned one
     * the caller's principal owns, or whose owner `from` names. Held up to
     * `wait` seconds for one; `{ task: null }` when the wait lapses.
     */
    async claimReadyTask(
      caller,
      input,
      signal,
    ): Promise<Protocol["claimReadyTask"]["output"]> {
      const identity = identityOf(caller);
      const base = input.channel.endsWith("/")
        ? input.channel.slice(0, -1)
        : input.channel;
      ensureChannel(base);
      ensureClaimPermission(identity, input.channel);
      const leaseSeconds = leaseOrThrow(input.lease);
      if ((input.from?.length ?? 0) > FROM_MAX) {
        throw badRequest(`a claim names ${FROM_MAX} owners in from at most`);
      }
      for (const owner of input.from ?? []) {
        if (ACTOR_ID.test(owner)) continue;
        throw badRequest(
          `from: ${owner} is a handle, which several can share: name the owner by ID`,
          "invalid_from",
        );
      }
      const owners = new Set<string>([
        identity.principalId,
        ...(input.from ?? []),
      ]);
      const wanted: LabelCondition[] = Object.entries(input.label ?? {}).map(
        ([name, value]) => [name, [value]],
      );
      const token = newClaimToken(input.token);
      const waitMs = claimWaitMs(input.wait);
      const deadline = Date.now() + waitMs;

      /** Scan the ready set and claim the first candidate that still takes it. */
      const claimNext = (): Protocol["claimReadyTask"]["output"] | null => {
        const pool = store.tasksByState("ready");
        const candidates: Array<{ id: number; rank: number }> = [];
        for (const message of pool) {
          const root = viewOf(message);
          const task = root.task;
          if (task === undefined) continue;
          if (!identity.access.readable(root.channel)) continue;
          if (!identity.access.can("label", root.channel)) continue;
          if (!channelMatches(root.channel, input.channel)) continue;
          if (!matchesLabels(root.labels, wanted)) continue;
          const mine =
            task.for !== null && canClaimAssigned(identity.actorId, task.for);
          const open = task.for === null;
          if (!mine && !open) continue;
          if (open && !owners.has(task.owner)) continue;
          const id = parseMessageRef(root.id);
          if (id === null) continue;
          candidates.push({ id, rank: mine ? 0 : 1 });
        }
        candidates.sort((a, b) => a.rank - b.rank || a.id - b.id);
        for (const candidate of candidates) {
          const taken = store.claimTask(messageRef(candidate.id), {
            token,
            actor: identity.actorId,
            leaseSeconds,
            by: authorOf(identity, caller).by,
          });
          if (taken.ok) {
            return {
              task: viewOf(taken.value.message),
              claim: taken.value.claim,
            };
          }
          // Someone else's claim took this one between the scan and the
          // write: the next candidate is still within this same wait.
          if (taken.refusal.code !== "task_claimed") {
            throw refusalToError(taken.refusal);
          }
        }
        return null;
      };

      /**
       * Holds one loop leg: until a task commit wakes it, the cadence
       * re-check fires (lease expiry reads through), the leg's slice of the
       * wait lapses, or the signal aborts.
       */
      const holdLeg = async (from: number, ms: number): Promise<void> => {
        let settle: (() => void) | null = null;
        const gate = new Promise<void>((resolve) => {
          settle = resolve;
        });
        const slot = waiters.register(from, () => settle?.());
        if (!slot.ok) {
          // This board holds as many claim waits as it will: the typed
          // refusal names the pause, as the events feed's does.
          throw new HttpError(
            503,
            slot.refusal.code,
            "this board is holding as many held claim waits as it will",
            {
              hint: "retry after the pause the answer names",
              retryAfter: slot.refusal.retryAfter,
            },
          );
        }
        const finish = (): void => {
          settle?.();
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
      };

      for (;;) {
        if (signal.aborted) return { task: null };
        const taken = claimNext();
        if (taken !== null) return taken;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return { task: null };
        await holdLeg(store.journalHead(), Math.min(remaining, cadenceMs));
      }
    },

    /** Claim one task by id. Of the claims that race, one lands. */
    async claimTask(caller, input): Promise<Protocol["claimTask"]["output"]> {
      const identity = identityOf(caller);
      const leaseSeconds = leaseOrThrow(input.lease);
      const entry = readableTask(identity, input.id);
      ensureClaimPermission(identity, entry.message.channel);
      // A live claim is decided by the store so the same token can answer its
      // existing claim cleanly; a different token still answers task_claimed.
      if (entry.task.state !== "claimed") {
        const refusal = claimRefusalOf(entry.task, identity.actorId);
        if (refusal !== null) throw refusal;
      }
      const taken = store.claimTask(input.id, {
        token: newClaimToken(input.token),
        actor: identity.actorId,
        leaseSeconds,
        by: authorOf(identity, caller).by,
      });
      if (!taken.ok) throw refusalToError(taken.refusal);
      return { task: viewOf(taken.value.message), claim: taken.value.claim };
    },

    /** Renew a held claim: the lease's new end answers. */
    async renewTask(caller, input): Promise<Protocol["renewTask"]["output"]> {
      const identity = identityOf(caller);
      const leaseSeconds = leaseOrThrow(input.lease);
      readableTask(identity, input.id);
      const renewed = store.renewTask(input.id, {
        epoch: input.epoch,
        token: input.token,
        leaseSeconds,
        actor: identity.actorId,
        by: authorOf(identity, caller).by,
      });
      if (!renewed.ok) throw refusalToError(renewed.refusal);
      return {
        task: viewOf(renewed.value.message),
        until: renewed.value.until,
      };
    },

    /** Release a held claim: the task reads claimable at once. */
    async releaseTask(
      caller,
      input,
    ): Promise<Protocol["releaseTask"]["output"]> {
      const identity = identityOf(caller);
      readableTask(identity, input.id);
      const released = store.releaseTask(input.id, {
        epoch: input.epoch,
        token: input.token,
        by: authorOf(identity, caller).by,
      });
      if (!released.ok) throw refusalToError(released.refusal);
      return { task: viewOf(released.value) };
    },

    /** Complete a held claim; what waited on it reads ready in the same write. */
    async completeTask(
      caller,
      input,
    ): Promise<Protocol["completeTask"]["output"]> {
      const identity = identityOf(caller);
      ensureWord("result", input.result, TASK_WORD_MAX);
      readableTask(identity, input.id);
      const done = store.completeTask(input.id, {
        epoch: input.epoch,
        token: input.token,
        result: input.result,
        by: authorOf(identity, caller).by,
      });
      if (!done.ok) throw refusalToError(done.refusal);
      return { task: viewOf(done.value) };
    },

    /** Fail a held claim: the task reads failed, with why. */
    async failTask(caller, input): Promise<Protocol["failTask"]["output"]> {
      const identity = identityOf(caller);
      ensureWord("reason", input.reason, TASK_WORD_MAX);
      readableTask(identity, input.id);
      const failed = store.failTask(input.id, {
        epoch: input.epoch,
        token: input.token,
        reason: input.reason,
        by: authorOf(identity, caller).by,
      });
      if (!failed.ok) throw refusalToError(failed.refusal);
      return { task: viewOf(failed.value) };
    },

    /**
     * Hold a task for a person. A claimed task takes its claim's epoch and
     * token; `kind` is any name but `edited`, which the board keeps for a
     * root edit.
     */
    async blockTask(caller, input): Promise<Protocol["blockTask"]["output"]> {
      const identity = identityOf(caller);
      ensureWord("reason", input.reason, TASK_WORD_MAX);
      ensureWord("kind", input.kind, BLOCK_KIND_MAX);
      const entry = readableTask(identity, input.id);
      const proof = input.epoch !== undefined && input.token !== undefined;
      if (!proof) {
        ensureTaskOwner(identity, entry.task, entry.message.channel);
      }
      if (input.kind === "edited") {
        throw badRequest("kind edited is the board's own hold for a root edit");
      }
      if (!proof) {
        if (entry.task.state === "blocked") {
          throw conflictError("task_blocked", "the task is held");
        }
        if (
          entry.task.state === "completed" ||
          entry.task.state === "failed" ||
          entry.task.state === "canceled"
        ) {
          throw conflictError("task_finished", "the task is finished");
        }
        if (entry.task.claim !== null) {
          throw conflictError(
            "task_claimed",
            "someone holds the task: block it with the claim's epoch and token",
          );
        }
      }
      const blocked = store.blockTask(input.id, {
        reason: input.reason,
        kind: input.kind ?? null,
        ...(proof ? { epoch: input.epoch, token: input.token } : {}),
        actor: identity.actorId,
        by: authorOf(identity, caller).by,
      });
      if (!blocked.ok) throw refusalToError(blocked.refusal);
      return { task: viewOf(blocked.value) };
    },

    /** Unblock: a task that isn't blocked is left as it is. */
    async unblockTask(
      caller,
      input,
    ): Promise<Protocol["unblockTask"]["output"]> {
      const identity = identityOf(caller);
      const entry = readableTask(identity, input.id);
      ensureTaskOwner(identity, entry.task, entry.message.channel);
      const unblocked = store.unblockTask(input.id, {
        actor: identity.actorId,
        by: authorOf(identity, caller).by,
      });
      if (!unblocked.ok) throw refusalToError(unblocked.refusal);
      return { task: viewOf(unblocked.value) };
    },

    /** Reopen: a failed task is ready again; an open one is left as it is. */
    async reopenTask(caller, input): Promise<Protocol["reopenTask"]["output"]> {
      const identity = identityOf(caller);
      const entry = readableTask(identity, input.id);
      ensureTaskOwner(identity, entry.task, entry.message.channel);
      if (entry.task.state === "completed" || entry.task.state === "canceled") {
        throw conflictError("task_finished", "the task is finished");
      }
      const reopened = store.reopenTask(input.id, {
        by: authorOf(identity, caller).by,
      });
      if (!reopened.ok) throw refusalToError(reopened.refusal);
      return { task: viewOf(reopened.value) };
    },

    /** Assign the one actor of its owner's that claims it, or give it back. */
    async assignTask(caller, input): Promise<Protocol["assignTask"]["output"]> {
      const identity = identityOf(caller);
      const entry = readableTask(identity, input.id);
      ensureTaskOwner(identity, entry.task, entry.message.channel);
      if (
        entry.task.state === "completed" ||
        entry.task.state === "failed" ||
        entry.task.state === "canceled"
      ) {
        throw conflictError("task_finished", "the task is finished");
      }
      const forWho = ensureFor(input.for, entry.task.owner);
      const assigned = store.assignTask(input.id, {
        for: forWho,
        by: authorOf(identity, caller).by,
      });
      if (!assigned.ok) throw refusalToError(assigned.refusal);
      return { task: viewOf(assigned.value) };
    },

    /**
     * Change what a task waits for, in place of what it waited for — while
     * no one holds it and it hasn't finished. The same set is left as it is.
     */
    async setTaskNeeds(
      caller,
      input,
    ): Promise<Protocol["setTaskNeeds"]["output"]> {
      const identity = identityOf(caller);
      const entry = readableTask(identity, input.id);
      ensureTaskOwner(identity, entry.task, entry.message.channel);
      if (entry.task.state === "claimed") {
        throw conflictError("task_claimed", "someone holds the task");
      }
      if (
        entry.task.state === "completed" ||
        entry.task.state === "failed" ||
        entry.task.state === "canceled"
      ) {
        throw conflictError("task_finished", "the task is finished");
      }
      const needs = checkedNeeds(identity, input.needs, input.id);
      const written = store.setTaskNeeds(input.id, {
        needs,
        by: authorOf(identity, caller).by,
      });
      if (!written.ok) throw refusalToError(written.refusal);
      return { task: viewOf(written.value) };
    },

    /** Cancel: any task that hasn't completed or been canceled. */
    async cancelTask(caller, input): Promise<Protocol["cancelTask"]["output"]> {
      const identity = identityOf(caller);
      ensureWord("reason", input.reason, TASK_WORD_MAX);
      const entry = readableTask(identity, input.id);
      ensureTaskOwner(identity, entry.task, entry.message.channel);
      if (entry.task.state === "completed" || entry.task.state === "canceled") {
        throw conflictError("task_finished", "the task is finished");
      }
      const canceled = store.cancelTask(input.id, {
        reason: input.reason,
        by: authorOf(identity, caller).by,
      });
      if (!canceled.ok) throw refusalToError(canceled.refusal);
      return { task: viewOf(canceled.value) };
    },
  } satisfies TasksRoutes;
}
