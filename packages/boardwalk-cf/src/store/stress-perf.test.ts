import { describe, expect, test } from "bun:test";
import { BoardStore } from "./store.ts";
import { ShimStorage } from "../storage/shim.ts";
import type { Storage } from "../storage/interface.ts";
import type { AuthorBlob } from "../model/types.ts";

const AUTHOR: AuthorBlob = {
  by: { actor: "ada", principal: "prj_1", profile: null },
  view: { kind: "person", handle: "ada", name: "Ada", avatar: null },
};

/** Wraps the real shim to count statements and enforce the DO bind ceiling. */
class CountingStorage implements Storage {
  count = 0;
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
        return inner.sql.exec(query, ...bindings);
      },
    };
  }

  transactionSync<T>(callback: () => T): T {
    return this.inner.transactionSync(callback);
  }

  reset(): void {
    this.count = 0;
  }
}

const file = (name: string) => ({
  id: `att_${name}`,
  name: `${name}.txt`,
  type: "text/plain",
  size: 1,
});
const link = (name: string) => ({
  url: `https://example.invalid/${name}`,
  message: null,
  unavailable: null,
  snapshot: {
    author: "Ada",
    text: `linked ${name}`,
    createdAt: null,
    files: [{ name: `${name}.txt`, url: null, attachment: file(name) }],
  },
});
const FILE_A = file("a");
const FILE_B = file("b");
const FILE_C = file("c");
const LINK_A = link("a");
const LINK_B = link("b");

function requireOk<T>(
  result: { ok: true; value: T } | { ok: false },
  what: string,
): T {
  if (!result.ok) throw new Error(`${what} failed`);
  return result.value;
}

