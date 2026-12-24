import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VerifiedCaller } from "@vercel/board";
import { FULL_ACCESS, compileAccess } from "@vercel/board/access";
import { BoardStore } from "../store/store.ts";
import { ShimStorage } from "../storage/shim.ts";
import { createTasksRoutes, type TasksRoutes } from "./tasks.ts";
import { createThreadsRoutes, type ThreadsRoutes } from "./threads.ts";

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

/** Reads dev and nothing else: no post, no label. */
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

/** May read and post in dev, but not label. */
const narrowedPoster = (): VerifiedCaller => ({
  identity: {
    principal: {
      id: "prj_run",
      kind: "deployment",
      handle: "run",
      expiresAt: null,
      access: FULL_ACCESS.narrow(compileAccess({ dev: ["read", "post"] })),
    },
    author: { actor: "agent:poster", principal: "prj_run", profile: null },
    actor: {
      id: "agent:poster",
      kind: "agent",
      handle: "poster",
      name: "Poster",
      avatar: null,
    },
  },
  origin: {},
});

/**
 * May read, post, and label anywhere under dev/, except the exact channel
 * dev/private where it may only read. Its subtree check passes at the top of
 * claimReadyTask, but a candidate in dev/private is not its to claim.
 */
const subtreeLabeler = (): VerifiedCaller => ({
  identity: {
    principal: {
      id: "prj_run",
      kind: "deployment",
      handle: "run",
      expiresAt: null,
      access: FULL_ACCESS.narrow(
        compileAccess({
          "dev/": ["read", "post", "label"],
          "dev/private": ["read"],
        }),
      ),
    },
    author: { actor: "agent:subtree", principal: "prj_run", profile: null },
    actor: {
      id: "agent:subtree",
      kind: "agent",
      handle: "subtree",
      name: "Subtree",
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

// ── fixture ───────────────────────────────────────────────────────────────

interface Fixture {
  store: BoardStore;
  tasks: TasksRoutes;
  threads: ThreadsRoutes;
  caller: VerifiedCaller;
  close(): void;
}

let tick = 0;
const clock = (): string =>
  new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + tick++ * 1000).toISOString();

function makeFixture(kind: "memory" | "file"): Fixture {
  tick = 0;
  let store: BoardStore;
  let close: () => void;
  if (kind === "file") {
    const dir = mkdtempSync(join(tmpdir(), "board-tasks-authz-"));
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
    tasks: createTasksRoutes(store, { claimCadenceMs: 20 }),
    threads: createThreadsRoutes(store),
    caller: adaCaller(),
    close,
  };
}

async function makeTask(
  fixture: Fixture,
  text: string,
  extra: {
    channel?: string;
    labels?: Record<string, string>;
    caller?: VerifiedCaller;
  } = {},
): Promise<string> {
  const answer = await fixture.tasks.createTask(
    extra.caller ?? fixture.caller,
    {
      channel: extra.channel ?? "dev",
      text,
      labels: extra.labels,
    },
    signal(),
  );
  return answer.task.id;
}

async function postThread(
  fixture: Fixture,
  text: string,
  extra: { channel?: string } = {},
): Promise<string> {
  const answer = await fixture.threads.post(
    fixture.caller,
    { channel: extra.channel ?? "dev", text },
    signal(),
  );
  return answer.message.id;
}

/** The task view on a root, read straight from the store. */
function taskOf(fixture: Fixture, id: string) {
  const read = fixture.store.getMessage(id);
  if (!read.ok) throw new Error(`no message at ${id}`);
  return read.value.task ?? null;
}

function journalLength(fixture: Fixture): number {
  return fixture.store.eventsAfter(0).length;
}

// ── the tests ─────────────────────────────────────────────────────────────

for (const kind of ["memory", "file"] as const) {
  describe(`tasks authz on ${kind}`, () => {
    test("a read-only owner cannot use owner verbs, and its refusals leave no writes", async () => {
      const fixture = makeFixture(kind);
      try {
        const id = await makeTask(fixture, "ada's task");
        const reader = narrowedReader();
        const before = taskOf(fixture, id);
        expect(before).toMatchObject({ state: "ready", owner: "prj_run" });
        const eventsBefore = journalLength(fixture);

        await refuses(
          fixture.tasks.blockTask(
            reader,
            { id, reason: "read-only owner" },
            signal(),
          ),
          403,
          "task_not_owned",
        );
        await refuses(
          fixture.tasks.unblockTask(reader, { id }, signal()),
          403,
          "task_not_owned",
        );
        await refuses(
          fixture.tasks.reopenTask(reader, { id }, signal()),
          403,
          "task_not_owned",
        );
        await refuses(
          fixture.tasks.assignTask(reader, { id, for: null }, signal()),
          403,
          "task_not_owned",
        );
        await refuses(
          fixture.tasks.setTaskNeeds(reader, { id, needs: [] }, signal()),
          403,
          "task_not_owned",
        );
        await refuses(
          fixture.tasks.cancelTask(
            reader,
            { id, reason: "read-only owner" },
            signal(),
          ),
          403,
          "task_not_owned",
        );

        // Not one of the refused verbs touched the task or the journal.
        expect(taskOf(fixture, id)).toEqual(before);
        expect(journalLength(fixture)).toBe(eventsBefore);
      } finally {
        fixture.close();
      }
    });

    test("a post-only owner may still use owner verbs", async () => {
      const fixture = makeFixture(kind);
      try {
        const id = await makeTask(fixture, "ada's task");
        const poster = narrowedPoster();

        await fixture.tasks.blockTask(
          poster,
          { id, reason: "post-only owner" },
          signal(),
        );
        expect(taskOf(fixture, id)).toMatchObject({ state: "blocked" });
        await fixture.tasks.unblockTask(poster, { id }, signal());
        expect(taskOf(fixture, id)).toMatchObject({ state: "ready" });
      } finally {
        fixture.close();
      }
    });

    test("promoting a thread to a task needs label and refuses a deleted root", async () => {
      const fixture = makeFixture(kind);
      try {
        const root = await postThread(fixture, "thread to promote");
        const reader = narrowedReader();
        const poster = narrowedPoster();
        const eventsBefore = journalLength(fixture);
        const tasksBefore = fixture.store.tasksByState().length;

        await refuses(
          fixture.tasks.createTask(reader, { re: root }, signal()),
          403,
          "forbidden",
        );
        await refuses(
          fixture.tasks.createTask(poster, { re: root }, signal()),
          403,
          "forbidden",
        );
        expect(taskOf(fixture, root)).toBeNull();
        expect(fixture.store.tasksByState().length).toBe(tasksBefore);
        expect(journalLength(fixture)).toBe(eventsBefore);

        // A reply is never a task: only a thread's root can be promoted.
        const reply = await fixture.threads.post(
          fixture.caller,
          { re: root, text: "a reply" },
          signal(),
        );
        const eventsAfterReply = journalLength(fixture);
        await refuses(
          fixture.tasks.createTask(
            fixture.caller,
            { re: reply.message.id },
            signal(),
          ),
          400,
          "invalid_request",
        );
        expect(taskOf(fixture, reply.message.id)).toBeNull();
        expect(journalLength(fixture)).toBe(eventsAfterReply);

        // A deleted root is refused without being adopted or writing anything.
        const gone = await postThread(fixture, "root to delete");
        await fixture.threads.delete(
          fixture.caller,
          { id: gone, revision: 1 },
          signal(),
        );
        const eventsAfterDelete = journalLength(fixture);
        const tasksAfterDelete = fixture.store.tasksByState().length;
        await refuses(
          fixture.tasks.createTask(fixture.caller, { re: gone }, signal()),
          400,
          "message_deleted",
        );
        expect(taskOf(fixture, gone)).toBeNull();
        expect(fixture.store.tasksByState().length).toBe(tasksAfterDelete);
        expect(journalLength(fixture)).toBe(eventsAfterDelete);

        // The same promotion lands for a caller that may label.
        const promoted = await fixture.tasks.createTask(
          fixture.caller,
          { re: root },
          signal(),
        );
        expect(promoted.task.task).toMatchObject({ state: "ready" });
        expect(promoted.task.id).toBe(root);
      } finally {
        fixture.close();
      }
    });

    test("a labeled task needs label permission, single and batch", async () => {
      const fixture = makeFixture(kind);
      try {
        const reader = narrowedReader();
        const poster = narrowedPoster();
        const eventsBefore = journalLength(fixture);
        const tasksBefore = fixture.store.tasksByState().length;

        await refuses(
          fixture.tasks.createTask(
            reader,
            {
              channel: "dev",
              text: "read-only labeled",
              labels: { kind: "fix" },
            },
            signal(),
          ),
          403,
          "forbidden",
        );
        await refuses(
          fixture.tasks.createTask(
            poster,
            {
              channel: "dev",
              text: "post-only labeled",
              labels: { kind: "fix" },
            },
            signal(),
          ),
          403,
          "forbidden",
        );
        await refuses(
          fixture.tasks.createTasks(
            poster,
            {
              channel: "dev",
              tasks: [
                { text: "post-only labeled batch", labels: { kind: "fix" } },
              ],
            },
            signal(),
          ),
          403,
          "forbidden",
        );

        expect(fixture.store.tasksByState().length).toBe(tasksBefore);
        expect(journalLength(fixture)).toBe(eventsBefore);

        // Post-only may still make an unlabeled task.
        const unlabeled = await makeTask(fixture, "unlabeled by post-only", {
          caller: poster,
        });
        expect(taskOf(fixture, unlabeled)).toMatchObject({ state: "ready" });
      } finally {
        fixture.close();
      }
    });

    test("a subtree claim checks label permission on each candidate channel", async () => {
      const fixture = makeFixture(kind);
      try {
        const privateId = await makeTask(fixture, "private task", {
          channel: "dev/private",
        });
        const subtree = subtreeLabeler();

        // The read-only and post-only tokens are refused at the subtree itself.
        await refuses(
          fixture.tasks.claimReadyTask(
            narrowedReader(),
            { channel: "dev/" },
            signal(),
          ),
          403,
          "forbidden",
        );
        await refuses(
          fixture.tasks.claimReadyTask(
            narrowedPoster(),
            { channel: "dev/" },
            signal(),
          ),
          403,
          "forbidden",
        );

        // The subtree's top-level label check passes, but this candidate's
        // channel grants no label, so it must not be claimed or written.
        const eventsBefore = journalLength(fixture);
        const answer = await fixture.tasks.claimReadyTask(
          subtree,
          { channel: "dev/", lease: 60 },
          signal(),
        );
        expect(answer).toEqual({ task: null });
        expect(taskOf(fixture, privateId)).toMatchObject({
          state: "ready",
          claim: null,
        });
        expect(journalLength(fixture)).toBe(eventsBefore);

        // A candidate the caller may label in is claimed normally.
        const publicId = await makeTask(fixture, "public task", {
          channel: "dev/public",
        });
        const claimed = await fixture.tasks.claimReadyTask(
          subtree,
          { channel: "dev/", lease: 60 },
          signal(),
        );
        expect(claimed.task?.id).toBe(publicId);
        expect(claimed.task?.task).toMatchObject({ state: "claimed" });
        expect(taskOf(fixture, privateId)).toMatchObject({
          state: "ready",
          claim: null,
        });
      } finally {
        fixture.close();
      }
    });
  });
}
