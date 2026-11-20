import type { JsonValue } from "../model/types.ts";
import type { SqlRow, SqlValue, Storage } from "../storage/interface.ts";

/**
 * One open write transaction. Everything a write needs — reads, writes, id
 * allocation, journal appends — happens through it and therefore inside the
 * transaction, where a failure undoes all of it together.
 */
export interface Tx {
  rows(query: string, ...bindings: SqlValue[]): SqlRow[];
  run(query: string, ...bindings: SqlValue[]): void;
  /**
   * The next value of a named sequence. The UPDATE that spends it runs inside
   * the transaction, so a rolled-back write leaves the sequence unspent.
   */
  nextId(key: string): number;
  /**
   * Appends one journal row — the event log, the only event truth — and
   * answers its sequence. Payloads are JSON, and carry no claim tokens.
   */
  journal(type: string, actor: string | null, payload: JsonValue): number;
}

/** The rows a write fences on. Empty means the fence failed: the write is refused. */
export interface Claim {
  query: string;
  args?: SqlValue[];
}

/** What apply answers: the write's value, or a typed refusal that rolls back. */
export type CommitApply<C, T> =
  { ok: true; value: T } | { ok: false; conflict: C };

export interface CommitInput<C, T> {
  claim: Claim;
  /** Builds the typed refusal for a claim that returned no rows. */
  conflict: (tx: Tx) => C;
  /** Runs once the claim held. Any refusal or throw here rolls everything back. */
  apply: (tx: Tx, claimed: SqlRow[]) => CommitApply<C, T>;
}

export type CommitOutcome<C, T> =
  { ok: true; value: T; journal: number[] } | { ok: false; conflict: C };

/**
 * A write that fences on nothing: the claim always holds. Posts and other
 * writes with no row to lose a race against use it.
 */
export const fenceless: Claim = { query: "SELECT 1 AS ok" };

/** Carries a typed refusal out of the transaction, rolling the transaction back. */
class Rejected<C> {
  constructor(readonly conflict: C) {}
}

/** Spends the next value of a named sequence. Always runs inside a transaction. */
function nextSequence(storage: Storage, key: string): number {
  storage.sql.exec(
    "INSERT INTO counters (key, value) VALUES (?, 0) ON CONFLICT(key) DO NOTHING",
    key,
  );
  storage.sql.exec("UPDATE counters SET value = value + 1 WHERE key = ?", key);
  const row = storage.sql
    .exec("SELECT value FROM counters WHERE key = ?", key)
    .toArray()[0];
  return Number(row?.value);
}

function makeTx(storage: Storage, now: () => string): Tx & { seqs: number[] } {
  const seqs: number[] = [];
  return {
    seqs,
    rows: (query, ...bindings) =>
      storage.sql.exec(query, ...bindings).toArray(),
    run: (query, ...bindings) => {
      storage.sql.exec(query, ...bindings);
    },
    nextId: (key) => nextSequence(storage, key),
    journal: (type, actor, payload) => {
      const seq = nextSequence(storage, "journal");
      storage.sql.exec(
        "INSERT INTO journal (seq, type, actor, payload, created_at) VALUES (?, ?, ?, ?, ?)",
        seq,
        type,
        actor,
        JSON.stringify(payload),
        now(),
      );
      seqs.push(seq);
      return seq;
    },
  };
}

/**
 * The claim-then-write primitive. Runs inside one synchronous transaction:
 * the claim query reads the rows the write fences on; no rows means the write
 * lost whatever it was racing and the typed conflict comes back with nothing
 * written; rows mean apply runs, journal rows append with sequences allocated
 * inside this transaction, and it all commits together. The transaction is the
 * arbiter — there is no lock, no retry, no mutex anywhere around it.
 */
export function commit<C, T>(
  storage: Storage,
  input: CommitInput<C, T>,
  options: { now?: () => string } = {},
): CommitOutcome<C, T> {
  const now = options.now ?? (() => new Date().toISOString());
  try {
    return storage.transactionSync(() => {
      const tx = makeTx(storage, now);
      const claimed = tx.rows(input.claim.query, ...(input.claim.args ?? []));
      if (claimed.length === 0) throw new Rejected(input.conflict(tx));
      const applied = input.apply(tx, claimed);
      if (!applied.ok) throw new Rejected(applied.conflict);
      return { ok: true as const, value: applied.value, journal: tx.seqs };
    });
  } catch (error) {
    if (error instanceof Rejected)
      return { ok: false, conflict: error.conflict };
    throw error;
  }
}
