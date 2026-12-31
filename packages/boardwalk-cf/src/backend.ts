// The real Board Backend over a BoardStore: the protocol routes the route modules
// implement, the 501 table for the capability groups v1 declines, and the factory
// the conformance harness and the Worker mount both use.
import {
  type Attachment,
  type Backend,
  type BoardBinding,
  type Caller,
  type Method,
  HttpError,
} from "@vercel/board";
import type { Access } from "@vercel/board/access";
import { BoardStore } from "./store/store.ts";
import { SchemasStore } from "./store/schemas-store.ts";
import { InboxStore } from "./store/inbox-store.ts";
import { ScheduleStore, type ScheduleCreator } from "./store/schedule-store.ts";
import { AttachmentsStore } from "./store/attachments-store.ts";
import { GrantsStore } from "./store/grants-store.ts";
import { SyncStore } from "./store/sync-store.ts";
import { MemoryBlobStore, type BlobStore } from "./storage/blob.ts";
import type { AlarmScheduler, Storage } from "./storage/interface.ts";
import { createThreadsRoutes } from "./routes/threads.ts";
import { createAttachmentsRoutes } from "./routes/attachments.ts";
import { createEventsRoutes } from "./routes/events.ts";
import { assertValidBlocks, createSchemasRoutes } from "./routes/schemas.ts";
import { createInboxRoutes } from "./routes/inbox.ts";
import { createSchedulesRoutes } from "./routes/schedules.ts";
import {
  buildGrantFacts,
  createGrantsRoutes,
  evaluateAccess,
  isOwner,
} from "./routes/grants.ts";
import { createTasksRoutes } from "./routes/tasks.ts";
import { createWatchersRoutes } from "./routes/watchers.ts";
import { createSyncRoutes } from "./routes/sync.ts";
import {
  createManagedSyncRoutes,
  type ManagedCatalog,
} from "./routes/managed-sync.ts";
import { ManagedSyncStore } from "./store/managed-sync-store.ts";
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
    methods: ["schedule", "schedules", "cancelSchedule", "updateSchedule"],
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
      "updateSchedule",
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
  "updateSchedule",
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
  "createSync",
  "syncs",
  "removeSync",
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
  "grants",
  "createGrant",
  "createGrants",
  "updateGrant",
  "explain",
  "revokeGrant",
  "upload",
  "attachment",
  "uploadStart",
  "uploadFinish",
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
  /**
   * Blob store for attachment bytes.
   * - `undefined` (omitted): defaults to an in-memory store (tests / local conformance).
   * - `null`: disables attachments explicitly (`501 no_files`, e.g. Worker without R2).
   */
  blobs?: BlobStore | null;
  /** Optional public base URL used to form direct upload ticket URLs. */
  uploadBaseUrl?: string;
  /**
   * Connectors and Slack apps this board can deliver. An empty catalog still
   * answers `createSync` / `syncs` / `removeSync`: unknown connectors are
   * `404 connector_not_found`, and an unconfigured Slack app is
   * `400 slack_app_not_configured`.
   */
  managed?: ManagedCatalog;
}

/** Backend extended with the alarm/schedule firing hook invoked by Durable Object alarms. */
export type BoardBackend = Backend & {
  fireDueSchedules(nowMs?: number): Promise<number>;
};

type AttachmentMetaFn = (
  caller: Caller,
  input: { id: string },
) => Promise<{ attachment: Attachment }>;

const attachmentMetaRegistry = new WeakMap<Backend, AttachmentMetaFn>();

/** Internal lookup used by `handleBackendRequest` for HEAD-only direct R2 downloads. */
export function attachmentMetaFor(
  backend: Backend,
): AttachmentMetaFn | undefined {
  return attachmentMetaRegistry.get(backend);
}

const boardStoreRegistry = new WeakMap<Backend, BoardStore>();

/**
 * Internal lookup of the store a backend writes through, so an admin write to the
 * same storage wakes the readers that backend is holding.
 */
