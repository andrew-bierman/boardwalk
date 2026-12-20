import { describe, expect, test } from "bun:test";
import { commit, fenceless, type Claim, type Tx } from "./commit.ts";
import { initSchema } from "./schema.ts";
import { ShimStorage } from "../storage/shim.ts";
import type { SqlRow } from "../storage/interface.ts";

function fixture() {
  const storage = new ShimStorage(":memory:");
  initSchema(storage);
  return storage;
}

describe("the claim-then-write commit primitive", () => {
  test("a claim hit applies writes and appends journal rows with allocated sequences", () => {
    const storage = fixture();
    storage.sql.exec("INSERT INTO counters (key, value) VALUES ('message', 0)");
    const outcome = commit<{ code: "miss" }, string>(storage, {
      claim: {
        query: "SELECT value FROM counters WHERE key = ?",
        args: ["message"],
      },
      conflict: () => ({ code: "miss" }),
      apply: (tx) => {
        const id = tx.nextId("message");
        tx.run(
          "INSERT INTO counters (key, value) VALUES (?, ?)",
          `row-${id}`,
          id,
        );
        tx.journal("test.appended", "actor-1", { id });
        return { ok: true, value: `row-${id}` };
      },
    });
    expect(outcome).toEqual({ ok: true, value: "row-1", journal: [1] });
    expect(
      storage.sql
        .exec("SELECT key, value FROM counters WHERE key LIKE 'row-%'")
        .toArray(),
    ).toEqual([{ key: "row-1", value: 1 }]);
    expect(
      storage.sql
        .exec("SELECT seq, type, actor, payload FROM journal")
        .toArray(),
    ).toEqual([
      { seq: 1, type: "test.appended", actor: "actor-1", payload: '{"id":1}' },
    ]);
    storage.close();
  });

  test("a claim miss reports the typed conflict and writes nothing", () => {
    const storage = fixture();
    const outcome = commit<{ code: "miss" | "gone" }, string>(storage, {
      claim: {
        query: "SELECT value FROM counters WHERE key = ?",
        args: ["absent"],
      },
      conflict: (tx) => {
        const row = tx.rows("SELECT COUNT(*) AS n FROM counters")[0];
        return { code: row && row.n === 0 ? "miss" : "gone" };
      },
      apply: () => {
        throw new Error("apply must not run on a claim miss");
      },
    });
    expect(outcome).toEqual({ ok: false, conflict: { code: "miss" } });
    storage.close();
  });

  test("an apply-level conflict rolls its writes and journal rows back", () => {
    const storage = fixture();
    const outcome = commit<{ code: "late" }, string>(storage, {
      claim: fenceless,
      conflict: () => ({ code: "late" as const }),
      apply: (tx) => {
        tx.run("INSERT INTO counters (key, value) VALUES (?, ?)", "doomed", 1);
        tx.journal("test.doomed", null, {});
        return { ok: false, conflict: { code: "late" as const } };
      },
    });
    expect(outcome).toEqual({ ok: false, conflict: { code: "late" } });
    expect(
      storage.sql
        .exec("SELECT COUNT(*) AS n FROM counters WHERE key = 'doomed'")
        .toArray(),
    ).toEqual([{ n: 0 }]);
    expect(
      storage.sql.exec("SELECT COUNT(*) AS n FROM journal").toArray(),
    ).toEqual([{ n: 0 }]);
    storage.close();
  });

  test("a throw inside apply rolls back and propagates", () => {
    const storage = fixture();
    expect(() =>
      commit(storage, {
        claim: fenceless,
        conflict: () => ({ code: "x" as const }),
        apply: (tx) => {
          tx.run(
            "INSERT INTO counters (key, value) VALUES (?, ?)",
            "thrown",
            1,
          );
          throw new Error("mid-write");
        },
      }),
    ).toThrow("mid-write");
    expect(
      storage.sql
        .exec("SELECT COUNT(*) AS n FROM counters WHERE key = 'thrown'")
        .toArray(),
    ).toEqual([{ n: 0 }]);
    storage.close();
  });

  test("two synchronous claim-writes on one row: exactly one winner, the loser fenced", () => {
    const storage = fixture();
    storage.sql.exec("INSERT INTO counters (key, value) VALUES ('race', 1)");
    const move = (expected: number): Claim => ({
      query: "SELECT value FROM counters WHERE key = ? AND value = ?",
      args: ["race", expected],
    });
    const winner = commit<{ code: "stale" }, number>(storage, {
      claim: move(1),
      conflict: () => ({ code: "stale" }),
      apply: (tx) => {
        tx.run("UPDATE counters SET value = 2 WHERE key = 'race'");
        tx.journal("test.won", "first", {});
        return { ok: true, value: 2 };
      },
    });
    expect(winner).toEqual({ ok: true, value: 2, journal: [1] });

    // The second writer fences on the state it saw; the row has moved on.
    const loser = commit<{ code: "stale" }, number>(storage, {
      claim: move(1),
      conflict: () => ({ code: "stale" }),
      apply: () => ({ ok: true, value: 3 }),
    });
    expect(loser).toEqual({ ok: false, conflict: { code: "stale" } });
    expect(
      storage.sql
        .exec("SELECT value FROM counters WHERE key = 'race'")
        .toArray(),
    ).toEqual([{ value: 2 }]);
    // Only the winner's journal row exists.
    expect(
      storage.sql.exec("SELECT type FROM journal ORDER BY seq").toArray(),
    ).toEqual([{ type: "test.won" }]);
    storage.close();
  });

  test("an apply-level row check arbitrates the same race without a mutex", () => {
    const storage = fixture();
    storage.sql.exec("INSERT INTO counters (key, value) VALUES ('race', 1)");
    const seen = (tx: Tx): SqlRow[] =>
      tx.rows("SELECT value FROM counters WHERE key = 'race'");
    const first = commit<{ code: "moved_on" }, number>(storage, {
      claim: fenceless,
      conflict: () => ({ code: "moved_on" as const }),
      apply: (tx) => {
        const row = seen(tx)[0];
        if (!row || Number(row.value) !== 1)
          return { ok: false, conflict: { code: "moved_on" as const } };
        tx.run("UPDATE counters SET value = 2 WHERE key = 'race'");
        return { ok: true, value: 2 };
      },
    });
    expect(first).toEqual({ ok: true, value: 2, journal: [] });
    const second = commit<{ code: "moved_on" }, number>(storage, {
      claim: fenceless,
      conflict: () => ({ code: "moved_on" as const }),
      apply: (tx) => {
        const row = seen(tx)[0];
        if (!row || Number(row.value) !== 1)
          return { ok: false, conflict: { code: "moved_on" as const } };
        tx.run("UPDATE counters SET value = 3 WHERE key = 'race'");
        return { ok: true, value: 3 };
      },
    });
    expect(second).toEqual({ ok: false, conflict: { code: "moved_on" } });
    expect(
      storage.sql
        .exec("SELECT value FROM counters WHERE key = 'race'")
        .toArray(),
    ).toEqual([{ value: 2 }]);
    storage.close();
  });

  test("a failed commit leaves no sequence gap behind", () => {
    const storage = fixture();
    const append = (): { ok: true; value: number } =>
      commit(storage, {
        claim: fenceless,
        conflict: () => ({ code: "never" as const }),
        apply: (tx) => ({ ok: true, value: tx.journal("test.tick", null, {}) }),
      }) as { ok: true; value: number };
    expect(append().value).toBe(1);

    // A commit that allocates a sequence and then fails must leave it unspent.
    const failed = commit<{ code: "late" }, number>(storage, {
      claim: fenceless,
      conflict: () => ({ code: "late" as const }),
      apply: (tx) => {
        tx.journal("test.doomed", null, {});
        return { ok: false, conflict: { code: "late" as const } };
      },
    });
    expect(failed).toEqual({ ok: false, conflict: { code: "late" } });

    // The next successful append takes the sequence the failure would have spent.
    expect(append().value).toBe(2);
    expect(
      storage.sql.exec("SELECT seq, type FROM journal ORDER BY seq").toArray(),
    ).toEqual([
      { seq: 1, type: "test.tick" },
      { seq: 2, type: "test.tick" },
    ]);
    storage.close();
  });
});