describe("batch message hydration", () => {
  test("every batch read path hydrates attachments, links, and task edges", () => {
    const storage = new ShimStorage(":memory:");
    const counter = new CountingStorage(storage);
    try {
      const store = new BoardStore(counter);
      const root = requireOk(
        store.post({
          channel: "dev",
          text: "root",
          author: AUTHOR,
          attachments: [FILE_A],
          links: [LINK_A],
        }),
        "post",
      );
      const reply = requireOk(
        store.reply({
          channel: "dev",
          thread: root.id,
          after: null,
          replyTo: null,
          text: "reply",
          author: AUTHOR,
          attachments: [FILE_B],
          links: [LINK_B],
        }),
        "reply",
      );
      const prereq = requireOk(
        store.createTask({
          channel: "tasks",
          text: "prereq",
          author: AUTHOR,
          owner: "prj_1",
          attachments: [FILE_C],
        }),
        "prereq",
      );
      const dependent = requireOk(
        store.createTask({
          channel: "tasks",
          text: "dependent",
          author: AUTHOR,
          owner: "prj_1",
          needs: [prereq.message.id],
          links: [LINK_A],
        }),
        "dependent",
      );
      const batch = requireOk(
        store.createTasks({
          channel: "tasks",
          author: AUTHOR,
          owner: "prj_1",
          clientId: "batch-hydrate",
          tasks: [
            { text: "batch one", attachments: [FILE_A] },
            {
              text: "batch two",
              needs: [{ kind: "key", index: 0 }],
              attachments: [FILE_B],
            },
          ],
        }),
        "batch",
      );

      const channel = requireOk(store.channelMessages("dev"), "channel");
      expect(
        channel.messages.map((m) => ({
          id: m.id,
          attachments: m.attachments.map((a) => a.id),
          links: m.links.map((l) => l.url),
        })),
      ).toEqual([
        {
          id: root.id,
          attachments: ["att_a"],
          links: ["https://example.invalid/a"],
        },
        {
          id: reply.id,
          attachments: ["att_b"],
          links: ["https://example.invalid/b"],
        },
      ]);
      expect(requireOk(store.channelFeed("dev"), "feed").messages).toEqual(
        channel.messages,
      );

      const replies = store.getReplies(root.id);
      expect(replies).toHaveLength(1);
      expect(replies[0]).toMatchObject({
        id: reply.id,
        attachments: [FILE_B],
        links: [LINK_B],
      });

      const page = requireOk(
        store.threadsPage({ channel: "dev" }),
        "threads page",
      );
      expect(
        page.threads.find((thread) => thread.message.id === root.id),
      ).toMatchObject({
        replies: 1,
        message: { attachments: [FILE_A], links: [LINK_A] },
        last: { id: reply.id, attachments: [FILE_B], links: [LINK_B] },
      });

      const byId = new Map(store.tasksByState().map((task) => [task.id, task]));
      expect(byId.get(prereq.message.id)).toMatchObject({
        attachments: [FILE_C],
        task: { state: "ready", needs: [] },
      });
      expect(byId.get(dependent.message.id)).toMatchObject({
        links: [LINK_A],
        task: { state: "waiting", needs: [prereq.message.id] },
      });
      expect(
        byId.get(batch.tasks[1]!.id)?.attachments.map((a) => a.id),
      ).toEqual(["att_b"]);
      expect(byId.get(batch.tasks[1]!.id)?.task).toMatchObject({
        state: "waiting",
        needs: [batch.tasks[0]!.id],
      });

      const found = requireOk(store.findBatch("batch-hydrate"), "findBatch");
      expect(found.tasks.map((task) => task.id)).toEqual(
        batch.tasks.map((task) => task.id),
      );
      expect(found.tasks[1]?.attachments).toEqual([FILE_B]);
      expect(found.tasks[1]?.task?.needs).toEqual([batch.tasks[0]!.id]);

      expect(store.getMessage(root.id)).toMatchObject({
        ok: true,
        value: { attachments: [FILE_A], links: [LINK_A] },
      });
      expect(store.getMessage(dependent.message.id)).toMatchObject({
        ok: true,
        value: {
          links: [LINK_A],
          task: { state: "waiting", needs: [prereq.message.id] },
        },
      });
    } finally {
      storage.close();
    }
  });

  test("hot read paths stay at a bounded statement count past 1,000 messages", () => {
    const storage = new ShimStorage(":memory:");
    const counter = new CountingStorage(storage);
    try {
      const store = new BoardStore(counter);
      let firstRoot: string | null = null;
      for (let i = 0; i < 1000; i++) {
        const posted = requireOk(
          store.post({
            channel: "scale",
            text: `message ${i}`,
            author: AUTHOR,
          }),
          "scale post",
        );
        firstRoot ??= posted.id;
      }
      if (firstRoot === null) throw new Error("no root");
      for (let i = 0; i < 130; i++) {
        requireOk(
          store.reply({
            channel: "scale",
            thread: firstRoot,
            after: i === 0 ? null : String(1000 + i),
            replyTo: null,
            text: `reply ${i}`,
            author: AUTHOR,
          }),
          "scale reply",
        );
      }
      const batchInput = {
        channel: "tasks",
        author: AUTHOR,
        owner: "prj_1",
        clientId: "scale-batch",
        tasks: Array.from({ length: 120 }, (_, i) => ({ text: `task ${i}` })),
      };
      const batch = requireOk(store.createTasks(batchInput), "scale batch");
      expect(batch.tasks).toHaveLength(120);

      counter.reset();
      expect(
        requireOk(store.channelFeed("scale", { limit: 200 }), "feed").messages,
      ).toHaveLength(200);
      expect(counter.count).toBeLessThanOrEqual(6);

      counter.reset();
      expect(store.getReplies(firstRoot, { limit: "all" })).toHaveLength(130);
      expect(counter.count).toBeLessThanOrEqual(6);

      counter.reset();
      expect(store.tasksByState()).toHaveLength(120);
      expect(counter.count).toBeLessThanOrEqual(7);

      counter.reset();
      const page = requireOk(
        store.threadsPage({ channel: "scale", limit: 200 }),
        "scale page",
      );
      expect(page.threads).toHaveLength(200);
      expect(
        page.threads.find((thread) => thread.message.id === firstRoot),
      ).toMatchObject({ replies: 130 });
      expect(counter.count).toBeLessThanOrEqual(8);

      counter.reset();
      expect(
        requireOk(store.findBatch("scale-batch"), "scale findBatch").tasks,
      ).toHaveLength(120);
      expect(counter.count).toBeLessThanOrEqual(8);

      counter.reset();
      const reused = requireOk(store.createTasks(batchInput), "batch retry");
      expect(reused.reused).toBe(true);
      expect(reused.tasks).toHaveLength(120);
      expect(counter.count).toBeLessThanOrEqual(15);
    } finally {
      storage.close();
    }
  });
});
