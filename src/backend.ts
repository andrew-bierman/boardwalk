// The real Board Backend over a BoardStore: the protocol routes the route modules
// implement, the 501 table for the capability groups v1 declines, and the factory
// the conformance harness and the Worker mount both use.
import {
  type Backend,
  type BoardBinding,
  type Caller,
  type Method,
  HttpError,
} from "@vercel/board";
import {
  checkGrantChange,
  compileAccess,
  InvalidCan,
  PERMISSIONS,
  type GrantShape,
  type Permission,
} from "@vercel/board/access";
import { BoardStore } from "./store/store.ts";
import { SchemasStore } from "./store/schemas-store.ts";
import { InboxStore } from "./store/inbox-store.ts";
import { ScheduleStore } from "./store/schedule-store.ts";
import { SyncStore } from "./store/sync-store.ts";
import type { AlarmScheduler, Storage } from "./storage/interface.ts";
import { createThreadsRoutes } from "./routes/threads.ts";
import { accessOf, createEventsRoutes } from "./routes/events.ts";
import { assertValidBlocks, createSchemasRoutes } from "./routes/schemas.ts";
import { createInboxRoutes } from "./routes/inbox.ts";
import { createSchedulesRoutes } from "./routes/schedules.ts";
import { createTasksRoutes } from "./routes/tasks.ts";
import { createWatchersRoutes } from "./routes/watchers.ts";
import { createSyncRoutes } from "./routes/sync.ts";
import { createTypingTracker } from "./routes/typing.ts";
import { createWaiters, type Waiters } from "./events/waiters.ts";

/** What a board that keeps none of a family says, per family, as the protocol's docs assign. */
const FAMILIES: readonly {
  code: string;
  message: string;
  methods: readonly Method[];
}[] = [
  {
    code: "no_scheduler",
    message: "this board keeps no schedules",
    methods: ["schedule", "schedules", "cancelSchedule"],
  },
  {
    code: "no_tasks",
    message: "this board keeps no tasks",
    methods: [
      "inboxItems",
      "inboxEvents",
      "addInboxItem",
      "removeInboxItem",
      "markInboxItem",
      "snoozeInboxItem",
      "follow",
      "unfollow",
      "follows",
      "schedule",
      "schedules",
      "cancelSchedule",
      "tasks",
      "createTask",
      "createTasks",
      "createdTasks",
      "claimReadyTask",
      "claimTask",
      "renewTask",
      "releaseTask",
      "completeTask",
      "failTask",
      "blockTask",
      "unblockTask",
      "reopenTask",
      "assignTask",
      "setTaskNeeds",
      "cancelTask",
    ],
  },
  {
    code: "no_grants",
    message: "this board keeps no grants",
    methods: [
      "grants",
      "createGrant",
      "createGrants",
      "updateGrant",
      "explain",
      "revokeGrant",
    ],
  },
  {
    code: "no_schemas",
    message: "this board keeps no schemas",
    methods: ["schemas", "schema", "createSchema"],
  },
  {
    code: "no_files",
    message: "this board keeps no files",
    methods: ["upload", "attachment", "uploadStart", "uploadFinish"],
  },
  {
    code: "no_inbox",
    message: "this board keeps no inbox",
    methods: [
      "inboxItems",
      "inboxEvents",
      "addInboxItem",
      "removeInboxItem",
      "markInboxItem",
      "snoozeInboxItem",
      "follow",
      "unfollow",
      "follows",
    ],
  },
  {
    code: "no_managed_sync",
    message: "this board keeps no managed syncs",
    methods: ["createSync", "syncs", "removeSync"],
  },
];