export function boardStoreFor(backend: Backend): BoardStore | undefined {
  return boardStoreRegistry.get(backend);
}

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
  const grantsStore = new GrantsStore(storage);
  const attachmentsStore = new AttachmentsStore(storage);
  const blobs: BlobStore | null =
    options.blobs === undefined ? new MemoryBlobStore() : options.blobs;
  const waiters: Waiters = createWaiters();
  // Watcher polls hold their own registry: a crowd of event feeds never
  // starves match delivery of a slot, nor the other way round.
  const matchWaiters: Waiters = createWaiters();
  store.onCommit((seqs) => {
    waiters.wake(seqs);
    matchWaiters.wake(seqs);
  });
  const sync = new SyncStore(storage, {
    reads: {
      eventsAfter: (after, limit) => store.eventsAfter(after, limit),
      journalHead: () => store.journalHead(),
      message: (id) => {
        const read = store.getMessage(String(id));
        return read.ok ? read.value : null;
      },
      actors: () =>
        store.seenActors().flatMap((entry) =>
          entry.author.view === null
            ? []
            : [
                {
                  id: entry.author.by.actor,
                  handle: entry.author.view.handle,
                },
              ],
        ),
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

  const grantsRoutes = createGrantsRoutes(grantsStore, { binding });
  const attachmentsRoutes = createAttachmentsRoutes(attachmentsStore, blobs, {
    binding,
    ...(options.uploadBaseUrl !== undefined
      ? { uploadBaseUrl: options.uploadBaseUrl }
      : {}),
  });
  const typingTracker = createTypingTracker(store, { binding });
  /**
   * What a schedule's creator may do now, for the send that is due. Bound,
   * board() answers. Unbound (inside the Durable Object, where alarms fire) the
   * stored grants answer wherever they can alone: for people, and for tokens
   * whose claims a grant matches. Where the answer needs what only the binding
   * knows it is left undecided, and the send goes ahead: a local board's owner,
   * a principal with no claims a grant could match, and a deployment while a
   * grant names all-projects, which asks whether the project is the team's.
   */
  const scheduleCreatorAccess = async (
    creator: ScheduleCreator,
  ): Promise<Access | null | undefined> => {
    const principal = creator.principal;
    if (principal === undefined) return undefined;
    const live = binding();
    if (live !== null) return live.accessNow(principal);
    if (isOwner(principal)) return undefined;
    const grants = grantsStore.storedGrants();
    const facts = buildGrantFacts(principal, grants, null);
    if (facts === null) return undefined;
    if (
      facts !== "fixed" &&
      facts.caller.kind === "project" &&
      grants.some((grant) =>
        grant.principals.some((named) => named.kind === "all-projects"),
      )
    ) {
      return undefined;
    }
    return evaluateAccess(principal, grants, null);
  };
  const schedulesController = createSchedulesRoutes(store, scheduleStore, {
    alarm: options.alarm ?? storage.alarm,
    onPost: typingTracker.clearOnPost,
    validateBlocks,
    accessFor: scheduleCreatorAccess,
  });
  const threads = createThreadsRoutes(store, {
    binding,
    onPost: typingTracker.clearOnPost,
    validateBlocks,
    schedulesForThread: schedulesController.forThread,
    prepareRename: (caller, rename) =>
      grantsRoutes.prepareChannelRename(caller, rename),
    resolveAttachments: attachmentsRoutes.resolveAttachments,
  });
  const events = createEventsRoutes(store, waiters, {});
  const inboxRoutes = createInboxRoutes(store, inboxStore);
  const tasks = createTasksRoutes(store, {
    validateBlocks,
    resolveAttachments: attachmentsRoutes.resolveAttachments,
  });
  const watchers = createWatchersRoutes(store, sync, matchWaiters, { binding });
  const syncRoutes = createSyncRoutes(store, sync, {
    binding,
    resolveAttachments: attachmentsRoutes.resolveAttachments,
    resolveLinks: attachmentsRoutes.resolveLinks,
  });
  const managedRoutes = createManagedSyncRoutes(
    store,
    new ManagedSyncStore(storage),
    options.managed,
  );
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
  ) as Record<Method, () => never>;

  const backend: BoardBackend = {
    ...refused,
    routes: [],
    keeps: true,
    trust: {
      grants: async () => grantsStore.storedGrants(),
    },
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
    ...managedRoutes,
    ...typingTracker.routes,
    ...schemasRoutes,
    grants: grantsRoutes.grants,
    createGrant: grantsRoutes.createGrant,
    createGrants: grantsRoutes.createGrants,
    updateGrant: grantsRoutes.updateGrant,
    explain: grantsRoutes.explain,
    revokeGrant: grantsRoutes.revokeGrant,
    upload: attachmentsRoutes.upload,
    attachment: attachmentsRoutes.attachment,
    uploadStart: attachmentsRoutes.uploadStart,
    uploadFinish: attachmentsRoutes.uploadFinish,
    fireDueSchedules: (nowMs?: number) =>
      schedulesController.fireDueSchedules(nowMs),
  } satisfies BoardBackend;
  attachmentMetaRegistry.set(backend, attachmentsRoutes.attachmentMeta);
  boardStoreRegistry.set(backend, store);
  return backend;
}
