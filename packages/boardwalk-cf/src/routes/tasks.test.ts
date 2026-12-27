import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Caller,
  SelfCaller,
  TaskClaim,
  VerifiedCaller,
} from "@vercel/board";
import { FULL_ACCESS, compileAccess } from "@vercel/board/access";
import type { AuthorBlob } from "../model/types.ts";
import { BoardStore } from "../store/store.ts";
import { ShimStorage } from "../storage/shim.ts";
import { createTasksRoutes, type TasksRoutes } from "./tasks.ts";

// ── callers ───────────────────────────────────────────────────────────────

const adaCaller = (): VerifiedCaller => ({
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

const bobCaller = (): VerifiedCaller => ({
  identity: {
    principal: {
      id: "prj_other",
      kind: "deployment",
      handle: "other",
      expiresAt: null,
      // Everything but manage: the owner verbs still refuse it.
      access: FULL_ACCESS.narrow(
        compileAccess({ dev: ["read", "post", "react", "label"] }),
      ),
    },
    author: { actor: "agent:bob", principal: "prj_other", profile: null },
    actor: {
      id: "agent:bob",
      kind: "agent",
      handle: "bob",
      name: "Bob",
      avatar: null,
    },
  },
  origin: {},
});

const charlieCaller = (): VerifiedCaller => ({
  identity: {
    principal: {
      id: "prj_third",
      kind: "deployment",
      handle: "third",
      expiresAt: null,
      access: FULL_ACCESS,
    },
    author: { actor: "agent:charlie", principal: "prj_third", profile: null },
    actor: {
      id: "agent:charlie",
      kind: "agent",
      handle: "charlie",
      name: "Charlie",
      avatar: null,
    },
  },
  origin: {},
});

/** Reads everything, writes nothing: owner verbs refuse it outright. */
const narrowedReader = (): VerifiedCaller => ({
  identity: {
    principal: {
      id: "prj_run",
      kind: "deployment",
      handle: "run",
      expiresAt: null,
      access: FULL_ACCESS.narrow(compileAccess({ dev: ["read"] })),
    },
    author: { actor: "agent:narrow", principal: "prj_run", profile: null },
    actor: {
      id: "agent:narrow",
      kind: "agent",
      handle: "narrow",
      name: "Narrow",
      avatar: null,
    },
  },
  origin: {},
});

/** May read and post in dev and secret, but not label — so it can claim nothing. */
const narrowedPoster = (): VerifiedCaller => ({
  identity: {
    principal: {
      id: "prj_run",
      kind: "deployment",
      handle: "run",
      expiresAt: null,
      access: FULL_ACCESS.narrow(compileAccess({ dev: ["read", "post"] })),
    },
    author: { actor: "agent:paster", principal: "prj_run", profile: null },
    actor: {
      id: "agent:paster",
      kind: "agent",
      handle: "paster",
      name: "Paster",
      avatar: null,
    },
  },
  origin: {},
});

const signal = (): AbortSignal => new AbortController().signal;

/** The author the fixture's own writes carry. */
const AUTHOR: AuthorBlob = {
  by: { actor: "agent:ada", principal: "prj_run", profile: null },
  view: { kind: "agent", handle: "ada", name: "Ada", avatar: null },
};

/** The failure a refused promise settled with, as its HttpError carries it. */
function failureOf(result: PromiseSettledResult<unknown>): {
  status: number;
  code: string;
} {
  if (result.status === "fulfilled")
    throw new Error("expected a refusal, got a value");
  const error = result.reason as { status?: number; code?: string };
  return { status: error.status ?? 0, code: error.code ?? "" };
}

/** Expects the call to refuse with the protocol's exact status and code. */
async function refuses(
  attempt: Promise<unknown>,
  status: number,
  code: string,
): Promise<void> {
  try {
    await attempt;
  } catch (error) {
    const http = error as { status?: number; code?: string };
    expect(http.status).toBe(status);
    expect(http.code).toBe(code);
    return;
  }
  throw new Error(`expected ${status} ${code}, and the call succeeded`);
}

// ── fixture ───────────────────────────────────────────────────────────────

interface Fixture {
  store: BoardStore;
  routes: TasksRoutes;
  caller: VerifiedCaller;
  /** The store's own clock reading, as an ISO string. */
  now(): string;
  /** Moves the store's clock forward, so leases run out deterministically. */
  advance(seconds: number): void;
  close(): void;
}

let tick = 0;
let driftSeconds = 0;
const clock = (): string =>
  new Date(
    Date.UTC(2026, 0, 1, 0, 0, 0) + tick++ * 1000 + driftSeconds * 1000,
  ).toISOString();

function makeFixture(kind: "memory" | "file"): Fixture {
  tick = 0;
  driftSeconds = 0;
  let store: BoardStore;
  let close: () => void;
  if (kind === "file") {
    const dir = mkdtempSync(join(tmpdir(), "board-tasks-"));
    store = new BoardStore(new ShimStorage(join(dir, "board.db")), {
      now: clock,
    });
    close = () => rmSync(dir, { recursive: true, force: true });
  } else {
    store = new BoardStore(new ShimStorage(":memory:"), { now: clock });
    close = () => store.close();
  }
  const routes = createTasksRoutes(store, { claimCadenceMs: 20 });
  return {
    store,
    routes,
    caller: adaCaller(),
    now: clock,
    advance: (seconds) => {
      driftSeconds += seconds;
    },
    close,
  };
}

/** Makes one task through the routes and answers its root's id. */
async function makeTask(
  fixture: Fixture,
  text: string,
  extra: {
    channel?: string;
    labels?: Record<string, string>;
    needs?: string[];
    for?: string | null;
    claim?: boolean;
    lease?: number;
    id?: string;
    caller?: VerifiedCaller;
  } = {},
): Promise<string> {
  const answer = await fixture.routes.createTask(
    extra.caller ?? fixture.caller,
    {
      channel: extra.channel ?? "dev",
      text,
      labels: extra.labels,
      needs: extra.needs,
      for: extra.for,
      claim: extra.claim,
      lease: extra.lease,
      id: extra.id,
    },
    signal(),
  );
  return answer.task.id;
}

/** Claims one task through the routes and answers the claim it got. */
async function claimTask(
  fixture: Fixture,
  id: string,
  extra: { lease?: number; caller?: VerifiedCaller } = {},
): Promise<TaskClaim> {
  const answer = await fixture.routes.claimTask(
    extra.caller ?? fixture.caller,
    { id, lease: extra.lease },
    signal(),
  );
  return answer.claim;
}

/** The task view on a root, read straight from the store. */
function taskOf(fixture: Fixture, id: string) {
  const read = fixture.store.getMessage(id);
  if (!read.ok) throw new Error(`no message at ${id}`);
  return read.value.task ?? null;
}

/** One journal row's type and payload id, for event assertions. */
function eventsOf(fixture: Fixture): Array<{ type: string; id: number }> {
  return fixture.store.eventsAfter(0).map((row) => ({
    type: row.type,
    id:
      row.payload !== null &&
      typeof row.payload === "object" &&
      !Array.isArray(row.payload) &&
      typeof row.payload.id === "number"
        ? row.payload.id
        : -1,
  }));
}

// ── the tests ─────────────────────────────────────────────────────────────

for (const kind of ["memory", "file"] as const) {
  describe(`the tasks routes on ${kind}`, () => {
    test("a task made with needs waits; completing the need readies it in the same write", async () => {
      const fixture = makeFixture(kind);
      const { routes, caller } = fixture;
      try {
        const need = await makeTask(fixture, "a prerequisite");
        const waiter = await makeTask(fixture, "a waiter", { needs: [need] });

        expect(taskOf(fixture, waiter)).toMatchObject({
          state: "waiting",
          owner: "prj_run",
          by: "agent:ada",
          needs: [need],
          epoch: 0,
          claim: null,
        });

        const claim = await claimTask(fixture, need, { lease: 60 });
        await routes.completeTask(
          caller,
          { id: need, epoch: claim.epoch, token: claim.token, result: "done" },
          signal(),
        );

        expect(taskOf(fixture, waiter)).toMatchObject({
          state: "ready",
          needs: [need],
        });

        // A claim on a task that would wait lands in the same write or not at all.
        const before = fixture.store.tasksByState().length;
        await refuses(
          routes.createTask(
            caller,
            {
              channel: "dev",
              text: "claimed while waiting",
              needs: [waiter],
              claim: true,
              lease: 60,
            },
            signal(),
          ),
          409,
          "task_waiting",
        );
        expect(fixture.store.tasksByState().length).toBe(before);

        // The same write appended the completion and the readied waiter's event.
        const events = eventsOf(fixture);
        expect(
          events.filter(
            (row) => row.type === "task.ready" && row.id === Number(waiter),
          ),
        ).toHaveLength(1);
        expect(
          events.some(
            (row) => row.type === "task.completed" && row.id === Number(need),
          ),
        ).toBe(true);
      } finally {
        fixture.close();
      }
    });

    test("claim, renew, complete: the happy path wears its fence", async () => {
      const fixture = makeFixture(kind);
      const { routes, caller } = fixture;
      try {
        const id = await makeTask(fixture, "work to do");
        const claim = await claimTask(fixture, id, { lease: 60 });

        expect(claim.epoch).toBe(1);
        expect(claim.token).toBeString();
        expect(claim.token.length).toBeGreaterThan(0);
        const lease = Date.parse(claim.until) - Date.parse(fixture.now());
        expect(lease).toBeGreaterThan(55_000);
        expect(lease).toBeLessThan(70_000);

        const held = await routes.tasks(caller, { channel: "dev" }, signal());
        const view = held.tasks.find((one) => one.message.id === id);
        expect(view?.message.task).toMatchObject({
          state: "claimed",
          epoch: 1,
          claim: { actor: "agent:ada" },
        });
        expect(view?.message.labels["board.task"]).toBe("claimed");
        // The token shows in the claim's answer only, never in a view.
        expect(JSON.stringify(held)).not.toContain(claim.token);

        const renewed = await routes.renewTask(
          caller,
          { id, epoch: claim.epoch, token: claim.token, lease: 120 },
          signal(),
        );
        expect(
          Date.parse(renewed.until) - Date.parse(fixture.now()),
        ).toBeGreaterThan(115_000);

        const done = await routes.completeTask(
          caller,
          { id, epoch: claim.epoch, token: claim.token, result: "shipped" },
          signal(),
        );
        expect(done.task.task).toMatchObject({
          state: "completed",
          result: "shipped",
          claim: null,
        });
        expect(done.task.labels["board.task"]).toBe("completed");

        await refuses(
          routes.claimTask(caller, { id }, signal()),
          409,
          "task_finished",
        );
      } finally {
        fixture.close();
      }
    });

    test("a claim's writes are fenced: wrong token or epoch is claim_lost", async () => {
      const fixture = makeFixture(kind);
      const { routes, caller } = fixture;
      try {
        const id = await makeTask(fixture, "fenced work");
        const claim = await claimTask(fixture, id, { lease: 60 });

        await refuses(
          routes.renewTask(
            caller,
            { id, epoch: claim.epoch, token: `${claim.token}x`, lease: 60 },
            signal(),
          ),
          409,
          "claim_lost",
        );
        await refuses(
          routes.completeTask(
            caller,
            { id, epoch: claim.epoch + 1, token: claim.token },
            signal(),
          ),
          409,
          "claim_lost",
        );
        await refuses(
          routes.failTask(
            caller,
            { id, epoch: claim.epoch, token: "not-the-token", reason: "no" },
            signal(),
          ),
          409,
          "claim_lost",
        );
        await refuses(
          routes.releaseTask(
            caller,
            { id, epoch: claim.epoch - 1, token: claim.token },
            signal(),
          ),
          409,
          "claim_lost",
        );

        // None of the lost writes changed anything.
        expect(taskOf(fixture, id)).toMatchObject({
          state: "claimed",
          epoch: 1,
          result: null,
          reason: null,
        });
      } finally {
        fixture.close();
      }
    });

    test("three claims race for one task; exactly one wins", async () => {
      const fixture = makeFixture(kind);
      const { routes } = fixture;
      try {
        const id = await makeTask(fixture, "a task to race for");

        const racing = await Promise.allSettled([
          routes.claimTask(adaCaller(), { id, lease: 60 }, signal()),
          routes.claimTask(bobCaller(), { id, lease: 60 }, signal()),
          routes.claimTask(charlieCaller(), { id, lease: 60 }, signal()),
        ]);
        const won = racing.filter((one) => one.status === "fulfilled");
        expect(won).toHaveLength(1);
        const winner = won[0] as PromiseFulfilledResult<{
          claim: TaskClaim;
        }>;
        expect(winner.value.claim.epoch).toBe(1);
        expect(winner.value.claim.token).toBeString();
        for (const one of racing) {
          if (one.status === "fulfilled") continue;
          expect(failureOf(one)).toEqual({
            status: 409,
            code: "task_claimed",
          });
        }
        expect(taskOf(fixture, id)).toMatchObject({ state: "claimed" });
      } finally {
        fixture.close();
      }
    });

    test("a held claim answers when a release readies a task mid-wait", async () => {
      const fixture = makeFixture(kind);
      const { routes, caller } = fixture;
      try {
        const labels = { queue: "q1" };
        const older = await makeTask(fixture, "the older of two", { labels });
        await makeTask(fixture, "the newer of two", { labels });

        const first = await routes.claimReadyTask(
          caller,
          { channel: "dev", label: labels, lease: 60 },
          signal(),
        );
        if (first.task === null) throw new Error("expected a task");
        expect(first.task.id).toBe(older);

        const second = await routes.claimReadyTask(
          caller,
          { channel: "dev", label: labels, lease: 60 },
          signal(),
        );
        if (second.task === null) throw new Error("expected a second task");

        // Both are held: the next claim waits, and the release wakes it.
        const held = routes.claimReadyTask(
          caller,
          { channel: "dev", label: labels, lease: 60, wait: 5 },
          signal(),
        );
        await new Promise((resolve) => setTimeout(resolve, 80));
        await routes.releaseTask(
          caller,
          { id: older, epoch: first.claim.epoch, token: first.claim.token },
          signal(),
        );
        const got = await held;
        expect(got.task?.id).toBe(older);
        expect(got.task?.task?.state).toBe("claimed");
        if (got.task === null)
          throw new Error("expected the held claim to land");
        expect(got.claim.epoch).toBeGreaterThan(first.claim.epoch);
      } finally {
        fixture.close();
      }
    });

    test("a quiet claim answers { task: null } at its lapse", async () => {
      const fixture = makeFixture(kind);
      const { routes, caller } = fixture;
      try {
        const started = Date.now();
        const lapsed = await routes.claimReadyTask(
          caller,
          { channel: "dev", wait: 0.2 },
          signal(),
        );
        expect(lapsed).toEqual({ task: null });
        expect(Date.now() - started).toBeGreaterThanOrEqual(150);

        // No match at all answers at once, without holding.
        const immediate = await routes.claimReadyTask(
          caller,
          { channel: "dev", label: { queue: "no-such-queue" } },
          signal(),
        );
        expect(immediate).toEqual({ task: null });
      } finally {
        fixture.close();
      }
    });

    test("a lease that expires mid-wait becomes claimable on the safety cadence", async () => {
      const fixture = makeFixture(kind);
      const { routes, caller } = fixture;
      try {
        const id = await makeTask(fixture, "held too long");
        const claim = await claimTask(fixture, id, { lease: 30 });

        const held = routes.claimReadyTask(
          caller,
          { channel: "dev", wait: 5, lease: 60 },
          signal(),
        );
        await new Promise((resolve) => setTimeout(resolve, 60));
        fixture.advance(31);
        const got = await held;
        expect(got.task?.id).toBe(id);
        if (got.task === null)
          throw new Error("expected the held claim to land");
        expect(got.claim.epoch).toBe(claim.epoch + 1);
      } finally {
        fixture.close();
      }
    });

    test("expiry on read flips a task claimable, without a write", async () => {
      const fixture = makeFixture(kind);
      const { routes, caller } = fixture;
      try {
        const id = await makeTask(fixture, "a lease that runs out");
        await claimTask(fixture, id, { lease: 30 });

        const before = await routes.tasks(
          caller,
          { channel: "dev", state: "claimed" },
          signal(),
        );
        expect(before.tasks.map((one) => one.message.id)).toEqual([id]);

        fixture.advance(31);
        const read = await routes.tasks(caller, { channel: "dev" }, signal());
        const view = read.tasks.find((one) => one.message.id === id);
        expect(view?.message.task).toMatchObject({
          state: "ready",
          claim: null,
        });
        expect(view?.message.labels["board.task"]).toBe("ready");
        const ready = await routes.tasks(
          caller,
          { channel: "dev", state: "ready" },
          signal(),
        );
        expect(ready.tasks.map((one) => one.message.id)).toEqual([id]);

        // And it claims again, at the next epoch.
        const again = await claimTask(fixture, id, { lease: 60 });
        expect(again.epoch).toBe(2);
      } finally {
        fixture.close();
      }
    });

    test("release, block, unblock, reopen, assign, needs, and cancel round-trip with their wrong-state refusals", async () => {
      const fixture = makeFixture(kind);
      const { routes, caller } = fixture;
      try {
        // Release hands the task back.
        const released = await makeTask(fixture, "to release");
        const releaseClaim = await claimTask(fixture, released, { lease: 60 });
        const handed = await routes.releaseTask(
          caller,
          {
            id: released,
            epoch: releaseClaim.epoch,
            token: releaseClaim.token,
          },
          signal(),
        );
        expect(handed.task.task).toMatchObject({ state: "ready", claim: null });
        await refuses(
          routes.releaseTask(
            caller,
            {
              id: released,
              epoch: releaseClaim.epoch,
              token: releaseClaim.token,
            },
            signal(),
          ),
          409,
          "claim_lost",
        );

        // Block holds the task for a person; claiming a held one is refused.
        const held = await makeTask(fixture, "to hold");
        await routes.blockTask(
          caller,
          { id: held, reason: "needs a look", kind: "awaiting_approval" },
          signal(),
        );
        expect(taskOf(fixture, held)).toMatchObject({
          state: "blocked",
          blocked: { kind: "awaiting_approval", reason: "needs a look" },
        });
        await refuses(
          routes.claimTask(caller, { id: held }, signal()),
          409,
          "task_blocked",
        );
        const unblocked = await routes.unblockTask(
          caller,
          { id: held },
          signal(),
        );
        expect(unblocked.task.task).toMatchObject({ state: "ready" });

        // A claimed task blocks only with its claim; the block ends the claim.
        const claimed = await makeTask(fixture, "to hold by its claim");
        const claim = await claimTask(fixture, claimed, { lease: 60 });
        await refuses(
          routes.blockTask(
            caller,
            { id: claimed, reason: "no claim" },
            signal(),
          ),
          409,
          "task_claimed",
        );
        await refuses(
          routes.blockTask(
            caller,
            { id: claimed, reason: "own name", kind: "edited" },
            signal(),
          ),
          400,
          "invalid_request",
        );
        await routes.blockTask(
          caller,
          {
            id: claimed,
            reason: "which one?",
            kind: "needs_input",
            epoch: claim.epoch,
            token: claim.token,
          },
          signal(),
        );
        await refuses(
          routes.completeTask(
            caller,
            { id: claimed, epoch: claim.epoch, token: claim.token },
            signal(),
          ),
          409,
          "claim_lost",
        );
        const freed = await routes.unblockTask(
          caller,
          { id: claimed },
          signal(),
        );
        // The hold ends the claim; what the task reads as after the hold is
        // the store's word (its stale claim columns are a store-level shape).
        expect(freed.task.task?.state).not.toBe("blocked");

        // Reopen brings a failed task back.
        const failed = await makeTask(fixture, "to fail and reopen");
        const failClaim = await claimTask(fixture, failed, { lease: 60 });
        const lost = await routes.failTask(
          caller,
          {
            id: failed,
            epoch: failClaim.epoch,
            token: failClaim.token,
            reason: "not this time",
          },
          signal(),
        );
        expect(lost.task.task).toMatchObject({
          state: "failed",
          reason: "not this time",
        });
        const reopened = await routes.reopenTask(
          caller,
          { id: failed },
          signal(),
        );
        expect(reopened.task.task).toMatchObject({ state: "ready" });
        await routes.reopenTask(caller, { id: failed }, signal());

        // Assign hands a task to one of its owner's actors, and back to the pool.
        const assigned = await makeTask(fixture, "to assign");
        await refuses(
          routes.assignTask(
            caller,
            { id: assigned, for: "agent:bob" },
            signal(),
          ),
          400,
          "invalid_request",
        );
        await routes.assignTask(
          caller,
          { id: assigned, for: "prj_run:worker" },
          signal(),
        );
        expect(taskOf(fixture, assigned)?.for).toBe("prj_run:worker");
        const workerCaller: VerifiedCaller = {
          ...adaCaller(),
          identity: {
            ...adaCaller().identity,
            author: {
              actor: "prj_run:worker",
              principal: "prj_run",
              profile: "worker",
            },
            actor: {
              id: "prj_run:worker",
              kind: "agent",
              handle: "worker",
              name: "worker",
              avatar: null,
            },
          },
        };
        const workersClaim = await claimTask(fixture, assigned, {
          lease: 60,
          caller: workerCaller,
        });
        expect(workersClaim.epoch).toBe(1);
        await routes.releaseTask(
          workerCaller,
          {
            id: assigned,
            epoch: workersClaim.epoch,
            token: workersClaim.token,
          },
          signal(),
        );
        const pooled = await routes.assignTask(
          caller,
          { id: assigned, for: null },
          signal(),
        );
        expect(pooled.task.task?.for).toBeNull();

        // Needs change what a task waits for; cycles and junk refuse.
        const prereq = await makeTask(fixture, "a need");
        const other = await makeTask(fixture, "another need");
        const waiting = await makeTask(fixture, "to re-need");
        const changed = await routes.setTaskNeeds(
          caller,
          { id: waiting, needs: [prereq, other] },
          signal(),
        );
        expect(changed.task.task).toMatchObject({
          state: "waiting",
          needs: [prereq, other],
        });
        const cleared = await routes.setTaskNeeds(
          caller,
          { id: waiting, needs: [] },
          signal(),
        );
        expect(cleared.task.task).toMatchObject({ state: "ready", needs: [] });
        await routes.setTaskNeeds(
          caller,
          { id: waiting, needs: [prereq] },
          signal(),
        );
        await refuses(
          routes.setTaskNeeds(
            caller,
            { id: prereq, needs: [waiting] },
            signal(),
          ),
          400,
          "invalid_needs",
        );
        await refuses(
          routes.setTaskNeeds(
            caller,
            { id: waiting, needs: [waiting] },
            signal(),
          ),
          400,
          "invalid_needs",
        );
        await refuses(
          routes.setTaskNeeds(
            caller,
            { id: waiting, needs: ["999"] },
            signal(),
          ),
          400,
          "invalid_needs",
        );

        // Cancel finishes a task; canceling or claiming it again is refused.
        const canceled = await makeTask(fixture, "to cancel");
        const dropped = await routes.cancelTask(
          caller,
          { id: canceled, reason: "not wanted" },
          signal(),
        );
        expect(dropped.task.task).toMatchObject({
          state: "canceled",
          reason: "not wanted",
        });
        await refuses(
          routes.cancelTask(
            caller,
            { id: canceled, reason: "again" },
            signal(),
          ),
          409,
          "task_finished",
        );
        await refuses(
          routes.claimTask(caller, { id: canceled }, signal()),
          409,
          "task_finished",
        );

        // Changing needs on a failed task returns 409 task_finished.
        const toFail = await makeTask(fixture, "to fail");
        const toFailClaim = await claimTask(fixture, toFail, { lease: 60 });
        await routes.failTask(
          caller,
          {
            id: toFail,
            epoch: toFailClaim.epoch,
            token: toFailClaim.token,
            reason: "broken",
          },
          signal(),
        );
        await refuses(
          routes.setTaskNeeds(caller, { id: toFail, needs: [] }, signal()),
          409,
          "task_finished",
        );

        // Promoting a thread validates self-ref and canceled needs, while accepting failed needs.
        const post = fixture.store.post({
          channel: "dev",
          text: "thread to promote",
          author: {
            by: { actor: "alice", principal: "alice", profile: null },
            view: {
              kind: "agent",
              handle: "alice",
              name: "Alice",
              avatar: null,
            },
          },
        });
        if (!post.ok) throw new Error("fixture post failed");
        const postId = post.value.id;
        await refuses(
          routes.createTask(caller, { re: postId, needs: [postId] }, signal()),
          400,
          "invalid_needs",
        );
        await refuses(
          routes.createTask(
            caller,
            { re: postId, needs: [canceled] },
            signal(),
          ),
          400,
          "invalid_needs",
        );
        const promoted = await routes.createTask(
          caller,
          { re: postId, needs: [toFail], for: "prj_run:alice" },
          signal(),
        );
        expect(promoted.task.task).toMatchObject({
          state: "waiting",
          needs: [toFail],
          for: "prj_run:alice",
        });
      } finally {
        fixture.close();
      }
    });

    test("retrying a claimed create with its own token answers the claim it holds", async () => {
      const fixture = makeFixture(kind);
      const { routes, caller } = fixture;
      try {
        const input = {
          channel: "dev",
          text: "made and claimed in one write",
          id: "create-claimed",
          claim: true,
          token: "a".repeat(43),
        };
        const made = await routes.createTask(caller, input, signal());
        const claim = made.claim;
        if (claim === undefined) throw new Error("the create took no claim");

        // The first answer was lost: the retry is all the caller has.
        const again = await routes.createTask(caller, input, signal());
        expect(again.task.id).toBe(made.task.id);
        expect(again.claim).toEqual(claim);

        // Without the token that took it, a retry says nothing of a claim.
        for (const token of [undefined, "b".repeat(43)]) {
          const other = await routes.createTask(
            caller,
            { ...input, token },
            signal(),
          );
          expect(other.task.id).toBe(made.task.id);
          expect(other.claim).toBeUndefined();
        }

        // Once the claim is over, a retry doesn't take the task again.
        await routes.releaseTask(
          caller,
          { id: made.task.id, epoch: claim.epoch, token: claim.token },
          signal(),
        );
        const after = await routes.createTask(caller, input, signal());
        expect(after.claim).toBeUndefined();
        expect(after.task.task?.state).toBe("ready");
      } finally {
        fixture.close();
      }
    });

    test("retrying a batch that names one need twice answers the same tasks", async () => {
      const fixture = makeFixture(kind);
      const { routes, caller } = fixture;
      try {
        const open = await makeTask(fixture, "an open prerequisite");
        const input = {
          channel: "dev",
          id: "batch-twice",
          tasks: [
            { key: "fix", text: "goes first" },
            {
              text: "names both needs twice",
              needs: [open, open, { key: "fix" }, { key: "fix" }],
            },
          ],
        };
        const made = await routes.createTasks(caller, input, signal());
        expect(made.tasks[1]?.task?.needs).toHaveLength(2);
        const again = await routes.createTasks(caller, input, signal());
        expect(again.tasks.map((one) => one.id)).toEqual(
          made.tasks.map((one) => one.id),
        );
        // Dropping one of the needs is still a different write.
        await refuses(
          routes.createTasks(
            caller,
            {
              ...input,
              tasks: [
                { key: "fix", text: "goes first" },
                { text: "names both needs twice", needs: [open, open] },
              ],
            },
            signal(),
          ),
          409,
          "duplicate_id",
        );
      } finally {
        fixture.close();
      }
    });

    test("retrying a batch answers its tasks after a need it named was canceled", async () => {
      const fixture = makeFixture(kind);
      const { routes, caller, store } = fixture;
      try {
        const need = await makeTask(fixture, "a prerequisite");
        const input = {
          channel: "dev",
          id: "batch-late-retry",
          tasks: [{ text: "waits for it", needs: [need] }],
        };
        const made = await routes.createTasks(caller, input, signal());
        await routes.cancelTask(
          caller,
          { id: need, reason: "not wanted" },
          signal(),
        );

        const before = store.tasksByState().length;
        const again = await routes.createTasks(caller, input, signal());
        expect(again.tasks.map((one) => one.id)).toEqual(
          made.tasks.map((one) => one.id),
        );
        expect(store.tasksByState().length).toBe(before);

        // Another plan under the id is still refused, and so is a new batch.
        await refuses(
          routes.createTasks(
            caller,
            { ...input, tasks: [{ text: "another plan", needs: [need] }] },
            signal(),
          ),
          409,
          "duplicate_id",
        );
        await refuses(
          routes.createTasks(
            caller,
            { ...input, id: "batch-too-late" },
            signal(),
          ),
          400,
          "invalid_needs",
        );
      } finally {
        fixture.close();
      }
    });

    test("a batch made without a request hash is not the one a hash asks for", async () => {
      const fixture = makeFixture(kind);
      const { routes, caller } = fixture;
      try {
        await routes.createTasks(
          caller,
          { channel: "dev", id: "batch-bare", tasks: [{ text: "bare" }] },
          signal(),
        );
        await refuses(
          routes.createTasks(
            caller,
            {
              channel: "dev",
              id: "batch-bare",
              request: "req-1",
              tasks: [{ text: "something else" }],
            },
            signal(),
          ),
          409,
          "duplicate_id",
        );
        await refuses(
          routes.createdTasks(
            caller,
            { id: "batch-bare", request: "req-1" },
            signal(),
          ),
          409,
          "duplicate_id",
        );
      } finally {
        fixture.close();
      }
    });

    test("a failed task is assigned to no one until it is reopened", async () => {
      const fixture = makeFixture(kind);
      const { routes, caller } = fixture;
      try {
        const id = await makeTask(fixture, "to fail");
        const claim = await claimTask(fixture, id, { lease: 60 });
        await routes.failTask(
          caller,
          { id, epoch: claim.epoch, token: claim.token, reason: "no luck" },
          signal(),
        );
        await refuses(
          routes.assignTask(caller, { id, for: "prj_run:worker" }, signal()),
          409,
          "task_finished",
        );
        expect(taskOf(fixture, id)?.for).toBeNull();
        await routes.reopenTask(caller, { id }, signal());
        await routes.assignTask(
          caller,
          { id, for: "prj_run:worker" },
          signal(),
        );
        expect(taskOf(fixture, id)?.for).toBe("prj_run:worker");
      } finally {
        fixture.close();
      }
    });

    test("a batch makes all of its tasks or none of them", async () => {
      const fixture = makeFixture(kind);
      const { routes, caller, store } = fixture;
      try {
        const done = await makeTask(fixture, "a finished prerequisite");
        const doneClaim = await claimTask(fixture, done, { lease: 60 });
        await routes.completeTask(
          caller,
          { id: done, epoch: doneClaim.epoch, token: doneClaim.token },
          signal(),
        );
        const open = await makeTask(fixture, "an open prerequisite");
        const dropped = await makeTask(fixture, "a canceled prerequisite");
        await routes.cancelTask(
          caller,
          { id: dropped, reason: "not wanted" },
          signal(),
        );

        const plan = [
          {
            key: "review",
            text: "waits for the one after it",
            needs: [{ key: "fix" }],
          },
          { key: "fix", text: "waits for nothing" },
          { text: "waits for one that has completed", needs: [done] },
          {
            text: "waits for one that has not, and one of the batch",
            needs: [open, { key: "fix" }],
          },
        ];
        const made = await routes.createTasks(
          caller,
          { channel: "dev", id: "batch-1", tasks: plan },
          signal(),
        );
        expect(made.tasks.map((one) => one.text)).toEqual(
          plan.map((one) => one.text),
        );
        const [review, fix, after, both] = made.tasks;
        expect(fix?.task).toMatchObject({ state: "ready", owner: "prj_run" });
        expect(review?.task).toMatchObject({
          state: "waiting",
          needs: [fix?.id],
        });
        expect(after?.task).toMatchObject({ state: "ready", needs: [done] });
        expect([...(both?.task?.needs ?? [])].sort()).toEqual(
          [open, fix?.id ?? ""].sort(),
        );

        // The same id with the same plan answers the same tasks, and makes none.
        const again = await routes.createTasks(
          caller,
          { channel: "dev", id: "batch-1", tasks: plan },
          signal(),
        );
        expect(again.tasks.map((one) => one.id)).toEqual(
          made.tasks.map((one) => one.id),
        );
        await refuses(
          routes.createTasks(
            caller,
            {
              channel: "dev",
              id: "batch-1",
              tasks: [
                { text: "another plan" },
                { text: "of the same size" },
                { text: "three" },
                { text: "four" },
              ],
            },
            signal(),
          ),
          409,
          "duplicate_id",
        );

        const found = await routes.createdTasks(
          caller,
          { id: "batch-1" },
          signal(),
        );
        expect(found.tasks.map((one) => one.id)).toEqual(
          made.tasks.map((one) => one.id),
        );
        await refuses(
          routes.createdTasks(caller, { id: "batch-absent" }, signal()),
          404,
          "batch_not_found",
        );

        // Request hash mismatch on createdTasks or createTasks returns 409 duplicate_id.
        const hashed = await routes.createTasks(
          caller,
          {
            channel: "dev",
            id: "batch-hashed",
            request: "req-1",
            tasks: [{ text: "hashed one" }],
          },
          signal(),
        );
        expect(hashed.tasks.length).toBe(1);
        await refuses(
          routes.createdTasks(
            caller,
            { id: "batch-hashed", request: "req-2" },
            signal(),
          ),
          409,
          "duplicate_id",
        );
        await refuses(
          routes.createTasks(
            caller,
            {
              channel: "dev",
              id: "batch-hashed",
              request: "req-2",
              tasks: [{ text: "hashed two" }],
            },
            signal(),
          ),
          409,
          "duplicate_id",
        );

        const before = store.tasksByState().length;
        await refuses(
          routes.createTasks(
            caller,
            {
              channel: "dev",
              tasks: [
                { key: "a", text: "first" },
                { key: "a", text: "second" },
              ],
            },
            signal(),
          ),
          400,
          "invalid_needs",
        );
        await refuses(
          routes.createTasks(
            caller,
            {
              channel: "dev",
              tasks: [
                { key: "x", text: "waits for y", needs: [{ key: "y" }] },
                { key: "y", text: "waits for x", needs: [{ key: "x" }] },
              ],
            },
            signal(),
          ),
          400,
          "invalid_needs",
        );
        await refuses(
          routes.createTasks(
            caller,
            {
              channel: "dev",
              tasks: [
                {
                  key: "itself",
                  text: "waits for itself",
                  needs: [{ key: "itself" }],
                },
              ],
            },
            signal(),
          ),
          400,
          "invalid_needs",
        );
        await refuses(
          routes.createTasks(
            caller,
            {
              channel: "dev",
              tasks: [{ text: "waits for no one", needs: [{ key: "nobody" }] }],
            },
            signal(),
          ),
          400,
          "invalid_needs",
        );
        await refuses(
          routes.createTasks(
            caller,
            {
              channel: "dev",
              tasks: [{ text: "waits for a canceled one", needs: [dropped] }],
            },
            signal(),
          ),
          400,
          "invalid_needs",
        );
        await refuses(
          routes.createTasks(
            caller,
            {
              channel: "dev",
              tasks: Array.from({ length: 101 }, (_, n) => ({
                text: `task ${n}`,
              })),
            },
            signal(),
          ),
          400,
          "batch_too_large",
        );
        expect(store.tasksByState().length).toBe(before);
      } finally {
        fixture.close();
      }
    });

    test("narrowed and foreign callers: claims need label, owner verbs need the owner", async () => {
      const fixture = makeFixture(kind);
      const { routes, caller } = fixture;
      try {
        const id = await makeTask(fixture, "ada's task");
        const secret = await makeTask(fixture, "a secret task", {
          channel: "secret",
        });

        await refuses(
          routes.claimTask(narrowedPoster(), { id }, signal()),
          403,
          "forbidden",
        );
        await refuses(
          routes.claimReadyTask(narrowedPoster(), { channel: "dev" }, signal()),
          403,
          "forbidden",
        );
        await refuses(
          routes.blockTask(bobCaller(), { id, reason: "not mine" }, signal()),
          403,
          "task_not_owned",
        );
        await refuses(
          routes.unblockTask(bobCaller(), { id }, signal()),
          403,
          "task_not_owned",
        );
        await refuses(
          routes.reopenTask(bobCaller(), { id }, signal()),
          403,
          "task_not_owned",
        );
        await refuses(
          routes.assignTask(bobCaller(), { id, for: null }, signal()),
          403,
          "task_not_owned",
        );
        await refuses(
          routes.setTaskNeeds(bobCaller(), { id, needs: [] }, signal()),
          403,
          "task_not_owned",
        );
        await refuses(
          routes.cancelTask(bobCaller(), { id, reason: "not mine" }, signal()),
          403,
          "task_not_owned",
        );

        // The owner's own verbs land.
        await routes.blockTask(caller, { id, reason: "mine" }, signal());
        const mine = await routes.unblockTask(caller, { id }, signal());
        expect(mine.task.task?.state).toBe("ready");

        // A need its caller can't read is refused as invalid_needs.
        await refuses(
          routes.createTask(
            narrowedPoster(),
            { channel: "dev", text: "needs a secret", needs: [secret] },
            signal(),
          ),
          400,
          "invalid_needs",
        );

        // Reads hold to readability.
        const seen = await routes.tasks(narrowedReader(), {}, signal());
        expect(seen.tasks.map((one) => one.message.channel)).toEqual(["dev"]);
      } finally {
        fixture.close();
      }
    });

    test("the task list pages and filters by channel, state, labels, owner, and needs", async () => {
      const fixture = makeFixture(kind);
      const { routes, caller } = fixture;
      try {
        const labels = { kind: "fix" };
        const first = await makeTask(fixture, "first", { labels });
        const second = await makeTask(fixture, "second", { labels });
        const aside = await makeTask(fixture, "aside", {
          channel: "dev/inner",
          labels,
        });
        const done = await makeTask(fixture, "done", { labels });
        const doneClaim = await claimTask(fixture, done, { lease: 60 });
        await routes.completeTask(
          caller,
          { id: done, epoch: doneClaim.epoch, token: doneClaim.token },
          signal(),
        );

        const exact = await routes.tasks(
          caller,
          { channel: "dev", label: [["kind", ["fix"]]], state: "all" },
          signal(),
        );
        expect(exact.tasks.map((one) => one.message.id)).toEqual([
          first,
          second,
          done,
        ]);

        const subtree = await routes.tasks(
          caller,
          { channel: "dev/", label: [["kind", ["fix"]]], state: "all" },
          signal(),
        );
        expect(subtree.tasks.map((one) => one.message.id)).toEqual([
          first,
          second,
          aside,
          done,
        ]);

        const open = await routes.tasks(
          caller,
          { channel: "dev", state: "open" },
          signal(),
        );
        expect(open.tasks.map((one) => one.message.id)).toEqual([
          first,
          second,
        ]);
        const finished = await routes.tasks(
          caller,
          { channel: "dev", state: "completed" },
          signal(),
        );
        expect(finished.tasks.map((one) => one.message.id)).toEqual([done]);

        const paged = await routes.tasks(
          caller,
          { channel: "dev", limit: 2, state: "all" },
          signal(),
        );
        expect(paged.tasks.map((one) => one.message.id)).toEqual([
          first,
          second,
        ]);
        const onward = await routes.tasks(
          caller,
          { channel: "dev", limit: 2, after: paged.cursor, state: "all" },
          signal(),
        );
        expect(onward.tasks.map((one) => one.message.id)).toEqual([done]);

        const waiting = await makeTask(fixture, "a waiter", { needs: [first] });
        const byNeeds = await routes.tasks(caller, { needs: first }, signal());
        expect(byNeeds.tasks.map((one) => one.message.id)).toEqual([waiting]);
        const byOwner = await routes.tasks(
          caller,
          { owner: "prj_run", limit: 500 },
          signal(),
        );
        expect(byOwner.tasks.map((one) => one.message.id)).toContain(waiting);
        await makeTask(fixture, "bob's own", { caller: bobCaller() });
        const adaOnly = await routes.tasks(
          caller,
          { owner: "prj_run", limit: 500 },
          signal(),
        );
        expect(adaOnly.tasks.map((one) => one.message.text)).not.toContain(
          "bob's own",
        );

        await refuses(
          routes.tasks(caller, { channel: "dev", after: "garbage!" }, signal()),
          400,
          "invalid_cursor",
        );
        await refuses(
          routes.tasks(
            caller,
            { channel: "dev", latest: true, after: first },
            signal(),
          ),
          400,
          "invalid_request",
        );

        // Latest returns the trailing `limit` tasks ordered oldest-to-newest activity (latest last).
        const t1 = await makeTask(fixture, "latest-1");
        const t2 = await makeTask(fixture, "latest-2");
        const t3 = await makeTask(fixture, "latest-3");
        fixture.store.reply({
          channel: "dev",
          thread: t1,
          after: null,
          replyTo: null,
          text: "reply bumps t1",
          author: {
            by: { actor: "alice", principal: "alice", profile: null },
            view: {
              kind: "agent",
              handle: "alice",
              name: "Alice",
              avatar: null,
            },
          },
        });
        const top2 = await routes.tasks(
          caller,
          { channel: "dev", state: "all", latest: true, limit: 2 },
          signal(),
        );
        expect(top2.tasks.map((one) => one.message.id)).toEqual([t3, t1]);
        expect(top2.tasks.map((one) => one.message.id)).not.toContain(t2);
      } finally {
        fixture.close();
      }
    });

    test("bare-label task queries match tasks carrying the label with any value and exclude unlabeled ones", async () => {
      const fixture = makeFixture(kind);
      const { routes, caller } = fixture;
      try {
        const bare = await makeTask(fixture, "bare urgent", {
          labels: { urgent: "" },
        });
        const valued = await makeTask(fixture, "valued urgent", {
          labels: { urgent: "high" },
        });
        const absent = await makeTask(fixture, "not urgent", {
          labels: { kind: "chore" },
        });

        const found = await routes.tasks(
          caller,
          { channel: "dev", label: [["urgent", null]], state: "all" },
          signal(),
        );
        expect(found.tasks.map((one) => one.message.id)).toEqual([
          bare,
          valued,
        ]);
        expect(found.tasks.map((one) => one.message.id)).not.toContain(absent);

        const protoKey = await routes.tasks(
          caller,
          { channel: "dev", label: [["constructor", null]], state: "all" },
          signal(),
        );
        expect(protoKey.tasks).toEqual([]);
      } finally {
        fixture.close();
      }
    });

    test("the tasks' lease bounds and shapes answer typed refusals", async () => {
      const fixture = makeFixture(kind);
      const { routes, caller } = fixture;
      try {
        const id = await makeTask(fixture, "bounded work");
        await refuses(
          routes.claimTask(caller, { id, lease: 5 }, signal()),
          400,
          "invalid_request",
        );
        await refuses(
          routes.claimTask(caller, { id, lease: 3601 }, signal()),
          400,
          "invalid_request",
        );
        await refuses(
          routes.claimTask(caller, { id: "999" }, signal()),
          404,
          "message_not_found",
        );
        // A plain thread is no task: the store posts it as any thread.
        const plain = fixture.store.post({
          channel: "dev",
          text: "a plain thread",
          author: AUTHOR,
        });
        if (!plain.ok) throw new Error("fixture post failed");
        await refuses(
          routes.claimTask(caller, { id: plain.value.id }, signal()),
          404,
          "not_a_task",
        );
        await refuses(
          routes.renewTask(
            caller,
            { id, epoch: 1, token: "none", lease: 60 },
            signal(),
          ),
          409,
          "claim_lost",
        );
        // The default lease is the protocol's 900 seconds.
        const unasked = await routes.claimTask(caller, { id }, signal());
        const lease =
          Date.parse(unasked.claim.until) - Date.parse(fixture.now());
        expect(lease).toBeGreaterThan(890_000);
        expect(lease).toBeLessThan(910_000);
        await routes.releaseTask(
          caller,
          { id, epoch: unasked.claim.epoch, token: unasked.claim.token },
          signal(),
        );
      } finally {
        fixture.close();
      }
    });
  });
}

describe("the tasks routes across a restart", () => {
  test("a reopened store still answers the batch it made", async () => {
    const dir = mkdtempSync(join(tmpdir(), "board-tasks-restart-"));
    try {
      tick = 0;
      driftSeconds = 0;
      const path = join(dir, "board.db");
      const first = new BoardStore(new ShimStorage(path), { now: clock });
      const made = createTasksRoutes(first, {});
      const caller: Caller = adaCaller();
      const batch = await made.createTasks(
        caller,
        {
          channel: "dev",
          id: "batch-keep",
          tasks: [
            { key: "a", text: "one" },
            { text: "two", needs: [{ key: "a" }] },
          ],
        },
        signal(),
      );
      first.close();

      const reopened = new BoardStore(new ShimStorage(path), { now: clock });
      const routes = createTasksRoutes(reopened, {});
      const found = await routes.createdTasks(
        caller,
        { id: "batch-keep" },
        signal(),
      );
      expect(found.tasks.map((one) => one.id)).toEqual(
        batch.tasks.map((one) => one.id),
      );
      expect(found.tasks[1]?.task?.state).toBe("waiting");
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("createTask with met needs and claim succeeds in one turn", async () => {
    const fixture = makeFixture("memory");
    try {
      const caller = adaCaller();
      const routes = createTasksRoutes(fixture.store, {});
      const dep = await makeTask(fixture, "dep");
      const depClaim = await routes.claimTask(
        caller,
        { id: dep, lease: 60 },
        signal(),
      );
      await routes.completeTask(
        caller,
        { id: dep, epoch: depClaim.claim.epoch, token: depClaim.claim.token },
        signal(),
      );

      const made = await routes.createTask(
        caller,
        {
          channel: "dev",
          text: "child",
          needs: [dep],
          claim: true,
          lease: 60,
        },
        signal(),
      );
      expect(made.task.task?.state).toBe("claimed");
      expect(made.claim).toBeDefined();
    } finally {
      fixture.close();
    }
  });
});

describe("task label caps", () => {
  const labelsOf = (count: number): Record<string, string> =>
    Object.fromEntries(
      Array.from({ length: count }, (_, at) => [`l${at}`, "v"]),
    );

  test("a task carries 64 caller labels at most, made alone or in a batch", async () => {
    const fixture = makeFixture("memory");
    const { routes, caller } = fixture;
    try {
      await refuses(
        routes.createTask(
          caller,
          { channel: "dev", text: "too many", labels: labelsOf(65) },
          signal(),
        ),
        400,
        "too_many_labels",
      );
      const made = await routes.createTask(
        caller,
        { channel: "dev", text: "just enough", labels: labelsOf(64) },
        signal(),
      );
      expect(made.task.id).toBeDefined();

      await refuses(
        routes.createTasks(
          caller,
          {
            channel: "dev",
            id: "batch-over",
            tasks: [
              { text: "fine" },
              { text: "too many", labels: labelsOf(65) },
            ],
          },
          signal(),
        ),
        400,
        "too_many_labels",
      );
      const batch = await routes.createTasks(
        caller,
        {
          channel: "dev",
          id: "batch-at-cap",
          tasks: [{ text: "just enough", labels: labelsOf(64) }],
        },
        signal(),
      );
      expect(batch.tasks).toHaveLength(1);

      // The refused writes made nothing.
      const all = await routes.tasks(
        caller,
        { channel: "dev", state: "all" },
        signal(),
      );
      expect(all.tasks).toHaveLength(2);
    } finally {
      fixture.close();
    }
  });

  test("a self caller's can that does not parse is 400 invalid_scope", async () => {
    const fixture = makeFixture("memory");
    try {
      const malformed: SelfCaller = {
        self: null,
        can: "not a can",
        origin: {},
      };
      await refuses(
        fixture.routes.tasks(
          malformed,
          { channel: "dev", state: "all" },
          signal(),
        ),
        400,
        "invalid_scope",
      );
      await refuses(
        fixture.routes.createTask(
          malformed,
          { channel: "dev", text: "a task" },
          signal(),
        ),
        400,
        "invalid_scope",
      );
    } finally {
      fixture.close();
    }
  });
});
