import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Backend, TaskClaim, VerifiedCaller } from "@vercel/board";
import { FULL_ACCESS } from "@vercel/board/access";
import { createBackend } from "../src/backend.ts";
import { cf } from "../src/cf.ts";
import type { CfBinding, CfTransport } from "../src/cf.ts";
import {
  handleBackendRequest,
  serializeCaller,
  type BackendAnswer,
  type BackendRequest,
} from "../src/do/core.ts";
import { ShimStorage } from "../src/storage/shim.ts";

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

const fakeBinding = (): CfBinding => ({
  idFromName(name: string) {
    return { name };
  },
  get() {
    throw new Error("the transport is injected; the DO stub is never fetched");
  },
});

const signal = (): AbortSignal => new AbortController().signal;

const sha256 = (raw: string): string =>
  createHash("sha256").update(raw).digest("hex");

interface Fixture {
  shim: ShimStorage;
  proxy: Backend;
  /** The token stored in SQLite's task_state for a task, or null. */
  storedToken(taskId: string): string | null;
  close(): void;
}

function makeFixture(): Fixture {
  const shim = new ShimStorage(":memory:");
  const backend = createBackend({ storage: shim });
  const transport: CfTransport = async (method, who, input, abort) => {
    // Cross the same JSON boundary the Worker→DO pair uses, in-process.
    const request = JSON.parse(
      JSON.stringify({ method, caller: serializeCaller(who), input }),
    ) as BackendRequest;
    const answer = await handleBackendRequest(backend, request, abort);
    return JSON.parse(JSON.stringify(answer)) as BackendAnswer;
  };
  return {
    shim,
    proxy: cf(fakeBinding(), {
      name: "claim-token-hash-test",
      transport,
    }),
    storedToken(taskId: string): string | null {
      const rows = shim.sql
        .exec(
          "SELECT claim_token FROM task_state WHERE message_id = ?",
          Number(taskId),
        )
        .toArray();
      const row = rows[0];
      if (row === undefined) throw new Error(`no task_state row for ${taskId}`);
      const value = row.claim_token;
      return typeof value === "string" ? value : null;
    },
    close: () => shim.close(),
  };
}

async function makeTask(fixture: Fixture, text: string): Promise<string> {
  const made = await fixture.proxy.createTask(
    caller(),
    { channel: "dev", text },
    signal(),
  );
  return made.task.id;
}

/** Claims a task through cf() with a caller-supplied raw token. */
async function claimWithToken(
  fixture: Fixture,
  taskId: string,
  token: string,
  lease = 60,
): Promise<{ task: { task?: { state?: string } }; claim: TaskClaim }> {
  return fixture.proxy.claimTask(
    caller(),
    { id: taskId, lease, token },
    signal(),
  );
}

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

