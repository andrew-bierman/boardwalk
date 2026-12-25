/**
 * Shared label, mention, and event-visibility matchers.
 *
 * Every surface that filters messages — the events feed, thread listings, task
 * listings and claims, watcher tails, and the inbox — reads the same rules
 * through these functions:
 *  - A label condition is a name paired with the values it accepts, or null to
 *    accept any value. Null means the label is present, whatever its value; a
 *    missing label never matches. Only labels the map itself carries count, so
 *    inherited object keys like `constructor` never match.
 *  - A threaded message matches a label condition when the message carries it
 *    or its thread root does.
 *  - A mention filter reads `@handle` text, `@handle/…` subtrees, and resolved
 *    `@[actor-id]` mentions, resolving actor ids to handles among the actors
 *    the board has seen. `me` names the caller's own actor, whether or not it
 *    has posted yet.
 *  - Bookkeeping journal entries stay out of the events feed unless `all` asks
 *    for them.
 */
import { extractMentionTerms, matchesMentionFilter } from "./profiles.ts";
import type { BoardLabels, JsonValue } from "./types.ts";

/** A label condition: its name, and accepted values, or null for any value. */
export type LabelCondition = readonly [
  name: string,
  values: readonly string[] | null,
];

/** An actor a mention term can resolve to. */
export interface MentionActor {
  id: string;
  handle: string;
}

/**
 * Bookkeeping journal entries: who's who, delivery receipts, and a claim's
 * renewals. Shown on the events feed only when `all` is asked for.
 */
export const BOOKKEEPING_EVENT_TYPES: ReadonlySet<string> = new Set([
  "actor.seen",
  "message.synced",
  "message.files_synced",
  "task.renewed",
]);

/** Whether a label map carries the condition's label with an accepted value. */
export function matchesLabel(
  labels: BoardLabels,
  condition: LabelCondition,
): boolean {
  const [name, values] = condition;
  if (!Object.hasOwn(labels, name)) return false;
  const carried = labels[name];
  if (carried === undefined) return false;
  if (values === null) return true;
  return values.some((value) => value === carried);
}

/** Whether a label map meets every condition. */
export function matchesLabels(
  labels: BoardLabels,
  conditions: Iterable<LabelCondition>,
): boolean {
  for (const condition of conditions) {
    if (!matchesLabel(labels, condition)) return false;
  }
  return true;
}

/**
 * Whether a message's labels or its thread root's labels meet every condition.
 * `rootLabels` is null for a root or when the root isn't readable.
 */
export function matchesLabelsWithRoot(
  labels: BoardLabels,
  rootLabels: BoardLabels | null,
  conditions: Iterable<LabelCondition>,
): boolean {
  for (const condition of conditions) {
    if (matchesLabel(labels, condition)) continue;
    if (rootLabels !== null && matchesLabel(rootLabels, condition)) continue;
    return false;
  }
  return true;
}

/**
 * A message's labels as they were before a `labels.changed` row, or null when
 * the row doesn't say: another type, a deleted message, or a row journaled
 * before the old values were kept in it.
 */
export function labelsBefore(
  row: { type: string; payload: JsonValue },
  message: { labels: BoardLabels; deleted: boolean },
): BoardLabels | null {
  const { type, payload } = row;
  if (type !== "labels.changed" || message.deleted) return null;
  if (typeof payload !== "object" || payload === null) return null;
  if (Array.isArray(payload)) return null;
  const { set, unset, was } = payload;
  if (typeof was !== "object" || was === null || Array.isArray(was)) {
    return null;
  }
  const before: BoardLabels = { ...message.labels };
  const touched = [
    ...Object.keys(set ?? {}),
    ...(Array.isArray(unset) ? unset : []),
  ];
  for (const name of touched) if (typeof name === "string") delete before[name];
  for (const [name, value] of Object.entries(was)) {
    if (typeof value === "string") before[name] = value;
  }
  return before;
}

/**
 * Parses one label condition as tails and queries write it: `name`, `name=value`,
 * or `name=a|b`. Anything else throws.
 */
export function parseLabelCondition(raw: string): LabelCondition {
  if (!/^[a-z0-9][a-z0-9_.-]*(=.*)?$/.test(raw)) {
    throw new Error("label filters look like key, key=value, or key=a|b");
  }
  const at = raw.indexOf("=");
  return at === -1
    ? [raw, null]
    : [raw.slice(0, at), raw.slice(at + 1).split("|")];
}

/** Whether a message's text mentions the filter: a handle, subtree, id, or `me`. */
export function matchesMention(
  text: string,
  filter: string,
  options: {
    knownActors: readonly MentionActor[];
    me?: MentionActor;
  },
): boolean {
  if (filter === "me") {
    const me = options.me;
    if (me === undefined) return false;
    if (me.handle !== "" && matchesMentionFilter(text, me.handle, [me])) {
      return true;
    }
    const idTerm = me.id.includes(":") ? me.id : me.id.toLowerCase();
    return extractMentionTerms(text).includes(idTerm);
  }
  return matchesMentionFilter(text, filter, options.knownActors);
}

/** Whether an event type belongs on a feed read with the given `all` flag. */
export function isEventVisible(type: string, all: boolean): boolean {
  return all || !BOOKKEEPING_EVENT_TYPES.has(type);
}
