// The real Board Backend over a BoardStore: the protocol routes the route modules
// implement, the 501 table for the capability groups v1 declines, and the factory
// the conformance harness and the Worker mount both use.
import {
  type Backend,
  type BoardBinding,
  type Method,
  HttpError,
} from "@vercel/board";
import { BoardStore } from "./store/store.ts";
import { ShimStorage } from "./storage/shim.ts";
import { createThreadsRoutes } from "./routes/threads.ts";
import { createEventsRoutes } from "./routes/events.ts";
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
    methods: ["upload", "attachment"],
  },
  {
    code: "no_direct_uploads",
    message: "this board can't sign a direct upload",
    methods: ["uploadStart", "uploadFinish"],
  },
];

/** The methods the route modules implement; everything else in the table above is refused. */
const IMPLEMENTED: ReadonlySet<Method> = new Set<Method>([
  "discovery",
  "me",
  "channels",
  "createChannel",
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

export interface BackendOptions {
  /** Where the SQLite database lives; omitted builds an in-memory store (tests). */
  file?: string;
}

/**
 * The board backend over one SQLite store: discovery/me and the conversation surface,
 * the events long-poll, and the declared 501 table. The store initializes its schema in
 * the factory; `bind()` stays I/O-free.
 */
export function createBackend(options: BackendOptions = {}): Backend {
  const storage = new ShimStorage(options.file ?? ":memory:");
  const store = new BoardStore(storage);
  const waiters: Waiters = createWaiters();
  store.onCommit((seqs) => waiters.wake(seqs));

  const threads = createThreadsRoutes(store, {});
  const events = createEventsRoutes(store, waiters, {});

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
    bind(_binding: BoardBinding) {
      // No subscriptions, sync entries, or policy of its own yet: the watcher units
      // register tails here when they land.
    },
    ...threads,
    events: events.events,
    ...refused,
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
