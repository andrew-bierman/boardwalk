import { findBlocks } from "@vercel/board/schemas";
import type { BoardAuthor } from "./types.ts";

/** Splits an actor ID into its principal and optional profile (`principal+profile`). */
export function actorParts(actor: string): {
  principal: string;
  profile: string | null;
} {
  const plus = actor.indexOf("+");
  return plus === -1
    ? { principal: actor, profile: null }
    : { principal: actor.slice(0, plus), profile: actor.slice(plus + 1) };
}

/** The profile above `profile` (`claude` above `claude/812`), or null if top-level or platform-user. */
export function profileAbove(profile: string): string | null {
  const slash = profile.lastIndexOf("/");
  return slash === -1 || profile.includes(":") ? null : profile.slice(0, slash);
}

/** The actor whose profile is directly above `actor`'s, or null if none. */
export function actorAbove(actor: string): string | null {
  const { principal, profile } = actorParts(actor);
  const above = profile === null ? null : profileAbove(profile);
  return above === null ? null : `${principal}+${above}`;
}

/**
 * Prefix that every actor strictly under `actor` starts with:
 * - Principal: `<principal>+`
 * - Agent profile: `<principal>+<profile>/`
 * - Platform user profile (`key:user`): null (nothing is under a platform user)
 */
export function underPrefix(actor: string): string | null {
  const { profile } = actorParts(actor);
  if (profile === null) return `${actor}+`;
  return profile.includes(":") ? null : `${actor}/`;
}

/** Whether `actor` is under an `underPrefix` (never matching a platform user under an agent profile). */
export function leads(prefix: string, actor: string): boolean {
  return (
    actor.startsWith(prefix) &&
    (prefix.endsWith("+") || !actor.slice(prefix.length).includes(":"))
  );
}

/** Whether `actor` is `above` itself, or under it at any depth. */
export function isOrUnder(above: string, actor: string): boolean {
  if (actor === above) return true;
  const prefix = underPrefix(above);
  return prefix !== null && leads(prefix, actor);
}

/**
 * Whether `claimer` may claim a task assigned to `assignedFor`:
 * either the exact actor itself, or an ancestor profile above it (never a bare principal
 * without a profile claiming a task assigned to one of its profiles).
 */
export function canClaimAssigned(
  claimer: string,
  assignedFor: string,
): boolean {
  if (claimer === assignedFor) return true;
  const { profile } = actorParts(claimer);
  return profile !== null && isOrUnder(claimer, assignedFor);
}

/**
 * Whether `caller` may act on something owned or written by `by`:
 * - Same principal AND either caller is the principal itself (no profile) OR
 *   `caller.actorId` is `by.actor` or an ancestor profile above it.
 */
export function wroteAsActor(
  caller: { actorId: string; principalId: string },
  by: Pick<BoardAuthor, "actor" | "principal">,
): boolean {
  return (
    by.principal === caller.principalId &&
    (caller.actorId === caller.principalId ||
      isOrUnder(caller.actorId, by.actor))
  );
}

/** Parses a filter name (`--by`, `--mentions`, `--for`) with optional trailing `/` subtree modifier. */
export function nameOrUnder(value: string): { name: string; under: boolean } {
  return value.length > 1 && value.endsWith("/")
    ? { name: value.slice(0, -1), under: true }
    : { name: value, under: false };
}

/**
 * The bare name after an owner's `/` for single-level profiles (`julian/claude` → `claude`).
 * Returns null for ownerless handles (`julian`) and nested profiles (`julian/claude/812`).
 */
export function nameUnderOwner(handle: string): string | null {
  const slash = handle.indexOf("/");
  if (slash === -1) return null;
  const name = handle.slice(slash + 1);
  return name === "" || name.includes("/") ? null : name;
}

/** Matches an actor filter (`id` or `handle`, with optional trailing `/` for subtree) against an actor. */
export function matchesActorFilter(
  filter: string,
  target: { id: string; handle?: string | null },
): boolean {
  const { name, under } = nameOrUnder(filter);
  const wantedLower = name.toLowerCase();
  const handleLower = target.handle?.toLowerCase() ?? null;
  if (
    target.id === name ||
    (handleLower !== null && handleLower === wantedLower)
  ) {
    return true;
  }
  if (!under) return false;
  if (isOrUnder(name, target.id)) return true;
  if (handleLower !== null && handleLower.startsWith(`${wantedLower}/`)) {
    return true;
  }
  return false;
}

