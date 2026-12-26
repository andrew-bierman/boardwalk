import { describe, expect, test } from "bun:test";
import { board, type VerifiedCaller } from "@vercel/board";
import { FULL_ACCESS } from "@vercel/board/access";
import { createBackend } from "../src/backend.ts";
import { rowToMessage } from "../src/model/messages.ts";
import type { SqlRow } from "../src/storage/interface.ts";
import { ShimStorage } from "../src/storage/shim.ts";

/**
 * A delete must not leave the message's body, labels, or reactions readable
 * anywhere: the stored messages row and message.posted journal payload are
 * erased inside the delete transaction, and every read path (/events, watchers,
 * rowToMessage) answers the blanked tombstone.
 */

const SECRET_TEXT = "SECRET_S5_BODY_ALPHA";
const SECRET_LABEL = "SECRET_S5_LABEL";
const SECRET_EMOJI = "secret_s5_emoji";

const callerFor = (
  principal: string,
  actorId: string,
  handle: string,
): VerifiedCaller => ({
  identity: {
    principal: {
      id: principal,
      kind: "deployment",
      handle,
      expiresAt: null,
      access: FULL_ACCESS,
    },
    author: { actor: actorId, principal, profile: null },
    actor: {
      id: actorId,
      kind: "agent",
      handle,
      name: handle,
      avatar: null,
    },
  },
  origin: {},
});

const ada = (): VerifiedCaller => callerFor("prj_run", "agent:ada", "ada");

const signal = (): AbortSignal => new AbortController().signal;

interface Rows {
  messages: SqlRow[];
  journal: SqlRow[];
}

function storedRows(storage: ShimStorage): Rows {
  return {
    messages: storage.sql.exec("SELECT * FROM messages").toArray(),
    journal: storage.sql
      .exec("SELECT seq, type, payload FROM journal ORDER BY seq")
      .toArray(),
  };
}

function postedPayload(rows: Rows): Record<string, unknown> {
  const row = rows.journal.find((one) => one.type === "message.posted");
  if (!row || typeof row.payload !== "string")
    throw new Error("expected one stored message.posted journal row");
  return JSON.parse(row.payload) as Record<string, unknown>;
}

interface EventItem {
  type: string;
  payload: Record<string, unknown>;
  message?: {
    id: string;
    deleted?: boolean;
    text?: string;
    labels?: Record<string, string>;
    reactions?: Record<string, string[]>;
  };
}

interface EventsBody {
  events: EventItem[];
  cursor?: string;
}

type TestBackend = ReturnType<typeof createBackend>;

async function fetchEvents(
  backend: TestBackend,
  query: string,
): Promise<{ status: number; raw: string; body: EventsBody }> {
  const team = board({
    backend,
    url: "https://board.test",
    authenticate: (request) =>
      request.headers.get("authorization") === "Bearer secret"
        ? { id: "vercel:user:alice", kind: "person", handle: "alice" }
        : new Response("unauthorized", { status: 401 }),
  });
  const response = await team.fetch(
    new Request(`https://board.test/events${query}`, {
      headers: { authorization: "Bearer secret" },
    }),
  );
  const raw = await response.text();
  return { status: response.status, raw, body: JSON.parse(raw) as EventsBody };
}

function expectNoSecret(serialized: string): void {
  expect(serialized).not.toContain(SECRET_TEXT);
  expect(serialized).not.toContain(SECRET_LABEL);
  expect(serialized).not.toContain(SECRET_EMOJI);
}

function expectBlankEvent(event: EventItem, id: string): void {
  expect(event.message?.id).toBe(id);
  expect(event.message?.deleted).toBe(true);
  expect(event.message?.text).toBe("");
  expect(event.message?.labels).toEqual({});
  expect(event.message?.reactions).toEqual({});
  if (Object.hasOwn(event.payload, "text")) expect(event.payload.text).toBe("");
  if (Object.hasOwn(event.payload, "labels"))
    expect(event.payload.labels).toEqual({});
  if (Object.hasOwn(event.payload, "set"))
    expect(event.payload.set).toEqual({});
  if (Object.hasOwn(event.payload, "emoji"))
    expect(event.payload.emoji).toBe("");
}

