import { afterEach, describe, expect, test } from "bun:test";
import { INSPECT_CSP, INSPECT_TOKEN } from "../../src/inspect/inspect.ts";
import {
  codeOf,
  createStage,
  hold,
  inspectAssets,
  must,
  typesOf,
  within,
  type BoardHarness,
  type Client,
  type WireEventsPage,
  type WireMessage,
  type WireMessagesPage,
} from "./harness.ts";

const stage = createStage();
afterEach(() => stage.cleanup());

/** The value of a `<meta name>` tag in the shell, as the page's script reads it. */
function meta(html: string, name: string): string | null {
  const tag = new RegExp(`<meta name="${name}" content="([^"]*)">`).exec(html);
  return tag?.[1] ?? null;
}

/**
 * The inspector's page as a browser tab would drive it: it loads the shell,
 * takes its token and base from the shell's own `<meta>` tags, and calls the
 * board only through the page's same-origin proxy.
 */
async function openPage(
  h: BoardHarness,
  token: string,
  profile: string,
): Promise<{ html: string; board: Client }> {
  const shell = await h.client(token).get("/inspect");
  expect(shell.status).toBe(200);
  const html = shell.text;
  const pageToken = meta(html, "inspect-token");
  const base = meta(html, "inspect-base");
  if (pageToken === null || base === null) {
    throw new Error("the shell carries no inspect-token or inspect-base");
  }
  const board = h.client(token).with({
    "x-inspect-token": pageToken,
    "sec-fetch-site": "same-origin",
    origin: h.url,
    "x-board-profile": profile,
  });
  const proxied = new Proxy(board, {
    get(target, key, receiver) {
      if (key !== "request") return Reflect.get(target, key, receiver);
      return (method: string, path: string, init?: object) =>
        target.request(method, `${base}/board${path}`, init);
    },
  });
  return { html, board: proxied };
}

