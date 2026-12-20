import { describe, expect, test } from "bun:test";
import { board, HttpError } from "@vercel/board";
import { createBackend } from "./backend.ts";

const makeAuthenticatedBoard = () =>
  board({
    backend: createBackend(),
    url: "https://board.test",
    authenticate: (request) => {
      if (request.headers.get("authorization") !== "Bearer secret") {
        return new Response("unauthorized", { status: 401 });
      }
      return {
        id: "vercel:user:alice",
        kind: "person",
        handle: "alice",
      };
    },
  });

const postJson = (
  team: ReturnType<typeof makeAuthenticatedBoard>,
  path: string,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<Response> =>
  team.fetch(
    new Request(`https://board.test${path}`, {
      method: "POST",
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json",
        ...extraHeaders,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

const expectHttpError = async (
  attempt: () => unknown,
  status: number,
  code: string,
): Promise<HttpError> => {
  try {
    await attempt();
    throw new Error(`expected ${status} ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    const http = error as HttpError;
    expect(http.status).toBe(status);
    expect(http.code).toBe(code);
    return http;
  }
};

describe("createGrant and createGrants pre-501 validation and reach enforcement", () => {
  test("refuses a SelfCaller narrowed out of a sub-pattern with 403 forbidden", async () => {
    const backend = createBackend();
    const signal = new AbortController().signal;
    const narrowed = {
      self: null,
      can: "*=all;work/secret/=",
      origin: {},
    };

    const single = await expectHttpError(
      () =>
        backend.createGrant(
          narrowed,
          {
            principals: [{ kind: "github", repository: "acme/repo" }],
            can: { "work/": ["read"] },
          },
          signal,
        ),
      403,
      "forbidden",
    );
    expect(single.message).toContain("work/secret/");

    await expectHttpError(
      () =>
        backend.createGrants(
          narrowed,
          {
            grants: [
              {
                principals: [{ kind: "github", repository: "acme/repo" }],
                can: { "work/ci/": ["read"] },
              },
              {
                principals: [{ kind: "github", repository: "acme/repo" }],
                can: { "work/": ["read"] },
              },
            ],
          },
          signal,
        ),
      403,
      "forbidden",
    );

    await expectHttpError(
      () =>
        backend.createGrants(
          narrowed,
          {
            grants: [
              {
                principals: [{ kind: "github", repository: "acme/repo" }],
                can: { "work/ci/": ["read"] },
              },
              {
                principals: [{ kind: "github", repository: "acme/other" }],
                can: { "work/ci/": "all" },
              },
            ],
          },
          signal,
        ),
      501,
      "no_grants",
    );
  });

  test("maps malformed SelfCaller.can to 400 invalid_scope and lets un-narrowed SelfCaller reach 501 no_grants", async () => {
    const backend = createBackend();
    const signal = new AbortController().signal;
    const grant = {
      principals: [{ kind: "github" as const, repository: "acme/repo" }],
      can: { "work/": ["read"] },
    };

    await expectHttpError(
      () =>
        backend.createGrant(
          { self: null, can: "not-a-can", origin: {} },
          grant,
          signal,
        ),
      400,
      "invalid_scope",
    );
    await expectHttpError(
      () =>
        backend.createGrants(
          { self: null, can: "work/*/ci=read", origin: {} },
          { grants: [grant] },
          signal,
        ),
      400,
      "invalid_scope",
    );

    await expectHttpError(
      () => backend.createGrant({ self: null, origin: {} }, grant, signal),
      501,
      "no_grants",
    );
    await expectHttpError(
      () =>
        backend.createGrants(
          { self: null, origin: {} },
          { grants: [grant] },
          signal,
        ),
      501,
      "no_grants",
    );
  });

  test("enforces x-board-can reach on POST /grants and POST /grants/batch including 'all' permissions", async () => {
    const team = makeAuthenticatedBoard();
    const principal = { kind: "github", repository: "acme/repo" };

    const deniedSingle = await postJson(
      team,
      "/grants",
      { principals: [principal], can: { "work/": ["read"] } },
      { "x-board-can": "*=all;work/secret/=" },
    );
    expect(deniedSingle.status).toBe(403);
    expect(
      ((await deniedSingle.json()) as { error?: { code?: string } }).error
        ?.code,
    ).toBe("forbidden");

    const allowedSingle = await postJson(team, "/grants", {
      principals: [principal],
      can: { "work/": "all" },
    });
    expect(allowedSingle.status).toBe(501);
    expect(
      ((await allowedSingle.json()) as { error?: { code?: string } }).error
        ?.code,
    ).toBe("no_grants");

    const deniedBatch = await postJson(
      team,
      "/grants/batch",
      {
        grants: [
          { principals: [principal], can: { "work/ci/": "all" } },
          { principals: [principal], can: { "work/": ["read"] } },
        ],
      },
      { "x-board-can": "*=all;work/secret/=" },
    );
    expect(deniedBatch.status).toBe(403);
    expect(
      ((await deniedBatch.json()) as { error?: { code?: string } }).error?.code,
    ).toBe("forbidden");

    const narrowedAllowedBatch = await postJson(
      team,
      "/grants/batch",
      {
        grants: [
          { principals: [principal], can: { "work/ci/": ["read", "post"] } },
          { principals: [principal], can: { "work/ci/build": "all" } },
        ],
      },
      { "x-board-can": "work/ci/=all" },
    );
    expect(narrowedAllowedBatch.status).toBe(501);
    expect(
      ((await narrowedAllowedBatch.json()) as { error?: { code?: string } })
        .error?.code,
    ).toBe("no_grants");

    const unnarrowedBatch = await postJson(team, "/grants/batch", {
      grants: [{ principals: [principal], can: { "*": "all" } }],
    });
    expect(unnarrowedBatch.status).toBe(501);
    expect(
      ((await unnarrowedBatch.json()) as { error?: { code?: string } }).error
        ?.code,
    ).toBe("no_grants");
  });

  test("rejects malformed channel patterns and __proto__ with 400 invalid_grant on /grants and /grants/batch", async () => {
    const team = makeAuthenticatedBoard();
    const principal = { kind: "github", repository: "acme/repo" };

    for (const pattern of ["work/*/ci", "/leading-slash"]) {
      const single = await postJson(team, "/grants", {
        principals: [principal],
        can: { [pattern]: ["read"] },
      });
      expect(single.status).toBe(400);
      expect(
        ((await single.json()) as { error?: { code?: string } }).error?.code,
      ).toBe("invalid_grant");

      const batch = await postJson(team, "/grants/batch", {
        grants: [
          { principals: [principal], can: { "work/": ["read"] } },
          { principals: [principal], can: { [pattern]: ["read"] } },
        ],
      });
      expect(batch.status).toBe(400);
      expect(
        ((await batch.json()) as { error?: { code?: string } }).error?.code,
      ).toBe("invalid_grant");
    }

    const protoSingle = await postJson(
      team,
      "/grants",
      JSON.stringify({ principals: [principal], can: {} }).replace(
        "{}",
        '{"__proto__":["read"]}',
      ),
    );
    expect(protoSingle.status).toBe(400);
    expect(
      ((await protoSingle.json()) as { error?: { code?: string } }).error?.code,
    ).toBe("invalid_grant");
    expect(({} as { read?: unknown }).read).toBeUndefined();
  });

  test("rejects empty and over-limit (>64) grant pattern maps with 400 invalid_grant", async () => {
    const team = makeAuthenticatedBoard();
    const principal = { kind: "github", repository: "acme/repo" };

    const emptySingle = await postJson(team, "/grants", {
      principals: [principal],
      can: {},
    });
    expect(emptySingle.status).toBe(400);
    expect(
      ((await emptySingle.json()) as { error?: { code?: string } }).error?.code,
    ).toBe("invalid_grant");

    const emptyBatch = await postJson(team, "/grants/batch", {
      grants: [{ principals: [principal], can: {} }],
    });
    expect(emptyBatch.status).toBe(400);
    expect(
      ((await emptyBatch.json()) as { error?: { code?: string } }).error?.code,
    ).toBe("invalid_grant");

    const sixtyFour: Record<string, string[]> = {};
    for (let i = 0; i < 64; i += 1) {
      sixtyFour[`ch-${i}`] = ["read"];
    }
    const atLimit = await postJson(team, "/grants", {
      principals: [principal],
      can: sixtyFour,
    });
    expect(atLimit.status).toBe(501);

    const sixtyFive: Record<string, string[]> = {
      ...sixtyFour,
      "ch-64": ["read"],
    };
    const overLimit = await postJson(team, "/grants", {
      principals: [principal],
      can: sixtyFive,
    });
    expect(overLimit.status).toBe(400);
    expect(
      ((await overLimit.json()) as { error?: { code?: string } }).error?.code,
    ).toBe("invalid_grant");
  });
});
