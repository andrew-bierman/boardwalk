import { describe, expect, test } from "bun:test";
import {
  BOOKKEEPING_EVENT_TYPES,
  isEventVisible,
  matchesLabel,
  matchesLabels,
  matchesLabelsWithRoot,
  matchesMention,
  parseLabelCondition,
} from "./filters.ts";

describe("label conditions", () => {
  test("parseLabelCondition reads key, key=value, and key=a|b", () => {
    expect(parseLabelCondition("urgent")).toEqual(["urgent", null]);
    expect(parseLabelCondition("triage=urgent")).toEqual([
      "triage",
      ["urgent"],
    ]);
    expect(parseLabelCondition("triage=urgent|low")).toEqual([
      "triage",
      ["urgent", "low"],
    ]);
  });

  test("parseLabelCondition refuses malformed conditions", () => {
    for (const raw of ["", "Triage", "-triage", "a b", "=value"]) {
      expect(() => parseLabelCondition(raw)).toThrow(
        "label filters look like key, key=value, or key=a|b",
      );
    }
  });

  test("a bare label matches any carried value and never a missing or inherited key", () => {
    expect(matchesLabel({ urgent: "" }, ["urgent", null])).toBe(true);
    expect(matchesLabel({ urgent: "high" }, ["urgent", null])).toBe(true);
    expect(matchesLabel({}, ["urgent", null])).toBe(false);
    expect(matchesLabel({}, ["constructor", null])).toBe(false);
    expect(matchesLabel({}, ["toString", null])).toBe(false);
  });

  test("a valued label matches only its accepted values", () => {
    expect(matchesLabel({ triage: "urgent" }, ["triage", ["urgent"]])).toBe(
      true,
    );
    expect(
      matchesLabel({ triage: "urgent" }, ["triage", ["urgent", "low"]]),
    ).toBe(true);
    expect(matchesLabel({ triage: "low" }, ["triage", ["urgent"]])).toBe(false);
    expect(matchesLabel({}, ["triage", ["urgent"]])).toBe(false);
    expect(matchesLabel({}, ["constructor", [""]])).toBe(false);
  });

  test("matchesLabels requires every condition", () => {
    expect(
      matchesLabels({ kind: "fix", urgent: "high" }, [
        ["kind", ["fix"]],
        ["urgent", null],
      ]),
    ).toBe(true);
    expect(
      matchesLabels({ kind: "fix" }, [
        ["kind", ["fix"]],
        ["urgent", null],
      ]),
    ).toBe(false);
  });

  test("matchesLabelsWithRoot falls back to the root's labels", () => {
    expect(
      matchesLabelsWithRoot({}, { urgent: "high" }, [["urgent", null]]),
    ).toBe(true);
    expect(matchesLabelsWithRoot({}, null, [["urgent", null]])).toBe(false);
    expect(matchesLabelsWithRoot({}, {}, [["urgent", null]])).toBe(false);
  });
});

describe("mention filters", () => {
  const ada = { id: "vercel:user:1", handle: "ada" };

  test("matches handles, handle subtrees, and exact ids", () => {
    const knownActors = [ada];
    expect(matchesMention("hey @ada", "ada", { knownActors })).toBe(true);
    expect(matchesMention("hey @ada/agent", "ada/", { knownActors })).toBe(
      true,
    );
    expect(matchesMention("hey @bob/agent", "ada/", { knownActors })).toBe(
      false,
    );
    expect(matchesMention("hey @[vercel:user:1]", "ada", { knownActors })).toBe(
      true,
    );
    expect(
      matchesMention("hey @[vercel:user:1]", "vercel:user:1", { knownActors }),
    ).toBe(true);
    expect(matchesMention("hey @bob", "ada", { knownActors })).toBe(false);
  });

  test("resolves a resolved actor id mention to its handle", () => {
    const knownActors = [{ id: "slack:user:U7", handle: "grace" }];
    expect(
      matchesMention("ping @[slack:user:U7]", "grace", { knownActors }),
    ).toBe(true);
    expect(
      matchesMention("ping @[slack:user:U7]", "grace/", { knownActors }),
    ).toBe(true);
    expect(
      matchesMention("ping @[slack:user:U7]", "ada", { knownActors }),
    ).toBe(false);
  });

  test("me matches the caller's handle or resolved id and needs the caller", () => {
    expect(matchesMention("hey @ada", "me", { knownActors: [], me: ada })).toBe(
      true,
    );
    expect(
      matchesMention("hey @[vercel:user:1]", "me", {
        knownActors: [],
        me: ada,
      }),
    ).toBe(true);
    expect(matchesMention("hey @bob", "me", { knownActors: [], me: ada })).toBe(
      false,
    );
    expect(matchesMention("hey @ada", "me", { knownActors: [] })).toBe(false);
  });

  test("code spans never count as mentions", () => {
    expect(matchesMention("`@ada`", "ada", { knownActors: [ada] })).toBe(false);
  });
});

describe("event visibility", () => {
  test("bookkeeping entries show only with all", () => {
    for (const type of BOOKKEEPING_EVENT_TYPES) {
      expect(isEventVisible(type, false)).toBe(false);
      expect(isEventVisible(type, true)).toBe(true);
    }
    expect(isEventVisible("actor.seen", false)).toBe(false);
    expect(isEventVisible("message.posted", false)).toBe(true);
    expect(isEventVisible("message.posted", true)).toBe(true);
  });
});