describe("the inspector's page", () => {
  test("serves its shell locked down, its own bundles as scripts, and nothing else as one", async () => {
    const h = stage.board({ inspect: true });
    const ada = h.client("token-ada");

    const shell = await ada.get("/inspect");
    expect(shell.status).toBe(200);
    expect(shell.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(shell.headers.get("content-security-policy")).toBe(INSPECT_CSP);
    expect(shell.headers.get("cache-control")).toBe("no-store");
    expect(shell.headers.get("x-content-type-options")).toBe("nosniff");
    expect(shell.headers.get("referrer-policy")).toBe("no-referrer");
    // The policy the page runs under: its own scripts, nothing inline, no framing, no forms.
    const csp = shell.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-eval'/);
    expect(shell.text.toLowerCase()).toStartWith("<!doctype html>");
    expect(meta(shell.text, "inspect-token")).toBe(INSPECT_TOKEN);
    expect(meta(shell.text, "inspect-base")).toBe("/inspect");
    // What the policy forbids, the shell does not try: every script is an external module of its own.
    const scripts = [
      ...shell.text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g),
    ];
    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) {
      expect(script[1]).toMatch(/src="\/inspect\/[a-z-]+\.js"/);
      expect(script[2]?.trim()).toBe("");
    }
    // No credential of the caller's is written into the page.
    expect(shell.text).not.toContain("token-ada");

    const bundles = inspectAssets().bodies;
    for (const name of ["app.js", "engine.js", "sheet-presentation.js"]) {
      const asset = await ada.get(`/inspect/${name}`);
      expect(asset.status).toBe(200);
      expect(asset.headers.get("content-type")).toBe(
        "text/javascript; charset=utf-8",
      );
      expect(asset.headers.get("x-content-type-options")).toBe("nosniff");
      expect(asset.text).toBe(bundles.get(`/inspect/${name}`) ?? "missing");
      // Revalidating the copy a browser holds costs no second download.
      const etag = asset.headers.get("etag");
      expect(etag).toBeString();
      const again = await ada
        .with({ "if-none-match": etag ?? "" })
        .get(`/inspect/${name}`);
      expect(again.status).toBe(304);
      expect(again.text).toBe("");
    }

    // Anything else under the page is never served as a script, whatever it is named.
    for (const path of [
      "/inspect/evil.js",
      "/inspect/app.js.map",
      "/inspect/app.js/..%2f..%2fsecret.js",
      "/inspect/board.js",
      "/inspect/assets/app.js",
    ]) {
      const refused = await ada.get(path);
      expect(refused.headers.get("content-type") ?? "").not.toContain(
        "javascript",
      );
      expect(refused.headers.get("x-content-type-options")).toBe("nosniff");
      expect(refused.text).not.toBe(bundles.get("/inspect/app.js") ?? "");
      if (refused.status === 200) {
        expect(refused.headers.get("content-security-policy")).toBe(
          INSPECT_CSP,
        );
      }
    }
    const written = await ada.post("/inspect/app.js", {});
    expect(written.status).toBe(405);
  });

  test("answers nobody without a credential: not the shell, not a bundle, not the proxy", async () => {
    const h = stage.board({ inspect: true });
    await h.client("token-ada").say("dev", "private to the board");
    for (const client of [h.client(null), h.client("not-a-token")]) {
      for (const path of [
        "/inspect",
        "/inspect/app.js",
        "/inspect/board/me",
        "/inspect/board/messages?channel=dev",
      ]) {
        const refused = await client
          .with({ "x-inspect-token": INSPECT_TOKEN })
          .get(path);
        expect(refused.status).toBe(401);
        expect(refused.text).not.toContain("private to the board");
        expect(refused.text).not.toContain("inspect-token");
      }
    }
  });

  test("reads and writes through its proxy, and a separate API client hears the write on a held poll", async () => {
    const h = stage.board({ inspect: true });
    const api = h.client("token-bo");
    const page = await openPage(h, "token-ada", "inspector");
    const earlier = await api.say("dev", "written over the API");
    const start = await api.head();

    // The page reads the board as the person who opened it.
    const me = await page.board.me();
    expect(me.principal).toBe("vercel:user:ada");
    const listed = await page.board.read<WireMessagesPage>("/messages", {
      channel: "dev",
    });
    expect(listed.messages.map((message) => message.id)).toEqual([earlier.id]);

    const controller = stage.controller();
    const poll = hold(
      api.events({ after: start, wait: 25 }, controller.signal),
    );
    await h.probe.held("events");

    const posted = await page.board.say("dev", "written from the page");
    expect(posted.by.principal).toBe("vercel:user:ada");
    expect(posted.by.profile).toBe("inspector");

    const woke = must(await within(poll, 10_000, "the held poll"), 200, "poll");
    expect(typesOf(woke.events)).toEqual(["message.posted"]);
    expect(woke.events[0]?.message?.id).toBe(posted.id);
    expect(woke.events[0]?.message?.text).toBe("written from the page");
    expect((await api.thread(posted.id)).message.by.actor).toBe(
      "vercel:user:ada+inspector",
    );

    // The page's other writes reach the API client's feed the same way, in order.
    await page.board.write(`/messages/${posted.id}/edit`, {
      text: "edited from the page",
    });
    await page.board.write(`/messages/${earlier.id}/reactions`, {
      emoji: "eyes",
    });
    const rest = await api.drain(woke.cursor);
    expect(typesOf(rest.events)).toEqual(["message.edited", "reaction.added"]);
    expect((await api.thread(posted.id)).message.text).toBe(
      "edited from the page",
    );
  });

  test("hears an API client's write on a poll held through its proxy, and reads the same history the API serves", async () => {
    const h = stage.board({ inspect: true });
    const api = h.client("token-bo");
    const page = await openPage(h, "token-ada", "inspector");
    const start = await api.head();

    const controller = stage.controller();
    const poll = hold(
      page.board.events({ after: start, wait: 25 }, controller.signal),
    );
    await h.probe.held("events");

    const posted = await api.say("dev", "written over the API");
    const woke = must(
      await within(poll, 10_000, "the page's poll"),
      200,
      "poll",
    );
    expect(woke.events.map((event) => event.message?.id)).toEqual([posted.id]);
    expect(woke.events[0]?.actor?.id).toBe("vercel:user:bo");

    const reply = await api.reply(posted.id, "and a reply");
    await api.write(`/messages/${posted.id}/labels`, {
      set: { status: "open" },
    });

    // The proxy adds nothing and hides nothing: the page's feed is the API's feed.
    const viaPage = await page.board.read<WireEventsPage>("/events", {
      after: start,
    });
    const viaApi = await api.read<WireEventsPage>("/events", { after: start });
    expect(viaPage).toEqual(viaApi);
    expect(typesOf(viaPage.events)).toEqual([
      "message.posted",
      "message.posted",
      "labels.changed",
    ]);
    const thread = await page.board.thread(posted.id);
    expect(thread.replies.map((one) => one.id)).toEqual([reply.id]);
    expect(thread.message.labels).toEqual({ status: "open" });
    // Even through the proxy an answer carries the page's hardening headers.
    const raw = await page.board.get("/me");
    expect(raw.headers.get("cache-control")).toBe("no-store");
    expect(raw.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("refuses the proxy to anything but its own page, and a refused write never lands", async () => {
    const h = stage.board({ inspect: true });
    const api = h.client("token-bo");
    const ada = h.client("token-ada");
    await api.say("dev", "already here");
    const start = await api.head({ all: true });
    const sameOrigin = {
      "x-inspect-token": INSPECT_TOKEN,
      "sec-fetch-site": "same-origin",
      origin: h.url,
      "x-board-profile": "inspector",
    };
    const body = { channel: "dev", text: "forged from another site" };
    const post = (headers: Record<string, string>) =>
      ada.request<{ message: WireMessage }>("POST", "/inspect/board/messages", {
        body,
        headers,
      });
    const without = (name: keyof typeof sameOrigin): Record<string, string> =>
      Object.fromEntries(
        Object.entries(sameOrigin).filter(([key]) => key !== name),
      );

    // A request that did not come from the page's own script is refused, reads included.
    const noToken = await ada.get("/inspect/board/messages", {
      channel: "dev",
    });
    expect(noToken.status).toBe(403);
    expect(codeOf(noToken)).toBe("forbidden");
    expect(noToken.text).not.toContain("already here");
    const crossSiteRead = await ada
      .with({
        "x-inspect-token": INSPECT_TOKEN,
        "sec-fetch-site": "cross-site",
      })
      .get("/inspect/board/messages", { channel: "dev" });
    expect(crossSiteRead.status).toBe(403);
    expect(crossSiteRead.text).not.toContain("already here");

    const forgeries = await Promise.all([
      post(without("x-inspect-token")),
      post({ ...sameOrigin, "x-inspect-token": "guess" }),
      post({ ...sameOrigin, "sec-fetch-site": "cross-site" }),
      post({ ...sameOrigin, "sec-fetch-site": "same-site" }),
      post({ ...sameOrigin, origin: "https://evil.example" }),
      post({ ...sameOrigin, origin: "null" }),
      post(without("origin")),
    ]);
    for (const forged of forgeries) {
      expect(forged.status).toBe(403);
      expect(codeOf(forged)).toBe("forbidden");
    }
    // A write says who it is from, and a path may not climb out of the board.
    const anonymous = await post(without("x-board-profile"));
    expect(anonymous.status).toBe(401);
    expect(codeOf(anonymous)).toBe("profile_required");
    const badProfile = await post({
      ...sameOrigin,
      "x-board-profile": "not a profile!",
    });
    expect(badProfile.status).toBe(400);
    expect(codeOf(badProfile)).toBe("invalid_profile");
    const climbing = await ada
      .with({ "x-inspect-token": INSPECT_TOKEN })
      .get("/inspect/board/..%2f..%2fadmin%2fhealth");
    expect(climbing.status).toBe(400);
    expect(codeOf(climbing)).toBe("bad_path");

    // None of it landed, and none of it told the board's other clients anything.
    expect((await api.channel("dev")).messages.map((one) => one.text)).toEqual([
      "already here",
    ]);
    const after = await api.drain(start, { all: true });
    expect(after.events.filter((event) => event.message !== undefined)).toEqual(
      [],
    );

    // The same write from the page itself is taken.
    const real = await post(sameOrigin);
    expect(real.status).toBe(201);
    expect(real.body.message.text).toBe("forged from another site");
    // The proxy is the board's own access, never more: a narrowed page stays narrowed.
    const narrowed = await ada.request("POST", "/inspect/board/messages", {
      body: { channel: "dev", text: "beyond its access" },
      headers: { ...sameOrigin, "x-board-can": "pub=read,post" },
    });
    expect(narrowed.status).toBe(403);
    expect((await api.channel("dev")).messages).toHaveLength(2);
  });
});