describe("claim tokens through cf() routes over the bun:sqlite shim", () => {
  test("claimTask returns the raw caller token and stores only its SHA-256 hash", async () => {
    const fixture = makeFixture();
    try {
      const taskId = await makeTask(fixture, "claim with a caller token");
      const raw = "caller-token-claim-4f2c9a1e";
      const answer = await claimWithToken(fixture, taskId, raw);

      expect(answer.claim.token).toBe(raw);
      expect(answer.claim.epoch).toBe(1);
      expect(answer.claim.until).toBeString();
      expect(fixture.storedToken(taskId)).toBe(sha256(raw));
      expect(fixture.storedToken(taskId)).not.toBe(raw);
      // The raw token belongs in the claim answer, never in the task view.
      expect(JSON.stringify(answer.task)).not.toContain(raw);
      expect(JSON.stringify(answer.task)).not.toContain(sha256(raw));
    } finally {
      fixture.close();
    }
  });

  test("claiming again with the same raw token on a live claim returns the live claim cleanly", async () => {
    const fixture = makeFixture();
    try {
      const taskId = await makeTask(fixture, "claim held once");
      const raw = "same-token-reclaim-7d1b0e55";
      const first = await claimWithToken(fixture, taskId, raw, 60);

      // A different raw token is still refused as someone else's claim.
      await refuses(
        claimWithToken(fixture, taskId, "not-the-held-token", 60),
        409,
        "task_claimed",
      );

      // The same raw token re-claims the live claim instead of tripping
      // task_claimed: no new epoch, same token, same lease end.
      const second = await claimWithToken(fixture, taskId, raw, 120);
      expect(second.claim).toEqual(first.claim);
      expect(second.task.task).toMatchObject({
        state: "claimed",
        epoch: first.claim.epoch,
        claim: { actor: "agent:ada", until: first.claim.until },
      });
      expect(fixture.storedToken(taskId)).toBe(sha256(raw));
    } finally {
      fixture.close();
    }
  });

  test("createTask({ claim: true, token }) returns the raw token and stores its SHA-256", async () => {
    const fixture = makeFixture();
    try {
      const raw = "create-task-claim-token-2ab9";
      const made = await fixture.proxy.createTask(
        caller(),
        {
          channel: "dev",
          text: "born held",
          claim: true,
          lease: 60,
          token: raw,
        },
        signal(),
      );
      if (made.claim === undefined) throw new Error("expected a claim");

      expect(made.claim.token).toBe(raw);
      expect(fixture.storedToken(made.task.id)).toBe(sha256(raw));
      expect(fixture.storedToken(made.task.id)).not.toBe(raw);
    } finally {
      fixture.close();
    }
  });

  test("createTask({ re, claim: true, token }) also returns the raw token and stores its SHA-256", async () => {
    const fixture = makeFixture();
    try {
      const posted = await fixture.proxy.post(
        caller(),
        { channel: "dev", text: "adopt me as a claimed task" },
        signal(),
      );
      const raw = "adopted-task-claim-token-91ce";
      const made = await fixture.proxy.createTask(
        caller(),
        { re: posted.message.id, claim: true, lease: 60, token: raw },
        signal(),
      );
      if (made.claim === undefined) throw new Error("expected a claim");

      expect(made.claim.token).toBe(raw);
      expect(fixture.storedToken(made.task.id)).toBe(sha256(raw));
      expect(fixture.storedToken(made.task.id)).not.toBe(raw);
    } finally {
      fixture.close();
    }
  });

  test("claimReadyTask returns the raw caller token and stores its SHA-256", async () => {
    const fixture = makeFixture();
    try {
      const taskId = await makeTask(fixture, "ready for claimReadyTask");
      const raw = "ready-claim-token-c0ffee42";
      const answer = await fixture.proxy.claimReadyTask(
        caller(),
        { channel: "dev", lease: 60, token: raw },
        signal(),
      );
      if (answer.task === null) throw new Error("expected a ready task");

      expect(answer.task.id).toBe(taskId);
      expect(answer.claim.token).toBe(raw);
      expect(fixture.storedToken(taskId)).toBe(sha256(raw));
      expect(fixture.storedToken(taskId)).not.toBe(raw);
    } finally {
      fixture.close();
    }
  });

  test("a generated claim token is returned raw while only its hash is stored", async () => {
    const fixture = makeFixture();
    try {
      const taskId = await makeTask(fixture, "generated token");
      const answer = await fixture.proxy.claimTask(
        caller(),
        { id: taskId, lease: 60 },
        signal(),
      );

      expect(answer.claim.token.length).toBeGreaterThan(0);
      expect(fixture.storedToken(taskId)).toBe(sha256(answer.claim.token));
      expect(fixture.storedToken(taskId)).not.toBe(answer.claim.token);

      // And the returned raw token is the proof that renews the claim.
      const renewed = await fixture.proxy.renewTask(
        caller(),
        {
          id: taskId,
          epoch: answer.claim.epoch,
          token: answer.claim.token,
          lease: 120,
        },
        signal(),
      );
      expect(renewed.task.task?.state).toBe("claimed");
    } finally {
      fixture.close();
    }
  });

  test("renewTask accepts the raw token and refuses a wrong one", async () => {
    const fixture = makeFixture();
    try {
      const taskId = await makeTask(fixture, "renew with raw token");
      const raw = "renew-raw-token-55aa";
      const claim = (await claimWithToken(fixture, taskId, raw)).claim;

      await refuses(
        fixture.proxy.renewTask(
          caller(),
          {
            id: taskId,
            epoch: claim.epoch,
            token: `${raw}-wrong`,
            lease: 120,
          },
          signal(),
        ),
        409,
        "claim_lost",
      );
      const renewed = await fixture.proxy.renewTask(
        caller(),
        { id: taskId, epoch: claim.epoch, token: raw, lease: 120 },
        signal(),
      );
      expect(renewed.task.task?.state).toBe("claimed");
      expect(renewed.until).toBeString();
      expect(fixture.storedToken(taskId)).toBe(sha256(raw));
    } finally {
      fixture.close();
    }
  });

  test("releaseTask accepts the raw token and refuses a wrong one", async () => {
    const fixture = makeFixture();
    try {
      const taskId = await makeTask(fixture, "release with raw token");
      const raw = "release-raw-token-6c3d";
      const claim = (await claimWithToken(fixture, taskId, raw)).claim;

      await refuses(
        fixture.proxy.releaseTask(
          caller(),
          { id: taskId, epoch: claim.epoch, token: `${raw}-wrong` },
          signal(),
        ),
        409,
        "claim_lost",
      );
      const released = await fixture.proxy.releaseTask(
        caller(),
        { id: taskId, epoch: claim.epoch, token: raw },
        signal(),
      );
      expect(released.task.task?.state).toBe("ready");
      expect(fixture.storedToken(taskId)).toBeNull();
    } finally {
      fixture.close();
    }
  });

  test("completeTask accepts the raw token and refuses a wrong one", async () => {
    const fixture = makeFixture();
    try {
      const taskId = await makeTask(fixture, "complete with raw token");
      const raw = "complete-raw-token-8e7f";
      const claim = (await claimWithToken(fixture, taskId, raw)).claim;

      await refuses(
        fixture.proxy.completeTask(
          caller(),
          {
            id: taskId,
            epoch: claim.epoch,
            token: `${raw}-wrong`,
            result: "not mine",
          },
          signal(),
        ),
        409,
        "claim_lost",
      );
      const done = await fixture.proxy.completeTask(
        caller(),
        { id: taskId, epoch: claim.epoch, token: raw, result: "shipped" },
        signal(),
      );
      expect(done.task.task).toMatchObject({
        state: "completed",
        result: "shipped",
        claim: null,
      });
      expect(fixture.storedToken(taskId)).toBeNull();
    } finally {
      fixture.close();
    }
  });

  test("blockTask accepts the raw token and epoch and refuses a wrong token", async () => {
    const fixture = makeFixture();
    try {
      const taskId = await makeTask(fixture, "block with raw token");
      const raw = "block-raw-token-1b4a";
      const claim = (await claimWithToken(fixture, taskId, raw)).claim;

      await refuses(
        fixture.proxy.blockTask(
          caller(),
          {
            id: taskId,
            reason: "wrong token hold",
            epoch: claim.epoch,
            token: `${raw}-wrong`,
          },
          signal(),
        ),
        409,
        "claim_lost",
      );
      const blocked = await fixture.proxy.blockTask(
        caller(),
        {
          id: taskId,
          reason: "needs a person",
          kind: "needs_input",
          epoch: claim.epoch,
          token: raw,
        },
        signal(),
      );
      expect(blocked.task.task).toMatchObject({
        state: "blocked",
        blocked: { kind: "needs_input", reason: "needs a person" },
      });
      expect(fixture.storedToken(taskId)).toBeNull();
    } finally {
      fixture.close();
    }
  });

  test("failTask accepts the raw token and refuses a wrong one", async () => {
    const fixture = makeFixture();
    try {
      const taskId = await makeTask(fixture, "fail with raw token");
      const raw = "fail-raw-token-3d90";
      const claim = (await claimWithToken(fixture, taskId, raw)).claim;

      await refuses(
        fixture.proxy.failTask(
          caller(),
          {
            id: taskId,
            epoch: claim.epoch,
            token: `${raw}-wrong`,
            reason: "wrong token failure",
          },
          signal(),
        ),
        409,
        "claim_lost",
      );
      const failed = await fixture.proxy.failTask(
        caller(),
        {
          id: taskId,
          epoch: claim.epoch,
          token: raw,
          reason: "broke",
        },
        signal(),
      );
      expect(failed.task.task).toMatchObject({
        state: "failed",
        reason: "broke",
        claim: null,
      });
      expect(fixture.storedToken(taskId)).toBeNull();
    } finally {
      fixture.close();
    }
  });
});
