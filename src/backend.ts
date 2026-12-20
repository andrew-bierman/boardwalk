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
import { SyncStore } from "./store/sync-store.ts";
import type { Storage } from "./storage/interface.ts";
import { createThreadsRoutes } from "./routes/threads.ts";
import { accessOf, createEventsRoutes } from "./routes/events.ts";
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

/** The schema keywords a definition may use; anything else (references, patterns, keywords of your own) is refused. */
const SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  "$schema",
  "title",
  "description",
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "enum",
  "const",
  "oneOf",
  "anyOf",
  "allOf",
  "not",
  "format",
]);

/**
 * What makes a definition unusable, checked even where the board keeps no schemas:
 * not an object schema, or a keyword outside the allowlist. Null when the shape is fine.
 */
const schemaProblem = (definition: unknown): string | null => {
  if (typeof definition !== "object" || definition === null) {
    return "a schema describes a JSON object";
  }
  const record = definition as Record<string, unknown>;
  if (record.type !== "object") {
    return 'a schema describes a JSON object: give it "type": "object"';
  }
  const visit = (value: unknown, properties: boolean): string | null => {
    if (Array.isArray(value)) {
      for (const item of value) {
        const problem = visit(item, false);
        if (problem !== null) return problem;
      }
      return null;
    }
    if (typeof value !== "object" || value === null) return null;
    for (const [key, child] of Object.entries(value)) {
      if (!properties && !SCHEMA_KEYWORDS.has(key)) {
        return `schemas don't take "${key}": no references, patterns, uniqueItems, or keywords of your own`;
      }
      const problem = visit(child, key === "properties");
      if (problem !== null) return problem;
    }
    return null;
  };
  return visit(definition, false);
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
export function createBackend(options: BackendOptions = {}): Backend {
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

  let bound: BoardBinding | null = null;
  const binding = (): BoardBinding | null => bound;

  const typingTracker = createTypingTracker(store, { binding });
  const threads = createThreadsRoutes(store, {
    binding,
    onPost: typingTracker.clearOnPost,
  });
  const events = createEventsRoutes(store, waiters, {});
  const tasks = createTasksRoutes(store, {});
  const watchers = createWatchersRoutes(store, sync, waiters, { binding });
  const syncRoutes = createSyncRoutes(store, sync, { binding });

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
    ...tasks,
    ...watchers,
    ...syncRoutes,
    ...typingTracker.routes,
    ...refused,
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
    // One schemas check cannot skip on 501: a version of a built-in's name answers
    // 409 reserved_schema, and an unusable definition answers 400 invalid_schema —
    // even where the board keeps no schemas.
    createSchema: (_caller, input) => {
      if (input.name === "git-commit" || input.name === "vercel-deployment") {
        throw new HttpError(
          409,
          "reserved_schema",
          `${input.name} is a schema every board has`,
        );
      }
      const problem = schemaProblem(input.schema);
      if (problem !== null) {
        throw new HttpError(400, "invalid_schema", problem);
      }
      throw refusalOf("createSchema");
    },
  } satisfies Backend;
}
