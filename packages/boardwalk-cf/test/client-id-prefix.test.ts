import { describe, expect, test } from "bun:test";
import type { SelfCaller, VerifiedCaller } from "@vercel/board";
import { FULL_ACCESS } from "@vercel/board/access";
import { BoardStore } from "../src/store/store.ts";
import { createTasksRoutes, type TasksRoutes } from "../src/routes/tasks.ts";
import {
  createThreadsRoutes,
  type ThreadsRoutes,
} from "../src/routes/threads.ts";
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

const signal = (): AbortSignal => new AbortController().signal;

interface Fixture {
  store: BoardStore;
  messages: ThreadsRoutes;
  tasks: TasksRoutes;
  caller: VerifiedCaller;
  close(): void;
}

function makeFixture(): Fixture {
  const store = new BoardStore(new ShimStorage(":memory:"));
  const ada = caller();
  return {
    store,
    messages: createThreadsRoutes(store),
    tasks: createTasksRoutes(store),
    caller: ada,
    close: () => store.close(),
  };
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

const OWN_KEY_ID = "key:prj_run:0123456789abcdef0123456789abcdef";

const RESERVED = [
  "sync:prj_run:0123456789abcdef",
  "key:prj_other:0123456789abcdef0123456789abcdef",
  "key:prj_run:sub:0123456789abcdef0123456789abcdef",
  "key:prj_run:not-hex",
  "01234567-89ab-8cde-8f01-23456789abcd",
] as const;

describe("reserved client ID prefixes", () => {
  test("posting a root refuses sync: and key: ids and writes nothing; a valid id still works", async () => {
    const fixture = makeFixture();
    try {
      const { store, messages, caller } = fixture;
      for (const id of RESERVED) {
        await refuses(
          messages.post(
            caller,
            { channel: "dev", text: "spoof", id },
            signal(),
          ),
          400,
          "invalid_request",
        );
        expect(store.journalHead()).toBe(0);
        expect(
          (await messages.threads(caller, { channel: "dev" }, signal()))
            .threads,
        ).toEqual([]);
      }

      const posted = await messages.post(
        caller,
        { channel: "dev", text: "real", id: OWN_KEY_ID },
        signal(),
      );
      expect(posted.message.id).toBeString();
      const retried = await messages.post(
        caller,
        { channel: "dev", text: "real", id: OWN_KEY_ID },
        signal(),
      );
      expect(retried.message.id).toBe(posted.message.id);
      const found = await messages.posted(caller, { id: OWN_KEY_ID }, signal());
      expect(found.message.id).toBe(posted.message.id);
      expect(store.journalHead()).toBe(1);
    } finally {
      fixture.close();
    }
  });

  test("replying refuses sync: and key: ids and writes nothing; a valid id still works", async () => {
    const fixture = makeFixture();
    try {
      const { store, messages, caller } = fixture;
      const root = await messages.post(
        caller,
        { channel: "dev", text: "root", id: "root-1" },
        signal(),
      );
      const before = store.journalHead();
      for (const id of RESERVED) {
        await refuses(
          messages.post(
            caller,
            { re: root.message.id, text: "spoof reply", id },
            signal(),
          ),
          400,
          "invalid_request",
        );
        expect(store.journalHead()).toBe(before);
        const thread = await messages.message(
          caller,
          { id: root.message.id },
          signal(),
        );
        expect(thread.replies).toEqual([]);
      }

      const reply = await messages.post(
        caller,
        { re: root.message.id, text: "real reply", id: "reply-1" },
        signal(),
      );
      expect(reply.message.id).not.toBe(root.message.id);
      const retried = await messages.post(
        caller,
        { re: root.message.id, text: "real reply", id: "reply-1" },
        signal(),
      );
      expect(retried.message.id).toBe(reply.message.id);
    } finally {
      fixture.close();
    }
  });

  test("posted refuses reserved ids", async () => {
    const fixture = makeFixture();
    try {
      const { messages, caller } = fixture;
      for (const id of RESERVED) {
        await refuses(
          messages.posted(caller, { id }, signal()),
          400,
          "invalid_request",
        );
      }
    } finally {
      fixture.close();
    }
  });

  test("creating a task refuses sync: and key: ids and writes nothing; a valid id still works", async () => {
    const fixture = makeFixture();
    try {
      const { store, tasks, caller } = fixture;
      for (const id of RESERVED) {
        await refuses(
          tasks.createTask(
            caller,
            { channel: "dev", text: "spoof task", id },
            signal(),
          ),
          400,
          "invalid_request",
        );
        expect(store.journalHead()).toBe(0);
        expect(
          (await tasks.tasks(caller, { channel: "dev" }, signal())).tasks,
        ).toEqual([]);
      }

      const made = await tasks.createTask(
        caller,
        { channel: "dev", text: "real task", id: OWN_KEY_ID },
        signal(),
      );
      expect(made.task.id).toBeString();
      const retried = await tasks.createTask(
        caller,
        { channel: "dev", text: "real task", id: OWN_KEY_ID },
        signal(),
      );
      expect(retried.task.id).toBe(made.task.id);
      expect(store.journalHead()).toBe(1);
    } finally {
      fixture.close();
    }
  });

  test("creating a batch of tasks refuses sync: and key: ids and writes nothing; a valid id still works", async () => {
    const fixture = makeFixture();
    try {
      const { store, tasks, caller } = fixture;
      const plan = [{ text: "one" }, { text: "two" }];
      for (const id of RESERVED) {
        await refuses(
          tasks.createTasks(
            caller,
            { channel: "dev", id, tasks: plan },
            signal(),
          ),
          400,
          "invalid_request",
        );
        expect(store.journalHead()).toBe(0);
        expect(
          (await tasks.tasks(caller, { channel: "dev" }, signal())).tasks,
        ).toEqual([]);
      }

      const made = await tasks.createTasks(
        caller,
        { channel: "dev", id: OWN_KEY_ID, tasks: plan },
        signal(),
      );
      expect(made.tasks.map((task) => task.id)).toHaveLength(2);
      const retried = await tasks.createTasks(
        caller,
        { channel: "dev", id: OWN_KEY_ID, tasks: plan },
        signal(),
      );
      expect(retried.tasks.map((task) => task.id)).toEqual(
        made.tasks.map((task) => task.id),
      );
    } finally {
      fixture.close();
    }
  });

  test("in-process SelfCaller writes allow derived UUIDv8 client ids", async () => {
    const fixture = makeFixture();
    try {
      const { messages, tasks } = fixture;
      const selfCaller: SelfCaller = {
        self: null,
        origin: { via: { kind: "client", name: null } },
      };
      const derivedPost = "01234567-89ab-8cde-8f01-23456789abcd";
      const derivedTask = "01234567-89ab-8cde-8f01-23456789abce";

      const posted = await messages.post(
        selfCaller,
        { channel: "dev", text: "in-process post", id: derivedPost },
        signal(),
      );
      expect(posted.message.id).toBeString();
      const found = await messages.posted(
        selfCaller,
        { id: derivedPost },
        signal(),
      );
      expect(found.message.id).toBe(posted.message.id);

      const task = await tasks.createTask(
        selfCaller,
        { channel: "dev", text: "in-process task", id: derivedTask },
        signal(),
      );
      expect(task.task.id).toBeString();
    } finally {
      fixture.close();
    }
  });
});
