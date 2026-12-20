import { describe, expect, test } from "bun:test";
import {
  actorAbove,
  canClaimAssigned,
  extractMentionTerms,
  isOrUnder,
  matchesActorFilter,
  matchesMentionFilter,
  nameUnderOwner,
  wroteAsActor,
} from "./profiles.ts";

describe("profiles & mention hierarchy", () => {
  test("actorAbove and isOrUnder handle nested agent profiles and platform users", () => {
    expect(actorAbove("vercel:user:1")).toBeNull();
    expect(actorAbove("vercel:user:1+claude")).toBeNull();
    expect(actorAbove("vercel:user:1+claude/812")).toBe("vercel:user:1+claude");
    expect(actorAbove("vercel:user:1+slack:user:U1")).toBeNull();

    expect(isOrUnder("vercel:user:1+claude", "vercel:user:1+claude/812")).toBe(
      true,
    );
    expect(isOrUnder("vercel:user:1+claude/812", "vercel:user:1+claude")).toBe(
      false,
    );
    expect(
      isOrUnder("vercel:user:1+claude", "vercel:user:1+claude/slack:user:U1"),
    ).toBe(false);
  });

  test("wroteAsActor allows parent profiles and principal, canClaimAssigned restricts principal from profile tasks", () => {
    const childBy = {
      actor: "vercel:user:1+claude/812",
      principal: "vercel:user:1",
    };
    expect(
      wroteAsActor(
        { actorId: "vercel:user:1", principalId: "vercel:user:1" },
        childBy,
      ),
    ).toBe(true);
    expect(
      wroteAsActor(
        { actorId: "vercel:user:1+claude", principalId: "vercel:user:1" },
        childBy,
      ),
    ).toBe(true);
    expect(
      wroteAsActor(
        { actorId: "vercel:user:1+other", principalId: "vercel:user:1" },
        childBy,
      ),
    ).toBe(false);

    expect(
      canClaimAssigned("vercel:user:1+claude/812", "vercel:user:1+claude/812"),
    ).toBe(true);
    expect(
      canClaimAssigned("vercel:user:1+claude", "vercel:user:1+claude/812"),
    ).toBe(true);
    expect(canClaimAssigned("vercel:user:1", "vercel:user:1+claude/812")).toBe(
      false,
    );
  });

  test("nameUnderOwner extracts only single-level owner/name handles", () => {
    expect(nameUnderOwner("ada")).toBeNull();
    expect(nameUnderOwner("ada/claude")).toBe("claude");
    expect(nameUnderOwner("ada/claude/812")).toBeNull();
  });

  test("extractMentionTerms handles sentence punctuation, rejects invalid trailing segments, and ignores code", () => {
    expect(extractMentionTerms("Hello @ada.")).toEqual(["ada"]);
    expect(extractMentionTerms("Hello @ada/claude!")).toEqual(["ada/claude"]);
    expect(extractMentionTerms("Hello @ada/claude_")).toEqual([]);
    expect(extractMentionTerms("Hello @ada/")).toEqual([]);
    expect(extractMentionTerms("foo@[vercel:user:1]")).toEqual([]);
    expect(extractMentionTerms("hi @[vercel:user:1] and `@ignored`")).toEqual([
      "vercel:user:1",
    ]);
  });

  test("matchesMentionFilter and matchesActorFilter handle trailing / and handle resolution", () => {
    const actors = [
      { id: "vercel:user:1", handle: "ada" },
      { id: "vercel:user:1+claude", handle: "ada/claude" },
    ];
    expect(matchesMentionFilter("ping @ada.", "vercel:user:1", actors)).toBe(
      true,
    );
    expect(
      matchesMentionFilter("ping @[vercel:user:1+unknown]", "ada/", actors),
    ).toBe(true);
    expect(
      matchesMentionFilter("ping @[vercel:user:1+unknown]", "ada", actors),
    ).toBe(false);
    expect(
      matchesActorFilter("ada/claude/", {
        id: "vercel:user:1+claude/812",
        handle: "ada/claude/812",
      }),
    ).toBe(true);
  });
});
