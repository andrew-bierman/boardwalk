import { afterEach, describe, expect, test } from "bun:test";
import type { Storage } from "../../src/storage/interface.ts";
import {
  codeOf,
  createStage,
  hold,
  isSettled,
  must,
  typesOf,
  within,
  type Client,
  type WireClaim,
  type WireEvent,
  type WireMessage,
} from "./harness.ts";
import { handleAdminRequest } from "../../src/admin/admin.ts";

const stage = createStage();
afterEach(() => stage.cleanup());

/** How long a hold may take to notice a write: well short of its own wait. */
const WAKE_MS = 5_000;
/** The feed holds the board keeps at once; the rest are paced without a slot. */
const FEED_SLOTS = 48;

interface TypingPage {
  typing: Array<{
    thread: string;
    channel: string;
    actor: { id: string };
    status?: string;
  }>;
  cursor: string;
}

interface MatchesPage {
  matches: Array<{
    id: string;
    watcher: string;
    thread: string;
    lease: string;
    event: WireEvent;
  }>;
}

interface Frame {
  id: string | null;
  event: WireEvent | null;
}

/** An open server-sent feed, read a frame at a time as a browser would. */
class Stream {
  private buffer = "";

  private constructor(
    private readonly reader: ReadableStreamDefaultReader<string>,
  ) {}

