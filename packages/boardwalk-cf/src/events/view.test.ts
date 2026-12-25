import { describe, expect, test } from "bun:test";
import { createLabels } from "../model/labels.ts";
import { messageRef } from "../model/messages.ts";
import type { BoardLabels, JsonValue } from "../model/types.ts";
import { boardEventView, toViewPayload } from "./view.ts";

describe("toViewPayload", () => {
  test("non-object payloads collapse to an empty view", () => {
    const payloads: JsonValue[] = [
      null,
      0,
      42,
      "",
      "text",
      true,
      false,
      [],
      [1, "two", null],
    ];
    for (const payload of payloads) {
      expect(toViewPayload(payload)).toEqual({});
      expect(toViewPayload(payload, true)).toEqual({});
    }
  });

  test("strips a claim token and keeps the rest of the view", () => {
    expect(
      toViewPayload({ token: "secret-claim-token", text: "hello", id: 7 }),
    ).toEqual({ text: "hello", id: messageRef(7) });
    expect(toViewPayload({ token: "only-a-token" })).toEqual({});
  });

  test("redacts deleted-message fields without mutating the input", () => {
    const payload: { [key: string]: JsonValue } = {
      token: "secret-claim-token",
      id: 41,
      re: "other-message",
      text: "secret text",
      emoji: ":wave:",
      actor: "ada",
      labels: { triage: "urgent", "bc.secret": "1", "board.task": "ready" },
      set: { triage: "secret value" },
      unset: ["secret-name"],
      by: { actor: "ada", principal: "prj_1", profile: null },
      from: "slack:secret-source",
      result: { ok: true },
      reason: "lease expired",
      kind: "claim",
      origin: { adapter: "slack", ref: "C1/123" },
      attachments: [{ id: "att_1", name: "secret.pdf" }],
      links: [{ url: "https://example.com/secret" }],
      unrelated: { nested: [1, 2] },
    };
    const snapshot = structuredClone(payload);

    expect(toViewPayload(payload, true)).toEqual({
      id: messageRef(41),
      re: "other-message",
      text: "",
      emoji: "",
      actor: "",
      labels: {},
      set: {},
      unset: [],
      by: { actor: "", principal: "", profile: null },
      from: null,
      result: null,
      reason: null,
      kind: null,
      origin: null,
      attachments: [],
      links: [],
      unrelated: { nested: [1, 2] },
    });
    expect(payload).toEqual(snapshot);
    // The board's own word for a task canceled by its root's delete survives.
    expect(toViewPayload({ id: 41, reason: "deleted" }, true)).toEqual({
      id: messageRef(41),
      reason: "deleted",
    });
  });

  test("redaction only touches keys the payload carries", () => {
    const payload: JsonValue = { token: "secret", text: "hello", extra: 1 };
    expect(toViewPayload(payload, true)).toEqual({ text: "", extra: 1 });
  });

  test("converts numeric id, re, replyTo, thread, and needs to message refs", () => {
    expect(
      toViewPayload({
        id: 7,
        re: 12,
        replyTo: 0,
        thread: 34,
        needs: [56, "caller-ref", 78, null, { nested: 90 }],
      }),
    ).toEqual({
      id: messageRef(7),
      re: messageRef(12),
      replyTo: messageRef(0),
      thread: messageRef(34),
      needs: [
        messageRef(56),
        "caller-ref",
        messageRef(78),
        null,
        { nested: 90 },
      ],
    });
    expect(toViewPayload({ id: 99 }).id).toBe("99");
    expect(toViewPayload({ needs: [42] }).needs).toEqual(["42"]);
  });

  test("preserves non-numeric references and non-array needs", () => {
    const payload: JsonValue = {
      id: "not-a-number",
      re: "other",
      replyTo: null,
      thread: "34",
      needs: "caller-supplied",
    };
    expect(toViewPayload(payload)).toEqual(payload);
    expect(toViewPayload({ needs: { 0: 12 } })).toEqual({ needs: { 0: 12 } });
  });

  test("folds labels through createLabels: bc.* hidden, board.* and caller labels kept", () => {
    const stored: BoardLabels = {
      triage: "urgent",
      "board.task": "ready",
      "board.author.ada": "kept",
      "bc.secret": "1",
      "bcx.visible": "keep",
    };
    expect(toViewPayload({ labels: stored })).toEqual({
      labels: createLabels().fromStoredLabels(stored),
    });
    expect(toViewPayload({ labels: stored }).labels).toEqual({
      triage: "urgent",
      "board.task": "ready",
      "board.author.ada": "kept",
      "bcx.visible": "keep",
    });
  });

  test("leaves non-string label maps untouched", () => {
    const labels: JsonValue = { triage: 1, "bc.secret": "still-here" };
    const view = toViewPayload({ labels });
    expect(view.labels).toBe(labels);
    expect(view.labels).toEqual({ triage: 1, "bc.secret": "still-here" });
  });

  test("passes unrelated keys through unchanged", () => {
    const nested: JsonValue = {
      id: 99,
      labels: { "bc.secret": "1" },
    };
    const payload: JsonValue = {
      channel: "dev",
      attachments: [{ id: 1 }],
      active: true,
      count: 3,
      nothing: null,
      custom: nested,
    };
    const view = toViewPayload(payload);
    expect(view).toEqual(payload);
    expect(view.custom).toBe(nested);
  });
});

describe("boardEventView", () => {
  test("accepts a structurally valid protocol event", () => {
    const event = {
      cursor: "7",
      type: "labels.changed",
      createdAt: "2026-01-01T00:00:00.000Z",
      payload: {
        id: "1",
        thread: "1",
        set: {},
        unset: [],
        by: { actor: "ada", principal: "prj_1", profile: null },
      },
    };
    expect(boardEventView(event) === event).toBe(true);
  });

  test("refuses rows missing protocol structure or required payload keys", () => {
    expect(() => boardEventView(null)).toThrow(
      "journal event is not a protocol board event",
    );
    expect(() =>
      boardEventView({
        cursor: "7",
        type: "not.a.type",
        createdAt: "2026-01-01T00:00:00.000Z",
        payload: {},
      }),
    ).toThrow("journal event is not a protocol board event");
    expect(() =>
      boardEventView({
        cursor: "7",
        type: "reaction.added",
        createdAt: "2026-01-01T00:00:00.000Z",
        payload: { id: "1", thread: "1", emoji: "eyes" },
      }),
    ).toThrow("journal event is not a protocol board event");
  });
});
