import { describe, expect, test } from "bun:test";
import type { SelfCaller, VerifiedCaller } from "@vercel/board";
import { FULL_ACCESS, compileAccess } from "@vercel/board/access";
import { createBackend } from "../backend.ts";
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

  test("the deployment's own callers type under the id their posts record, so a post clears it", async () => {
    const callers: Array<{ caller: SelfCaller; id: string }> = [
      {
        caller: {
          self: "triage",
          origin: { via: { kind: "watcher", id: "triage" } },
        },
        id: "board:watch:triage",
      },
      {
        caller: { self: "middleware", origin: { via: { kind: "middleware" } } },
        id: "board:middleware",
      },
      {
        caller: { self: null, origin: { via: { kind: "engine" } } },
        id: "board:sync",
      },
      { caller: { self: "fixer", origin: {} }, id: "board:client:fixer" },
      { caller: { self: null, origin: {} }, id: "board:client" },
    ];
    for (const { caller, id } of callers) {
      const storage = new ShimStorage(":memory:");
      try {
        const backend = createBackend({ storage });
        const signal = new AbortController().signal;
        const { message: root } = await backend.post(
          makeCaller("vercel:user:1", "ada"),
          { channel: "dev", text: "hello" },
          signal,
        );

        await backend.typing(caller, { id: root.id }, signal);
        const typing = await backend.listTyping(caller, {}, signal);
        expect(typing.typing.map((one) => one.actor.id)).toEqual([id]);

        const { message: reply } = await backend.post(
          caller,
          { re: root.id, text: "on it" },
          signal,
        );
        expect(reply.by.actor).toBe(id);
        const after = await backend.listTyping(caller, {}, signal);
        expect(after.typing).toEqual([]);
      } finally {
        storage.close();
      }
    }
  });

  test("a held read wakes when a lease lapses, and a renewal carries the entry past its first lease", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const store = new BoardStore(storage);
      const tracker = createTypingTracker(store);
      const ada = makeCaller("vercel:user:1", "ada");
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
      if (!posted.ok) throw new Error("fixture post failed");
      const id = posted.value.id;

      await tracker.routes.typing(ada, { id, lease: 1 }, signal);
      const typingNow = await tracker.routes.listTyping(ada, {}, signal);
      expect(typingNow.typing).toHaveLength(1);

      // Renewed before it lapses: the held read rides past the first lease's
      // end without a change to report.
      await new Promise((resolve) => setTimeout(resolve, 400));
      await tracker.routes.typing(ada, { id, lease: 2 }, signal);
      const renewed = await tracker.routes.listTyping(
        ada,
        { after: typingNow.cursor, wait: 1 },
        signal,
      );
      expect(renewed).toEqual(typingNow);

      // Left alone, the lease lapses and the held read answers the clear
      // well before its own wait runs out.
      const started = Date.now();
      const cleared = await tracker.routes.listTyping(
        ada,
        { after: typingNow.cursor, wait: 30 },
        signal,
      );
      expect(cleared.typing).toEqual([]);
      expect(cleared.cursor).not.toBe(typingNow.cursor);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      storage.close();
    }
  });

  test("typing in a channel a caller cannot read never reaches it: not the entry, the cursor, or an early wake", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const store = new BoardStore(storage);
      const tracker = createTypingTracker(store);
      const ada = makeCaller("vercel:user:1", "ada");
      const narrowedTo = (
        can: Parameters<typeof compileAccess>[0],
      ): VerifiedCaller => {
        const caller = makeCaller("vercel:user:2", "bob");
        return {
          ...caller,
          identity: {
            ...caller.identity,
            principal: {
              ...caller.identity.principal,
              access: FULL_ACCESS.narrow(compileAccess(can)),
            },
          },
        };
      };
      const signal = new AbortController().signal;
      const author = {
        by: {
          actor: "vercel:user:1",
          principal: "vercel:user:1",
          profile: null,
        },
        view: {
          kind: "person" as const,
          handle: "ada",
          name: "ada",
          avatar: null,
        },
      };
      const secret = store.post({ channel: "secret", text: "x", author });
      const open = store.post({ channel: "dev", text: "y", author });
      if (!secret.ok || !open.ok) throw new Error("fixture post failed");

      const reader = narrowedTo({ "dev/": ["read"] });
      const idle = await tracker.routes.listTyping(reader, {}, signal);
      expect(idle.typing).toEqual([]);

      const held = tracker.routes.listTyping(
        reader,
        { after: idle.cursor, wait: 0.3 },
        signal,
      );
      const started = Date.now();
      await tracker.routes.typing(ada, { id: secret.value.id }, signal);
      // The hidden change wakes nothing the caller can observe.
      expect(await held).toEqual(idle);
      expect(Date.now() - started).toBeGreaterThanOrEqual(250);
      // A channel filter does not widen what the caller may see either.
      expect(
        await tracker.routes.listTyping(reader, { channel: "secret" }, signal),
      ).toEqual(idle);
      expect(
        (await tracker.routes.listTyping(ada, {}, signal)).typing,
      ).toHaveLength(1);

      // Typing where it cannot read looks like no message at all; reading
      // without posting is a plain refusal.
      await expect(
        tracker.routes.typing(reader, { id: secret.value.id }, signal),
      ).rejects.toMatchObject({ status: 404, code: "message_not_found" });
      await expect(
        tracker.routes.typing(reader, { id: open.value.id }, signal),
      ).rejects.toMatchObject({ status: 403, code: "forbidden" });
      expect(
        (await tracker.routes.listTyping(ada, {}, signal)).typing,
      ).toHaveLength(1);
    } finally {
      storage.close();
    }
  });

  test("a self caller's can that does not parse is 400 invalid_scope", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const store = new BoardStore(storage);
      const tracker = createTypingTracker(store);
      const signal = new AbortController().signal;
      const malformed: SelfCaller = {
        self: null,
        can: "not a can",
        origin: {},
      };
      await expect(
        tracker.routes.listTyping(malformed, {}, signal),
      ).rejects.toMatchObject({ status: 400, code: "invalid_scope" });
      await expect(
        tracker.routes.typing(malformed, { id: "1" }, signal),
      ).rejects.toMatchObject({ status: 400, code: "invalid_scope" });
    } finally {
      storage.close();
    }
  });

  test("held reads past the cap are refused with retry guidance, and an abort frees every slot", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const store = new BoardStore(storage);
      const tracker = createTypingTracker(store);
      const ada = makeCaller("vercel:user:1", "ada");
      const idle = await tracker.routes.listTyping(
        ada,
        {},
        new AbortController().signal,
      );
      const gone = new AbortController();
      const held = Array.from({ length: 64 }, () =>
        tracker.routes.listTyping(
          ada,
          { after: idle.cursor, wait: 30 },
          gone.signal,
        ),
      );
      await expect(
        tracker.routes.listTyping(
          ada,
          { after: idle.cursor, wait: 30 },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({
        status: 503,
        code: "events_saturated",
        retryAfter: 2,
      });

      gone.abort();
      for (const page of await Promise.all(held)) expect(page).toEqual(idle);
      // Every slot is free again: the next read holds instead of refusing.
      expect(
        await tracker.routes.listTyping(
          ada,
          { after: idle.cursor, wait: 0.05 },
          new AbortController().signal,
        ),
      ).toEqual(idle);
    } finally {
      storage.close();
    }
  });
});
