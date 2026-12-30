import { describe, expect, test } from "bun:test";
import { BoardStore } from "../store/store.ts";
import { ShimStorage } from "../storage/shim.ts";
import type { Storage } from "../storage/interface.ts";
import type { AuthorBlob } from "../model/types.ts";

const AUTHOR: AuthorBlob = {
  by: { actor: "ada", principal: "prj_1", profile: null },
  view: { kind: "person", handle: "ada", name: "Ada", avatar: null },
};

class CountingStorage implements Storage {
  count = 0;
  reads = 0;
  readonly sql: Storage["sql"];
  private readonly inner: ShimStorage;

  constructor(inner: ShimStorage) {
    this.inner = inner;
    this.sql = {
      exec: (query, ...bindings) => {
        if (bindings.length > 100) {
          throw new Error(`too many SQL bind parameters: ${bindings.length}`);
        }
        this.count++;
        if (/^\s*SELECT/i.test(query)) this.reads++;
        return inner.sql.exec(query, ...bindings);
      },
    };
  }

  transactionSync<T>(callback: () => T): T {
    return this.inner.transactionSync(callback);
  }
}

function requireOk<T>(
  result: { ok: true; value: T } | { ok: false },
  what: string,
): T {
  if (!result.ok) throw new Error(`${what} failed`);
  return result.value;
}

function fixture() {
  let nowMs = Date.UTC(2026, 0, 1);
  const storage = new ShimStorage(":memory:");
  const counter = new CountingStorage(storage);
  const store = new BoardStore(counter, {
    now: () => new Date(nowMs).toISOString(),
  });
  return {
    store,
    counter,
    advance: (seconds: number) => {
      nowMs += seconds * 1000;
    },
    close: () => storage.close(),
  };
}

