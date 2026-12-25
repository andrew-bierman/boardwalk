/**
 * Who gets in, for how long, and to which board: the multi-board Worker over
 * real HTTP with Cloudflare Access sessions beside the operator bearer. Tokens
 * are really signed and verified, boards are real backends over the
 * `bun:sqlite` shim, and the only things injected are outages and pauses at
 * the network edges (the key endpoint, D1, the Durable Object transport).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { HttpError } from "@vercel/board";
import { handleAdminRequest } from "../../src/admin/admin.ts";
import { createBackend } from "../../src/backend.ts";
import {
  applyDirectoryMigrations,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
} from "../../src/directory/directory.ts";
import { createBoardWorker } from "../../src/multi-board.ts";
import { ShimD1Database } from "../../src/storage/d1-shim.ts";
import { ShimStorage } from "../../src/storage/shim.ts";
import {
  Client,
  codeOf,
  createStage,
  fakeBinding,
  jsonTransport,
  must,
  Probe,
  within,
  type Reply,
  type WireClaim,
  type WireMessage,
} from "./harness.ts";

const stage = createStage();
afterEach(() => stage.cleanup());

const OPERATOR = "operator-secret-3f1c";
const TEAM_DOMAIN = "acme.cloudflareaccess.com";
const AUD = "aud-lifecycle";

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// ── Cloudflare Access ───────────────────────────────────────────────────────

const base64Url = (value: string | Uint8Array): string =>
  Buffer.from(value).toString("base64url");

/** An Access team: its signing keys, its key endpoint, and the sessions it issues. */
class AccessTeam {
  private readonly signing = new Map<string, CryptoKey>();
  private published: JsonWebKey[] = [];

  async addKey(kid: string, publish = true): Promise<void> {
    const pair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    this.signing.set(kid, pair.privateKey);
    if (!publish) return;
    const jwk = (await crypto.subtle.exportKey(
      "jwk",
      pair.publicKey,
    )) as JsonWebKey;
    const entry = { ...jwk, kid, use: "sig", alg: "RS256" };
    this.published = [...this.published, entry];
  }

  readonly fetch = (async () => {
    return Response.json({ keys: this.published });
  }) as unknown as typeof globalThis.fetch;

  async token(
    sub: string,
    options: {
      kid?: string;
      claims?: Record<string, unknown>;
      header?: Record<string, unknown>;
    } = {},
  ): Promise<string> {
    const kid = options.kid ?? "k1";
    const key = this.signing.get(kid);
    if (key === undefined) throw new Error(`no signing key ${kid}`);
    const head = base64Url(
      JSON.stringify({ alg: "RS256", kid, ...options.header }),
    );
    const payload = base64Url(
      JSON.stringify({
        iss: `https://${TEAM_DOMAIN}`,
        aud: [AUD],
        sub,
        email: `${sub}@acme.test`,
        exp: Math.floor(Date.now() / 1000) + 600,
        ...options.claims,
      }),
    );
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      key,
      new TextEncoder().encode(`${head}.${payload}`),
    );
    return `${head}.${payload}.${base64Url(new Uint8Array(signature))}`;
  }
}

// ── the Worker ──────────────────────────────────────────────────────────────

/** The real D1 shim, with a place to pause or fail a statement before it runs. */
class GatedD1 implements D1DatabaseLike {
  before: (query: string) => Promise<void> = async () => {};
  private readonly inner = new ShimD1Database(":memory:");

  prepare(query: string): D1PreparedStatementLike {
    return this.gate(query, this.inner.prepare(query));
  }

  batch<T = unknown>(
    statements: D1PreparedStatementLike[],
  ): Promise<Array<{ results?: T[] }>> {
    return this.inner.batch<T>(statements);
  }

  exec(query: string): Promise<unknown> {
    return this.inner.exec(query);
  }

  close(): void {
    this.inner.close();
  }

