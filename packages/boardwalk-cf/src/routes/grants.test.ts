import { describe, expect, test } from "bun:test";
import { board, HttpError, type VerifiedCaller } from "@vercel/board";
import { compileAccess } from "@vercel/board/access";
import { createBackend } from "../backend.ts";
import { cf, type CfBinding, type CfTransport } from "../cf.ts";
import {
  handleBackendRequest,
  serializeCaller,
  type BackendAnswer,
  type BackendRequest,
} from "../do/core.ts";

const makePersonCaller = (
  userId: string,
  can: Record<
    string,
    "all" | readonly ("read" | "post" | "react" | "label" | "sync" | "manage")[]
  > = {
    "*": "all",
  },
  scope?: string,
): VerifiedCaller => ({
  identity: {
    principal: {
      id: `vercel:user:${userId}`,
      kind: "person",
      handle: userId,
      expiresAt: null,
      access: compileAccess(can),
      facts: { issuer: "host", iss: "", claims: {} },
      ...(scope !== undefined ? { scope } : {}),
    },
    author: {
      actor: `vercel:user:${userId}`,
      principal: `vercel:user:${userId}`,
      profile: null,
    },
    actor: {
      id: `vercel:user:${userId}`,
      kind: "person",
      handle: userId,
      name: userId,
      avatar: null,
    },
  },
  origin: {},
});