describe("task edge paths", () => {
  test("fencing epochs rise monotonically and stale tokens or epochs lose", () => {
    const { store, advance, close } = fixture();
    try {
      const created = requireOk(
        store.createTask({
          channel: "dev",
          text: "fenced",
          author: AUTHOR,
          owner: "prj_1",
        }),
        "create",
      );
      const id = created.message.id;
      const first = requireOk(
        store.claimTask(id, {
          actor: "ada",
          token: "tok-1",
          leaseSeconds: 10,
        }),
        "first claim",
      );
      expect(first.claim.epoch).toBe(1);
      expect(
        store.claimTask(id, { actor: "bob", token: "tok-b", leaseSeconds: 10 }),
      ).toMatchObject({ ok: false, refusal: { code: "task_claimed" } });

      advance(11);
      const second = requireOk(
        store.claimTask(id, {
          actor: "bob",
          token: "tok-2",
          leaseSeconds: 10,
        }),
        "second claim",
      );
      expect(second.claim.epoch).toBe(2);
      expect(
        store.completeTask(id, {
          epoch: first.claim.epoch,
          token: "tok-1",
        }),
      ).toMatchObject({ ok: false, refusal: { code: "claim_lost" } });
      expect(
        store.renewTask(id, {
          epoch: second.claim.epoch,
          token: "wrong",
          leaseSeconds: 10,
        }),
      ).toMatchObject({ ok: false, refusal: { code: "claim_lost" } });
      expect(
        store.releaseTask(id, {
          epoch: second.claim.epoch,
          token: "tok-2",
        }),
      ).toMatchObject({
        ok: true,
        value: { task: { state: "ready", claim: null } },
      });
    } finally {
      close();
    }
  });

  test("diamond dependencies only ready when every prerequisite completes", () => {
    const { store, close } = fixture();
    try {
      const root = requireOk(
        store.createTask({
          channel: "dev",
          text: "root",
          author: AUTHOR,
          owner: "prj_1",
          claim: true,
          token: "root-tok",
          leaseSeconds: 60,
        }),
        "root",
      );
      const left = requireOk(
        store.createTask({
          channel: "dev",
          text: "left",
          author: AUTHOR,
          owner: "prj_1",
          needs: [root.message.id],
        }),
        "left",
      );
      const right = requireOk(
        store.createTask({
          channel: "dev",
          text: "right",
          author: AUTHOR,
          owner: "prj_1",
          needs: [root.message.id],
        }),
        "right",
      );
      const bottom = requireOk(
        store.createTask({
          channel: "dev",
          text: "bottom",
          author: AUTHOR,
          owner: "prj_1",
          needs: [left.message.id, right.message.id],
        }),
        "bottom",
      );
      // A direct or indirect cycle is refused without changing existing needs.
      expect(
        store.setTaskNeeds(bottom.message.id, {
          needs: [bottom.message.id],
        }),
      ).toMatchObject({ ok: false, refusal: { code: "invalid_needs" } });
      expect(
        store.setTaskNeeds(root.message.id, {
          needs: [bottom.message.id],
        }),
      ).toMatchObject({ ok: false, refusal: { code: "invalid_needs" } });
      expect(root.claim).not.toBeNull();
      requireOk(
        store.completeTask(root.message.id, {
          epoch: root.claim!.epoch,
          token: "root-tok",
        }),
        "complete root",
      );
      expect(store.getMessage(left.message.id)).toMatchObject({
        ok: true,
        value: { task: { state: "ready" } },
      });
      expect(store.getMessage(bottom.message.id)).toMatchObject({
        ok: true,
        value: { task: { state: "waiting" } },
      });

      const leftClaim = requireOk(
        store.claimTask(left.message.id, {
          actor: "ada",
          token: "left-tok",
          leaseSeconds: 60,
        }),
        "claim left",
      );
      requireOk(
        store.completeTask(left.message.id, {
          epoch: leftClaim.claim.epoch,
          token: "left-tok",
        }),
        "complete left",
      );
      expect(store.getMessage(bottom.message.id)).toMatchObject({
        ok: true,
        value: { task: { state: "waiting" } },
      });
      const rightClaim = requireOk(
        store.claimTask(right.message.id, {
          actor: "ada",
          token: "right-tok",
          leaseSeconds: 60,
        }),
        "claim right",
      );
      requireOk(
        store.completeTask(right.message.id, {
          epoch: rightClaim.claim.epoch,
          token: "right-tok",
        }),
        "complete right",
      );
      expect(store.getMessage(bottom.message.id)).toMatchObject({
        ok: true,
        value: { task: { state: "ready" } },
      });
    } finally {
      close();
    }
  });

  test("atomic batch rollback and bounded queries for many dependency edges", () => {
    const { store, counter, close } = fixture();
    try {
      const before = store.tasksByState().length;
      expect(
        store.createTasks({
          channel: "tasks",
          author: AUTHOR,
          owner: "prj_1",
          clientId: "rollback-batch",
          tasks: [
            { text: "should roll back" },
            {
              text: "invalid second",
              needs: [{ kind: "id", ref: "9999" }],
            },
          ],
        }),
      ).toMatchObject({ ok: false, refusal: { code: "invalid_needs" } });
      expect(store.tasksByState().length).toBe(before);
      expect(store.findBatch("rollback-batch")).toEqual({
        ok: false,
        code: "not_found",
      });

      const prereqs = Array.from(
        { length: 24 },
        (_, i) =>
          requireOk(
            store.createTask({
              channel: "tasks",
              text: `prereq ${i}`,
              author: AUTHOR,
              owner: "prj_1",
            }),
            "prereq",
          ).message.id,
      );
      counter.reads = 0;
      requireOk(
        store.createTask({
          channel: "tasks",
          text: "many needs",
          author: AUTHOR,
          owner: "prj_1",
          needs: prereqs,
        }),
        "many needs",
      );
      // One batched state lookup, not one read per edge.
      expect(counter.reads).toBeLessThanOrEqual(10);

      counter.reads = 0;
      const manyDeps = requireOk(
        store.setTaskNeeds(prereqs[0]!, { needs: prereqs.slice(1) }),
        "set many needs",
      );
      expect(manyDeps.task?.needs).toHaveLength(prereqs.length - 1);
      expect(counter.reads).toBeLessThanOrEqual(16);
    } finally {
      close();
    }
  });
});
