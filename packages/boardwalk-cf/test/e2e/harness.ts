/**
 * The end-to-end harness: the real stack served over real HTTP on an ephemeral
 * loopback port. `Bun.serve` → `board()` → `cf()` → the JSON Worker→DO transport
 * (`serializeCaller` → JSON → `handleBackendRequest` → `createBackend()`) on the
 * `bun:sqlite` shim, the same path `scripts/conformance.ts` drives. Clients are
 * plain `fetch` callers, each with its own bearer token and headers.
 *
 * Nothing here is shared between tests: every board has its own server, port,
 * and database, and a stage closes whatever a test opened.
 */
import { board, type Board, type CallerRequest } from "@vercel/board";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBackend } from "../../src/backend.ts";
import { cf, type CfBinding, type CfTransport } from "../../src/cf.ts";
import { applyDirectoryMigrations } from "../../src/directory/directory.ts";
import {
  handleBackendRequest,
  serializeCaller,
  type BackendAnswer,
  type BackendRequest,
} from "../../src/do/core.ts";
import type { AuthenticatedPrincipal } from "../../src/auth/layered.ts";
import {
  createInspectHandler,
  type InspectAssetsFetcher,
} from "../../src/inspect/inspect.ts";
import {
  createBoardWorker,
  type BoardWorkerEnv,
} from "../../src/multi-board.ts";
import { ShimD1Database } from "../../src/storage/d1-shim.ts";
import { ShimStorage } from "../../src/storage/shim.ts";
import { computeHmacSha256Hex } from "../../src/sync/crypto.ts";
import type { SyncWebhookRouter } from "../../src/sync/workers.ts";

// ── wire shapes ─────────────────────────────────────────────────────────────
// What a client reads off the wire, as far as these tests look into it.

export interface WireActor {
  id: string;
  kind: string;
  handle: string;
  name: string;
}

export interface WireTask {
  state: string;
  owner: string;
  for: string | null;
  epoch: number;
  claim: { actor: string; until: string } | null;
  blocked: { kind: string; reason: string } | null;
  result: string | null;
  reason: string | null;
}

export interface WireMessage {
  id: string;
  re: string | null;
  channel: string;
  text: string;
  version: number;
  revision: number;
  deleted: boolean;
  labels: Record<string, string>;
  reactions: Record<string, unknown>;
  from: string | null;
  /** Where on a platform it came from, for a message sync imported. */
  origin: { channel: string; thread: string; message: string } | null;
  by: { actor: string; principal: string; profile: string | null };
  author?: WireActor & { via?: { name: string } };
  task?: WireTask | null;
}

export interface WireEvent {
  cursor: string;
  type: string;
  createdAt: string;
  payload: Record<string, unknown>;
  message?: WireMessage;
  actor?: WireActor;
}

export interface WireEventsPage {
  events: WireEvent[];
  cursor: string;
}

export interface WireMessagesPage {
  messages: WireMessage[];
  cursor: string;
}

export interface WireThread {
  message: WireMessage;
  replies: WireMessage[];
  cursor: string;
}

export interface WireClaim {
  epoch: number;
  token: string;
  until: string;
}

export interface WireError {
  error: { code: string; message: string; hint?: string };
}

export interface WireMe {
  actor: string;
  principal: string;
  handle: string;
  profile: string | null;
  can: Record<string, string[]>;
}

export interface Reply<T> {
  status: number;
  headers: Headers;
  body: T;
  /** The body as it came, for answers that are not JSON. */
  text: string;
}

// ── small waits ─────────────────────────────────────────────────────────────

