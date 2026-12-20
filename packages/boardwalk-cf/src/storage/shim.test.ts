import { describe, expect, test } from "bun:test";
import { ShimStorage } from "./shim.ts";

describe("the SQLite shim behind the storage seam", () => {
  test("exec reads rows and applies writes through the same surface", () => {
    const storage = new ShimStorage(":memory:");
    storage.sql.exec(
      "CREATE TABLE t (a INTEGER PRIMARY KEY, b TEXT NOT NULL, c TEXT)",
    );
    storage.sql.exec(
      "INSERT INTO t (a, b, c) VALUES (?, ?, ?)",
      1,
      "one",
      null,
    );
    storage.sql.exec("INSERT INTO t (a, b, c) VALUES (?, ?, ?)", 2, "two", "x");
    const rows = storage.sql.exec("SELECT a, b, c FROM t ORDER BY a").toArray();
    expect(rows).toEqual([
      { a: 1, b: "one", c: null },
      { a: 2, b: "two", c: "x" },
    ]);
    const writes = storage.sql
      .exec("UPDATE t SET b = ? WHERE a = ?", "uno", 1)
      .toArray();
    expect(writes).toEqual([]);
    storage.close();
  });

  test("a transaction commits when its callback returns", () => {
    const storage = new ShimStorage(":memory:");
    storage.sql.exec("CREATE TABLE t (v INTEGER NOT NULL)");
    storage.transactionSync(() => {
      storage.sql.exec("INSERT INTO t (v) VALUES (?)", 7);
    });
    expect(storage.sql.exec("SELECT v FROM t").toArray()).toEqual([{ v: 7 }]);
    storage.close();
  });

  test("a throwing callback rolls the transaction back and propagates", () => {
    const storage = new ShimStorage(":memory:");
    storage.sql.exec("CREATE TABLE t (v INTEGER NOT NULL)");
    storage.sql.exec("INSERT INTO t (v) VALUES (?)", 1);
    expect(() =>
      storage.transactionSync(() => {
        storage.sql.exec("INSERT INTO t (v) VALUES (?)", 2);
        throw new Error("no");
      }),
    ).toThrow("no");
    expect(storage.sql.exec("SELECT v FROM t").toArray()).toEqual([{ v: 1 }]);
    storage.close();
  });

  test("an async transaction callback is refused, not silently committed", () => {
    const storage = new ShimStorage(":memory:");
    storage.sql.exec("CREATE TABLE t (v INTEGER NOT NULL)");
    let escalated = false;
    expect(() =>
      storage.transactionSync(() => {
        storage.sql.exec("INSERT INTO t (v) VALUES (?)", 3);
        escalated = true;
        return Promise.resolve(1);
      }),
    ).toThrow(/synchronous|await/i);
    expect(escalated).toBe(true);
    // The write the async callback made must be gone: the transaction rolled back.
    expect(storage.sql.exec("SELECT v FROM t").toArray()).toEqual([]);
    storage.close();
  });

  test("a nested transactionSync joins the outer transaction and commits with it", () => {
    const storage = new ShimStorage(":memory:");
    storage.sql.exec("CREATE TABLE t (v INTEGER NOT NULL)");
    storage.transactionSync(() => {
      storage.sql.exec("INSERT INTO t (v) VALUES (?)", 1);
      storage.transactionSync(() => {
        storage.sql.exec("INSERT INTO t (v) VALUES (?)", 2);
      });
      // The nested call must not have committed on its own.
      storage.sql.exec("DELETE FROM t WHERE v = ?", 2);
    });
    expect(storage.sql.exec("SELECT v FROM t").toArray()).toEqual([{ v: 1 }]);
    storage.close();
  });

  test("bindings carry null, numbers, text, and blobs", () => {
    const storage = new ShimStorage(":memory:");
    storage.sql.exec("CREATE TABLE t (n INTEGER, s TEXT, b BLOB, z INTEGER)");
    const blob = new Uint8Array([1, 2, 3]);
    storage.sql.exec(
      "INSERT INTO t (n, s, b, z) VALUES (?, ?, ?, ?)",
      42,
      "text",
      blob,
      null,
    );
    const row = storage.sql.exec("SELECT n, s, b, z FROM t").toArray()[0];
    expect(row?.n).toBe(42);
    expect(row?.s).toBe("text");
    expect(row?.b).toEqual(blob);
    expect(row?.z).toBe(null);
    storage.close();
  });
});