describe("deleted message redaction", () => {
  test("delete erases stored message text/labels/reactions and redacts the journal message.posted payload while GET /events and watcher reads stay blank", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const backend = createBackend({ storage });
      const caller = ada();

      // Register a watcher that tails the channel before the message lands, so
      // its match queue holds the original message.posted event.
      await backend.register(
        caller,
        { watch: { allDev: { tail: "dev" } } },
        signal(),
      );

      const posted = await backend.post(
        caller,
        {
          channel: "dev",
          text: SECRET_TEXT,
          labels: { triage: SECRET_LABEL },
        },
        signal(),
      );
      const id = posted.message.id;
      await backend.react(caller, { id, emoji: SECRET_EMOJI }, signal());

      const before = storedRows(storage);
      expect(before.messages[0]?.text).toBe(SECRET_TEXT);
      expect(String(before.messages[0]?.labels)).toContain(SECRET_LABEL);
      expect(String(before.messages[0]?.reactions)).toContain(SECRET_EMOJI);
      const beforePosted = postedPayload(before);
      expect(beforePosted.text).toBe(SECRET_TEXT);
      expect(beforePosted.labels).toEqual({ triage: SECRET_LABEL });

      await backend.delete(caller, { id }, signal());

      // Stored rows: the message row and the original message.posted payload
      // no longer carry the deleted content.
      const after = storedRows(storage);
      expect(after.messages).toHaveLength(1);
      expect(after.messages[0]).toMatchObject({
        id: Number(id),
        text: "",
        labels: "{}",
        reactions: "{}",
        deleted: 1,
      });
      const afterPosted = postedPayload(after);
      expect(afterPosted.text).toBe("");
      expect(afterPosted.labels).toEqual({});
      for (const row of after.journal) {
        const serialized = JSON.stringify(row.payload);
        expect(serialized).not.toContain(SECRET_TEXT);
        expect(serialized).not.toContain(SECRET_LABEL);
        expect(serialized).not.toContain(SECRET_EMOJI);
      }

      // rowToMessage over the stored row reads as a blanked tombstone.
      const view = rowToMessage(after.messages[0]!);
      expect(view.ok).toBe(true);
      if (!view.ok) throw new Error("deleted stored row must decode");
      expect(view.value.deleted).toBe(true);
      expect(view.value.text).toBe("");
      expect(view.value.labels).toEqual({});
      expect(view.value.reactions).toEqual({});

      // GET /events: the real HTTP board surface over this backend must not
      // leak the deleted text, labels, or reactions in the response body.
      const team = board({
        backend,
        url: "https://board.test",
        authenticate: (request) =>
          request.headers.get("authorization") === "Bearer secret"
            ? { id: "vercel:user:alice", kind: "person", handle: "alice" }
            : new Response("unauthorized", { status: 401 }),
      });
      const response = await team.fetch(
        new Request("https://board.test/events?after=0", {
          headers: { authorization: "Bearer secret" },
        }),
      );
      expect(response.status).toBe(200);
      const rawEvents = await response.text();
      expect(rawEvents).not.toContain(SECRET_TEXT);
      expect(rawEvents).not.toContain(SECRET_LABEL);
      expect(rawEvents).not.toContain(SECRET_EMOJI);
      const events = JSON.parse(rawEvents) as {
        events: Array<{
          type: string;
          payload: Record<string, unknown>;
          message?: {
            id: string;
            deleted?: boolean;
            text?: string;
            labels?: Record<string, string>;
            reactions?: Record<string, string[]>;
          };
        }>;
      };
      const postedEvent = events.events.find(
        (event) => event.type === "message.posted" && event.message?.id === id,
      );
      if (!postedEvent) throw new Error("expected message.posted in /events");
      expect(postedEvent.payload.text).toBe("");
      expect(postedEvent.payload.labels).toEqual({});
      expect(postedEvent.message?.deleted).toBe(true);
      expect(postedEvent.message?.text).toBe("");
      expect(postedEvent.message?.labels).toEqual({});
      expect(postedEvent.message?.reactions).toEqual({});

      // Watcher reads: the queued match must similarly carry only the blanked
      // tombstone and redacted payload.
      const pulled = await backend.matches(caller, { wait: 0 }, signal());
      const match = pulled.matches.find(
        (one) =>
          one.event.type === "message.posted" &&
          (one.event.message as { id?: string } | undefined)?.id === id,
      );
      if (!match) throw new Error("expected a watcher match for the post");
      expect(JSON.stringify(pulled)).not.toContain(SECRET_TEXT);
      expect(JSON.stringify(pulled)).not.toContain(SECRET_LABEL);
      expect(JSON.stringify(pulled)).not.toContain(SECRET_EMOJI);
      const matchedMessage = match.event.message as {
        deleted?: boolean;
        text?: string;
        labels?: Record<string, string>;
        reactions?: Record<string, string[]>;
      };
      expect(matchedMessage.deleted).toBe(true);
      expect(matchedMessage.text).toBe("");
      expect(matchedMessage.labels).toEqual({});
      expect(matchedMessage.reactions).toEqual({});
      const matchPayload = match.event.payload as Record<string, unknown>;
      expect(matchPayload.text).toBe("");
      expect(matchPayload.labels).toEqual({});
    } finally {
      storage.close();
    }
  });

  test("already-deleted stored rows and journal payloads are blanked on read even when legacy columns still hold the body", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const backend = createBackend({ storage });
      const caller = ada();
      await backend.register(
        caller,
        { watch: { allDev: { tail: "dev" } } },
        signal(),
      );
      const posted = await backend.post(
        caller,
        {
          channel: "dev",
          text: SECRET_TEXT,
          labels: { triage: SECRET_LABEL },
        },
        signal(),
      );
      const id = posted.message.id;
      await backend.react(caller, { id, emoji: SECRET_EMOJI }, signal());
      const originalPosted = postedPayload(storedRows(storage));

      await backend.delete(caller, { id }, signal());

      // Simulate a row and journal written before the delete-time erase: a
      // deleted tombstone whose stored columns still carry the original body.
      storage.sql.exec(
        "UPDATE messages SET text = ?, labels = ?, reactions = ? WHERE id = ?",
        SECRET_TEXT,
        JSON.stringify({ triage: SECRET_LABEL }),
        JSON.stringify({ [SECRET_EMOJI]: ["agent:ada"] }),
        Number(id),
      );
      storage.sql.exec(
        "UPDATE journal SET payload = ? WHERE type = 'message.posted'",
        JSON.stringify(originalPosted),
      );

      const legacy = storedRows(storage);
      expect(legacy.messages[0]?.deleted).toBe(1);
      expect(legacy.messages[0]?.text).toBe(SECRET_TEXT);

      // rowToMessage blanks a deleted row on its own, regardless of its
      // stored columns.
      const view = rowToMessage(legacy.messages[0]!);
      if (!view.ok) throw new Error("deleted stored row must decode");
      expect(view.value.deleted).toBe(true);
      expect(view.value.text).toBe("");
      expect(view.value.labels).toEqual({});
      expect(view.value.reactions).toEqual({});

      // /events blanks both the event view and its payload for that row.
      const team = board({
        backend,
        url: "https://board.test",
        authenticate: (request) =>
          request.headers.get("authorization") === "Bearer secret"
            ? { id: "vercel:user:alice", kind: "person", handle: "alice" }
            : new Response("unauthorized", { status: 401 }),
      });
      const response = await team.fetch(
        new Request("https://board.test/events?after=0", {
          headers: { authorization: "Bearer secret" },
        }),
      );
      expect(response.status).toBe(200);
      const rawEvents = await response.text();
      expect(rawEvents).not.toContain(SECRET_TEXT);
      expect(rawEvents).not.toContain(SECRET_LABEL);
      expect(rawEvents).not.toContain(SECRET_EMOJI);
      const events = JSON.parse(rawEvents) as {
        events: Array<{
          type: string;
          payload: Record<string, unknown>;
          message?: {
            id: string;
            deleted?: boolean;
            text?: string;
            labels?: Record<string, string>;
            reactions?: Record<string, string[]>;
          };
        }>;
      };
      const postedEvent = events.events.find(
        (event) => event.type === "message.posted" && event.message?.id === id,
      );
      if (!postedEvent) throw new Error("expected message.posted in /events");
      expect(postedEvent.payload.text).toBe("");
      expect(postedEvent.payload.labels).toEqual({});
      expect(postedEvent.message?.deleted).toBe(true);
      expect(postedEvent.message?.text).toBe("");
      expect(postedEvent.message?.labels).toEqual({});
      expect(postedEvent.message?.reactions).toEqual({});

      // Watcher reads likewise blank the tombstone view and payload.
      const pulled = await backend.matches(caller, { wait: 0 }, signal());
      expect(JSON.stringify(pulled)).not.toContain(SECRET_TEXT);
      expect(JSON.stringify(pulled)).not.toContain(SECRET_LABEL);
      expect(JSON.stringify(pulled)).not.toContain(SECRET_EMOJI);
      const match = pulled.matches.find(
        (one) =>
          one.event.type === "message.posted" &&
          (one.event.message as { id?: string } | undefined)?.id === id,
      );
      if (!match) throw new Error("expected a watcher match for the post");
      const matchedMessage = match.event.message as {
        deleted?: boolean;
        text?: string;
        labels?: Record<string, string>;
        reactions?: Record<string, string[]>;
      };
      expect(matchedMessage.deleted).toBe(true);
      expect(matchedMessage.text).toBe("");
      expect(matchedMessage.labels).toEqual({});
      expect(matchedMessage.reactions).toEqual({});
      const matchPayload = match.event.payload as Record<string, unknown>;
      expect(matchPayload.text).toBe("");
      expect(matchPayload.labels).toEqual({});
    } finally {
      storage.close();
    }
  });

  test("delete scrubs edited text, label changes, reactions, journal payloads, and FTS rows across event query variants and watcher reads", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const backend = createBackend({ storage });
      const caller = ada();
      await backend.register(
        caller,
        { watch: { allDev: { tail: "dev" } } },
        signal(),
      );
      const posted = await backend.post(
        caller,
        {
          channel: "dev",
          text: SECRET_TEXT,
          labels: { triage: SECRET_LABEL },
        },
        signal(),
      );
      const id = posted.message.id;
      await backend.edit(
        caller,
        { id, text: `${SECRET_TEXT}_EDITED` },
        signal(),
      );
      await backend.label(
        caller,
        { id, set: { triage: SECRET_LABEL, area: SECRET_LABEL } },
        signal(),
      );
      await backend.react(caller, { id, emoji: SECRET_EMOJI }, signal());

      const before = storedRows(storage);
      expect(before.journal.map((row) => row.type)).toEqual(
        expect.arrayContaining([
          "message.posted",
          "message.edited",
          "labels.changed",
          "reaction.added",
        ]),
      );
      expect(JSON.stringify(before.journal)).toContain(SECRET_TEXT);
      expect(JSON.stringify(before.journal)).toContain(SECRET_LABEL);
      expect(JSON.stringify(before.journal)).toContain(SECRET_EMOJI);
      const ftsBefore = storage.sql
        .exec("SELECT rowid, text FROM messages_fts")
        .toArray();
      expect(JSON.stringify(ftsBefore)).toContain(SECRET_TEXT.toLowerCase());

      await backend.delete(caller, { id }, signal());

      const after = storedRows(storage);
      expect(after.messages).toHaveLength(1);
      expect(after.messages[0]).toMatchObject({
        id: Number(id),
        text: "",
        labels: "{}",
        reactions: "{}",
        deleted: 1,
      });
      expectNoSecret(JSON.stringify(after.journal));
      const ftsAfter = storage.sql
        .exec("SELECT rowid, text FROM messages_fts")
        .toArray();
      expect(ftsAfter.some((row) => Number(row.rowid) === Number(id))).toBe(
        false,
      );
      expectNoSecret(JSON.stringify(ftsAfter));

      for (const query of ["?after=0", "?after=0&all=1", "?last=100"]) {
        const { status, raw, body } = await fetchEvents(backend, query);
        expect(status).toBe(200);
        expectNoSecret(raw);
        const postedEvent = body.events.find(
          (event) =>
            event.type === "message.posted" && event.message?.id === id,
        );
        if (!postedEvent)
          throw new Error(`expected message.posted in /events${query}`);
        expectBlankEvent(postedEvent, id);
        for (const event of body.events) {
          if (event.message?.id === id) expectBlankEvent(event, id);
          if (event.type === "message.edited") {
            expect(event.payload.text).toBe("");
          }
          if (event.type === "labels.changed") {
            expect(event.payload.set).toEqual({});
          }
          if (event.type === "reaction.added") {
            expect(event.payload.emoji).toBe("");
          }
        }
      }

      const filtered = await fetchEvents(
        backend,
        `?after=0&text=${encodeURIComponent(SECRET_TEXT)}`,
      );
      expect(filtered.status).toBe(200);
      expectNoSecret(filtered.raw);
      expect(filtered.body.events).toEqual([]);

      const pulled = await backend.matches(caller, { wait: 0 }, signal());
      expectNoSecret(JSON.stringify(pulled));
      const matches = pulled.matches.filter(
        (one) =>
          one.event.type === "message.posted" &&
          (one.event.message as { id?: string } | undefined)?.id === id,
      );
      expect(matches.length).toBeGreaterThan(0);
      for (const match of matches) {
        expectBlankEvent(match.event as unknown as EventItem, id);
      }
      const view = rowToMessage(after.messages[0]!);
      if (!view.ok) throw new Error("deleted stored row must decode");
      expect(view.value.text).toBe("");
      expect(view.value.labels).toEqual({});
      expect(view.value.reactions).toEqual({});
    } finally {
      storage.close();
    }
  });

  test("legacy deleted rows with restored secret journal payloads stay redacted across /events variants and secret-filtered watchers", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const backend = createBackend({ storage });
      const caller = ada();
      await backend.register(
        caller,
        {
          watch: {
            allDev: { tail: "dev" },
            secretText: { tail: `dev --text ${SECRET_TEXT}` },
          },
        },
        signal(),
      );
      const posted = await backend.post(
        caller,
        {
          channel: "dev",
          text: SECRET_TEXT,
          labels: { triage: SECRET_LABEL },
        },
        signal(),
      );
      const id = posted.message.id;
      await backend.edit(
        caller,
        { id, text: `${SECRET_TEXT}_EDITED` },
        signal(),
      );
      await backend.label(
        caller,
        { id, set: { triage: SECRET_LABEL, area: SECRET_LABEL } },
        signal(),
      );
      await backend.react(caller, { id, emoji: SECRET_EMOJI }, signal());
      const originalJournal = storedRows(storage).journal;

      await backend.delete(caller, { id }, signal());

      // Simulate a row deleted before the fix: the tombstone still holds its
      // original body in the message columns and every journal payload.
      storage.sql.exec(
        "UPDATE messages SET text = ?, labels = ?, reactions = ? WHERE id = ?",
        SECRET_TEXT,
        JSON.stringify({ triage: SECRET_LABEL }),
        JSON.stringify({ [SECRET_EMOJI]: ["agent:ada"] }),
        Number(id),
      );
      for (const row of originalJournal) {
        if (typeof row.payload !== "string") continue;
        if (
          !row.payload.includes(SECRET_TEXT) &&
          !row.payload.includes(SECRET_LABEL) &&
          !row.payload.includes(SECRET_EMOJI)
        )
          continue;
        storage.sql.exec(
          "UPDATE journal SET payload = ? WHERE seq = ?",
          row.payload,
          Number(row.seq),
        );
      }

      const legacy = storedRows(storage);
      expect(legacy.messages[0]?.deleted).toBe(1);
      expect(legacy.messages[0]?.text).toBe(SECRET_TEXT);
      expect(JSON.stringify(legacy.journal)).toContain(SECRET_TEXT);
      expect(JSON.stringify(legacy.journal)).toContain(SECRET_LABEL);
      expect(JSON.stringify(legacy.journal)).toContain(SECRET_EMOJI);

      const view = rowToMessage(legacy.messages[0]!);
      if (!view.ok) throw new Error("legacy deleted stored row must decode");
      expect(view.value.deleted).toBe(true);
      expect(view.value.text).toBe("");
      expect(view.value.labels).toEqual({});
      expect(view.value.reactions).toEqual({});

      for (const query of ["?after=0", "?after=0&all=1", "?last=100"]) {
        const { status, raw, body } = await fetchEvents(backend, query);
        expect(status).toBe(200);
        expectNoSecret(raw);
        const postedEvent = body.events.find(
          (event) =>
            event.type === "message.posted" && event.message?.id === id,
        );
        if (!postedEvent)
          throw new Error(`expected message.posted in /events${query}`);
        expectBlankEvent(postedEvent, id);
        for (const event of body.events) {
          if (event.message?.id === id) expectBlankEvent(event, id);
        }
      }

      for (const query of [
        `?after=0&text=${encodeURIComponent(SECRET_TEXT)}`,
        `?after=0&label=triage=${encodeURIComponent(SECRET_LABEL)}`,
        "?after=0&mentions=@ada",
      ]) {
        const { status, raw, body } = await fetchEvents(backend, query);
        expect(status).toBe(200);
        expectNoSecret(raw);
        for (const event of body.events) {
          if (event.message?.id === id) expectBlankEvent(event, id);
        }
      }

      const pulled = await backend.matches(caller, { wait: 0 }, signal());
      expectNoSecret(JSON.stringify(pulled));
      const postedMatch = pulled.matches.find(
        (one) =>
          one.event.type === "message.posted" &&
          (one.event.message as { id?: string } | undefined)?.id === id,
      );
      if (!postedMatch)
        throw new Error("expected a watcher match for the post");
      expectBlankEvent(postedMatch.event as unknown as EventItem, id);

      // A watcher first registered after the legacy tombstone exists must not
      // match the restored columns through a secret text or label filter.
      const lateWatcher = callerFor("prj_watch", "agent:watch", "watch");
      await backend.register(
        lateWatcher,
        {
          watch: {
            secretText: { tail: `dev --text ${SECRET_TEXT}` },
            secretLabel: {
              tail: `dev --label triage=${SECRET_LABEL}`,
            },
          },
        },
        signal(),
      );
      const latePulled = await backend.matches(
        lateWatcher,
        { wait: 0 },
        signal(),
      );
      expect(latePulled.matches).toEqual([]);
      expectNoSecret(JSON.stringify(latePulled));
    } finally {
      storage.close();
    }
  });

  test("deleting an already-deleted legacy row scrubs its stored body and journal payloads idempotently", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const backend = createBackend({ storage });
      const caller = ada();
      await backend.register(
        caller,
        { watch: { allDev: { tail: "dev" } } },
        signal(),
      );
      const posted = await backend.post(
        caller,
        {
          channel: "dev",
          text: SECRET_TEXT,
          labels: { triage: SECRET_LABEL },
        },
        signal(),
      );
      const id = posted.message.id;
      await backend.edit(
        caller,
        { id, text: `${SECRET_TEXT}_EDITED` },
        signal(),
      );
      await backend.label(
        caller,
        { id, set: { triage: SECRET_LABEL, area: SECRET_LABEL } },
        signal(),
      );
      await backend.react(caller, { id, emoji: SECRET_EMOJI }, signal());
      const originalJournal = storedRows(storage).journal;

      await backend.delete(caller, { id }, signal());
      const afterFirstDelete = storedRows(storage);
      const firstRevision = afterFirstDelete.messages[0]?.revision;
      const firstJournalLength = afterFirstDelete.journal.length;

      // Simulate a tombstone written before delete-time scrubbing: deleted = 1
      // while the raw columns and journal payloads still hold the body.
      storage.sql.exec(
        "UPDATE messages SET text = ?, labels = ?, reactions = ? WHERE id = ?",
        SECRET_TEXT,
        JSON.stringify({ triage: SECRET_LABEL }),
        JSON.stringify({ [SECRET_EMOJI]: ["agent:ada"] }),
        Number(id),
      );
      for (const row of originalJournal) {
        if (typeof row.payload !== "string") continue;
        if (
          !row.payload.includes(SECRET_TEXT) &&
          !row.payload.includes(SECRET_LABEL) &&
          !row.payload.includes(SECRET_EMOJI)
        )
          continue;
        storage.sql.exec(
          "UPDATE journal SET payload = ? WHERE seq = ?",
          row.payload,
          Number(row.seq),
        );
      }
      const legacy = storedRows(storage);
      expect(legacy.messages[0]?.deleted).toBe(1);
      expect(legacy.messages[0]?.text).toBe(SECRET_TEXT);
      expect(JSON.stringify(legacy.journal)).toContain(SECRET_TEXT);

      await backend.delete(caller, { id }, signal());

      const after = storedRows(storage);
      expect(after.messages).toHaveLength(1);
      expect(after.messages[0]).toMatchObject({
        id: Number(id),
        text: "",
        labels: "{}",
        reactions: "{}",
        deleted: 1,
      });
      expect(after.messages[0]?.revision).toBe(firstRevision);
      expect(after.journal).toHaveLength(firstJournalLength);
      expectNoSecret(JSON.stringify(after.journal));

      const view = rowToMessage(after.messages[0]!);
      if (!view.ok) throw new Error("deleted stored row must decode");
      expect(view.value.deleted).toBe(true);
      expect(view.value.text).toBe("");
      expect(view.value.labels).toEqual({});
      expect(view.value.reactions).toEqual({});

      const events = await fetchEvents(backend, "?after=0&all=1");
      expect(events.status).toBe(200);
      expectNoSecret(events.raw);
      const pulled = await backend.matches(caller, { wait: 0 }, signal());
      expectNoSecret(JSON.stringify(pulled));
    } finally {
      storage.close();
    }
  });
});
