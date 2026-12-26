import { describe, expect, test } from "bun:test";
import {
  guardJsonBytes,
  jsonBytes,
  mergeLabels,
  orderReplies,
  parseMessageRef,
  PAYLOAD_LIMIT_BYTES,
  rowToMessage,
} from "./messages.ts";
import type { AuthorBlob } from "./types.ts";
import type { SqlRow } from "../storage/interface.ts";

const AUTHOR: AuthorBlob = {
  by: { actor: "ada", principal: "prj_1", profile: null },
  view: {
    kind: "person",
    handle: "ada",
    name: "Ada",
    avatar: null,
  },
};

function messageRow(overrides: Partial<SqlRow> = {}): SqlRow {
  return {
    id: 5,
    channel: "dev",
    thread: 5,
    parent: null,
    after: null,
    reply_to: null,
    client: null,
    author: JSON.stringify(AUTHOR),
    text: "hello",
    labels: JSON.stringify({ triage: "", n: "ready" }),
    reactions: JSON.stringify({ "👍": ["ada"] }),
    origin: null,
    from_key: null,
    no_sync: 0,
    version: 1,
    revision: 1,
    deleted: 0,
    edited_at: null,
    created_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("row to message view", () => {
  test("a root row maps with null re and null replyTo, labels and reactions decoded", () => {
    const view = rowToMessage(messageRow());
    expect(view).toMatchObject({
      ok: true,
      value: {
        id: "5",
        channel: "dev",
        text: "hello",
        re: null,
        replyTo: null,
        thread: "5",
        labels: { triage: "", n: "ready" },
        reactions: { "👍": ["ada"] },
        noSync: false,
        from: null,
        deleted: false,
        version: 1,
        revision: 1,
        editedAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    });
    if (!view.ok) return;
    expect(view.value.author).toEqual(AUTHOR.view);
    expect(view.value.by).toEqual(AUTHOR.by);
    expect(view.value.blocks).toEqual([]);
    expect(view.value.links).toEqual([]);
    expect(view.value.undelivered).toEqual({});
  });

  test("a reply row maps re to its thread and replyTo to its stored reply target", () => {
    const view = rowToMessage(
      messageRow({ id: 6, thread: 5, parent: 5, after: null, reply_to: null }),
    );
    expect(view).toMatchObject({
      ok: true,
      value: { id: "6", re: "5", replyTo: null, thread: "5" },
    });
    const nested = rowToMessage(
      messageRow({ id: 7, thread: 5, parent: 6, after: 6, reply_to: 6 }),
    );
    expect(nested).toMatchObject({
      ok: true,
      value: { re: "5", replyTo: "6" },
    });
    // replyTo comes from reply_to, independently of the parent/after order.
    const answeringEarlier = rowToMessage(
      messageRow({ id: 8, thread: 5, parent: 7, after: 7, reply_to: 6 }),
    );
    expect(answeringEarlier).toMatchObject({
      ok: true,
      value: { re: "5", replyTo: "6" },
    });
    // A stored target equal to the thread root still reads as a direct reply.
    const rootTarget = rowToMessage(
      messageRow({ id: 9, thread: 5, parent: 8, after: 8, reply_to: 5 }),
    );
    expect(rootTarget).toMatchObject({
      ok: true,
      value: { re: "5", replyTo: null },
    });
  });

  test("a tombstone stays readable with text, labels, and reactions blanked", () => {
    const view = rowToMessage(
      messageRow({
        deleted: 1,
        text: "gone soon",
        labels: JSON.stringify({ triage: "secret" }),
        reactions: JSON.stringify({ "👍": ["ada"] }),
        no_sync: 1,
      }),
    );
    expect(view).toMatchObject({
      ok: true,
      value: {
        deleted: true,
        text: "",
        labels: {},
        reactions: {},
        blocks: [],
        noSync: true,
      },
    });
  });

  test("a tombstone blanks content, tolerates legacy malformed columns, and keeps origin for sync", () => {
    const origin = {
      channel: "slk:C1",
      thread: "slk:T1",
      subthread: null,
      message: "slk:M1",
    };
    const view = rowToMessage(
      messageRow({
        deleted: 1,
        text: "gone soon",
        labels: "{not json",
        reactions: "not json either",
        origin: JSON.stringify(origin),
      }),
    );
    expect(view).toMatchObject({
      ok: true,
      value: {
        deleted: true,
        text: "",
        labels: {},
        reactions: {},
        origin,
      },
    });
  });

  test("a corrupt row answers not-found instead of throwing or poisoning neighbors", () => {
    for (const column of ["author", "labels", "reactions"]) {
      const broken = rowToMessage(messageRow({ [column]: "{not json" }));
      expect(broken).toEqual({ ok: false, code: "not_found" });
    }
    expect(rowToMessage(messageRow({ labels: '"a string"' }))).toEqual({
      ok: false,
      code: "not_found",
    });
    expect(rowToMessage(messageRow({ author: '{"by": 4}' }))).toEqual({
      ok: false,
      code: "not_found",
    });
    expect(rowToMessage(messageRow({ origin: "null" })).ok).toBe(true);
  });
});

describe("reply order", () => {
  test("walks the after chain from the null slot", () => {
    const ordered = orderReplies([
      { id: 9, after: 8 },
      { id: 6, after: null },
      { id: 8, after: 6 },
    ]);
    expect(ordered.map((reply) => reply.id)).toEqual([6, 8, 9]);
  });

  test("a reply whose predecessor is missing answers at the end, in id order", () => {
    const ordered = orderReplies([
      { id: 9, after: 42 },
      { id: 6, after: null },
    ]);
    expect(ordered.map((reply) => reply.id)).toEqual([6, 9]);
  });
});

describe("label merge", () => {
  test("set adds and overwrites, unset removes, keys stay sorted", () => {
    expect(
      mergeLabels(
        { b: "2", a: "1" },
        { set: { c: "3", a: "9" }, unset: ["b"] },
      ),
    ).toEqual({ a: "9", c: "3" });
    expect(
      mergeLabels({ a: "1" }, { set: null, unset: ["a", "gone"] }),
    ).toEqual({});
    expect(mergeLabels({ b: "2", a: "1" }, {})).toEqual({ a: "1", b: "2" });
  });
});

describe("the payload size guard", () => {
  test("an oversized payload answers the typed refusal, under the engine's cap", () => {
    const limit = PAYLOAD_LIMIT_BYTES;
    expect(limit).toBeLessThan(8 * 1024 * 1024);
    const oversized = guardJsonBytes({ text: "a".repeat(limit + 1024) });
    expect(oversized).toMatchObject({ code: "too_large" });
    if (oversized && oversized.code === "too_large") {
      expect(oversized.bytes).toBeGreaterThan(oversized.limit);
      expect(oversized.limit).toBe(limit);
    }
  });

  test("a payload just under the cap passes untouched", () => {
    const value = { text: "a".repeat(PAYLOAD_LIMIT_BYTES - 4096) };
    expect(guardJsonBytes(value)).toBeNull();
    expect(jsonBytes(value)).toBeLessThanOrEqual(PAYLOAD_LIMIT_BYTES);
  });

  test("byte length counts UTF-8, not code units", () => {
    // 界 is three bytes in UTF-8; 😀 is four.
    expect(jsonBytes("界")).toBe(5); // JSON quotes add two
    expect(jsonBytes("😀")).toBe(6);
  });
});

describe("message refs", () => {
  test("only the canonical decimal form parses", () => {
    expect(parseMessageRef("0")).toBe(0);
    expect(parseMessageRef("7")).toBe(7);
    expect(parseMessageRef("1200")).toBe(1200);
    expect(parseMessageRef("07")).toBeNull();
    expect(parseMessageRef("00")).toBeNull();
    expect(parseMessageRef("")).toBeNull();
    expect(parseMessageRef("7 ")).toBeNull();
    expect(parseMessageRef("-7")).toBeNull();
    expect(parseMessageRef("7.0")).toBeNull();
    expect(parseMessageRef("1e3")).toBeNull();
  });

  test("a value past the safe-integer range names no message", () => {
    expect(parseMessageRef(String(Number.MAX_SAFE_INTEGER))).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect(parseMessageRef("9007199254740992")).toBeNull();
    expect(parseMessageRef("9007199254740993")).toBeNull();
    expect(parseMessageRef("9".repeat(400))).toBeNull();
  });
});