/** The methods the route modules implement; everything else in the table above is refused. */
const IMPLEMENTED: ReadonlySet<Method> = new Set<Method>([
  "discovery",
  "me",
  "channels",
  "createChannel",
  "renameChannel",
  "actors",
  "channelMessages",
  "threads",
  "message",
  "post",
  "posted",
  "edit",
  "delete",
  "react",
  "label",
  "events",
  "inboxItems",
  "inboxEvents",
  "addInboxItem",
  "removeInboxItem",
  "markInboxItem",
  "snoozeInboxItem",
  "follow",
  "unfollow",
  "follows",
  "schedule",
  "schedules",
  "cancelSchedule",
  "tasks",
  "createTask",
  "createTasks",
  "createdTasks",
  "claimReadyTask",
  "claimTask",
  "renewTask",
  "releaseTask",
  "completeTask",
  "failTask",
  "blockTask",
  "unblockTask",
  "reopenTask",
  "assignTask",
  "setTaskNeeds",
  "cancelTask",
  "watchers",
  "register",
  "matches",
  "ack",
  "syncImport",
  "syncReceipt",
  "syncThread",
  "syncFind",
  "syncCopies",
  "inboxPush",
  "inboxNext",
  "inboxAck",
  "inbox",
  "typing",
  "listTyping",
  "readSource",
  "joinSource",
  "synced",
  "linked",
  "schemas",
  "schema",
  "createSchema",
]);

const refusalOf = (method: Method): HttpError => {
  const family = FAMILIES.find((own) => own.methods.includes(method));
  if (family) return new HttpError(501, family.code, family.message);
  return new HttpError(
    501,
    "not_supported",
    `this backend keeps nothing here, so ${method} is refused`,
  );
};

const GRANT_PATTERNS_MAX = 64;
const PERMISSION_SET: ReadonlySet<string> = new Set(PERMISSIONS);

const isPermission = (value: string): value is Permission =>
  PERMISSION_SET.has(value);

const toGrantCan = (
  raw: Readonly<Record<string, "all" | readonly string[]>>,
): GrantShape["can"] => {
  const entries = Object.entries(raw);
  if (entries.length === 0) {
    throw new HttpError(
      400,
      "invalid_grant",
      "a grant's can names at least one channel pattern, like { '*': ['read'] }",
    );
  }
  if (entries.length > GRANT_PATTERNS_MAX) {
    throw new HttpError(
      400,
      "invalid_grant",
      `a grant's can names at most ${GRANT_PATTERNS_MAX} channel patterns`,
    );
  }
  const can = Object.create(null) as Record<string, "all" | Permission[]>;
  for (const [pattern, perms] of entries) {
    if (perms === "all") {
      can[pattern] = "all";
      continue;
    }
    const valid: Permission[] = [];
    for (const perm of perms) {
      if (!isPermission(perm)) {
        throw new HttpError(
          400,
          "invalid_grant",
          `unknown permission ${perm} at ${pattern}: use ${PERMISSIONS.join(", ")}, or all`,
        );
      }
      valid.push(perm);
    }
    can[pattern] = valid;
  }
  return can;
};

const ensureGrantReach = (
  caller: Caller,
  rawCan: Readonly<Record<string, "all" | readonly string[]>>,
): void => {
  const access = accessOf(caller);
  const can = toGrantCan(rawCan);
  let refusal: ReturnType<typeof checkGrantChange>;
  try {
    compileAccess(can);
    refusal = checkGrantChange({
      owner: false,
      caller: access,
      own: access,
      changed: { can },
      after: [],
    });
  } catch (error) {
    if (error instanceof InvalidCan) {
      throw new HttpError(400, "invalid_grant", error.message);
    }
    throw error;
  }
  if (refusal !== null) {
    throw new HttpError(
      403,
      "forbidden",
      `this grant reaches ${refusal.pattern}, where you can't manage grants`,
    );
  }
};

export interface BackendOptions {
  /** Where the SQLite database lives; omitted builds an in-memory store (tests). */
  file?: string;
  /**
   * The storage seam handed in whole: the Durable Object runs the same backend
   * over `ctx.storage` through it. Omitted builds the bun:sqlite shim (tests).
   */
  storage?: Storage;
  /** Optional alarm scheduler hook; defaults to `storage.alarm` when present. */
  alarm?: AlarmScheduler;
}

/** Backend extended with the alarm/schedule firing hook invoked by Durable Object alarms. */
export type BoardBackend = Backend & {
  fireDueSchedules(nowMs?: number): Promise<number>;
};

/**
 * The bun:sqlite shim, Bun-local: it loads on the first file-backed construction
 * through Bun's synchronous require, so the module the Worker template bundles
 * never carries a `bun:sqlite` specifier to resolve — the Durable Object side
 * always injects its storage instead. Typed structurally, so no module graph —
 * esbuild's or a checker's — ever reaches the shim from here.
 */