/** Lets queued microtasks and already-due timers run: no fixed delay. */
export async function settle(turns = 3): Promise<void> {
  for (let turn = 0; turn < turns; turn++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

/** Whether a promise has settled by the time the event loop has turned over. */
export async function isSettled(promise: Promise<unknown>): Promise<boolean> {
  const pending = Symbol("pending");
  await settle();
  const winner = await Promise.race([
    promise.then(
      () => "done",
      () => "done",
    ),
    Promise.resolve(pending),
  ]);
  return winner !== pending;
}

/** A promise a test may abandon: its rejection is observed, so it never surfaces unhandled. */
export function hold<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
}

/** Fails a wait that outlives its bound, naming what it was waiting for. */
export function within<T>(
  promise: Promise<T>,
  ms: number,
  what: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

// ── the transport probe ─────────────────────────────────────────────────────

type MethodName = Parameters<CfTransport>[0];

/**
 * Counts the protocol calls crossing the Worker→DO boundary, so a test can
 * wait for a long poll to be held, or released, instead of sleeping.
 */
export class Probe {
  private readonly open = new Map<string, number>();
  private readonly total = new Map<string, number>();
  private readonly watchers = new Set<() => void>();

  /** Calls of `method` that have crossed and not answered yet. */
  inflight(method: MethodName): number {
    return this.open.get(method) ?? 0;
  }

  /** Calls of `method` that have crossed, answered or not. */
  calls(method: MethodName): number {
    return this.total.get(method) ?? 0;
  }

  /** Resolves once `check` holds, re-evaluated on every crossing and answer. */
  until(check: () => boolean, what: string, ms = 10_000): Promise<void> {
    if (check()) return Promise.resolve();
    return within(
      new Promise<void>((resolve) => {
        const watcher = (): void => {
          if (!check()) return;
          this.watchers.delete(watcher);
          resolve();
        };
        this.watchers.add(watcher);
      }),
      ms,
      what,
    );
  }

  /** Resolves once at least `count` calls of `method` are held open. */
  async held(method: MethodName, count = 1): Promise<void> {
    await this.until(
      () => this.inflight(method) >= count,
      `${count} held ${method} call(s)`,
    );
    // The call has crossed; give its handler the turns it needs to park.
    await settle();
  }

  /** Resolves once no call of `method` is held open. */
  idle(method: MethodName): Promise<void> {
    return this.until(
      () => this.inflight(method) === 0,
      `no held ${method} call`,
    );
  }

  wrap(transport: CfTransport): CfTransport {
    return async (method, caller, input, signal) => {
      this.bump(this.open, method, 1);
      this.bump(this.total, method, 1);
      try {
        return await transport(method, caller, input, signal);
      } finally {
        this.bump(this.open, method, -1);
      }
    };
  }

  private bump(counts: Map<string, number>, method: string, by: number): void {
    counts.set(method, (counts.get(method) ?? 0) + by);
    for (const watcher of [...this.watchers]) watcher();
  }
}

/** The in-process Worker→DO JSON transport over one backend. */
export function jsonTransport(
  backend: ReturnType<typeof createBackend>,
): CfTransport {
  return async (method, caller, input, signal) => {
    const request = JSON.parse(
      JSON.stringify({ method, caller: serializeCaller(caller), input }),
    ) as BackendRequest;
    const answer = await handleBackendRequest(backend, request, signal);
    return JSON.parse(JSON.stringify(answer)) as BackendAnswer;
  };
}

/** A namespace binding that names identities and is never fetched: the transport is injected. */
export function fakeBinding(): CfBinding {
  return {
    idFromName(name: string) {
      return name;
    },
    get() {
      throw new Error(
        "no transport injected: the Durable Object stub is never fetched in-process",
      );
    },
  };
}

// ── clients ─────────────────────────────────────────────────────────────────

interface RequestOptions {
  query?: Record<string, string | number | boolean | readonly string[]>;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/** One HTTP caller: a base URL read at request time, a bearer token, and its own headers. */
/** A response body as JSON, or null when it is empty or not JSON. */
function parseJson(text: string): unknown {
  if (text === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export class Client {
  constructor(
    private readonly base: () => string,
    readonly token: string | null,
    readonly headers: Readonly<Record<string, string>> = {},
  ) {}

  /** The same caller with more headers: a profile, a narrowing `x-board-can`. */
  with(headers: Record<string, string>): Client {
    return new Client(this.base, this.token, { ...this.headers, ...headers });
  }

  as(profile: string): Client {
    return this.with({ "x-board-profile": profile });
  }

  narrowed(can: string): Client {
    return this.with({ "x-board-can": can });
  }

  async request<T>(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<Reply<T>> {
    const url = new URL(this.base() + path);
    for (const [name, value] of Object.entries(options.query ?? {})) {
      if (typeof value === "string") url.searchParams.append(name, value);
      else if (typeof value === "number" || typeof value === "boolean") {
        url.searchParams.append(name, String(value));
      } else for (const one of value) url.searchParams.append(name, one);
    }
    const headers: Record<string, string> = {
      ...this.headers,
      ...options.headers,
    };
    if (this.token !== null) headers.authorization = `Bearer ${this.token}`;
    if (options.body !== undefined) {
      headers["content-type"] ??= "application/json";
    }
    const response = await fetch(url, {
      method,
      headers,
      ...(options.body !== undefined
        ? {
            body:
              typeof options.body === "string"
                ? options.body
                : JSON.stringify(options.body),
          }
        : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    const text = await response.text();
    const body = parseJson(text);
    return {
      status: response.status,
      headers: response.headers,
      body: body as T,
      text,
    };
  }

  get<T>(
    path: string,
    query?: RequestOptions["query"],
    signal?: AbortSignal,
  ): Promise<Reply<T>> {
    return this.request<T>("GET", path, {
      ...(query !== undefined ? { query } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
  }

  post<T>(path: string, body: unknown = {}): Promise<Reply<T>> {
    return this.request<T>("POST", path, { body });
  }

  /** A read that must succeed: its body, or an error that shows what came back. */
  async read<T>(path: string, query?: RequestOptions["query"]): Promise<T> {
    return must(await this.get<T>(path, query), 200, `GET ${path}`);
  }

  /** A write that must succeed with `status`. */
  async write<T>(path: string, body: unknown = {}, status = 200): Promise<T> {
    return must(await this.post<T>(path, body), status, `POST ${path}`);
  }

  async me(): Promise<WireMe> {
    return this.read<WireMe>("/me");
  }

  /** Starts a thread. */
  async say(
    channel: string,
    text: string,
    extra: Record<string, unknown> = {},
  ): Promise<WireMessage> {
    const made = await this.write<{ message: WireMessage }>(
      "/messages",
      { channel, text, ...extra },
      201,
    );
    return made.message;
  }

  /** Replies in a thread. */
  async reply(
    re: string,
    text: string,
    extra: Record<string, unknown> = {},
  ): Promise<WireMessage> {
    const made = await this.write<{ message: WireMessage }>(
      "/messages",
      { re, text, ...extra },
      201,
    );
    return made.message;
  }

  thread(id: string): Promise<WireThread> {
    return this.read<WireThread>(`/messages/${encodeURIComponent(id)}`);
  }

  channel(channel: string, limit = 500): Promise<WireMessagesPage> {
    return this.read<WireMessagesPage>("/messages", { channel, limit });
  }

  /** One page of the event feed. */
  events(
    query: RequestOptions["query"] = {},
    signal?: AbortSignal,
  ): Promise<Reply<WireEventsPage>> {
    return this.get<WireEventsPage>("/events", query, signal);
  }

  /** The feed's head: the cursor a read "from now" answers. */
  async head(query: RequestOptions["query"] = {}): Promise<string> {
    const page = must(await this.events(query), 200, "GET /events");
    return page.cursor;
  }

  /**
   * Reads the feed on from `after` until a page comes back empty at an
   * unchanged cursor: caught up. Answers every event, in order, the cursor it
   * stopped at, and how many pages held events.
   */
  async drain(
    after: string,
    query: RequestOptions["query"] = {},
  ): Promise<{ events: WireEvent[]; cursor: string; pages: number }> {
    const events: WireEvent[] = [];
    let cursor = after;
    let pages = 0;
    for (let reads = 0; reads < 200; reads++) {
      const page = must(
        await this.events({ ...query, after: cursor }),
        200,
        "GET /events",
      );
      if (page.events.length > 0) pages += 1;
      events.push(...page.events);
      if (page.events.length === 0 && page.cursor === cursor) {
        return { events, cursor, pages };
      }
      cursor = page.cursor;
    }
    throw new Error(`the feed after ${after} never caught up`);
  }

  /**
   * Follows the feed live with held long polls until `done` says the events
   * so far are enough. Each poll waits on the board, never on a timer here.
   */
  async follow(
    after: string,
    done: (events: readonly WireEvent[]) => boolean,
    options: {
      query?: RequestOptions["query"];
      signal?: AbortSignal;
      waitSeconds?: number;
      deadlineMs?: number;
    } = {},
  ): Promise<{ events: WireEvent[]; cursor: string }> {
    const events: WireEvent[] = [];
    let cursor = after;
    const deadline = Date.now() + (options.deadlineMs ?? 20_000);
    while (!done(events)) {
      if (Date.now() > deadline) {
        throw new Error(
          `followed the feed past its deadline with ${events.length} event(s)`,
        );
      }
      const page = must(
        await this.events(
          {
            ...options.query,
            after: cursor,
            wait: options.waitSeconds ?? 5,
          },
          options.signal,
        ),
        200,
        "GET /events",
      );
      events.push(...page.events);
      cursor = page.cursor;
    }
    return { events, cursor };
  }
}

/** The body of a reply that must carry `status`; anything else fails with what came back. */
export function must<T>(reply: Reply<T>, status: number, what: string): T {
  if (reply.status !== status) {
    throw new Error(
      `${what} answered ${reply.status}, expected ${status}: ${reply.text.slice(0, 400)}`,
    );
  }
  return reply.body;
}

/** The error code of a refusal, or null for an answer that is not one. */
export function codeOf(reply: Reply<unknown>): string | null {
  const body = reply.body as Partial<WireError> | null;
  return body?.error?.code ?? null;
}

/** An event's place and substance, for comparing two readers' histories. */
export function fingerprint(events: readonly WireEvent[]): string[] {
  return events.map(
    (event) =>
      `${event.cursor} ${event.type} ${JSON.stringify(event.payload)} ${event.createdAt}`,
  );
}

export const typesOf = (events: readonly WireEvent[]): string[] =>
  events.map((event) => event.type);

/** Whether cursors only ever move forward, each one once. */
export function strictlyAscending(events: readonly WireEvent[]): boolean {
  for (let index = 1; index < events.length; index++) {
    const previous = Number(events[index - 1]?.cursor);
    const current = Number(events[index]?.cursor);
    if (!(current > previous)) return false;
  }
  return true;
}

// ── inspector assets ────────────────────────────────────────────────────────

const INSPECT_ASSET_NAMES = [
  "app.js",
  "engine.js",
  "sheet-presentation.js",
] as const;

/**
 * A static-assets fetcher for the inspector's bundles, held in memory: the
 * real `@vercel/board` bundles when the dependency has them, and a small module
 * of the same name otherwise. It answers 404 for anything it was not given, as
 * Workers Static Assets does.
 */
export function inspectAssets(): {
  fetcher: InspectAssetsFetcher;
  bodies: ReadonlyMap<string, string>;
} {
  const sourceDir = [
    join(
      import.meta.dir,
      "../../../../node_modules/@vercel/board/dist/inspect",
    ),
    join(import.meta.dir, "../../node_modules/@vercel/board/dist/inspect"),
  ].find((candidate) => existsSync(candidate));
  const bodies = new Map<string, string>();
  for (const name of INSPECT_ASSET_NAMES) {
    const file = sourceDir === undefined ? null : join(sourceDir, name);
    bodies.set(
      `/inspect/${name}`,
      file !== null && existsSync(file)
        ? readFileSync(file, "utf8")
        : `// ${name}\nexport {};\n`,
    );
  }
  return {
    bodies,
    fetcher: {
      async fetch(input: Request | string): Promise<Response> {
        const url = new URL(typeof input === "string" ? input : input.url);
        const body = bodies.get(url.pathname);
        if (body === undefined)
          return new Response("not found", { status: 404 });
        return new Response(body, {
          status: 200,
          headers: {
            "content-type": "text/javascript; charset=utf-8",
            etag: `"e2e-${url.pathname.length}-${body.length}"`,
          },
        });
      },
    },
  };
}

// ── one board ───────────────────────────────────────────────────────────────

export interface Person {
  /** The principal's id in the board's scheme: `vercel:user:<name>`. */
  id: string;
  handle: string;
}

export interface BoardHarnessOptions {
  /** Bearer tokens and who each one is. Every token is a person, so grants decide what it may do. */
  people?: Record<string, string>;
  /** Keep the database in a file, so a restart serves the same storage. */
  durable?: boolean;
  /** Mounts a webhook router ahead of the board, as a Worker's `fetch` does. */
  webhooks?: (team: Board) => SyncWebhookRouter;
  /** Mounts the inspector at `/inspect`, authenticated by the same bearer tokens. */
  inspect?: boolean;
}

const DEFAULT_PEOPLE: Record<string, string> = {
  "token-ada": "ada",
  "token-bo": "bo",
  "token-cy": "cy",
  "token-dee": "dee",
};

/**
 * One board served over HTTP. `restart()` throws the backend and the listener
 * away and builds both again over the same database, as a Durable Object that
 * was evicted and woke up does.
 */
export class BoardHarness {
  readonly probe = new Probe();
  url = "";
  team!: Board;
  storage!: ShimStorage;

  private server: ReturnType<typeof Bun.serve> | null = null;
  private router: SyncWebhookRouter | null = null;
  private inspect: ((request: Request) => Promise<Response>) | null = null;
  private readonly people: Map<string, Person>;
  private readonly directory: string | null;
  private readonly source: string;
  private stopped = false;

  constructor(private readonly options: BoardHarnessOptions = {}) {
    this.people = new Map(
      Object.entries(options.people ?? DEFAULT_PEOPLE).map(([token, name]) => [
        token,
        { id: `vercel:user:${name}`, handle: name },
      ]),
    );
    this.directory = options.durable
      ? mkdtempSync(join(tmpdir(), "boardwalk-e2e-"))
      : null;
    this.source =
      this.directory === null ? ":memory:" : join(this.directory, "board.db");
  }

  /** The principal a token names. */
  person(token: string): Person {
    const found = this.people.get(token);
    if (found === undefined) throw new Error(`no person for ${token}`);
    return found;
  }

  client(token: string | null, headers: Record<string, string> = {}): Client {
    return new Client(() => this.url, token, headers);
  }

  start(): void {
    this.storage = new ShimStorage(this.source);
    const backend = createBackend({ storage: this.storage });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 60,
      fetch: (request) => this.handle(request),
    });
    this.server = server;
    this.url = `http://127.0.0.1:${server.port}`;
    this.team = board({
      backend: cf(fakeBinding(), {
        name: "e2e",
        transport: this.probe.wrap(jsonTransport(backend)),
      }),
      url: this.url,
      authenticate: (request: CallerRequest) => {
        const who =
          request.credential === null
            ? undefined
            : this.people.get(request.credential);
        if (who === undefined) {
          return new Response("unauthorized", {
            status: 401,
            headers: { "www-authenticate": "Bearer" },
          });
        }
        return { id: who.id, kind: "person" as const, handle: who.handle };
      },
    });
    this.router = this.options.webhooks?.(this.team) ?? null;
    const team = this.team;
    this.inspect = this.options.inspect
      ? createInspectHandler({
          basePath: "/inspect",
          board: "e2e",
          boardUrl: this.url,
          teamFetch: (request) => team.fetch(request),
          assets: inspectAssets().fetcher,
          authenticate: async ({ headers }) => this.principalOf(headers),
        })
      : null;
  }

  /** Stops serving and closes the database; what was committed stays in its file. */
  async halt(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server !== null) await server.stop(true);
    this.storage.close();
  }

  /** A new backend and a new listener over the same database. */
  async restart(): Promise<void> {
    if (this.directory === null) {
      throw new Error("only a durable board keeps anything across a restart");
    }
    await this.halt();
    this.start();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.halt();
    if (this.directory !== null) {
      rmSync(this.directory, { recursive: true, force: true });
    }
  }

  private principalOf(headers: Headers): AuthenticatedPrincipal | Response {
    const match = /^bearer\s+(.+)$/i.exec(headers.get("authorization") ?? "");
    const who =
      match?.[1] === undefined ? undefined : this.people.get(match[1]);
    if (who === undefined) {
      return new Response("unauthorized", {
        status: 401,
        headers: { "www-authenticate": "Bearer" },
      });
    }
    return { id: who.id, kind: "person", handle: who.handle };
  }

  private async handle(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (this.router !== null) {
      const answered = await this.router(request);
      if (answered !== null) return answered;
    }
    if (
      this.inspect !== null &&
      (pathname === "/inspect" || pathname.startsWith("/inspect/"))
    ) {
      return this.inspect(request);
    }
    return this.team.fetch(request);
  }
}

// ── several boards behind one Worker ────────────────────────────────────────

export const WORKER_TOKEN = "worker-operator-token";

/**
 * The multi-board Worker handler served over HTTP: one listener, a D1
 * directory, and a board per Durable Object name, each over its own database.
 */
export class WorkerHarness {
  readonly probes = new Map<string, Probe>();
  url = "";

  private readonly storages = new Map<string, ShimStorage>();
  private readonly backends = new Map<
    string,
    ReturnType<typeof createBackend>
  >();
  private readonly d1 = new ShimD1Database(":memory:");
  private server: ReturnType<typeof Bun.serve> | null = null;
  private stopped = false;

  /** The probe on one board's transport, by its Durable Object name. */
  probe(name: string): Probe {
    let probe = this.probes.get(name);
    if (probe === undefined) {
      probe = new Probe();
      this.probes.set(name, probe);
    }
    return probe;
  }

  /** How many boards have been reached, each with a database of its own. */
  get boards(): readonly string[] {
    return [...this.backends.keys()];
  }

  client(token: string | null, path = ""): Client {
    return new Client(() => this.url + path, token);
  }

  async start(): Promise<void> {
    await applyDirectoryMigrations(this.d1);
    const backendFor = (name: string): ReturnType<typeof createBackend> => {
      let backend = this.backends.get(name);
      if (backend === undefined) {
        const storage = new ShimStorage(":memory:");
        this.storages.set(name, storage);
        backend = createBackend({ storage });
        this.backends.set(name, backend);
      }
      return backend;
    };
    const worker = createBoardWorker({
      transportFor: (name) =>
        this.probe(name).wrap((method, caller, input, signal) =>
          jsonTransport(backendFor(name))(method, caller, input, signal),
        ),
    });
    const assets = inspectAssets().fetcher;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 60,
      fetch: (request) => {
        const env: BoardWorkerEnv = {
          BOARD: fakeBinding(),
          BOARDS_DB: this.d1,
          ASSETS: assets,
          BOARD_TOKEN: WORKER_TOKEN,
          BOARD_URL: this.url,
        };
        return worker.fetch(request, env);
      },
    });
    this.server = server;
    this.url = `http://127.0.0.1:${server.port}`;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const server = this.server;
    this.server = null;
    if (server !== null) await server.stop(true);
    for (const storage of this.storages.values()) storage.close();
    this.d1.close();
  }
}

// ── a test's stage ──────────────────────────────────────────────────────────

/**
 * What one test opened, so `afterEach` can close all of it: held requests are
 * aborted first, then servers stop and databases close.
 */
export function createStage(): {
  board(options?: BoardHarnessOptions): BoardHarness;
  worker(): Promise<WorkerHarness>;
  controller(): AbortController;
  defer(undo: () => void | Promise<void>): void;
  cleanup(): Promise<void>;
} {
  const controllers: AbortController[] = [];
  const undos: Array<() => void | Promise<void>> = [];
  return {
    board(options) {
      const harness = new BoardHarness(options);
      undos.push(() => harness.stop());
      harness.start();
      return harness;
    },
    async worker() {
      const harness = new WorkerHarness();
      undos.push(() => harness.stop());
      await harness.start();
      return harness;
    },
    controller() {
      const controller = new AbortController();
      controllers.push(controller);
      return controller;
    },
    defer(undo) {
      undos.push(undo);
    },
    async cleanup() {
      for (const controller of controllers.splice(0)) controller.abort();
      for (const undo of undos.splice(0).reverse()) await undo();
    },
  };
}

// ── signed platform deliveries ──────────────────────────────────────────────

export interface Delivery {
  status: number;
  body: Record<string, unknown>;
}

async function deliver(
  url: string,
  headers: Record<string, string>,
  rawBody: string,
): Promise<Delivery> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: rawBody,
  });
  const text = await response.text();
  const parsed = parseJson(text);
  const body =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { text };
  return { status: response.status, body };
}

/** A GitHub webhook delivery, signed as GitHub signs its body. */
export async function deliverGitHub(
  url: string,
  secret: string,
  event: string,
  payload: unknown,
): Promise<Delivery> {
  const rawBody = JSON.stringify(payload);
  return deliver(
    url,
    {
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${await computeHmacSha256Hex(secret, rawBody)}`,
    },
    rawBody,
  );
}

/** A Slack Events API delivery, signed over its timestamp and body. */
export async function deliverSlack(
  url: string,
  secret: string,
  payload: unknown,
  timestampSeconds = Math.floor(Date.now() / 1000),
): Promise<Delivery> {
  const rawBody = JSON.stringify(payload);
  const stamp = String(timestampSeconds);
  return deliver(
    url,
    {
      "x-slack-request-timestamp": stamp,
      "x-slack-signature": `v0=${await computeHmacSha256Hex(secret, `v0:${stamp}:${rawBody}`)}`,
    },
    rawBody,
  );
}

/** A Linear webhook delivery, signed over its body. */
export async function deliverLinear(
  url: string,
  secret: string,
  payload: Record<string, unknown>,
): Promise<Delivery> {
  const rawBody = JSON.stringify(payload);
  return deliver(
    url,
    { "linear-signature": await computeHmacSha256Hex(secret, rawBody) },
    rawBody,
  );
}
