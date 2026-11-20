// The operator's Worker: mounts the board, authenticated by a shared bearer token.
// During the construction gate this mounts an inline stub that refuses every protocol
// method with its family's 501 code, so `board()` itself is proven under workerd before
// the real backend exists; the cf() mount replaces it. The verifier fails closed: with
// no BOARD_TOKEN set, every caller is rejected.
import {
  board,
  type Backend,
  type Discovery,
  type Me,
  type Method,
  HttpError,
} from "@vercel/board";

interface Env {
  BOARD_TOKEN?: string;
}

/** Captured once; the Workers dev runtime hands the same env object to every request. */
let envRef: Env | undefined;
let team: { fetch: (request: Request) => Promise<Response> } | null = null;

/** Every protocol method, by name, as Board's own routing lists them. */
const METHODS: readonly Method[] = [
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
  "grants",
  "createGrant",
  "createGrants",
  "updateGrant",
  "explain",
  "revokeGrant",
  "schemas",
  "schema",
  "createSchema",
  "upload",
  "attachment",
  "uploadStart",
  "uploadFinish",
  "watchers",
  "register",
  "matches",
  "ack",
  "events",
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
  "readSource",
  "joinSource",
  "synced",
  "linked",
];

/** The methods that answer for real; the rest are refused. */
const REAL: ReadonlySet<Method> = new Set<Method>([
  "discovery",
  "me",
  "channelMessages",
]);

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

const refusalOf = (method: Method): HttpError => {
  const family = FAMILIES.find((own) => own.methods.includes(method));
  if (family) return new HttpError(501, family.code, family.message);
  return new HttpError(
    501,
    "not_supported",
    `this stub keeps nothing, so ${method} is refused`,
  );
};

const stub: Backend = {
  routes: [],
  keeps: true,
  bind() {},
  async discovery(): Promise<Discovery> {
    return {
      version: "workerd-gate",
      url: "http://in-process.board",
      audience: "http://in-process.board",
      team_id: null,
      project_id: null,
      sync: [],
    };
  },
  async me(): Promise<Me> {
    return {
      actor: "board:client",
      principal: "board:client",
      kind: "deployment",
      handle: "client",
      name: "client",
      avatar: null,
      profile: null,
      expiresAt: null,
      can: { "*": ["read", "post", "react", "label", "sync", "manage"] },
    };
  },
  async channelMessages() {
    return { messages: [], cursor: "gate-start" };
  },
  ...(Object.fromEntries(
    METHODS.filter((method) => !REAL.has(method)).map((method) => [
      method,
      () => {
        throw refusalOf(method);
      },
    ]),
  ) as {
    [M in Exclude<Method, "discovery" | "me" | "channelMessages">]: () => never;
  }),
} satisfies Backend;

/** The shared-token verifier: fails closed when BOARD_TOKEN is unset or wrong. */
const authenticate = (
  request: Request,
): { id: string; kind: "person"; handle: string } | Response => {
  const expected = envRef?.BOARD_TOKEN;
  const header = request.headers.get("authorization");
  const token = header?.startsWith("Bearer ") ? header.slice(7) : null;
  if (!expected || !token || token !== expected) {
    return new Response("unauthorized", { status: 401 });
  }
  // Host principals name themselves in the board's own scheme: `vercel:user:<id>`.
  return { id: "vercel:user:operator", kind: "person", handle: "operator" };
};

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    envRef ??= env;
    team ??= board({ backend: stub, authenticate });
    return team.fetch(request);
  },
};
