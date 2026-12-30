import { describe, expect, test } from "bun:test";
import { BoardStore } from "./store.ts";
import { ShimStorage } from "../storage/shim.ts";
import type { AuthorBlob } from "../model/types.ts";

const AUTHOR: AuthorBlob = {
  by: { actor: "ada", principal: "prj_1", profile: null },
  view: { kind: "person", handle: "ada", name: "Ada", avatar: null },
};

function idsOf(store: BoardStore, text: string, channel?: string): string[] {
  const result = store.threadsPage({
    text,
    ...(channel !== undefined ? { channel } : {}),
  });
  if (!result.ok) throw new Error("threadsPage failed");
  return result.value.threads.map((thread) => thread.message.id);
}

describe("FTS5 trigram edge cases", () => {
  test("CJK, emoji, punctuation, short terms, and operator-like input stay literal", () => {
    const store = new BoardStore(new ShimStorage(":memory:"));
    try {
      const cjk = store.post({
        channel: "dev",
        text: "東京で会議します",
        author: AUTHOR,
      });
      const emoji = store.post({
        channel: "dev",
        text: "hello 😀😀😀 rocket",
        author: AUTHOR,
      });
      const punctuation = store.post({
        channel: "dev",
        text: 'literal "quoted" 100% a_b (x)',
        author: AUTHOR,
      });
      if (!cjk.ok || !emoji.ok || !punctuation.ok) {
        throw new Error("fixture posts failed");
      }
      expect(idsOf(store, "東京で")).toEqual([cjk.value.id]);
      expect(idsOf(store, "😀😀😀")).toEqual([emoji.value.id]);
      expect(idsOf(store, '"quoted"')).toEqual([punctuation.value.id]);
      expect(idsOf(store, "100%")).toEqual([punctuation.value.id]);
      // Below the trigram minimum, the literal substring fallback still applies.
      expect(idsOf(store, "a_")).toEqual([punctuation.value.id]);
      // FTS5 operators and quotes are escaped as a literal phrase, never parsed.
      expect(idsOf(store, "* OR NEAR(")).toEqual([]);
      expect(idsOf(store, '"')).toEqual([punctuation.value.id]);
      expect(idsOf(store, "x\0y")).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("channel subtree, readable filtering, tombstones, and rename keep search consistent", () => {
    const store = new BoardStore(new ShimStorage(":memory:"));
    try {
      const work = store.post({
        channel: "work",
        text: "needle alpha document",
        author: AUTHOR,
      });
      const nested = store.post({
        channel: "work/sub",
        text: "needle beta document",
        author: AUTHOR,
      });
      const lookalike = store.post({
        channel: "workbench",
        text: "needle gamma document",
        author: AUTHOR,
      });
      const secret = store.post({
        channel: "secret",
        text: "needle delta document",
        author: AUTHOR,
      });
      if (!work.ok || !nested.ok || !lookalike.ok || !secret.ok) {
        throw new Error("fixture posts failed");
      }

      const scoped = store.threadsPage({
        channel: "work",
        channelSubtree: true,
        text: "needle",
      });
      expect(scoped).toMatchObject({
        ok: true,
        value: {
          threads: [
            { message: { id: work.value.id } },
            { message: { id: nested.value.id } },
          ],
        },
      });

      const readable = store.threadsPage({
        text: "needle",
        readable: (channel) => channel !== "secret",
      });
      if (!readable.ok) throw new Error("readable page failed");
      expect(readable.value.threads.map((t) => t.message.id)).not.toContain(
        secret.value.id,
      );

      expect(
        store.deleteMessage(work.value.id, { actor: AUTHOR.by.actor }).ok,
      ).toBe(true);
      expect(idsOf(store, "needle alpha")).toEqual([]);
      expect(idsOf(store, "needle beta")).toEqual([nested.value.id]);

      expect(
        store.renameChannel("work/sub", "eng/sub", AUTHOR.by),
      ).toMatchObject({ ok: true });
      expect(idsOf(store, "needle beta", "eng/sub")).toEqual([nested.value.id]);
      expect(store.getMessage(nested.value.id)).toMatchObject({
        ok: true,
        value: { channel: "eng/sub" },
      });
    } finally {
      store.close();
    }
  });
});