const FENCED_CODE = /```[\s\S]*?```/g;
const INLINE_CODE = /`[^`\n]*`/g;
const EXACT_MENTION = /(?<![\w@.-])@\[([^\]\s]+)\]/g;
const EMAIL_VALUE = /^[^\s@:]+@[^\s@:]+$/;
const HANDLE_MENTION =
  /(?<![\w@.-])@([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)*)(?!:\S|[a-z0-9_/-]|\.(?=[a-z0-9]))/gi;

/**
 * Extracts exact actor IDs mentioned as `@[actor-id]` outside code spans, in
 * prose order and each once. Emails (`@[ada@vercel.com]`) are excluded.
 */
export function extractMentionedActors(text: string): string[] {
  const prose = text
    .replace(FENCED_CODE, (m) => " ".repeat(m.length))
    .replace(INLINE_CODE, (m) => " ".repeat(m.length));
  const seen = new Set<string>();
  const actors: string[] = [];
  for (const match of prose.matchAll(EXACT_MENTION)) {
    const actor = match[1];
    if (actor === undefined || EMAIL_VALUE.test(actor) || seen.has(actor)) {
      continue;
    }
    seen.add(actor);
    actors.push(actor);
  }
  return actors;
}

/** Extracts normalized mention terms (actor IDs as written, handles lowercased) from prose outside code spans. */
export function extractMentionTerms(text: string): string[] {
  let prose = text
    .replace(FENCED_CODE, (m) => " ".repeat(m.length))
    .replace(INLINE_CODE, (m) => " ".repeat(m.length));
  if (text.includes("json#")) {
    for (const { start, end } of findBlocks(text)) {
      prose = `${prose.slice(0, start)}${" ".repeat(end - start)}${prose.slice(end)}`;
    }
  }
  const terms = new Set<string>();
  const withoutExact = prose.replace(EXACT_MENTION, (whole, actor: string) => {
    terms.add(actor.includes(":") ? actor : actor.toLowerCase());
    return " ".repeat(whole.length);
  });
  for (const match of withoutExact.matchAll(HANDLE_MENTION)) {
    const handle = match[1];
    if (handle !== undefined) terms.add(handle.toLowerCase());
  }
  return [...terms];
}

/** Checks whether `text` mentions the actor or handle named by `filter` (supporting trailing `/`). */
export function matchesMentionFilter(
  text: string,
  filter: string,
  knownActors: ReadonlyArray<{ id: string; handle: string }>,
): boolean {
  const cleaned = filter.startsWith("@") ? filter.slice(1) : filter;
  if (cleaned.length === 0) return false;
  const { name, under } = nameOrUnder(cleaned);
  const lower = name.toLowerCase();

  // Resolve matching known actors so `--mentions vercel:user:x` finds `@handle` and
  // `--mentions handle/` finds `@[vercel:user:x+unknown-agent]` as well as `@handle/unknown`.
  const directTerms = new Set<string>([name.includes(":") ? name : lower]);
  const actorPrefixes = new Set<string>();
  const handlePrefixes = new Set<string>();

  if (under) {
    if (name.includes(":")) {
      const p = underPrefix(name);
      if (p !== null) actorPrefixes.add(p);
    } else {
      handlePrefixes.add(`${lower}/`);
    }
  }

  for (const actor of knownActors) {
    const actorHandle = actor.handle.toLowerCase();
    const normalizedId = actor.id.includes(":")
      ? actor.id
      : actor.id.toLowerCase();
    if (actor.id === name || actorHandle === lower) {
      directTerms.add(normalizedId);
      directTerms.add(actorHandle);
      if (under) {
        const p = underPrefix(actor.id);
        if (p !== null) actorPrefixes.add(p);
        handlePrefixes.add(`${actorHandle}/`);
      }
    } else if (under) {
      if (isOrUnder(name, actor.id) || actorHandle.startsWith(`${lower}/`)) {
        directTerms.add(normalizedId);
        directTerms.add(actorHandle);
      }
    }
  }

  const terms = extractMentionTerms(text);
  for (const term of terms) {
    if (directTerms.has(term)) return true;
    if (!under) continue;
    for (const prefix of actorPrefixes) {
      if (leads(prefix, term)) return true;
    }
    for (const prefix of handlePrefixes) {
      if (term.startsWith(prefix)) return true;
    }
  }
  return false;
}