const shimStorage = (file: string): Storage => {
  const meta = import.meta as ImportMeta & {
    require?: (specifier: string) => unknown;
  };
  if (typeof meta.require !== "function") {
    throw new Error(
      "createBackend() without { storage } requires the Bun runtime",
    );
  }
  const { ShimStorage } = meta.require("./storage/shim.ts") as {
    ShimStorage: new (source: string) => Storage;
  };
  return new ShimStorage(file);
};

/**
 * The board backend over one SQLite store: discovery/me and the conversation surface,
 * the events long-poll, and the declared 501 table. The store initializes its schema in
 * the factory; `bind()` stays I/O-free.
 */
export function createBackend(options: BackendOptions = {}): BoardBackend {
  const storage = options.storage ?? shimStorage(options.file ?? ":memory:");
  const store = new BoardStore(storage);
  const waiters: Waiters = createWaiters();
  store.onCommit((seqs) => waiters.wake(seqs));
  const sync = new SyncStore(storage, {
    reads: {
      eventsAfter: (after, limit) => store.eventsAfter(after, limit),
      journalHead: () => store.journalHead(),
      message: (id) => {
        const read = store.getMessage(String(id));
        return read.ok ? read.value : null;
      },
    },
  });
  const inboxStore = new InboxStore(storage, {
    reads: {
      eventsAfter: (after, limit) => store.eventsAfter(after, limit),
      journalHead: () => store.journalHead(),
      latestMessageId: () => store.latestMessageId(),
      message: (id) => {
        const read = store.getMessage(String(id));
        return read.ok ? read.value : null;
      },
    },
  });
  const scheduleStore = new ScheduleStore(storage);

  const schemasStore = new SchemasStore(storage);
  const validateBlocks = (text: string): void => {
    assertValidBlocks(schemasStore, text);
  };

  let bound: BoardBinding | null = null;
  const binding = (): BoardBinding | null => bound;

  const typingTracker = createTypingTracker(store, { binding });
  const schedulesController = createSchedulesRoutes(store, scheduleStore, {
    alarm: options.alarm ?? storage.alarm,
    onPost: typingTracker.clearOnPost,
  });
  const threads = createThreadsRoutes(store, {
    binding,
    onPost: typingTracker.clearOnPost,
    validateBlocks,
    schedulesForThread: schedulesController.forThread,
  });
  const events = createEventsRoutes(store, waiters, {});
  const inboxRoutes = createInboxRoutes(store, inboxStore);
  const tasks = createTasksRoutes(store, { validateBlocks });
  const watchers = createWatchersRoutes(store, sync, waiters, { binding });
  const syncRoutes = createSyncRoutes(store, sync, { binding });
  const schemasRoutes = createSchemasRoutes(schemasStore);

  const refused = Object.fromEntries(
    FAMILIES.flatMap((family) => family.methods)
      .filter((method) => !IMPLEMENTED.has(method))
      .map((method) => [
        method,
        () => {
          throw refusalOf(method);
        },
      ]),
  ) as {
    [
      M in Exclude<
        Method,
        | "discovery"
        | "me"
        | "channels"
        | "createChannel"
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
        | "events"
      >
    ]: () => never;
  };

  return {
    routes: [],
    keeps: true,
    bind(next: BoardBinding) {
      bound = next;
    },
    ...threads,
    events: events.events,
    ...inboxRoutes,
    ...schedulesController.routes,
    ...tasks,
    ...watchers,
    ...syncRoutes,
    ...typingTracker.routes,
    ...schemasRoutes,
    ...refused,
    fireDueSchedules: (nowMs?: number) =>
      schedulesController.fireDueSchedules(nowMs),
    // Narrowed callers lacking manage across any pattern a grant reaches are
    // refused with 403 before the board answers 501 `no_grants`.
    createGrant: (caller, input) => {
      ensureGrantReach(caller, input.can);
      throw refusalOf("createGrant");
    },
    createGrants: (caller, input) => {
      for (const grant of input.grants) {
        ensureGrantReach(caller, grant.can);
      }
      throw refusalOf("createGrants");
    },
  } satisfies BoardBackend;
}
