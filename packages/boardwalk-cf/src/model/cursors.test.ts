import { describe, expect, test } from "bun:test";
import {
  compareThreadBoundary,
  decodeEventCursor,
  decodeMessageCursor,
  decodeThreadBoundary,
  encodeEventCursor,
  encodeMessageCursor,
  encodeThreadBoundary,
} from "./cursors.ts";

const invalid = { ok: false, code: "invalid_cursor" } as const;

describe("cursor codecs", () => {
  test("the message cursor is the message id, opaque and equality-only", () => {
    expect(encodeMessageCursor("41")).toBe("41");
    expect(decodeMessageCursor("41")).toEqual({ ok: true, value: "41" });
    expect(decodeMessageCursor("0")).toEqual({ ok: true, value: "0" });
    expect(decodeMessageCursor("041")).toEqual(invalid);
    expect(decodeMessageCursor("41x")).toEqual(invalid);
    expect(decodeMessageCursor("")).toEqual(invalid);
    expect(decodeMessageCursor("-1")).toEqual(invalid);
  });

  test("the threads boundary cursor round-trips its updated_at and id pair", () => {
    const raw = encodeThreadBoundary({
      updated_at: "2026-01-02T03:04:05.678Z",
      id: "41",
    });
    expect(decodeThreadBoundary(raw)).toEqual({
      ok: true,
      value: { updated_at: "2026-01-02T03:04:05.678Z", id: "41" },
    });
  });

  test("garbage threads cursors decode to the typed invalid cursor, never a throw", () => {
    expect(decodeThreadBoundary("not base64!!")).toEqual(invalid);
    expect(
      decodeThreadBoundary(encodeThreadBoundary([1, 2] as unknown as never)),
    ).toEqual(invalid);
    expect(
      decodeThreadBoundary(
        encodeThreadBoundary({ updated_at: "nope", id: "41" } as never),
      ),
    ).toEqual(invalid);
    expect(
      decodeThreadBoundary(
        encodeThreadBoundary({
          updated_at: "2026-01-02T03:04:05.678Z",
          id: "zz",
        }),
      ),
    ).toEqual(invalid);
    expect(decodeThreadBoundary("")).toEqual(invalid);
  });

  test("the event cursor is the journal sequence as a decimal string", () => {
    expect(encodeEventCursor(7)).toBe("7");
    expect(decodeEventCursor("7")).toEqual({ ok: true, value: 7 });
    expect(decodeEventCursor("0")).toEqual({ ok: true, value: 0 });
    expect(decodeEventCursor("007")).toEqual(invalid);
    expect(decodeEventCursor("1e3")).toEqual(invalid);
    expect(decodeEventCursor("-2")).toEqual(invalid);
    expect(decodeEventCursor("")).toEqual(invalid);
  });

  test("boundaries order by activity time, then by id", () => {
    const at = (updatedAt: string, id: string) => ({
      updated_at: updatedAt,
      id,
    });
    expect(
      compareThreadBoundary(
        at("2026-01-01T00:00:00Z", "9"),
        at("2026-01-02T00:00:00Z", "1"),
      ),
    ).toBe(-1);
    expect(
      compareThreadBoundary(
        at("2026-01-01T00:00:00Z", "9"),
        at("2026-01-01T00:00:00Z", "10"),
      ),
    ).toBe(-1);
    expect(
      compareThreadBoundary(
        at("2026-01-01T00:00:00Z", "9"),
        at("2026-01-01T00:00:00Z", "9"),
      ),
    ).toBe(0);
    expect(
      compareThreadBoundary(
        at("2026-01-02T00:00:00Z", "1"),
        at("2026-01-01T00:00:00Z", "9"),
      ),
    ).toBe(1);
  });
});
