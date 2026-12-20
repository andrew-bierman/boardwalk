import { describe, expect, test } from "bun:test";
import type { VerifiedCaller } from "@vercel/board";
import { FULL_ACCESS } from "@vercel/board/access";
import { ShimStorage } from "../storage/shim.ts";
import { BoardStore } from "../store/store.ts";
import { createTypingTracker } from "./typing.ts";

function makeCaller(id: string, handle: string): VerifiedCaller {
  return {
    identity: {
      principal: {
        id,
        kind: "person",
        handle,
        access: FULL_ACCESS,
        expiresAt: null,
      },
      author: { actor: id, principal: id, profile: null },
      actor: { id, kind: "person", handle, name: handle, avatar: null },
    },
    origin: {},
  };
}

describe("typing indicator routes", () => {
  test("validates leases, trims status, rejects deleted messages, clears on post, and wakes on rename/delete", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const store = new BoardStore(storage);
      const tracker = createTypingTracker(store);
      const caller = makeCaller("vercel:user:1", "ada");
      const signal = new AbortController().signal;

      const posted = store.post({
        channel: "dev",
        text: "hello",
        author: {
          by: {
            actor: "vercel:user:1",
            principal: "vercel:user:1",
            profile: null,
          },
          view: { kind: "person", handle: "ada", name: "ada", avatar: null },
        },
      });
      expect(posted.ok).toBe(true);
      const id = posted.ok ? posted.value.id : "";

      // Fractional and out-of-range leases are rejected
      await expect(
        tracker.routes.typing(caller, { id, lease: 1.5 }, signal),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        tracker.routes.typing(caller, { id, lease: 121 }, signal),
      ).rejects.toMatchObject({ status: 400 });

      // Valid typing with whitespace-padded status trims cleanly
      await tracker.routes.typing(
        caller,
        { id, status: "  thinking  " },
        signal,
      );
      const page1 = await tracker.routes.listTyping(
        caller,
        { channel: "dev" },
        signal,
      );
      expect(page1.typing).toHaveLength(1);
      expect(page1.typing[0]?.status).toBe("thinking");

      // Channel rename wakes a waiting listTyping call and reflects the new channel
      const waitPromise = tracker.routes.listTyping(
        caller,
        { channel: "dev", after: page1.cursor, wait: 5 },
        signal,
      );
      store.renameChannel("dev", "eng", {
        actor: "vercel:user:1",
        principal: "vercel:user:1",
        profile: null,
      });
      const afterRename = await waitPromise;
      expect(afterRename.typing).toHaveLength(0);

      const engPage = await tracker.routes.listTyping(
        caller,
        { channel: "eng" },
        signal,
      );
      expect(engPage.typing).toHaveLength(1);
      expect(engPage.typing[0]?.channel).toBe("eng");

      // Clear on post removes typing immediately
      tracker.clearOnPost(id, "vercel:user:1");
      const afterPost = await tracker.routes.listTyping(
        caller,
        { channel: "eng" },
        signal,
      );
      expect(afterPost.typing).toHaveLength(0);

      // Typing on deleted message fails closed with 404
      store.deleteMessage(id, { actor: "vercel:user:1" });
      await expect(
        tracker.routes.typing(caller, { id }, signal),
      ).rejects.toMatchObject({ status: 404, code: "message_not_found" });
    } finally {
      storage.close();
    }
  });
});
