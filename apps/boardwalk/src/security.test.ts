import { describe, expect, test } from "bun:test";
import { BoardError, HttpError, type Board } from "@vercel/board";
import type { AuthenticatedPrincipal } from "boardwalk-cf";
import {
  APP_HTML_CSP,
  appHtml,
  appMarkdown,
  authorizeAppControl,
  checkAppRequestGuards,
  escapeHtml,
  isValidRepoIdentifier,
  mapAppError,
  readBoundedJsonObject,
  safeDecodeURIComponent,
} from "./security.ts";

function makeBoard(
  handler: (req: Request) => Promise<Response> | Response,
): Board {
  return {
    fetch: (req: Request) => Promise.resolve(handler(req)),
  } as unknown as Board;
}

describe("apps/boardwalk security helpers", () => {
  test("escapeHtml escapes HTML-significant characters", () => {
    expect(escapeHtml(`<script>alert("x"&'y')</script>`)).toBe(
      "&#60;script&#62;alert(&#34;x&#34;&#38;&#39;y&#39;)&#60;/script&#62;",
    );
  });

  test("isValidRepoIdentifier accepts owner/repo and rejects traversal, NUL, backslash, and bad segments", () => {
    expect(isValidRepoIdentifier("andrew-bierman/boardwalk")).toBe(true);
    expect(isValidRepoIdentifier("org.1/repo_2-a")).toBe(true);

    for (const bad of [
      "",
      "single",
      "a/b/c",
      "../secret",
      "owner/..",
      "owner/.",
      ".hidden/repo",
      "owner/.hidden",
      "owner/repo\0x",
      "owner\\repo",
      "-bad/repo",
      `owner/${"a".repeat(101)}`,
    ]) {
      expect(isValidRepoIdentifier(bad)).toBe(false);
    }
  });

  test("safeDecodeURIComponent decodes valid escapes and returns null on malformed sequences", () => {
    expect(safeDecodeURIComponent("swarm%2Ftask-1")).toBe("swarm/task-1");
    expect(safeDecodeURIComponent("%E0%A4%A")).toBeNull();
  });

  test("appHtml and appMarkdown set security headers, CSP, and honor headOnly", async () => {
    const html = appHtml("<h1>hi</h1>", 200, false);
    expect(html.headers.get("content-security-policy")).toBe(APP_HTML_CSP);
    expect(html.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await html.text()).toBe("<h1>hi</h1>");

    const htmlHead = appHtml("<h1>hi</h1>", 200, true);
    expect(await htmlHead.text()).toBe("");

    const md = appMarkdown("# doc", 200, false);
    expect(md.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(await md.text()).toBe("# doc");
  });

  test("mapAppError preserves HttpError/BoardError status in 400..599 and hides unknown errors", async () => {
    const httpResp = mapAppError(
      new HttpError(409, "conflict", "already claimed"),
    );
    expect(httpResp.status).toBe(409);
    expect(await httpResp.json()).toEqual({
      error: { code: "conflict", message: "already claimed" },
    });

    const boardResp = mapAppError(
      new BoardError("invalid", "bad payload", 422),
    );
    expect(boardResp.status).toBe(422);

    const unknownResp = mapAppError(new Error("secret stack detail"));
    expect(unknownResp.status).toBe(500);
    expect(await unknownResp.json()).toEqual({
      error: { code: "internal", message: "internal error" },
    });
  });
});

describe("checkAppRequestGuards", () => {
  const browserUser: AuthenticatedPrincipal = {
    id: "cf-access:user:alice@example.com",
    kind: "person",
    handle: "alice",
  };
  const operator: AuthenticatedPrincipal = {
    id: "vercel:user:operator",
    kind: "person",
    handle: "operator",
  };
  const serviceToken: AuthenticatedPrincipal = {
    id: "cf-access:service:ci-bot",
    kind: "person",
    handle: "ci-bot",
  };

  test("rejects narrowed x-board-can and x-board-scope headers on GET and POST", () => {
    const getWithCan = new Request("https://board.example.com/swarm/status", {
      method: "GET",
      headers: { "x-board-can": "read" },
    });
    expect(checkAppRequestGuards(getWithCan, operator)?.status).toBe(403);

    const headWithScope = new Request(
      "https://board.example.com/swarm/status",
      {
        method: "HEAD",
        headers: { "x-board-scope": "swarm/" },
      },
    );
    expect(checkAppRequestGuards(headWithScope, serviceToken)?.status).toBe(
      403,
    );
  });

  test("enforces same-origin CSRF for browser session mutations but allows operator & service tokens", () => {
    const crossOriginPost = new Request("https://board.example.com/swarm/run", {
      method: "POST",
      headers: {
        origin: "https://evil.example.com",
        "sec-fetch-site": "cross-site",
      },
    });
    expect(checkAppRequestGuards(crossOriginPost, browserUser)?.status).toBe(
      403,
    );
    expect(checkAppRequestGuards(crossOriginPost, operator)).toBeNull();
    expect(checkAppRequestGuards(crossOriginPost, serviceToken)).toBeNull();

    const missingOriginPost = new Request(
      "https://board.example.com/swarm/run",
      {
        method: "POST",
      },
    );
    expect(checkAppRequestGuards(missingOriginPost, browserUser)?.status).toBe(
      403,
    );

    const badFetchSite = new Request("https://board.example.com/swarm/run", {
      method: "POST",
      headers: {
        origin: "https://board.example.com",
        "sec-fetch-site": "same-site",
      },
    });
    expect(checkAppRequestGuards(badFetchSite, browserUser)?.status).toBe(403);

    const validSameOrigin = new Request("https://board.example.com/swarm/run", {
      method: "POST",
      headers: {
        origin: "https://board.example.com",
        "sec-fetch-site": "same-origin",
      },
    });
    expect(checkAppRequestGuards(validSameOrigin, browserUser)).toBeNull();
  });
});

describe("authorizeAppControl", () => {
  const req = new Request("https://board.example.com/swarm/run", {
    method: "POST",
    headers: { authorization: "Bearer tok-123" },
  });

  test("allows callers with manage permission on *", async () => {
    const board = makeBoard(() =>
      Response.json({ can: { "*": ["read", "post", "manage"] } }),
    );
    expect(await authorizeAppControl(req, board)).toBeNull();
  });

  test("denies restricted callers, invalid JSON, 401, 502, and 503 fail-closed", async () => {
    const readOnly = makeBoard(() => Response.json({ can: { "*": ["read"] } }));
    expect((await authorizeAppControl(req, readOnly))?.status).toBe(403);

    const badJson = makeBoard(() => new Response("not-json", { status: 200 }));
    expect((await authorizeAppControl(req, badJson))?.status).toBe(403);

    const unauth = makeBoard(() => new Response("nope", { status: 401 }));
    expect((await authorizeAppControl(req, unauth))?.status).toBe(401);

    const unavailable = makeBoard(() => new Response("down", { status: 503 }));
    expect((await authorizeAppControl(req, unavailable))?.status).toBe(503);

    const serverErr = makeBoard(() => new Response("boom", { status: 500 }));
    expect((await authorizeAppControl(req, serverErr))?.status).toBe(502);

    const thrown = makeBoard(() => {
      throw new Error("network down");
    });
    expect((await authorizeAppControl(req, thrown))?.status).toBe(502);
  });
});

describe("readBoundedJsonObject", () => {
  test("parses valid JSON objects and rejects arrays, primitives, malformed JSON, and oversized bodies", async () => {
    const ok = await readBoundedJsonObject(
      new Request("https://board.example.com/x", {
        method: "POST",
        body: JSON.stringify({ ok: true }),
      }),
    );
    expect(ok).toEqual({ ok: true, value: { ok: true } });

    for (const body of ["[1,2,3]", '"hello"', "null", "{bad"]) {
      const res = await readBoundedJsonObject(
        new Request("https://board.example.com/x", { method: "POST", body }),
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.response.status).toBe(400);
    }

    const oversized = await readBoundedJsonObject(
      new Request("https://board.example.com/x", {
        method: "POST",
        body: JSON.stringify({ data: "x".repeat(200) }),
      }),
      64,
    );
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) expect(oversized.response.status).toBe(413);
  });
});