  static async open(
    url: string,
    client: Client,
    signal: AbortSignal,
    headers: Record<string, string> = {},
  ): Promise<Stream> {
    const response = await fetch(url, {
      headers: {
        accept: "text/event-stream",
        authorization: `Bearer ${client.token}`,
        ...headers,
      },
      signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    if (response.body === null) throw new Error("the stream has no body");
    return new Stream(
      response.body.pipeThrough(new TextDecoderStream()).getReader(),
    );
  }

  /** The next frame that carries an id; comments are skipped. */
  async next(): Promise<Frame> {
    for (;;) {
      const end = this.buffer.indexOf("\n\n");
      if (end === -1) {
        const read = await within(this.reader.read(), 10_000, "a feed frame");
        if (read.done) throw new Error("the stream ended");
        this.buffer += read.value;
        continue;
      }
      const lines = this.buffer.slice(0, end).split("\n");
      this.buffer = this.buffer.slice(end + 2);
      const field = (name: string): string | null =>
        lines
          .find((line) => line.startsWith(`${name}: `))
          ?.slice(name.length + 2) ?? null;
      const data = field("data");
      const id = field("id");
      if (id === null && data === null) continue;
      return {
        id,
        event: data === null ? null : (JSON.parse(data) as WireEvent),
      };
    }
  }

  /** The next frame that carries an event. */
  async event(): Promise<WireEvent> {
    for (;;) {
      const frame = await this.next();
      if (frame.event !== null) return frame.event;
    }
  }
}

describe("what the feed's filters and its newest page say", () => {
  test("by names a message's author: a reaction reaches whoever follows the author, not whoever follows the reactor", async () => {
    const h = stage.board();
    const ada = h.client("token-ada");
    const bo = h.client("token-bo");
    const message = await ada.say("dev", "ship it");
    // The board knows bo by handle once bo has posted.
    await bo.say("dev", "hello");
    const start = await ada.head();

    await bo.write(`/messages/${message.id}/reactions`, { emoji: "eyes" });
    await bo.write(`/messages/${message.id}/labels`, { set: { seen: "bo" } });

    const byAuthor = await ada.drain(start, { by: "ada" });
    expect(typesOf(byAuthor.events)).toEqual([
      "reaction.added",
      "labels.changed",
    ]);
    expect(byAuthor.events[0]?.actor?.handle).toBe("bo");
    expect((await ada.drain(start, { by: "me" })).events).toHaveLength(2);
    expect((await ada.drain(start, { by: "bo" })).events).toEqual([]);
    expect((await bo.drain(start, { by: "me" })).events).toEqual([]);
  });

  test("the newest events carry the board as it is now: no removed reaction, no dropped label value, no cleared failure", async () => {
    const h = stage.board();
    const ada = h.client("token-ada");
    const message = await ada.say("dev", "ship it");
    const react = (emoji: string, remove = false): Promise<unknown> =>
      ada.write(`/messages/${message.id}/reactions`, { emoji, remove });
    await react("eyes");
    await react("eyes", true);
    await react("rocket");
    await ada.write(`/messages/${message.id}/labels`, {
      set: { status: "open", area: "api" },
    });
    await ada.write(`/messages/${message.id}/labels`, {
      set: { status: "done" },
    });

    const { task } = await ada.write<{ task: WireMessage }>(
      "/tasks",
      { channel: "queue", text: "a job" },
      201,
    );
    const claimed = await ada.write<{ claim: WireClaim }>(
      `/tasks/${task.id}/claim`,
    );
    await ada.write(`/tasks/${task.id}/fail`, {
      epoch: claimed.claim.epoch,
      token: claimed.claim.token,
      reason: "no credentials",
    });
    const failing = await ada.read<{ events: WireEvent[] }>("/events", {
      last: 50,
      channel: "queue",
    });
    // The failure still stands, so it is told, and every event shows it.
    expect(typesOf(failing.events)).toEqual([
      "task.created",
      "task.claimed",
      "task.failed",
    ]);
    expect(failing.events.map((event) => event.message?.task?.state)).toEqual([
      "failed",
      "failed",
      "failed",
    ]);
    await ada.write(`/tasks/${task.id}/reopen`);

    const dev = await ada.read<{ events: WireEvent[]; cursor: string }>(
      "/events",
      { last: 50, channel: "dev" },
    );
    expect(typesOf(dev.events)).toEqual([
      "message.posted",
      "reaction.added",
      "labels.changed",
      "labels.changed",
    ]);
    expect(dev.events[1]?.payload.emoji).toBe("rocket");
    expect(dev.events[2]?.payload.set).toEqual({ area: "api" });
    expect(dev.events[3]?.payload.set).toEqual({ status: "done" });
    expect(dev.cursor).toBe(await ada.head());

    const queue = await ada.read<{ events: WireEvent[] }>("/events", {
      last: 50,
      channel: "queue",
    });
    expect(typesOf(queue.events)).toEqual([
      "task.created",
      "task.claimed",
      "task.reopened",
    ]);
    expect(queue.events.map((event) => event.message?.task?.state)).toEqual([
      "ready",
      "ready",
      "ready",
    ]);
    // Reading on after a cursor is the history, with nothing left out.
    expect(
      typesOf((await ada.drain("0", { channel: "queue" })).events),
    ).toContain("task.failed");
  });
});

describe("holds and the clients that leave them", () => {
  test("a full house of dropped polls gives every slot back: the next poll is held and woken, not turned away", async () => {
    const h = stage.board();
    const ada = h.client("token-ada");
    const bo = h.client("token-bo");
    await ada.say("dev", "before");
    const cursor = await bo.head();
    const controller = stage.controller();
    const crowd = Array.from({ length: FEED_SLOTS }, () =>
      hold(bo.events({ after: cursor, wait: 25 }, controller.signal)),
    );
    await h.probe.held("events", FEED_SLOTS);
    controller.abort();
    await Promise.allSettled(crowd);
    await h.probe.idle("events");

    const next = Array.from({ length: FEED_SLOTS }, () =>
      hold(bo.events({ after: cursor, wait: 25 })),
    );
    await h.probe.held("events", FEED_SLOTS);
    const message = await ada.say("dev", "after");
    // A poll without a slot sleeps through the write and answers an empty page.
    for (const page of await within(Promise.all(next), WAKE_MS, "the wake")) {
      expect(page.body.events.map((event) => event.message?.id)).toEqual([
        message.id,
      ]);
    }
  });

  test("a stream ends its hold when its client leaves, and Last-Event-ID resumes it across a restart without a gap or a repeat", async () => {
    const h = stage.board({ durable: true });
    const ada = h.client("token-ada");
    const bo = h.client("token-bo");
    await ada.say("dev", "history");
    const head = await bo.head();

    const first = stage.controller();
    const live = await Stream.open(`${h.url}/events`, bo, first.signal);
    // The first frame is where the stream starts, before anything happens.
    expect(await live.next()).toEqual({ id: head, event: null });
    await h.probe.held("events");
    const heard = await ada.say("dev", "live");
    const event = await live.event();
    expect(event.message?.id).toBe(heard.id);

    await h.probe.held("events");
    first.abort();
    await h.probe.idle("events");

    const missed = [
      await ada.say("dev", "missed one"),
      await ada.say("dev", "missed two"),
    ];
    await h.restart();
    const second = stage.controller();
    const resumed = await Stream.open(`${h.url}/events`, bo, second.signal, {
      "last-event-id": event.cursor,
    });
    const caughtUp = [await resumed.event(), await resumed.event()];
    expect(caughtUp.map((one) => one.message?.id)).toEqual(
      missed.map((message) => message.id),
    );
    await h.probe.held("events");
    const after = await ada.say("dev", "after the restart");
    expect((await resumed.event()).message?.id).toBe(after.id);
  });

  test("a held watcher pull wakes on a match, a dropped one takes no lease, and an unacked match outlives a restart", async () => {
    const h = stage.board({ durable: true });
    const ada = h.client("token-ada");
    const bo = h.client("token-bo");
    const pull = (signal?: AbortSignal) =>
      bo.get<MatchesPage>("/watchers/matches", { wait: 25 }, signal);
    await bo.write("/watchers", { watch: { triage: { tail: "dev" } } });

    const dropped = stage.controller();
    const gone = hold(pull(dropped.signal));
    await h.probe.held("matches");
    await ada.say("ops", "not watched");
    expect(await isSettled(gone)).toBe(false);
    dropped.abort();
    await h.probe.idle("matches");
    const first = await ada.say("dev", "watched");

    // The dropped pull leased nothing, so the next one gets the match at once.
    const [match] = must(
      await within(pull(), WAKE_MS, "the match"),
      200,
      "GET /watchers/matches",
    ).matches;
    expect(match).toMatchObject({ watcher: "triage", thread: first.id });
    expect(match?.event.message?.id).toBe(first.id);

    const held = hold(pull());
    await h.probe.held("matches");
    const second = await ada.say("dev", "watched too");
    const woken = must(
      await within(held, WAKE_MS, "the wake"),
      200,
      "GET /watchers/matches",
    );
    expect(woken.matches.map((one) => one.thread)).toEqual([second.id]);

    await h.restart();
    // Both leases are live after the restart, and still good for their acks.
    const idle = await bo.read<MatchesPage>("/watchers/matches");
    expect(idle.matches).toEqual([]);
    await bo.write(`/watchers/matches/${match?.id}/ack`, {
      lease: match?.lease,
    });
    const again = await bo.post(`/watchers/matches/${match?.id}/ack`, {
      lease: match?.lease,
    });
    expect([again.status, codeOf(again)]).toEqual([404, "no_match"]);
  });

  test("a held typing read wakes on a start, a new status and a post, and shows the status whole", async () => {
    const h = stage.board();
    const ada = h.client("token-ada");
    const bo = h.client("token-bo");
    const root = await ada.say("dev", "a question");
    const list = (after?: string): Promise<TypingPage> =>
      bo.read<TypingPage>(
        "/typing",
        after === undefined ? {} : { after, wait: 60 },
      );
    const wokenBy = async (
      after: string,
      act: () => Promise<unknown>,
    ): Promise<TypingPage> => {
      const held = hold(list(after));
      await h.probe.held("listTyping");
      expect(await isSettled(held)).toBe(false);
      await act();
      return within(held, WAKE_MS, "the typing list");
    };

    const nobody = await list();
    expect(nobody.typing).toEqual([]);
    const started = await wokenBy(nobody.cursor, () =>
      ada.write(`/messages/${root.id}/typing`),
    );
    expect(started.typing).toMatchObject([
      { thread: root.id, channel: "dev", actor: { id: "vercel:user:ada" } },
    ]);

    // Within the protocol's 50 characters, though more UTF-16 units than that.
    const status = `x${"😀".repeat(30)}`;
    const said = await wokenBy(started.cursor, () =>
      ada.write(`/messages/${root.id}/typing`, { status }),
    );
    expect(said.typing.map((one) => one.status)).toEqual([status]);

    const posted = await wokenBy(said.cursor, () =>
      ada.reply(root.id, "an answer"),
    );
    expect(posted).toEqual(nobody);
  });
});

describe("requests the board cannot read", () => {
  test("malformed feed, typing and watcher input is the caller's mistake, and moves nothing", async () => {
    const h = stage.board();
    const ada = h.client("token-ada");
    const message = await ada.say("dev", "steady");
    const head = await ada.head({ all: true });

    const answers: Record<string, unknown> = {};
    for (const path of [
      "/events?after=1.5",
      "/events?after=99999999999999999999",
      "/events?after=%00",
      "/events?wait=NaN",
      "/events?wait=301",
      "/events?last=101",
      "/typing?wait=-1",
      "/watchers/matches?limit=0",
      "/watchers/matches",
    ]) {
      const reply = await ada.get(path);
      answers[path] = [reply.status, codeOf(reply)];
    }
    for (const [path, body] of [
      [`/messages/${message.id}/typing`, { lease: 121 }],
      [`/messages/${message.id}/typing`, "{"],
      ["/messages/99999999999999999999/typing", {}],
      ["/watchers", { watch: { a: { tail: "--label =" } } }],
      ["/watchers/matches/%00/ack", { lease: "x" }],
    ] as const) {
      const reply = await ada.post(path, body);
      answers[`${path} ${JSON.stringify(body)}`] = [
        reply.status,
        codeOf(reply),
      ];
    }
    const invalid = [400, "invalid_request"];
    expect(answers).toEqual({
      "/events?after=1.5": [400, "invalid_cursor"],
      "/events?after=99999999999999999999": [400, "invalid_cursor"],
      "/events?after=%00": [400, "invalid_cursor"],
      "/events?wait=NaN": invalid,
      "/events?wait=301": invalid,
      "/events?last=101": invalid,
      "/typing?wait=-1": invalid,
      "/watchers/matches?limit=0": invalid,
      "/watchers/matches": [404, "no_registration"],
      [`/messages/${message.id}/typing {"lease":121}`]: invalid,
      [`/messages/${message.id}/typing "{"`]: invalid,
      "/messages/99999999999999999999/typing {}": [404, "message_not_found"],
      '/watchers {"watch":{"a":{"tail":"--label ="}}}': [400, "bad_watcher"],
      '/watchers/matches/%00/ack {"lease":"x"}': [404, "no_match"],
    });
    expect(await ada.head({ all: true })).toBe(head);
  });
});

/** Every stored journal payload, as text. */
const journalText = (storage: Storage): string =>
  storage.sql
    .exec("SELECT payload FROM journal ORDER BY seq")
    .toArray()
    .map((row) => String(row.payload))
    .join("\n");

const admin = (
  storage: Storage,
  path: string,
  body?: string,
): Promise<Response> =>
  handleAdminRequest(
    storage,
    new Request(`https://board.test/__admin${path}`, {
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined
        ? {}
        : {
            body,
            headers: {
              "content-type":
                path === "/import"
                  ? "application/x-ndjson"
                  : "application/json",
            },
          }),
    }),
  );

describe("a label filter sees a message leave its view as well as enter it", () => {
  test("a held poll wakes on the change that takes the label away, all filters are judged against one moment, and a write that changes nothing in view stays out", async () => {
    const h = stage.board();
    const ada = h.client("token-ada");
    const bo = h.client("token-bo");
    const root = await ada.say("dev", "a bug", {
      labels: { status: "open", bug: "" },
    });
    const label = (body: unknown): Promise<unknown> =>
      ada.write(`/messages/${root.id}/labels`, body);
    const start = await bo.head();

    // Past the cap on one crossing, so the poll is held in legs.
    const held = hold(
      bo.events({ after: start, label: "status=open", wait: 60 }),
    );
    await h.probe.held("events");
    await label({ set: { status: "done", area: "api" } });
    const page = must(
      await within(held, WAKE_MS, "the closing change"),
      200,
      "GET /events",
    );
    expect(typesOf(page.events)).toEqual(["labels.changed"]);
    expect(page.events[0]?.payload).toEqual({
      id: root.id,
      thread: root.id,
      set: { status: "done", area: "api" },
      unset: [],
      by: {
        actor: "vercel:user:ada",
        principal: "vercel:user:ada",
        profile: null,
      },
    });
    expect(page.events[0]?.message?.labels.status).toBe("done");

    const matching = async (
      after: string,
      filter: string | string[],
    ): Promise<string[]> =>
      typesOf((await bo.drain(after, { label: filter })).events);
    // It was open without an area, then done with one: never both.
    expect(await matching(start, ["status=open", "area=api"])).toEqual([]);
    expect(await matching(start, ["status=open", "bug"])).toEqual([
      "labels.changed",
    ]);
    expect(await matching(start, "status=other")).toEqual([]);

    const closed = await bo.head();
    await label({ unset: ["bug"] });
    expect(await matching(closed, "bug")).toEqual(["labels.changed"]);
    const gone = await bo.head();
    // Taking away what is not there is no change of view.
    await label({ unset: ["bug"] });
    expect(await matching(gone, "bug")).toEqual([]);
    expect(await matching(gone, "status=open")).toEqual([]);

    // A reader kept out of the channel hears of neither side.
    const outside = bo.narrowed("ops/=read");
    expect(
      (await outside.drain(start, { label: "status=open" })).events,
    ).toEqual([]);
  });

  test("a label watcher runs when a message leaves its view, in its thread's order, and not on its own label writes", async () => {
    const h = stage.board();
    const ada = h.client("token-ada");
    const bo = h.client("token-bo");
    await bo.write("/watchers", {
      watch: {
        open: { tail: "dev --label status=open" },
        plain: { tail: "ops" },
      },
    });
    const pull = async (): Promise<MatchesPage["matches"]> =>
      (await bo.read<MatchesPage>("/watchers/matches")).matches;
    const root = await ada.say("dev", "a bug", { labels: { status: "open" } });
    const reply = await ada.reply(root.id, "looking");
    const other = await ada.say("dev", "not a bug");
    const [posted, ...rest] = await pull();
    expect(rest).toEqual([]);
    expect(posted?.event.message?.id).toBe(root.id);
    const ack = (match: MatchesPage["matches"][number]): Promise<unknown> =>
      bo.write(`/watchers/matches/${match.id}/ack`, { lease: match.lease });
    if (posted === undefined) throw new Error("the post never matched");

    await ada.write(`/messages/${reply.id}/labels`, { set: { seen: "yes" } });
    // One thread at a time: its other matches wait for the one that is out.
    expect(await pull()).toEqual([]);
    await ada.write(`/messages/${root.id}/labels`, { set: { status: "done" } });
    await ada.write(`/messages/${other.id}/labels`, {
      set: { status: "done" },
    });
    expect(await pull()).toEqual([]);
    await ack(posted);

    const seen: Array<[string | undefined, unknown]> = [];
    for (;;) {
      const [match] = await pull();
      if (match === undefined) break;
      expect(match.thread).toBe(root.id);
      expect(match.event.payload).not.toHaveProperty("was");
      seen.push([match.event.message?.id, match.event.payload.set]);
      await ack(match);
    }
    expect(seen).toEqual([
      [reply.id, undefined],
      [reply.id, { seen: "yes" }],
      [root.id, { status: "done" }],
    ]);

    await bo
      .as("open")
      .write(`/messages/${root.id}/labels`, { set: { status: "open" } });
    expect(await pull()).toEqual([]);
    await ada.write(`/messages/${root.id}/labels`, { unset: ["status"] });
    expect((await pull()).map((match) => match.event.payload.unset)).toEqual([
      ["status"],
    ]);
  });

  test("what the board notes for itself never reaches a client, a delete and a redaction scrub it, and older rows and an import read on without it", async () => {
    const h = stage.board();
    const ada = h.client("token-ada");
    const bo = h.client("token-bo");
    const start = await ada.head();
    const relabeled = async (secret: string): Promise<WireMessage> => {
      const message = await ada.say("dev", "labeled");
      for (const status of [secret, "done"]) {
        await ada.write(`/messages/${message.id}/labels`, { set: { status } });
      }
      return message;
    };
    const deleted = await relabeled("secret-deleted");
    const redacted = await relabeled("secret-redacted");
    await relabeled("kept");
    const { task } = await ada.write<{ task: WireMessage }>(
      "/tasks",
      { channel: "dev", text: "for @[vercel:user:bo]" },
      201,
    );
    await bo.write("/watchers", {
      watch: { all: { tail: "dev --label status" } },
    });
    await relabeled("watched");

    const stored = journalText(h.storage);
    expect(stored).toContain('"was":{"status":"secret-deleted"}');
    expect(stored).toContain('"mentions":["vercel:user:bo"]');
    const wire = [
      await bo.get("/events", { after: start, all: true }),
      await bo.get("/events", { last: 100, all: true }),
      await bo.get("/watchers/matches", { limit: 50 }),
      await bo.get("/me/inbox"),
      await bo.get("/me/inbox/events", { after: "0" }),
    ];
    for (const reply of wire) {
      expect(reply.status).toBe(200);
      expect(reply.text).not.toContain('"was"');
      expect(reply.text).not.toContain('"mentions"');
    }
    const history = await bo.drain(start);
    const created = history.events.find((one) => one.type === "task.created");
    expect(created?.message?.id).toBe(task.id);
    expect(created?.payload).not.toHaveProperty("mentions");
    // Kept in the log, it still tells bo of the mention.
    expect(wire[3]?.text).toContain(task.id);

    await ada.write(`/messages/${deleted.id}/delete`);
    for (const id of [redacted.id, task.id]) {
      const reply = await admin(h.storage, `/messages/${id}/redact`, "{}");
      expect(reply.status).toBe(200);
    }
    const scrubbed = journalText(h.storage);
    expect(scrubbed).not.toContain("secret-");
    expect(scrubbed).not.toContain('"vercel:user:bo"]');
    expect(scrubbed).toContain('"was":{"status":"kept"}');
    expect(
      (await bo.drain(start, { label: "status=secret-deleted" })).events,
    ).toEqual([]);

    // A row from before the note was kept matches as the message stands now.
    h.storage.sql.exec(
      "UPDATE journal SET payload = json_remove(payload, '$.was') WHERE type = 'labels.changed'",
    );
    expect((await bo.drain(start, { label: "status=kept" })).events).toEqual(
      [],
    );
    expect(
      typesOf((await bo.drain(start, { label: "status=done" })).events),
    ).toContain("labels.changed");

    const dump = await admin(h.storage, "/export");
    expect(dump.status).toBe(200);
    const lines = await dump.text();
    expect(lines).not.toContain('"was"');
    const copy = stage.board();
    expect((await admin(copy.storage, "/import", lines)).status).toBe(200);
    const reader = copy.client("token-bo");
    const [last] = (await reader.channel("dev")).messages.slice(-1);
    if (last === undefined) throw new Error("the import carried no message");
    const head = await reader.head();
    await copy
      .client("token-ada")
      .write(`/messages/${last.id}/labels`, { set: { status: "reopened" } });
    expect(
      typesOf((await reader.drain(head, { label: "status=done" })).events),
    ).toEqual(["labels.changed"]);
  });
});