const expectHttp = async (
  fn: () => Promise<unknown>,
  status: number,
  code: string,
): Promise<HttpError> => {
  try {
    await fn();
    throw new Error(`expected ${status} ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    const http = error as HttpError;
    expect(http.status).toBe(status);
    expect(http.code).toBe(code);
    return http;
  }
};

describe("grants routes: principals, OIDC, lockout, explain, and channel rename", () => {
  test("supports OIDC principals with sub prefixes, custom audience, and issuer validation", async () => {
    const backend = createBackend();
    const signal = new AbortController().signal;
    const alice = makePersonCaller("alice");

    const { grant } = await backend.createGrant(
      alice,
      {
        principals: [
          {
            kind: "oidc",
            issuer: "https://gitlab.example.com",
            claims: {
              sub: "project_path:acme/api:*",
              ref_type: ["branch", "tag"],
            },
            audience: "https://board.acme.example",
          },
        ],
        can: { "deploys/": ["read", "post"] },
      },
      signal,
    );
    expect(grant.principals).toEqual([
      {
        kind: "oidc",
        issuer: "https://gitlab.example.com",
        claims: {
          ref_type: ["branch", "tag"],
          sub: "project_path:acme/api:*",
        },
        audience: "https://board.acme.example",
      },
    ]);

    // Explain matching OIDC token with matching audience.
    const matched = await backend.explain(
      alice,
      {
        channel: "deploys/prod",
        oidc: "https://gitlab.example.com",
        claim: [
          "sub=project_path:acme/api:ref_type:branch:ref:main",
          "ref_type=branch",
        ],
        audience: "https://board.acme.example",
      },
      signal,
    );
    expect(matched.pattern).toBe("deploys/");
    expect(matched.level).toBe("principal");
    expect(matched.can).toEqual(["read", "post"]);
    expect(matched.grants.map((g) => g.id)).toEqual([grant.id]);

    // Wrong audience gets nothing.
    const wrongAud = await backend.explain(
      alice,
      {
        channel: "deploys/prod",
        oidc: "https://gitlab.example.com",
        claim: [
          "sub=project_path:acme/api:ref_type:branch:ref:main",
          "ref_type=branch",
        ],
        audience: "https://other.example",
      },
      signal,
    );
    expect(wrongAud.can).toEqual([]);
    expect(wrongAud.pattern).toBeNull();

    // Reject private hosts, missing sub, wildcard sub *, and normalized-issuer collisions.
    await expectHttp(
      () =>
        backend.createGrant(
          alice,
          {
            principals: [
              {
                kind: "oidc",
                issuer: "https://localhost:8443",
                claims: { sub: "a" },
              },
            ],
            can: { "deploys/": ["read"] },
          },
          signal,
        ),
      400,
      "invalid_grant",
    );
    await expectHttp(
      () =>
        backend.createGrant(
          alice,
          {
            principals: [
              {
                kind: "oidc",
                issuer: "https://gitlab.example.com/",
                claims: { sub: "project_path:acme/other:*" },
              },
            ],
            can: { "deploys/": ["read"] },
          },
          signal,
        ),
      400,
      "invalid_grant",
    );
    await expectHttp(
      () =>
        backend.createGrant(
          alice,
          {
            principals: [
              {
                kind: "oidc",
                issuer: "https://ci.example.org",
                claims: { sub: "*" },
              },
            ],
            can: { "deploys/": ["read"] },
          },
          signal,
        ),
      400,
      "invalid_grant",
    );
    await expectHttp(
      () =>
        backend.createGrant(
          alice,
          {
            principals: [
              {
                kind: "oidc",
                issuer: "https://ci.example.org",
                claims: { env: "prod" },
              },
            ],
            can: { "deploys/": ["read"] },
          },
          signal,
        ),
      400,
      "invalid_grant",
    );

    // Non-star manager cannot name an OIDC issuer even on a channel they manage.
    const subManager = makePersonCaller(
      "alice",
      { "deploys/": "all" },
      "deploys/=all",
    );
    await expectHttp(
      () =>
        backend.createGrant(
          subManager,
          {
            principals: [
              {
                kind: "oidc",
                issuer: "https://ci.example.org",
                claims: { sub: "repo:acme/api" },
              },
            ],
            can: { "deploys/": ["read"] },
          },
          signal,
        ),
      403,
      "forbidden",
    );
  });

  test("enforces lockout prevention unless lockMeOut is true or batch keeps maker in", async () => {
    const backend = createBackend();
    const signal = new AbortController().signal;
    const alice = makePersonCaller("alice");

    // Closing `vault/` to everyone locks alice out -> 409 grant_lockout.
    await expectHttp(
      () =>
        backend.createGrant(
          alice,
          {
            principals: [{ kind: "everyone" }],
            can: { "vault/": [] },
          },
          signal,
        ),
      409,
      "grant_lockout",
    );

    // Same lock succeeds in an atomic batch alongside a grant keeping alice in.
    const batch = await backend.createGrants(
      alice,
      {
        grants: [
          { principals: [{ kind: "everyone" }], can: { "vault/": [] } },
          {
            principals: [{ kind: "user", userId: "alice" }],
            can: { "vault/": "all" },
          },
        ],
      },
      signal,
    );
    expect(batch.grants).toHaveLength(2);

    // Revoking alice's own keep-in grant while the everyone lock stands is a lockout.
    const keepIn = batch.grants[1]!;
    await expectHttp(
      () => backend.revokeGrant(alice, { id: keepIn.id }, signal),
      409,
      "grant_lockout",
    );

    // With lockMeOut: true, alice can intentionally lock herself out.
    const forced = await backend.revokeGrant(
      alice,
      { id: keepIn.id, lockMeOut: true },
      signal,
    );
    expect(forced.revoked).toBe(true);
  });

  test("renameChannel rewrites grants atomically and refuses conflicting destination with 409 channel_granted", async () => {
    const backend = createBackend();
    const signal = new AbortController().signal;
    const alice = makePersonCaller("alice");

    await backend.createChannel(alice, { path: "eng/old/alerts" }, signal);
    const exact = await backend.createGrant(
      alice,
      {
        principals: [{ kind: "github", repository: "acme/ops" }],
        can: { "eng/old/alerts": ["post"] },
      },
      signal,
    );
    const folder = await backend.createGrant(
      alice,
      {
        principals: [
          { kind: "project", project: "prj_abc123", environments: ["preview"] },
        ],
        can: { "eng/old/": ["read"] },
      },
      signal,
    );
    await backend.createGrant(
      alice,
      {
        principals: [{ kind: "github", repository: "acme/other" }],
        can: { "eng/taken/": ["read", "post"] },
      },
      signal,
    );

    await backend.renameChannel(
      alice,
      { from: "eng/old/alerts", to: "eng/moved" },
      signal,
    );

    const listed = (await backend.grants(alice, {}, signal)).grants;
    expect(listed.find((g) => g.id === exact.grant.id)?.can).toEqual({
      "eng/moved": ["post"],
    });
    expect(listed.find((g) => g.id === folder.grant.id)?.can).toEqual({
      "eng/moved/": ["read"],
      "eng/old/": ["read"],
    });

    // Renaming onto a path with conflicting grants is refused with 409 channel_granted
    // and leaves channel and grants untouched.
    await expectHttp(
      () =>
        backend.renameChannel(
          alice,
          { from: "eng/moved", to: "eng/taken" },
          signal,
        ),
      409,
      "channel_granted",
    );
    const channels = (await backend.channels(alice, {}, signal)).channels.map(
      (c) => c.path,
    );
    expect(channels).toContain("eng/moved");
    expect(channels).not.toContain("eng/taken");
  });

  test("cf() enforces live grant changes on subsequent HTTP requests via trust.grants()", async () => {
    const inner = createBackend();
    const transport: CfTransport = async (method, caller, input, signal) => {
      const request = JSON.parse(
        JSON.stringify({ method, caller: serializeCaller(caller), input }),
      ) as BackendRequest;
      const answer = await handleBackendRequest(inner, request, signal);
      return JSON.parse(JSON.stringify(answer)) as BackendAnswer;
    };
    const binding: CfBinding = {
      idFromName: (name) => ({ name }),
      get: () => {
        throw new Error("unused");
      },
    };
    const team = board({
      backend: cf(binding, { name: "live-grants", transport }),
      url: "https://board.test",
      authenticate: (request) => {
        const auth = request.headers.get("authorization");
        if (auth === "Bearer alice") {
          return { id: "vercel:user:alice", kind: "person", handle: "alice" };
        }
        if (auth === "Bearer bob") {
          return { id: "vercel:user:bob", kind: "person", handle: "bob" };
        }
        return new Response("unauthorized", { status: 401 });
      },
    });

    // Before grant lock, bob can post in secret/notes.
    const okRes = await team.fetch(
      new Request("https://board.test/messages", {
        method: "POST",
        headers: {
          authorization: "Bearer bob",
          "content-type": "application/json",
        },
        body: JSON.stringify({ channel: "secret/notes", text: "before lock" }),
      }),
    );
    expect(okRes.status).toBe(201);

    // Alice closes secret/ to everyone while keeping herself in.
    const lockRes = await team.fetch(
      new Request("https://board.test/grants/batch", {
        method: "POST",
        headers: {
          authorization: "Bearer alice",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          grants: [
            { principals: [{ kind: "everyone" }], can: { "secret/": [] } },
            {
              principals: [{ kind: "user", userId: "alice" }],
              can: { "secret/": "all" },
            },
          ],
        }),
      }),
    );
    expect(lockRes.status).toBe(200);

    // On the very next request, bob is immediately forbidden from secret/notes, while alice still posts.
    const deniedRes = await team.fetch(
      new Request("https://board.test/messages", {
        method: "POST",
        headers: {
          authorization: "Bearer bob",
          "content-type": "application/json",
        },
        body: JSON.stringify({ channel: "secret/notes", text: "after lock" }),
      }),
    );
    expect(deniedRes.status).toBe(403);

    const aliceRes = await team.fetch(
      new Request("https://board.test/messages", {
        method: "POST",
        headers: {
          authorization: "Bearer alice",
          "content-type": "application/json",
        },
        body: JSON.stringify({ channel: "secret/notes", text: "alice ok" }),
      }),
    );
    expect(aliceRes.status).toBe(201);
  });

  test("rejects prototype-polluting OIDC claim keys and trailing-slash Vercel/GitHub issuers", async () => {
    const backend = createBackend();
    const signal = new AbortController().signal;
    const alice = makePersonCaller("alice");

    for (const badIssuer of [
      "https://token.actions.githubusercontent.com/",
      "https://oidc.vercel.com/",
      "https://oidc.vercel.com/my-team/",
    ]) {
      await expectHttp(
        () =>
          backend.createGrant(
            alice,
            {
              principals: [
                {
                  kind: "oidc",
                  issuer: badIssuer,
                  claims: { sub: "repo:acme/api" },
                },
              ],
              can: { "ci/": ["read"] },
            },
            signal,
          ),
        400,
        "invalid_grant",
      );
    }

    for (const badKey of ["__proto__", "constructor", "prototype"]) {
      const claims = JSON.parse(
        `{"sub":"repo:acme/api","${badKey}":"evil"}`,
      ) as Record<string, string>;
      await expectHttp(
        () =>
          backend.createGrant(
            alice,
            {
              principals: [
                {
                  kind: "oidc",
                  issuer: "https://ci.example.org",
                  claims,
                },
              ],
              can: { "ci/": ["read"] },
            },
            signal,
          ),
        400,
        "invalid_grant",
      );

      await expectHttp(
        () =>
          backend.explain(
            alice,
            {
              channel: "ci/build",
              oidc: "https://ci.example.org",
              claim: ["sub=repo:acme/api", `${badKey}=evil`],
            },
            signal,
          ),
        400,
        "invalid_request",
      );
    }
  });

  test("Cloudflare Access 3-segment principal IDs can be named directly in user grants", async () => {
    const backend = createBackend();
    const signal = new AbortController().signal;
    const alice = makePersonCaller("alice");

    // Lock ops/ to everyone, then grant cf-access user `user-42` explicitly.
    await backend.createGrants(
      alice,
      {
        grants: [
          { principals: [{ kind: "everyone" }], can: { "ops/": [] } },
          {
            principals: [{ kind: "user", userId: "alice" }],
            can: { "ops/": "all" },
          },
          {
            principals: [{ kind: "user", userId: "user-42" }],
            can: { "ops/": ["read", "post"] },
          },
        ],
      },
      signal,
    );

    const cfUser: VerifiedCaller = {
      identity: {
        principal: {
          id: "cf-access:user:user-42",
          kind: "person",
          handle: "ada",
          expiresAt: null,
          access: compileAccess({ "ops/": ["read", "post"] }),
          facts: { issuer: "host", iss: "", claims: {} },
        },
        author: {
          actor: "cf-access:user:user-42",
          principal: "cf-access:user:user-42",
          profile: null,
        },
        actor: {
          id: "cf-access:user:user-42",
          kind: "person",
          handle: "ada",
          name: "ada",
          avatar: null,
        },
      },
      origin: {},
    };

    const explained = await backend.explain(
      cfUser,
      { channel: "ops/deploys" },
      signal,
    );
    expect(explained.pattern).toBe("ops/");
    expect(explained.level).toBe("principal");
    expect(explained.can).toEqual(["read", "post"]);
  });
});
