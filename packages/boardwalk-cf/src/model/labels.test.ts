import { describe, expect, test } from "bun:test";
import { LABELS_MAX, createLabels } from "./labels.ts";

const labels = createLabels();

describe("the caller label guard", () => {
  test("Board's own prefix is refused from callers", () => {
    expect(labels.guardCallerLabel("board.task")).toEqual({
      code: "reserved_label",
      label: "board.task",
    });
    expect(labels.guardCallerLabel("board")).toBeNull();
  });

  test("the backend's own namespace is refused from callers", () => {
    expect(labels.guardCallerLabel("bc.secret")).toEqual({
      code: "reserved_label",
      label: "bc.secret",
    });
    expect(labels.isOwnLabel("bc.secret")).toBe(true);
    expect(labels.isOwnLabel("bcx.secret")).toBe(false);
  });

  test("unencodable names are refused: empty, or carrying an = sign", () => {
    expect(labels.guardCallerLabel("")).toEqual({
      code: "invalid_label",
      label: "",
    });
    expect(labels.guardCallerLabel("a=b")).toEqual({
      code: "invalid_label",
      label: "a=b",
    });
  });

  test("a whole caller label map answers the first refused name, sorted", () => {
    expect(labels.guardCallerLabels({ ok: "", "board.x": "" })).toEqual({
      ok: false,
      error: { code: "reserved_label", label: "board.x" },
    });
    expect(labels.guardCallerLabels({ b: "", "bc.y": "", a: "" })).toEqual({
      ok: false,
      error: { code: "reserved_label", label: "bc.y" },
    });
    expect(labels.guardCallerLabels({ n: "ready", triage: "" })).toEqual({
      ok: true,
    });
  });

  test("labels round-trip name to value, with an empty string for a bare label", () => {
    const stored = labels.toStoredLabels({ triage: "", n: "ready" });
    expect(stored).toEqual({ n: "ready", triage: "" });
    expect(labels.fromStoredLabels(stored)).toEqual({ n: "ready", triage: "" });
  });

  test("values may carry anything, = signs included", () => {
    const stored = labels.toStoredLabels({ env: "a=b" });
    expect(labels.fromStoredLabels(stored)).toEqual({ env: "a=b" });
  });

  test("the backend's own labels never leak into caller-visible maps", () => {
    expect(
      labels.fromStoredLabels({
        triage: "",
        "bc.secret": "1",
        "board.task": "ready",
      }),
    ).toEqual({ "board.task": "ready", triage: "" });
  });
});

describe("the label count", () => {
  test("only caller-writable labels count toward the cap", () => {
    expect(LABELS_MAX).toBe(64);
    expect(
      labels.countCallerLabels({
        triage: "",
        "github.issue": "12",
        "board.author.mood": "fine",
        "board.task": "ready",
        "bc.secret": "1",
      }),
    ).toBe(3);
    expect(labels.countCallerLabels({})).toBe(0);
  });
});
