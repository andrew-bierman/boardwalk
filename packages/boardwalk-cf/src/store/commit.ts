import { eq, sql } from "drizzle-orm";
import type { JsonValue } from "../model/types.ts";
import { createBoardDb, type BoardDrizzleDb } from "../storage/drizzle.ts";
import type { SqlRow, SqlValue, Storage } from "../storage/interface.ts";
import { counters, journal } from "./drizzle-schema.ts";

/**
 * One open write transaction. Everything a write needs — Drizzle queries,
 * parameterized reads/writes, id allocation, journal appends — happens through
 * it and therefore inside the synchronous Durable Object transaction, where a
 * failure undoes all of it together.
 */
export interface Tx {
  readonly db: BoardDrizzleDb;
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

/** Spends the next value of a named sequence through Drizzle inside a transaction. */
function nextSequence(db: BoardDrizzleDb, key: string): number {
  db.insert(counters).values({ key, value: 0 }).onConflictDoNothing().run();
  db.update(counters)
    .set({ value: sql`${counters.value} + 1` })
    .where(eq(counters.key, key))
    .run();
  const row = db
    .select({ value: counters.value })
    .from(counters)
    .where(eq(counters.key, key))
    .get();
  return Number(row?.value);
}

function makeTx(
  storage: Storage,
  db: BoardDrizzleDb,
  now: () => string,
): Tx & { seqs: number[] } {
  const seqs: number[] = [];
  return {
    db,
    seqs,
    rows: (query, ...bindings) =>
      storage.sql.exec(query, ...bindings).toArray(),
    run: (query, ...bindings) => {
      storage.sql.exec(query, ...bindings);
    },
    nextId: (key) => nextSequence(db, key),
    journal: (type, actor, payload) => {
      const seq = nextSequence(db, "journal");
      db.insert(journal)
        .values({
          seq,
          type,
          actor,
          payload: JSON.stringify(payload),
          createdAt: now(),
        })
        .run();
      seqs.push(seq);
      return seq;
    },
  };
}

/**
 * The claim-then-write primitive. Runs inside one synchronous Durable Object
 * Drizzle transaction: the claim query reads the rows the write fences on; no
 * rows means the write lost whatever it was racing and the typed conflict comes
 * back with nothing written; rows mean apply runs, journal rows append with
 * sequences allocated inside this transaction, and it all commits together. The
 * transaction is the arbiter — there is no lock, no retry, no mutex anywhere
 * around it.
 */
export function commit<C, T>(
  storage: Storage,
  input: CommitInput<C, T>,
  options: { now?: () => string; db?: BoardDrizzleDb } = {},
): CommitOutcome<C, T> {
  const now = options.now ?? (() => new Date().toISOString());
  const db = options.db ?? createBoardDb(storage);
  try {
    return db.transaction((dtx) => {
      const tx = makeTx(storage, dtx as unknown as BoardDrizzleDb, now);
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
