import type { BoardLabels, LabelGuardResult, LabelRefusal } from "./types.ts";

/**
 * Board's own reserved label prefix. A caller may never set it — that prefix is
 * how the board itself marks tasks and the like. Fixed, not parameterized: it is
 * Board's rule, not ours.
 */
export const RESERVED_LABEL_PREFIX = "board.";

/** Author-owned label prefix: writable by the message's author (or an ancestor profile). */
export const AUTHOR_LABEL_PREFIX = "board.author.";

/** Whether `name` is an author-owned label under `board.author.`. */
export function isAuthorLabel(name: string): boolean {
  return (
    name.startsWith(AUTHOR_LABEL_PREFIX) &&
    name.length > AUTHOR_LABEL_PREFIX.length
  );
}

/**
 * The backend-owned namespace prefix (`bc.*`). Labels under it are the backend's
 * own bookkeeping: callers may not set them, and they never leak into
 * caller-visible label maps. Board's own `board.*` labels stay visible in views —
 * feeds filter on them — they are only refused from caller writes.
 */
export const OWN_LABEL_NAMESPACE = "bc";

/**
 * The most caller-writable labels one message carries. Board's own `board.*`
 * state labels and the backend's namespace sit outside the count.
 */
export const LABELS_MAX = 64;

export interface LabelsApi {
  readonly namespace: string;
  /** Whether a stored label name belongs to this backend's own namespace. */
  isOwnLabel(name: string): boolean;
  /** One caller label name, as a label write's `set`, `unset`, and `if` carry them. */
  guardCallerLabel(name: string): LabelRefusal | null;
  /** Every caller label name in a caller-supplied label map. */
  guardCallerLabels(labels: BoardLabels): LabelGuardResult;
  /** How many of a map's names count toward `LABELS_MAX`: the caller-writable ones. */
  countCallerLabels(labels: BoardLabels): number;
  /** Caller labels → the stored map: bare labels carry `""`. */
  toStoredLabels(labels: BoardLabels): BoardLabels;
  /** The stored map → caller-visible labels: our own filtered, everything else mapped. */
  fromStoredLabels(stored: BoardLabels): BoardLabels;
}

export function createLabels(options?: { namespace?: string }): LabelsApi {
  const namespace = options?.namespace ?? OWN_LABEL_NAMESPACE;
  const ownPrefix = `${namespace}.`;

  const isOwnLabel = (name: string): boolean => name.startsWith(ownPrefix);

  const guardCallerLabel = (name: string): LabelRefusal | null => {
    if (
      (name.startsWith(RESERVED_LABEL_PREFIX) && !isAuthorLabel(name)) ||
      isOwnLabel(name)
    ) {
      return { code: "reserved_label", label: name };
    }
    if (name.length === 0 || name.includes("=")) {
      return { code: "invalid_label", label: name };
    }
    return null;
  };

  const guardCallerLabels = (labels: BoardLabels): LabelGuardResult => {
    for (const name of Object.keys(labels).sort()) {
      const refusal = guardCallerLabel(name);
      if (refusal) return { ok: false, error: refusal };
    }
    return { ok: true };
  };

  const countCallerLabels = (labels: BoardLabels): number => {
    let count = 0;
    for (const name of Object.keys(labels))
      if (guardCallerLabel(name) === null) count += 1;
    return count;
  };

  const toStoredLabels = (labels: BoardLabels): BoardLabels => {
    const stored: BoardLabels = {};
    for (const name of Object.keys(labels).sort()) {
      const value = labels[name];
      stored[name] = value === undefined ? "" : value;
    }
    return stored;
  };

  const fromStoredLabels = (stored: BoardLabels): BoardLabels => {
    const labels: BoardLabels = {};
    for (const name of Object.keys(stored).sort()) {
      if (isOwnLabel(name)) continue;
      if (name.length > 0) labels[name] = stored[name] ?? "";
    }
    return labels;
  };

  return {
    namespace,
    isOwnLabel,
    guardCallerLabel,
    guardCallerLabels,
    countCallerLabels,
    toStoredLabels,
    fromStoredLabels,
  };
}