  private gate(
    query: string,
    statement: D1PreparedStatementLike,
  ): D1PreparedStatementLike {
    const pass = (): Promise<void> => this.before(query);
    return {
      bind: (...values) => this.gate(query, statement.bind(...values)),
      all: async <T>() => {
        await pass();
        return statement.all<T>();
      },
      first: async <T>(column?: string) => {
        await pass();
        return statement.first<T>(column);
      },
      run: async () => {
        await pass();
        return statement.run();
      },
      raw: async <T>(options?: { columnNames?: boolean }) => {
        await pass();
        return statement.raw<T>(options);
      },
    };
  }
}

interface WireBoard {
  id: string;
  slug: string;
  title: string;
}

class Deployment {
  readonly access = new AccessTeam();
  readonly d1 = new GatedD1();
  readonly probe = new Probe();
  /** Boards whose Durable Object cannot be reached, by name. */
  readonly unreachable = new Set<string>();
  url = "";
  private readonly boards = new Map<
    string,
    { storage: ShimStorage; backend: ReturnType<typeof createBackend> }
  >();
  private server: ReturnType<typeof Bun.serve> | null = null;

  private board(name: string) {
    let found = this.boards.get(name);
    if (found === undefined) {
      const storage = new ShimStorage(":memory:");
      found = { storage, backend: createBackend({ storage }) };
      this.boards.set(name, found);
    }
    return found;
  }

  async start(): Promise<void> {
    await this.access.addKey("k1");
    await applyDirectoryMigrations(this.d1);
    const worker = createBoardWorker({
      jwksFetch: this.access.fetch,
      transportFor: (name) =>
        this.probe.wrap(async (method, caller, input, signal) => {
          if (this.unreachable.has(name)) {
            throw new HttpError(503, "do_transport_error", "object reset");
          }
          return jsonTransport(this.board(name).backend)(
            method,
            caller,
            input,
            signal,
          );
        }),
      adminFor: (name) => (request) =>
        handleAdminRequest(this.board(name).storage, request, {
          board: request.headers.get("x-boardwalk-board") ?? name,
          actor: request.headers.get("x-boardwalk-actor") ?? undefined,
        }),
      purgeFor: (name) => async () => {
        this.boards.get(name)?.storage.close();
        this.boards.delete(name);
        return Response.json({ ok: true });
      },
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 60,
      fetch: (request) =>
        worker.fetch(request, {
          BOARD: fakeBinding(),
          BOARDS_DB: this.d1,
          BOARD_TOKEN: OPERATOR,
          BOARD_URL: this.url,
          CF_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
          CF_ACCESS_AUD: AUD,
        }),
    });
    this.server = server;
    this.url = `http://127.0.0.1:${server.port}`;
  }

  async stop(): Promise<void> {
    await this.server?.stop(true);
    for (const { storage } of this.boards.values()) storage.close();
    this.d1.close();
  }

  operator(path = ""): Client {
    return new Client(() => this.url + path, OPERATOR);
  }

  /** A person's browser on the Worker's own pages: the session cookie and this origin. */
  browser(token: string, path = ""): Client {
    return this.holding(token, path).with({
      origin: this.url,
      "sec-fetch-site": "same-origin",
    });
  }

  /** Whoever presents this session cookie, saying nothing of where the request came from. */
  holding(token: string, path = ""): Client {
    return new Client(() => this.url + path, null, {
      cookie: `CF_Authorization=${token}`,
    });
  }

  async create(slug: string, title = slug): Promise<WireBoard> {
    const made = await this.operator().write<{ board: WireBoard }>(
      "/boards",
      { slug, title },
      201,
    );
    return made.board;
  }

  async list(): Promise<WireBoard[]> {
    return (await this.operator().read<{ boards: WireBoard[] }>("/boards"))
      .boards;
  }
}

async function deploy(): Promise<Deployment> {
  const deployment = new Deployment();
  stage.defer(() => deployment.stop());
  await deployment.start();
  return deployment;
}

type WireGrant = {
  id: string;
  principals: unknown[];
  can: Record<string, unknown>;
};

