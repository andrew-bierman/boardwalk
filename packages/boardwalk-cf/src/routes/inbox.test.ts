import { describe, expect, test } from "bun:test";
import { HttpError, type VerifiedCaller } from "@vercel/board";
import { compileAccess } from "@vercel/board/access";
import { createBackend } from "../backend.ts";
import { createInboxRoutes } from "./inbox.ts";
import { ShimStorage } from "../storage/shim.ts";
import { InboxStore } from "../store/inbox-store.ts";
import { BoardStore } from "../store/store.ts";

const SIGNAL = new AbortController().signal;

function verifiedCaller(
  principalId: string,
  profile: string | null = null,
  can: Record<string, "all" | readonly string[]> = { "*": "all" },
  scope?: string,
): VerifiedCaller {
  const actorId = profile === null ? principalId : `${principalId}+${profile}`;
  const handle =
    profile === null
      ? (principalId.split(":").pop() ?? principalId)
      : `${principalId.split(":").pop() ?? principalId}/${profile}`;
  return {
    identity: {
      principal: {
        id: principalId,
        kind: "person",
        handle: principalId.split(":").pop() ?? principalId,
        access: compileAccess(can as Parameters<typeof compileAccess>[0]),
        expiresAt: null,
        ...(scope !== undefined ? { scope } : {}),
      },
      author: {
        actor: actorId,
        principal: principalId,
        profile,
      },
      actor: {
        id: actorId,
        kind: profile === null ? "person" : "agent",
        handle,
        name: handle,
        avatar: null,
      },
    },
    origin: {},
  };
}

const alice = verifiedCaller("vercel:user:alice");
const bob = verifiedCaller("vercel:user:bob");
const bobAgent = verifiedCaller("vercel:user:bob", "agent");

