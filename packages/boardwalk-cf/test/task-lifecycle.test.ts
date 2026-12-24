import { describe, expect, test } from "bun:test";
import type { VerifiedCaller } from "@vercel/board";
import { FULL_ACCESS } from "@vercel/board/access";
import { createTasksRoutes } from "../src/routes/tasks.ts";
import { ShimStorage } from "../src/storage/shim.ts";
import { BoardStore } from "../src/store/store.ts";

const AUTHOR = {
  by: { actor: "agent:ada", principal: "prj_run", profile: null },
  view: null,
};

const caller = (): VerifiedCaller => ({
  identity: {
    principal: {
      id: "prj_run",
      kind: "deployment",
      handle: "run",
      expiresAt: null,
      access: FULL_ACCESS,
    },
    author: { actor: "agent:ada", principal: "prj_run", profile: null },
    actor: {
      id: "agent:ada",
      kind: "agent",
      handle: "ada",
      name: "Ada",
      avatar: null,
    },
  },
  origin: {},
});

const signal = (): AbortSignal => new AbortController().signal;
const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function makeStore(): BoardStore {
  let tick = 0;
  return new BoardStore(new ShimStorage(":memory:"), {
    now: () =>
      new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + tick++ * 1000).toISOString(),
  });
}

function makeTask(store: BoardStore, text: string): string {
  const made = store.createTask({
    channel: "dev",
    text,
    author: AUTHOR,
    owner: "prj_run",
  });
  if (!made.ok) throw new Error("fixture task failed");
  return made.value.message.id;
}

const typesOf = (store: BoardStore): string[] =>
  store.eventsAfter(0).map((entry) => entry.type);

describe("task lifecycle events", () => {
  test("taking over a lapsed claim journals task.expired for the previous epoch before the new claim", () => {
    const store = makeStore();
    try {
      const id = makeTask(store, "expiring");
      const first = store.claimTask(id, {
        token: "t1",
        actor: "agent-a",
        leaseSeconds: 0,
      });
      if (!first.ok) throw new Error("first claim failed");
      expect(typesOf(store)).not.toContain("task.expired");

      const second = store.claimTask(id, {
        token: "t2",
        actor: "agent-b",
        leaseSeconds: 60,
      });
      expect(second.ok).toBe(true);

      const events = store.eventsAfter(0);
      const expired = events.filter((entry) => entry.type === "task.expired");
      expect(expired).toHaveLength(1);
      expect(expired[0]?.actor).toBeNull();
      expect(expired[0]?.payload).toMatchObject({ epoch: 1 });
      const claims = events.filter((entry) => entry.type === "task.claimed");
      expect(claims).toHaveLength(2);
      expect(Number(expired[0]?.seq)).toBeGreaterThan(Number(claims[0]?.seq));
      expect(Number(expired[0]?.seq)).toBeLessThan(Number(claims[1]?.seq));
    } finally {
      store.close();
    }
  });

  test("a first claim on a ready task journals no task.expired", () => {
    const store = makeStore();
    try {
      const id = makeTask(store, "fresh");
      const claimed = store.claimTask(id, {
        token: "t1",
        actor: "agent-a",
        leaseSeconds: 60,
      });
      expect(claimed.ok).toBe(true);
      expect(typesOf(store)).not.toContain("task.expired");
    } finally {
      store.close();
    }
  });

  test("deleting a task's root cancels the open task in the same write", () => {
    const store = makeStore();
    try {
      const id = makeTask(store, "delete me");
      const claimed = store.claimTask(id, {
        token: "t1",
        actor: "agent-a",
        leaseSeconds: 600,
      });
      if (!claimed.ok) throw new Error("claim failed");

      const deleted = store.deleteMessage(id, { actor: "agent:ada" });
      expect(deleted.ok).toBe(true);

      const types = typesOf(store);
      expect(types).toContain("task.canceled");
      expect(types.indexOf("task.canceled")).toBeLessThan(
        types.indexOf("message.deleted"),
      );
      const canceled = store
        .eventsAfter(0)
        .find((entry) => entry.type === "task.canceled");
      expect(canceled?.payload).toMatchObject({ reason: "deleted" });
      expect(store.tasksByState("claimed")).toHaveLength(0);
      expect(store.tasksByState("ready")).toHaveLength(0);
      // The held claim is gone with the task: its proof no longer completes it.
      const completed = store.completeTask(id, {
        epoch: claimed.value.claim.epoch,
        token: "t1",
      });
      expect(completed.ok).toBe(false);
    } finally {
      store.close();
    }
  });

  test("deleting the root of a finished task leaves its outcome alone", () => {
    const store = makeStore();
    try {
      const id = makeTask(store, "done already");
      const canceled = store.cancelTask(id, { reason: "not needed" });
      expect(canceled.ok).toBe(true);
      const before = typesOf(store).filter((type) => type === "task.canceled");

      expect(store.deleteMessage(id, { actor: "agent:ada" }).ok).toBe(true);
      const after = typesOf(store).filter((type) => type === "task.canceled");
      expect(after).toHaveLength(before.length);
    } finally {
      store.close();
    }
  });
});

describe("held claims and task commits", () => {
  test("a lease renewal does not rescan for held claims, and a release still wakes them", async () => {
    const store = makeStore();
    // A cadence far beyond the test: only a commit wake can rescan.
    const routes = createTasksRoutes(store, { claimCadenceMs: 60_000 });
    try {
      const made = await routes.createTask(
        caller(),
        { channel: "dev", text: "the only task" },
        signal(),
      );
      const id = made.task.id;
      const first = await routes.claimTask(
        caller(),
        { id, lease: 600 },
        signal(),
      );

      let scans = 0;
      const tasksByState = store.tasksByState.bind(store);
      store.tasksByState = ((...args: Parameters<typeof tasksByState>) => {
        scans += 1;
        return tasksByState(...args);
      }) as typeof store.tasksByState;

      const held = routes.claimReadyTask(
        caller(),
        { channel: "dev", lease: 60, wait: 5 },
        signal(),
      );
      await pause(50);
      const idle = scans;
      expect(idle).toBeGreaterThan(0);

      await routes.renewTask(
        caller(),
        { id, epoch: first.claim.epoch, token: first.claim.token, lease: 600 },
        signal(),
      );
      await pause(80);
      expect(scans).toBe(idle);

      await routes.releaseTask(
        caller(),
        { id, epoch: first.claim.epoch, token: first.claim.token },
        signal(),
      );
      const answer = await held;
      expect(answer.task?.id).toBe(id);
      expect(scans).toBeGreaterThan(idle);
    } finally {
      store.close();
    }
  });

  test("creating a task already claimed but assigned to someone else is refused before anything is written", async () => {
    const store = makeStore();
    const routes = createTasksRoutes(store, { claimCadenceMs: 20 });
    try {
      const before = store.eventsAfter(0).length;
      let refusal: { status?: number; code?: string } | null = null;
      try {
        await routes.createTask(
          caller(),
          { channel: "dev", text: "not mine", claim: true, for: "prj_run:bob" },
          signal(),
        );
      } catch (error) {
        refusal = error as { status?: number; code?: string };
      }
      expect(refusal?.status).toBe(409);
      expect(refusal?.code).toBe("task_assigned");
      expect(store.eventsAfter(0).length).toBe(before);
    } finally {
      store.close();
    }
  });
});