/** Closes a board to people but the operator, then lets `users` in with `can`. */
async function restrict(
  operator: Client,
  users: Record<string, Record<string, "all" | string[]>>,
): Promise<Record<string, string>> {
  await operator.write("/grants", {
    principals: [{ kind: "user", userId: "operator" }],
    can: { "*": "all" },
  });
  const ids: Record<string, string> = {};
  for (const [userId, can] of Object.entries(users)) {
    const made = await operator.write<{ grant: WireGrant }>("/grants", {
      principals: [{ kind: "user", userId }],
      can,
    });
    ids[userId] = made.grant.id;
  }
  await operator.write("/grants/g1/revoke", {});
  return ids;
}

const statuses = (replies: readonly Reply<unknown>[]): number[] =>
  replies.map((reply) => reply.status);

describe("sessions", () => {
  test("only an unexpired session this team signed for this app gets in, up to the clock skew and no further", async () => {
    const d = await deploy();
    await d.access.addKey("rogue", false);
    const nowSeconds = Math.floor(Date.now() / 1000);

    const me = await d.holding(await d.access.token("ada")).me();
    expect(me.principal).toBe("cf-access:user:ada");
    const skewed = await d.access.token("ada", {
      claims: { exp: nowSeconds - 2 },
    });
    expect((await d.holding(skewed).get("/me")).status).toBe(200);

    const good = await d.access.token("ada");
    const [head, , signature] = good.split(".");
    const forged = `${head}.${base64Url(
      JSON.stringify({
        iss: `https://${TEAM_DOMAIN}`,
        aud: [AUD],
        sub: "operator",
        exp: nowSeconds + 600,
      }),
    )}.${signature}`;
    const refused = [
      await d.access.token("ada", { claims: { exp: nowSeconds - 60 } }),
      await d.access.token("ada", { claims: { nbf: nowSeconds + 300 } }),
      await d.access.token("ada", { claims: { aud: ["another-app"] } }),
      await d.access.token("ada", { claims: { iss: "https://evil.test" } }),
      await d.access.token("ada", { header: { alg: "none" } }),
      await d.access.token("ada", { kid: "rogue" }),
      forged,
      `${good}x.y`,
    ];
    for (const token of refused) {
      for (const path of ["/me", "/boards", "/admin/health"]) {
        const reply = await d.holding(token).get(path);
        expect(reply.status).toBe(401);
        expect(reply.text).not.toContain(OPERATOR);
      }
    }
  });
});

describe("requests another site's page makes", () => {
  test("a person's cookie does not let another site post, or grant, on any board", async () => {
    const d = await deploy();
    await d.create("alpha");
    const session = await d.access.token("ada");
    const elsewhere: Record<string, string>[] = [
      { origin: "https://evil.test", "sec-fetch-site": "cross-site" },
      { origin: "https://evil.test" },
      { origin: "null" },
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
    ];
    for (const path of ["", "/boards/alpha"]) {
      const before = await d
        .operator(path)
        .read<{ grants: WireGrant[] }>("/grants");
      for (const headers of elsewhere) {
        // What a plain form can send: no preflight asks first.
        const page = d
          .holding(session, path)
          .with({ ...headers, "content-type": "text/plain" });
        const posted = await page.post("/messages", {
          channel: "general",
          text: "forged",
        });
        const granted = await page.post("/grants", {
          principals: [{ kind: "user", userId: "mallory" }],
          can: { "*": "all" },
        });
        expect(statuses([posted, granted])).toEqual([403, 403]);
        expect(codeOf(posted)).toBe("forbidden");
      }
      const after = await d
        .operator(path)
        .read<{ grants: WireGrant[] }>("/grants");
      expect(after).toEqual(before);
      expect((await d.operator(path).channel("general")).messages).toEqual([]);

      // The board's own pages, a client that is no browser, and a bearer still write.
      await d.browser(session, path).say("general", "from the page");
      await d.holding(session, path).say("general", "from a script");
      await d
        .operator(path)
        .with({ origin: "https://ci.test" })
        .say("general", "from ci");
      // And another site's link still opens a read.
      const read = await d
        .holding(session, path)
        .with({ "sec-fetch-site": "cross-site" })
        .get<{ messages: WireMessage[] }>("/messages", { channel: "general" });
      expect(read.status).toBe(200);
      expect(read.body.messages).toHaveLength(3);
    }
  });
});

describe("what a grant lets its holder change", () => {
  test("managing one subtree never becomes managing the board, and refusals do not say which grants exist", async () => {
    const d = await deploy();
    const operator = d.operator();
    const { ada } = await restrict(operator, {
      ada: { "team/": "all" },
      bo: { "*": ["read"] },
    });
    const manager = d.browser(await d.access.token("ada"));
    const before = await operator.read<{ grants: WireGrant[] }>("/grants");

    const wider = [
      await manager.post("/grants", {
        principals: [{ kind: "user", userId: "ada" }],
        can: { "*": "all" },
      }),
      await manager.post("/grants", {
        principals: [{ kind: "user", userId: "ada" }],
        can: { "team/": "all", secret: ["read"] },
      }),
      await manager.post(`/grants/${ada}`, { can: { "*": "all" } }),
      await manager.post("/grants/batch", {
        grants: [
          {
            principals: [{ kind: "user", userId: "cy" }],
            can: { "team/": ["read"] },
          },
          {
            principals: [{ kind: "user", userId: "ada" }],
            can: { "*": "all" },
          },
        ],
      }),
      await manager.post("/grants", {
        principals: [
          {
            kind: "oidc",
            issuer: "https://issuer.example.com",
            claims: { sub: "repo:ada/x" },
          },
        ],
        can: { "team/": ["read"] },
      }),
    ];
    expect(wider.map((reply) => reply.status).filter((s) => s < 400)).toEqual(
      [],
    );
    expect((await manager.get("/grants")).status).toBe(403);

    // One that exists out of reach and one that never did read the same.
    const real = await manager.post("/grants/g4/revoke", {});
    const missing = await manager.post("/grants/g999/revoke", {});
    expect([real.status, missing.status]).toEqual([403, 403]);
    expect(real.text.replaceAll("g4", "g999")).toBe(missing.text);
    expect(await operator.read<{ grants: WireGrant[] }>("/grants")).toEqual(
      before,
    );

    // Inside its subtree it does manage, but not itself out by accident.
    await manager.write("/grants", {
      principals: [{ kind: "user", userId: "bo" }],
      can: { "team/x": ["read", "post"] },
    });
    const out = await manager.post(`/grants/${ada}/revoke`, {});
    expect(out.status).toBe(409);
    expect(codeOf(out)).toBe("grant_lockout");
    await manager.write(`/grants/${ada}/revoke`, { lockMeOut: true });
    expect((await manager.me()).can).toEqual({});
  });

  test("a revoke holds from the next request, on every surface of the board and on that board alone", async () => {
    const d = await deploy();
    await d.create("alpha");
    await d.create("beta");
    const alpha = d.operator("/boards/alpha");
    const { ada } = await restrict(alpha, { ada: { "*": "all" } });
    await restrict(d.operator("/boards/beta"), { ada: { "*": "all" } });
    await alpha.say("general", "before");
    const session = await d.access.token("ada");
    const onAlpha = d.browser(session, "/boards/alpha");
    const onBeta = d.browser(session, "/boards/beta");
    expect((await onAlpha.channel("general")).messages).toHaveLength(1);
    expect((await onAlpha.get("/admin/health")).status).toBe(200);

    await alpha.write(`/grants/${ada}/revoke`, {});

    expect((await onAlpha.me()).can).toEqual({});
    const refused = [
      await onAlpha.post("/messages", { channel: "general", text: "after" }),
      await onAlpha.get("/grants"),
      await onAlpha.get("/admin/health"),
      await onAlpha.get("/admin/export"),
      await onAlpha.request("PATCH", "", { body: { title: "mine" } }),
      await onAlpha.request("DELETE", ""),
    ];
    expect(statuses(refused)).toEqual([403, 403, 403, 403, 403, 403]);
    const channel = await onAlpha.get<{ messages?: unknown[] }>("/messages", {
      channel: "general",
    });
    expect(channel.body.messages ?? []).toEqual([]);

    await onBeta.say("general", "still in");
    expect((await onBeta.get("/admin/health")).status).toBe(200);
    expect((await d.list()).map((board) => board.title)).toEqual([
      "alpha",
      "beta",
    ]);
  });

  test("while a board's grants cannot be read, no one is let in on a guess", async () => {
    const d = await deploy();
    const { id } = await d.create("alpha");
    await d.create("beta");
    await d.operator("/boards/alpha").say("general", "kept");
    d.unreachable.add(id);

    const session = await d.access.token("ada");
    for (const client of [
      d.operator("/boards/alpha"),
      d.browser(session, "/boards/alpha"),
    ]) {
      for (const reply of [
        await client.get("/me"),
        await client.get("/messages", { channel: "general" }),
        await client.post("/messages", { channel: "general", text: "x" }),
        await client.get("/admin/health"),
      ]) {
        expect(reply.status).toBeGreaterThanOrEqual(500);
        expect(reply.text).not.toContain(OPERATOR);
        expect(reply.text).not.toContain("kept");
      }
    }
    const retitled = await d
      .browser(session, "/boards/alpha")
      .request("PATCH", "", { body: { title: "guess" } });
    expect(retitled.status).toBeGreaterThanOrEqual(500);
    await d.browser(session, "/boards/beta").say("general", "unaffected");

    d.unreachable.clear();
    const back = await d.operator("/boards/alpha").channel("general");
    expect(back.messages.map((message) => message.text)).toEqual(["kept"]);
    expect((await d.list())[0]?.title).toBe("alpha");
  });
});

describe("a slug's boards over time", () => {
  test("concurrent creates of one slug make one board, and the rest are told it exists", async () => {
    const d = await deploy();
    const replies = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        d.operator().post<{ board: WireBoard }>("/boards", {
          slug: "race",
          title: `attempt ${index}`,
        }),
      ),
    );
    const made = replies.filter((reply) => reply.status === 201);
    const lost = replies.filter((reply) => reply.status !== 201);
    expect(made).toHaveLength(1);
    expect(lost.map((reply) => [reply.status, codeOf(reply)])).toEqual(
      Array.from({ length: 7 }, () => [409, "board_exists"]),
    );
    const boards = await d.list();
    expect(boards).toHaveLength(1);
    expect(boards[0]?.id).toBe(made[0]?.body.board.id);
  });

  test("a board made again under a deleted one's slug keeps none of its messages or grants", async () => {
    const d = await deploy();
    const old = await d.create("alpha");
    const alpha = d.operator("/boards/alpha");
    await restrict(alpha, { ada: { "*": "all" } });
    await alpha.say("general", "old secret");
    must(await alpha.request("DELETE", ""), 200, "DELETE");
    expect((await alpha.get("/me")).status).toBe(404);

    const fresh = await d.create("alpha");
    expect(fresh.id).not.toBe(old.id);
    expect((await alpha.channel("general")).messages).toEqual([]);
    const { grants } = await alpha.read<{ grants: WireGrant[] }>("/grants");
    expect(grants.map((grant) => grant.id)).toEqual(["g1", "g2", "g3"]);
  });

  test("a retitle authorized on one board never lands on the board that took its slug", async () => {
    const d = await deploy();
    await d.create("alpha", "First");
    await restrict(d.operator("/boards/alpha"), { ada: { "*": "all" } });
    const ada = d.browser(await d.access.token("ada"), "/boards/alpha");

    const reached = deferred();
    const go = deferred();
    d.d1.before = async (query) => {
      if (!/^update\b/i.test(query)) return;
      reached.resolve();
      await go.promise;
    };
    const retitle = ada.request("PATCH", "", { body: { title: "Ada's" } });
    await within(reached.promise, 10_000, "the retitle to reach D1");
    must(
      await d.operator("/boards/alpha").request("DELETE", ""),
      200,
      "DELETE",
    );
    await d.create("alpha", "Second");
    await restrict(d.operator("/boards/alpha"), {});
    go.resolve();

    const reply = await retitle;
    expect((await d.list()).map((board) => board.title)).toEqual(["Second"]);
    expect(reply.status).toBe(404);
    expect(codeOf(reply)).toBe("board_not_found");
  });
});

describe("admin writes", () => {
  test("an import that no read could decode is refused whole, and the board keeps answering", async () => {
    const d = await deploy();
    const operator = d.operator();
    const author = {
      by: { actor: "vercel:user:x", principal: "vercel:user:x", profile: null },
      view: null,
    };
    const message = {
      id: 7,
      channel: "general",
      thread: 7,
      author,
      text: "restored",
      created_at: "2026-01-01T00:00:00.000Z",
    };
    const oidc = (claims: unknown) => ({
      type: "grant",
      data: {
        id: 9,
        principals: [
          { kind: "oidc", issuer: "https://issuer.example.com", claims },
        ],
        can: { "*": ["read"] },
      },
    });
    const load = (...records: unknown[]) =>
      operator.request<{ imported: Record<string, number> }>(
        "POST",
        "/admin/import",
        {
          body: records.map((one) => JSON.stringify(one)).join("\n"),
          headers: { "content-type": "application/x-ndjson" },
        },
      );
    for (const record of [
      oidc({ sub: 5 }),
      oidc({ sub: null }),
      oidc({ sub: ["repo:a", 5] }),
      {
        type: "message",
        data: { ...message, author: { ...author, view: {} } },
      },
    ]) {
      const reply = await load(record);
      expect([JSON.stringify(record), reply.status]).toEqual([
        JSON.stringify(record),
        400,
      ]);
      expect(codeOf(reply)).toBe("invalid_request");
      expect((await operator.get("/grants")).status).toBe(200);
      expect(
        (await operator.get("/messages", { channel: "general" })).status,
      ).toBe(200);
      expect((await operator.get("/actors")).status).toBe(200);
    }

    expect((await load({ type: "message", data: message })).status).toBe(200);
    expect((await operator.channel("general")).messages[0]?.text).toBe(
      "restored",
    );
    const everyUser = {
      type: "grant",
      data: {
        id: 4,
        principals: [{ kind: "all-users" }],
        can: { "*": "all" },
      },
    };
    const claims = { sub: ["repo:a", "repo:b"], ref: "main" };
    expect((await load(everyUser, oidc(claims))).status).toBe(200);
    const { grants } = await operator.read<{ grants: WireGrant[] }>("/grants");
    expect(grants.map((grant) => grant.principals)).toEqual([
      [{ kind: "all-users" }],
      [{ kind: "oidc", issuer: "https://issuer.example.com", claims }],
    ]);
  });

  test("a redacted task keeps nothing of its text, and no one can work on it again", async () => {
    const d = await deploy();
    const operator = d.operator();
    const make = async (text: string): Promise<string> =>
      (
        await operator.write<{ task: WireMessage }>(
          "/tasks",
          { channel: "ops", text },
          201,
        )
      ).task.id;
    const open = await make("rotate the leaked key sk_live_1");
    const held = await make("rotate the leaked key sk_live_2");
    const { claim } = await operator.write<{ claim: WireClaim }>(
      `/tasks/${held}/claim`,
      {},
    );
    for (const id of [open, held]) {
      await operator.write(`/admin/messages/${id}/redact`, {});
    }

    const refused = [
      await operator.post(`/tasks/${open}/claim`, {}),
      await operator.post(`/tasks/${held}/complete`, {
        epoch: claim.epoch,
        token: claim.token,
        result: "done with sk_live_2",
      }),
    ];
    expect(refused.map((reply) => [reply.status, codeOf(reply)])).toEqual([
      [404, "not_a_task"],
      [404, "not_a_task"],
    ]);
    const { message } = await operator.thread(open);
    expect([message.deleted, message.text]).toEqual([true, ""]);
    for (const path of ["/tasks", "/events?after=0", "/admin/export"]) {
      const reply = await operator.get(path);
      expect(reply.status).toBe(200);
      expect(reply.text).not.toContain("sk_live");
    }
  });
});