describe("inbox routes over ShimStorage", () => {
  test("delivers mentions, follows threads until unfollowed, and respects leave suppression in followed channels", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const backend = createBackend({ storage });

      // Bob follows channel subtree `dev/`
      const chFollow = await backend.follow(bob, { channel: "dev/" }, SIGNAL);
      expect(chFollow.follow).toMatchObject({ channel: "dev/", by: "asked" });

      // Alice posts in `dev/api` (covered by `dev/`)
      const { message: root } = await backend.post(
        alice,
        { channel: "dev/api", text: "deploying v2" },
        SIGNAL,
      );

      const firstPage = await backend.inboxItems(bob, {}, SIGNAL);
      expect(firstPage.items).toHaveLength(1);
      expect(firstPage.unread).toBe(1);
      expect(firstPage.items[0]?.thread).toBe(root.id);
      expect(firstPage.items[0]?.reasons).toEqual(["channel"]);
      expect(firstPage.items[0]?.unread).toBe(1);
      expect(firstPage.items[0]?.unreadFrom).toBe(root.id);

      // Bob leaves the thread even though he never followed it directly
      expect(
        (await backend.unfollow(bob, { thread: root.id }, SIGNAL)).unfollowed,
      ).toBe(true);
      expect(
        (await backend.unfollow(bob, { thread: root.id }, SIGNAL)).unfollowed,
      ).toBe(false);

      // Alice replies without mentioning Bob — suppressed despite channel follow
      await backend.post(alice, { re: root.id, text: "internal note" }, SIGNAL);
      const afterSuppressed = await backend.inboxItems(bob, {}, SIGNAL);
      expect(afterSuppressed.items[0]?.unread).toBe(1);

      // Alice mentions Bob — arrives AND re-follows the thread as "mentioned"
      const { message: mentionReply } = await backend.post(
        alice,
        { re: root.id, text: `ping @[${bob.identity.actor.id}]` },
        SIGNAL,
      );
      const afterMention = await backend.inboxItems(bob, {}, SIGNAL);
      expect(afterMention.items[0]?.unread).toBe(2);
      expect(afterMention.items[0]?.reasons).toEqual(["mention", "channel"]);
      expect(afterMention.items[0]?.last.id).toBe(mentionReply.id);

      const follows = await backend.follows(bob, {}, SIGNAL);
      expect(follows.follows.find((f) => f.thread === root.id)?.by).toBe(
        "mentioned",
      );

      // Subsequent reply after mention arrives via thread follow
      await backend.post(alice, { re: root.id, text: "follow up" }, SIGNAL);
      const afterFollowUp = await backend.inboxItems(bob, {}, SIGNAL);
      expect(afterFollowUp.items[0]?.unread).toBe(3);
      expect(afterFollowUp.items[0]?.reasons).toContain("thread");
    } finally {
      storage.close();
    }
  });

  test("tracks unreadFrom as reader marks messages read and unread, and keeps standalone reply items separate", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const backend = createBackend({ storage });

      const { message: root } = await backend.post(
        alice,
        { channel: "eng", text: "thread root" },
        SIGNAL,
      );
      // Bob replies, following the thread as "posted" without putting it in his own inbox
      await backend.post(bob, { re: root.id, text: "i am on it" }, SIGNAL);
      expect((await backend.inboxItems(bob, {}, SIGNAL)).items).toHaveLength(0);

      const { message: r1 } = await backend.post(
        alice,
        { re: root.id, text: "first update" },
        SIGNAL,
      );
      const { message: r2 } = await backend.post(
        alice,
        { re: root.id, text: "second update" },
        SIGNAL,
      );

      const page = await backend.inboxItems(bob, {}, SIGNAL);
      expect(page.items[0]?.unread).toBe(2);
      expect(page.items[0]?.unreadFrom).toBe(r1.id);

      // Mark read up to r1 -> unreadFrom advances to r2
      const partial = await backend.markInboxItem(bob, { id: r1.id }, SIGNAL);
      expect(partial.item.unread).toBe(1);
      expect(partial.item.unreadFrom).toBe(r2.id);

      // Mark whole thread read via root -> unreadFrom becomes null
      const allRead = await backend.markInboxItem(bob, { id: root.id }, SIGNAL);
      expect(allRead.item.unread).toBe(0);
      expect(allRead.item.unreadFrom).toBeNull();

      // Mark unread from r1 -> unreadFrom returns to r1
      const backUnread = await backend.markInboxItem(
        bob,
        { id: r1.id, unread: true },
        SIGNAL,
      );
      expect(backUnread.item.unread).toBe(2);
      expect(backUnread.item.unreadFrom).toBe(r1.id);

      // Adding r1 as a standalone item creates a second item for the same thread
      const added = await backend.addInboxItem(bob, { id: r1.id }, SIGNAL);
      expect(added.item.thread).toBe(root.id);
      expect(added.item.message).toBe(r1.id);
      expect(added.item.unreadFrom).toBe(r1.id);
      expect((await backend.inboxItems(bob, {}, SIGNAL)).items).toHaveLength(2);

      // Removing r1 removes only the standalone item, keeping the thread item
      expect(
        (await backend.removeInboxItem(bob, { id: r1.id }, SIGNAL)).removed,
      ).toBe(true);
      const remaining = await backend.inboxItems(bob, {}, SIGNAL);
      expect(remaining.items).toHaveLength(1);
      expect(remaining.items[0]?.message).toBeNull();
    } finally {
      storage.close();
    }
  });

  test("snoozes, wakes automatically on arrival or expiry, and long-polls inboxEvents with arrival precedence", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const backend = createBackend({ storage });

      const initial = await backend.inboxItems(bob, {}, SIGNAL);
      const startCursor = initial.cursor;

      // Start a held long-poll before Alice posts
      const pollPromise = backend.inboxEvents(
        bob,
        { after: startCursor, wait: 5 },
        SIGNAL,
      );

      // Post shortly after so the long-poll wakes immediately via store.onCommit
      await new Promise((resolve) => setTimeout(resolve, 25));
      const { message: root } = await backend.post(
        alice,
        { channel: "alerts", text: `urgent @[${bob.identity.actor.id}]` },
        SIGNAL,
      );

      const polled = await pollPromise;
      expect(polled.events).toHaveLength(1);
      expect(polled.events[0]?.type).toBe("inbox.item");
      if (polled.events[0]?.type !== "inbox.item") {
        throw new Error("expected inbox.item");
      }
      expect(polled.events[0].change).toBe("arrived");
      expect(polled.events[0].item.thread).toBe(root.id);

      // Mark read, then replay from startCursor -> arrival still takes precedence
      const marked = await backend.markInboxItem(bob, { id: root.id }, SIGNAL);
      expect(marked.item.version).toBeGreaterThan(
        polled.events[0].item.version,
      );

      const replay = await backend.inboxEvents(
        bob,
        { after: startCursor },
        SIGNAL,
      );
      expect(replay.events).toHaveLength(1);
      expect(replay.events[0]?.type).toBe("inbox.item");
      if (replay.events[0]?.type === "inbox.item") {
        expect(replay.events[0].change).toBe("arrived");
      }

      // Snooze into the future, verify hidden from default list and visible in snoozed=true
      const futureIso = new Date(Date.now() + 60_000).toISOString();
      const snoozed = await backend.snoozeInboxItem(
        bob,
        { id: root.id, until: futureIso },
        SIGNAL,
      );
      expect(snoozed.item.snoozed).toBe(futureIso);
      expect((await backend.inboxItems(bob, {}, SIGNAL)).items).toHaveLength(0);
      expect(
        (await backend.inboxItems(bob, { snoozed: true }, SIGNAL)).items,
      ).toHaveLength(1);

      // Snoozing into the past fails with 400
      await expect(
        backend.snoozeInboxItem(
          bob,
          { id: root.id, until: new Date(Date.now() - 10_000).toISOString() },
          SIGNAL,
        ),
      ).rejects.toBeInstanceOf(HttpError);

      // A new reply wakes the snoozed item
      await backend.post(alice, { re: root.id, text: "wake up" }, SIGNAL);
      const woken = await backend.inboxItems(bob, {}, SIGNAL);
      expect(woken.items).toHaveLength(1);
      expect(woken.items[0]?.snoozed).toBeNull();
      expect(woken.items[0]?.unread).toBe(1);
    } finally {
      storage.close();
    }
  });

  test("delivers task assigned and ready transitions and enforces narrowed channel readability", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const backend = createBackend({ storage });

      // Task assigned to bob+agent waiting on prerequisite
      const { task: prereq } = await backend.createTask(
        bob,
        { channel: "work", text: "prereq" },
        SIGNAL,
      );
      const { task: child } = await backend.createTask(
        bob,
        {
          channel: "work",
          text: "child for agent",
          needs: [prereq.id],
          for: bobAgent.identity.actor.id,
        },
        SIGNAL,
      );

      // Complete prereq -> child becomes ready while assigned to bob+agent, then reassign to pool
      const claimed = await backend.claimTask(
        bob,
        { id: prereq.id, lease: 60 },
        SIGNAL,
      );
      await backend.completeTask(
        bob,
        {
          id: prereq.id,
          epoch: claimed.claim.epoch,
          token: claimed.claim.token,
        },
        SIGNAL,
      );
      await backend.assignTask(bob, { id: child.id, for: null }, SIGNAL);

      const agentInbox = await backend.inboxItems(bobAgent, {}, SIGNAL);
      expect(agentInbox.items).toHaveLength(1);
      expect(agentInbox.items[0]?.thread).toBe(child.id);
      expect(agentInbox.items[0]?.unreadTask).toBe("ready");
      expect(agentInbox.items[0]?.reasons).toEqual(["task"]);
      expect(agentInbox.items[0]?.unread).toBe(0);

      // Narrowed caller lacking access to `work` cannot see item or follow/add it
      const narrowed = verifiedCaller(
        "vercel:user:bob",
        "agent",
        { other: ["read"] },
        "other=read",
      );
      expect(
        (await backend.inboxItems(narrowed, {}, SIGNAL)).items,
      ).toHaveLength(0);
      await expect(
        backend.addInboxItem(narrowed, { id: child.id }, SIGNAL),
      ).rejects.toMatchObject({ status: 404, code: "message_not_found" });
      await expect(
        backend.follow(narrowed, { thread: child.id }, SIGNAL),
      ).rejects.toMatchObject({ status: 404, code: "message_not_found" });
    } finally {
      storage.close();
    }
  });

  test("takeIn skips unreadable channels without cursor oracle or retroactive leak, while narrowed callers preserve un-narrowed cursor", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const backend = createBackend({ storage });

      // 1) Un-narrowed caller with restricted access (only `ops`) skips `secret` permanently
      const bobOpsOnly = verifiedCaller("vercel:user:bob", null, {
        ops: ["read"],
      });
      const before = await backend.inboxItems(bobOpsOnly, {}, SIGNAL);
      expect(before.cursor).toBe("0");

      await backend.post(
        alice,
        { channel: "secret", text: `classified @[${bob.identity.actor.id}]` },
        SIGNAL,
      );

      const afterSecret = await backend.inboxItems(bobOpsOnly, {}, SIGNAL);
      expect(afterSecret.items).toHaveLength(0);
      expect(afterSecret.cursor).toBe("0"); // No cursor bump / oracle
      expect((await backend.follows(bobOpsOnly, {}, SIGNAL)).follows).toEqual(
        [],
      );

      // Even if Bob later gains full access, the skipped secret mention never retroactively appears
      const afterGrant = await backend.inboxItems(bob, {}, SIGNAL);
      expect(afterGrant.items).toHaveLength(0);
      expect((await backend.follows(bob, {}, SIGNAL)).follows).toEqual([]);

      // 2) Narrowed caller (`scope` set) does NOT drop a secret mention for un-narrowed tokens
      const { message: secretTwo } = await backend.post(
        alice,
        {
          channel: "secret",
          text: `for full token @[${bob.identity.actor.id}]`,
        },
        SIGNAL,
      );
      const bobNarrowed = verifiedCaller(
        "vercel:user:bob",
        null,
        { ops: ["read"] },
        "ops=read",
      );
      const narrowedView = await backend.inboxItems(bobNarrowed, {}, SIGNAL);
      expect(narrowedView.items).toHaveLength(0);
      expect(narrowedView.cursor).toBe("0");

      // Un-narrowed Bob still receives secretTwo
      const fullView = await backend.inboxItems(bob, {}, SIGNAL);
      expect(fullView.items).toHaveLength(1);
      expect(fullView.items[0]?.thread).toBe(secretTwo.id);
    } finally {
      storage.close();
    }
  });

  test("partial read on a reply posted after task.ready clears unreadTask", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const backend = createBackend({ storage });

      const { task: prereq } = await backend.createTask(
        alice,
        { channel: "work", text: "prereq" },
        SIGNAL,
      );
      const { task: waiting } = await backend.createTask(
        alice,
        { channel: "work", text: "waiting task", needs: [prereq.id] },
        SIGNAL,
      );
      await backend.follow(bob, { thread: waiting.id }, SIGNAL);

      const claimed = await backend.claimTask(
        alice,
        { id: prereq.id, lease: 60 },
        SIGNAL,
      );
      await backend.completeTask(
        alice,
        {
          id: prereq.id,
          epoch: claimed.claim.epoch,
          token: claimed.claim.token,
        },
        SIGNAL,
      );

      // Two replies arrive AFTER task.ready
      const { message: r1 } = await backend.post(
        alice,
        { re: waiting.id, text: "first after ready" },
        SIGNAL,
      );
      const { message: r2 } = await backend.post(
        alice,
        { re: waiting.id, text: "second after ready" },
        SIGNAL,
      );

      const beforeMark = await backend.inboxItems(bob, {}, SIGNAL);
      expect(beforeMark.items[0]?.unreadTask).toBe("ready");
      expect(beforeMark.items[0]?.unread).toBe(2);

      // Marking r1 read advances unreadFrom to r2 AND clears unreadTask
      const afterPartial = await backend.markInboxItem(
        bob,
        { id: r1.id },
        SIGNAL,
      );
      expect(afterPartial.item.unreadFrom).toBe(r2.id);
      expect(afterPartial.item.unread).toBe(1);
      expect(afterPartial.item.unreadTask).toBeNull();
    } finally {
      storage.close();
    }
  });

  test("paces inboxEvents waiter saturation, follow channel validation, and positive limits", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const store = new BoardStore(storage);
      const inboxStore = new InboxStore(storage, {
        reads: {
          eventsAfter: (after, limit) => store.eventsAfter(after, limit),
          journalHead: () => store.journalHead(),
          latestMessageId: () => store.latestMessageId(),
          message: (id) => {
            const read = store.getMessage(String(id));
            return read.ok ? read.value : null;
          },
        },
      });
      const routes = createInboxRoutes(store, inboxStore, {
        maxWaiters: 1,
        cadenceMs: 50,
        saturatedHoldMs: 60,
      });

      // Invalid follow/unfollow channels and non-positive limits return 400
      for (const bad of ["", "UPPER", "a//b", "../escape"]) {
        await expect(
          routes.follow(bob, { channel: bad }, SIGNAL),
        ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
        await expect(
          routes.unfollow(bob, { channel: bad }, SIGNAL),
        ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
      }
      await expect(
        routes.inboxItems(bob, { limit: 0 }, SIGNAL),
      ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
      await expect(
        routes.follows(bob, { limit: -5 }, SIGNAL),
      ).rejects.toMatchObject({ status: 400, code: "invalid_request" });

      // Waiter saturation: 1 held wait fills cap=1; the 2nd takes no slot,
      // paces briefly, and answers an empty page instead of a refusal.
      const ac = new AbortController();
      const held = routes.inboxEvents(bob, { wait: 5 }, ac.signal);
      const started = Date.now();
      const overflow = await routes.inboxEvents(alice, { wait: 5 }, SIGNAL);
      expect(overflow.events).toEqual([]);
      expect(Date.now() - started).toBeGreaterThanOrEqual(55);
      expect(Date.now() - started).toBeLessThan(2_000);
      ac.abort();
      await held;

      // Once released, a new wait succeeds cleanly
      const quick = await routes.inboxEvents(alice, { wait: 0 }, SIGNAL);
      expect(quick.events).toEqual([]);
    } finally {
      storage.close();
    }
  });

  test("caps one reader's channel follows, and re-following at the cap still succeeds", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const backend = createBackend({ storage });
      const reader = verifiedCaller("vercel:user:carol", null, {
        "*": ["read"],
      });

      for (let n = 0; n < 200; n += 1) {
        const made = await backend.follow(
          reader,
          { channel: `team/c${n}` },
          SIGNAL,
        );
        expect(made.follow).toMatchObject({ channel: `team/c${n}` });
      }
      await expect(
        backend.follow(reader, { channel: "team/one-too-many" }, SIGNAL),
      ).rejects.toMatchObject({ status: 400, code: "too_many_follows" });

      // Following what is already followed changes nothing, so it still answers.
      const first = await backend.follow(
        reader,
        { channel: "team/c0" },
        SIGNAL,
      );
      const again = await backend.follow(
        reader,
        { channel: "team/c0" },
        SIGNAL,
      );
      expect(again).toEqual(first);

      // The cap is each reader's own, and unfollowing makes room again.
      expect(
        (await backend.follow(bob, { channel: "team/one-too-many" }, SIGNAL))
          .follow,
      ).toMatchObject({ channel: "team/one-too-many" });
      expect(
        (await backend.unfollow(reader, { channel: "team/c1" }, SIGNAL))
          .unfollowed,
      ).toBe(true);
      await backend.follow(reader, { channel: "team/one-too-many" }, SIGNAL);
      const listed = await backend.follows(reader, {}, SIGNAL);
      expect(listed.follows.filter((one) => "channel" in one)).toHaveLength(
        200,
      );
    } finally {
      storage.close();
    }
  });

  test("a channel follow moves with a renamed channel, so posts in it keep arriving", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const backend = createBackend({ storage });
      await backend.createChannel(alice, { path: "ops" }, SIGNAL);
      await backend.follow(bob, { channel: "ops" }, SIGNAL);

      await backend.renameChannel(alice, { from: "ops", to: "ops2" }, SIGNAL);
      const { message: root } = await backend.post(
        alice,
        { channel: "ops2", text: "after the rename" },
        SIGNAL,
      );

      const items = await backend.inboxItems(bob, {}, SIGNAL);
      expect(items.items.map((item) => item.thread)).toEqual([root.id]);
      expect(items.items[0]?.reasons).toEqual(["channel"]);
      const follows = await backend.follows(bob, {}, SIGNAL);
      expect(follows.follows.map((follow) => follow.channel)).toEqual(["ops2"]);

      // The old path is no longer followed: a channel made there later is new.
      await backend.createChannel(alice, { path: "ops" }, SIGNAL);
      await backend.post(alice, { channel: "ops", text: "a new ops" }, SIGNAL);
      expect(
        (await backend.inboxItems(bob, {}, SIGNAL)).items.map(
          (item) => item.thread,
        ),
      ).toEqual([root.id]);
    } finally {
      storage.close();
    }
  });
});
