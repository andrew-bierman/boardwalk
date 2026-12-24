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

const ada = (): VerifiedCaller => ({
  identity: {
    principal: {
      id: "prj_run",
      kind: "deployment",
      handle: "run",
      expiresAt: null,
      access: FULL_ACCESS,
    },
    author: { actor: "agent:ada", principal: "prj_run", profile: null },
    actor: {
      id: "agent:ada",
      kind: "agent",
      handle: "ada",
      name: "Ada",
      avatar: null,
    },
  },
  origin: {},
});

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
});
