import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskClaim, VerifiedCaller } from "@vercel/board";
import { FULL_ACCESS, compileAccess } from "@vercel/board/access";
import { createTasksRoutes } from "../src/routes/tasks.ts";
import { BoardStore } from "../src/store/store.ts";
import { ShimStorage } from "../src/storage/shim.ts";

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

/** May read, post, and label in dev, but holds no manage: not the task's owner. */
const bobCaller = (): VerifiedCaller => ({
  identity: {
    principal: {
      id: "prj_other",
      kind: "deployment",
      handle: "other",
      expiresAt: null,
      access: FULL_ACCESS.narrow(
        compileAccess({ dev: ["read", "post", "label"] }),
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

const signal = (): AbortSignal => new AbortController().signal;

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

interface Fixture {
  store: BoardStore;
  routes: ReturnType<typeof createTasksRoutes>;
  owner: VerifiedCaller;
  other: VerifiedCaller;
  close(): void;
}

function makeFixture(kind: "memory" | "file"): Fixture {
  let tick = 0;
  const clock = (): string =>
    new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + tick++ * 1000).toISOString();
  let store: BoardStore;
  let close: () => void;
  if (kind === "file") {
    const dir = mkdtempSync(join(tmpdir(), "board-block-task-"));
    store = new BoardStore(new ShimStorage(join(dir, "board.db")), {
      now: clock,
    });
    close = () => rmSync(dir, { recursive: true, force: true });
  } else {
    store = new BoardStore(new ShimStorage(":memory:"), { now: clock });
    close = () => store.close();
  }
  return {
    store,
    routes: createTasksRoutes(store, { claimCadenceMs: 20 }),
    owner: adaCaller(),
    other: bobCaller(),
    close,
  };
}

async function makeTask(fixture: Fixture, text: string): Promise<string> {
  const made = await fixture.routes.createTask(
    fixture.owner,
    { channel: "dev", text },
    signal(),
  );
  return made.task.id;
}

async function claimTask(
  fixture: Fixture,
  id: string,
  caller: VerifiedCaller,
): Promise<TaskClaim> {
  const answer = await fixture.routes.claimTask(
    caller,
    { id, lease: 60 },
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

for (const kind of ["memory", "file"] as const) {
  describe(`blockTask claim proof on ${kind}`, () => {
    test("a non-owner claim holder blocks the task with its epoch and token", async () => {
      const fixture = makeFixture(kind);
      try {
        const id = await makeTask(fixture, "held by its claim holder");
        const claim = await claimTask(fixture, id, fixture.other);

        const blocked = await fixture.routes.blockTask(
          fixture.other,
          {
            id,
            reason: "claim holder needs input",
            kind: "needs_input",
            epoch: claim.epoch,
            token: claim.token,
          },
          signal(),
        );
        expect(blocked.task.task).toMatchObject({
          state: "blocked",
          blocked: { kind: "needs_input", reason: "claim holder needs input" },
        });

        // The hold ended the claim it was proved with.
        await refuses(
          fixture.routes.completeTask(
            fixture.other,
            { id, epoch: claim.epoch, token: claim.token },
            signal(),
          ),
          409,
          "claim_lost",
        );
      } finally {
        fixture.close();
      }
    });

    test("wrong epoch or token is refused, and both are needed to skip ownership", async () => {
      const fixture = makeFixture(kind);
      try {
        const id = await makeTask(fixture, "proof checked");
        const claim = await claimTask(fixture, id, fixture.other);

        await refuses(
          fixture.routes.blockTask(
            fixture.other,
            {
              id,
              reason: "wrong epoch",
              epoch: claim.epoch + 1,
              token: claim.token,
            },
            signal(),
          ),
          409,
          "claim_lost",
        );
        await refuses(
          fixture.routes.blockTask(
            fixture.other,
            {
              id,
              reason: "wrong token",
              epoch: claim.epoch,
              token: `${claim.token}-stale`,
            },
            signal(),
          ),
          409,
          "claim_lost",
        );
        // One half of the proof is not proof: ownership is still required.
        await refuses(
          fixture.routes.blockTask(
            fixture.other,
            { id, reason: "only an epoch", epoch: claim.epoch },
            signal(),
          ),
          403,
          "task_not_owned",
        );
        await refuses(
          fixture.routes.blockTask(
            fixture.other,
            { id, reason: "only a token", token: claim.token },
            signal(),
          ),
          403,
          "task_not_owned",
        );

        // The refused attempts left the claim intact for the valid proof.
        expect(taskOf(fixture, id)).toMatchObject({
          state: "claimed",
          epoch: claim.epoch,
          claim: { actor: "agent:bob" },
        });
        const blocked = await fixture.routes.blockTask(
          fixture.other,
          {
            id,
            reason: "valid proof",
            epoch: claim.epoch,
            token: claim.token,
          },
          signal(),
        );
        expect(blocked.task.task?.state).toBe("blocked");
      } finally {
        fixture.close();
      }
    });

    test("without claim proof the owner cannot block an already blocked or failed task", async () => {
      const fixture = makeFixture(kind);
      try {
        // An already blocked task is refused; the owner can still unblock it.
        const held = await makeTask(fixture, "already held");
        const first = await fixture.routes.blockTask(
          fixture.owner,
          { id: held, reason: "first hold" },
          signal(),
        );
        expect(first.task.task?.state).toBe("blocked");
        await refuses(
          fixture.routes.blockTask(
            fixture.owner,
            { id: held, reason: "second hold" },
            signal(),
          ),
          409,
          "task_blocked",
        );
        expect(taskOf(fixture, held)).toMatchObject({
          state: "blocked",
          blocked: { kind: null, reason: "first hold" },
        });
        const unblocked = await fixture.routes.unblockTask(
          fixture.owner,
          { id: held },
          signal(),
        );
        expect(unblocked.task.task?.state).toBe("ready");

        // An already failed task is finished, not holdable.
        const failed = await makeTask(fixture, "already failed");
        const failClaim = await claimTask(fixture, failed, fixture.owner);
        await fixture.routes.failTask(
          fixture.owner,
          {
            id: failed,
            epoch: failClaim.epoch,
            token: failClaim.token,
            reason: "broke",
          },
          signal(),
        );
        await refuses(
          fixture.routes.blockTask(
            fixture.owner,
            { id: failed, reason: "hold a failed task" },
            signal(),
          ),
          409,
          "task_finished",
        );
        expect(taskOf(fixture, failed)).toMatchObject({
          state: "failed",
          reason: "broke",
          claim: null,
        });

        // And a non-owner without proof is still not the owner.
        await refuses(
          fixture.routes.blockTask(
            fixture.other,
            { id: held, reason: "not mine" },
            signal(),
          ),
          403,
          "task_not_owned",
        );
      } finally {
        fixture.close();
      }
    });
  });
}
