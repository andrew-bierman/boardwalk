import { describe, expect, test } from "bun:test";
import { board, HttpError } from "@vercel/board";
import { createBackend } from "./backend.ts";

describe("createGrant and createGrants pre-501 reach enforcement", () => {
  test("refuses a SelfCaller narrowed out of a sub-pattern with 403 forbidden", async () => {
    const backend = createBackend();
    const signal = new AbortController().signal;
    const narrowed = {
      self: null,
      can: "*=all;work/secret/=",
      origin: {},
    };

    try {
      await backend.createGrant(
        narrowed,
        {
          principals: [{ kind: "github", repository: "acme/repo" }],
          can: { "work/": ["read"] },
        },
        signal,
      );
      throw new Error("expected 403 forbidden");
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError);
      const http = error as HttpError;
      expect(http.status).toBe(403);
      expect(http.code).toBe("forbidden");
      expect(http.message).toContain("work/secret/");
    }

    try {
      await backend.createGrants(
        narrowed,
        {
          grants: [
            {
              principals: [{ kind: "github", repository: "acme/repo" }],
              can: { "work/": ["read"] },
            },
          ],
        },
        signal,
      );
      throw new Error("expected 403 forbidden");
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError);
      const http = error as HttpError;
      expect(http.status).toBe(403);
      expect(http.code).toBe("forbidden");
    }
  });

  test("refuses an HTTP caller narrowed by x-board-can with 403 and answers 501 no_grants when caller has manage", async () => {
    const team = board({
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

    const grantBody = JSON.stringify({
      principals: [{ kind: "github", repository: "acme/repo" }],
      can: { "work/": ["read"] },
    });

    const denied = await team.fetch(
      new Request("https://board.test/grants", {
        method: "POST",
        headers: {
          authorization: "Bearer secret",
          "content-type": "application/json",
          "x-board-can": "*=all;work/secret/=",
        },
        body: grantBody,
      }),
    );
    expect(denied.status).toBe(403);
    const deniedJson = (await denied.json()) as { error?: { code?: string } };
    expect(deniedJson.error?.code).toBe("forbidden");

    const allowed = await team.fetch(
      new Request("https://board.test/grants", {
        method: "POST",
        headers: {
          authorization: "Bearer secret",
          "content-type": "application/json",
        },
        body: grantBody,
      }),
    );
    expect(allowed.status).toBe(501);
    const allowedJson = (await allowed.json()) as {
      error?: { code?: string };
    };
    expect(allowedJson.error?.code).toBe("no_grants");
  });
});
