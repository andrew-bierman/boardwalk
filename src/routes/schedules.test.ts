import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HttpError, type VerifiedCaller } from "@vercel/board";
import { compileAccess } from "@vercel/board/access";
import { createBackend } from "../backend.ts";
import { handleAlarm } from "../do/core.ts";
import { createSchedulesRoutes } from "./schedules.ts";
import type { AlarmScheduler } from "../storage/interface.ts";
import { ShimStorage } from "../storage/shim.ts";
import { ScheduleStore } from "../store/schedule-store.ts";
import { BoardStore } from "../store/store.ts";

const SIGNAL = new AbortController().signal;

function verifiedCaller(
  principalId: string,
  profile: string | null = null,
  can: Record<string, "all" | readonly string[]> = { "*": "all" },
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

function createRecordingAlarm(): {
  alarm: AlarmScheduler;
  calls: ({ op: "set"; at: number } | { op: "delete" })[];
} {
  const calls: ({ op: "set"; at: number } | { op: "delete" })[] = [];
  return {
    calls,
    alarm: {
      setAlarm(atMs: number) {
        calls.push({ op: "set", at: atMs });
      },
      deleteAlarm() {
        calls.push({ op: "delete" });
      },
    },
  };
}

const alice = verifiedCaller("vercel:user:alice");
const bob = verifiedCaller("vercel:user:bob");

describe("schedule routes and alarm execution over ShimStorage", () => {
  test("creates, lists, fires due one-shot and repeating schedules, and updates AlarmScheduler", async () => {
    const storage = new ShimStorage(":memory:");
    const recorded = createRecordingAlarm();
    try {
      const backend = createBackend({ storage, alarm: recorded.alarm });

      const { message: root } = await backend.post(
        alice,
        { channel: "ops", text: "incident thread" },
        SIGNAL,
      );

      const firstAt = Date.now() + 60_000;
      const { schedule: oneShot } = await backend.schedule(
        alice,
        {
          re: root.id,
          text: "check status",
          noSync: true,
          at: new Date(firstAt).toISOString(),
        },
        SIGNAL,
      );
      expect(oneShot.id).toBe("s1");
      expect(oneShot.re).toBe(root.id);
      expect(oneShot.channel).toBe("ops");
      expect(oneShot.noSync).toBe(true);
      expect(oneShot.state).toBe("pending");
      expect(recorded.calls[0]).toEqual({ op: "set", at: firstAt });

      // Repeating schedule: 2 sends, every 1m, starting 2m out
      const repeatFirst = firstAt + 60_000;
      const { schedule: repeating } = await backend.schedule(
        alice,
        {
          channel: "ops",
          text: "heartbeat",
          at: new Date(repeatFirst).toISOString(),
          every: "1m",
          times: 2,
        },
        SIGNAL,
      );
      expect(repeating.every).toBe(60_000);
      expect(repeating.times).toBe(2);
      // Earliest pending alarm remains firstAt
      expect(recorded.calls[1]).toEqual({ op: "set", at: firstAt });

      // Fire at firstAt -> oneShot fires and completes; next alarm moves to repeatFirst
      const fired1 = await backend.fireDueSchedules(firstAt + 1);
      expect(fired1).toBe(1);
      expect(recorded.calls[recorded.calls.length - 1]).toEqual({
        op: "set",
        at: repeatFirst,
      });

      const threadAfter = await backend.message(alice, { id: root.id }, SIGNAL);
      expect(threadAfter.replies).toHaveLength(1);
      expect(threadAfter.replies[0]?.text).toBe("check status");
      expect(threadAfter.replies[0]?.noSync).toBe(true);
      expect(threadAfter.replies[0]?.by.actor).toBe(alice.identity.actor.id);

      // Fire repeating send #0 -> arms send #1 at repeatFirst + 60_000
      const fired2 = await backend.fireDueSchedules(repeatFirst + 1);
      expect(fired2).toBe(1);
      expect(recorded.calls[recorded.calls.length - 1]).toEqual({
        op: "set",
        at: repeatFirst + 60_000,
      });

      // Fire repeating send #1 -> completes and deletes alarm
      const fired3 = await backend.fireDueSchedules(repeatFirst + 60_001);
      expect(fired3).toBe(1);
      expect(recorded.calls[recorded.calls.length - 1]).toEqual({
        op: "delete",
      });

      // Pending list is now empty; all=true shows both as done
      expect((await backend.schedules(alice, {}, SIGNAL)).schedules).toEqual(
        [],
      );
      const all = await backend.schedules(alice, { all: true }, SIGNAL);
      expect(all.schedules).toHaveLength(2);
      expect(all.schedules.every((s) => s.state === "done")).toBe(true);
    } finally {
      storage.close();
    }
  });

  test("persists pending schedules across SQLite close/reopen and executes on handleAlarm()", async () => {
    const dir = join(
      homedir(),
      ".cache",
      "boardwalk",
      "tmp",
      `sched-persist-${crypto.randomUUID()}`,
    );
    mkdirSync(dir, { recursive: true });
    const dbFile = join(dir, "board.sqlite");

    const dueAt = Date.now() + 120_000;
    try {
      // Session 1: schedule a post, then close SQLite (simulating DO eviction/hibernation)
      const s1 = new ShimStorage(dbFile);
      try {
        const rec1 = createRecordingAlarm();
        const backend1 = createBackend({ storage: s1, alarm: rec1.alarm });
        const { schedule } = await backend1.schedule(
          alice,
          {
            channel: "releases",
            text: "scheduled across restart",
            at: new Date(dueAt).toISOString(),
          },
          SIGNAL,
        );
        expect(schedule.state).toBe("pending");
        expect(rec1.calls).toEqual([{ op: "set", at: dueAt }]);
      } finally {
        s1.close();
      }

      // Session 2: reopen SQLite fresh and fire DO alarm via handleAlarm()
      const s2 = new ShimStorage(dbFile);
      try {
        const rec2 = createRecordingAlarm();
        const backend2 = createBackend({ storage: s2, alarm: rec2.alarm });
        const fired = await handleAlarm(backend2, dueAt + 5);
        expect(fired).toBe(1);
        expect(rec2.calls).toEqual([{ op: "delete" }]);

        const msgs = await backend2.channelMessages(
          alice,
          { channel: "releases" },
          SIGNAL,
        );
        expect(msgs.messages).toHaveLength(1);
        expect(msgs.messages[0]?.text).toBe("scheduled across restart");
        expect(msgs.messages[0]?.by.actor).toBe(alice.identity.actor.id);
      } finally {
        s2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces cancellation permissions, idempotency, thread_deleted auto-cancel, and timing validation", async () => {
    const storage = new ShimStorage(":memory:");
    const recorded = createRecordingAlarm();
    try {
      const backend = createBackend({ storage, alarm: recorded.alarm });

      // Invalid timing rules return 400
      await expect(
        backend.schedule(
          alice,
          {
            channel: "ops",
            text: "too frequent",
            in: "5m",
            every: "10s",
          },
          SIGNAL,
        ),
      ).rejects.toMatchObject({ status: 400 });

      await expect(
        backend.schedule(
          alice,
          {
            channel: "ops",
            text: "in the past",
            at: new Date(Date.now() - 120_000).toISOString(),
          },
          SIGNAL,
        ),
      ).rejects.toMatchObject({ status: 400 });

      const { schedule: s1 } = await backend.schedule(
        alice,
        { channel: "ops", text: "alice reminder", in: "1h" },
        SIGNAL,
      );

      // Bob with read-only access cannot cancel Alice's schedule (403)
      const bobReadOnly = verifiedCaller("vercel:user:bob", null, {
        ops: ["read"],
      });
      await expect(
        backend.cancelSchedule(bobReadOnly, { id: s1.id }, SIGNAL),
      ).rejects.toMatchObject({ status: 403, code: "forbidden" });

      // Bob with no access to `ops` gets 404 schedule_not_found
      const bobOutside = verifiedCaller("vercel:user:bob", null, {
        other: ["read"],
      });
      await expect(
        backend.cancelSchedule(bobOutside, { id: s1.id }, SIGNAL),
      ).rejects.toMatchObject({ status: 404, code: "schedule_not_found" });

      // Alice cancels her own schedule; second cancel is idempotent (canceled: false)
      const firstCancel = await backend.cancelSchedule(
        alice,
        { id: s1.id },
        SIGNAL,
      );
      expect(firstCancel.canceled).toBe(true);
      expect(firstCancel.schedule.state).toBe("canceled");
      expect(firstCancel.schedule.canceled?.reason).toBe("canceled");
      expect(recorded.calls[recorded.calls.length - 1]).toEqual({
        op: "delete",
      });

      const secondCancel = await backend.cancelSchedule(
        alice,
        { id: s1.id },
        SIGNAL,
      );
      expect(secondCancel.canceled).toBe(false);
      expect(secondCancel.schedule.state).toBe("canceled");

      // Deleting a thread before a scheduled reply fires auto-cancels with thread_deleted
      const { message: root } = await backend.post(
        alice,
        { channel: "ops", text: "ephemeral thread" },
        SIGNAL,
      );
      const dueAt = Date.now() + 30_000;
      const { schedule: s2 } = await backend.schedule(
        alice,
        {
          re: root.id,
          text: "reply after delete",
          at: new Date(dueAt).toISOString(),
        },
        SIGNAL,
      );
      await backend.delete(
        alice,
        { id: root.id, revision: root.revision },
        SIGNAL,
      );
      expect(await backend.fireDueSchedules(dueAt + 1)).toBe(0);

      const all = await backend.schedules(alice, { all: true }, SIGNAL);
      const deletedSched = all.schedules.find((s) => s.id === s2.id);
      expect(deletedSched?.state).toBe("canceled");
      expect(deletedSched?.canceled?.reason).toBe("thread_deleted");

      // Non-existent schedule ref returns 404
      await expect(
        backend.cancelSchedule(bob, { id: "s9999" }, SIGNAL),
      ).rejects.toBeInstanceOf(HttpError);
    } finally {
      storage.close();
    }
  });

  test("rejects oversized/empty text and conflicting timing parameters, and isolates schedules with per-schedule nonces", async () => {
    const storage = new ShimStorage(":memory:");
    const recorded = createRecordingAlarm();
    try {
      const backend = createBackend({ storage, alarm: recorded.alarm });

      // Text > 10,000 chars -> 400 text_too_long
      await expect(
        backend.schedule(
          alice,
          { channel: "ops", text: "x".repeat(10_001), in: "5m" },
          SIGNAL,
        ),
      ).rejects.toMatchObject({ status: 400, code: "text_too_long" });

      // Whitespace-only text -> 400 invalid_request
      await expect(
        backend.schedule(
          alice,
          { channel: "ops", text: "   \n\t  ", in: "5m" },
          SIGNAL,
        ),
      ).rejects.toMatchObject({ status: 400, code: "invalid_request" });

      // Conflicting timing parameters -> 400 invalid_request
      const futureIso = new Date(Date.now() + 60_000).toISOString();
      await expect(
        backend.schedule(
          alice,
          { channel: "ops", text: "both", in: "5m", at: futureIso },
          SIGNAL,
        ),
      ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
      await expect(
        backend.schedule(
          alice,
          {
            channel: "ops",
            text: "both stop",
            every: "1m",
            until: futureIso,
            for: "10m",
          },
          SIGNAL,
        ),
      ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
      await expect(
        backend.schedule(
          alice,
          { channel: "ops", text: "times without every", in: "5m", times: 3 },
          SIGNAL,
        ),
      ).rejects.toMatchObject({ status: 400, code: "invalid_request" });

      // ClientId hijack protection: Bob pre-posts predictable IDs, Alice's schedule still lands
      await backend.post(
        bob,
        { channel: "ops", text: "spoof 1", id: "bc-schedule-1-0" },
        SIGNAL,
      );
      await backend.post(
        bob,
        { channel: "ops", text: "spoof 2", id: "bc-schedule-s1-0" },
        SIGNAL,
      );

      const dueAt = Date.now() + 30_000;
      await backend.schedule(
        alice,
        {
          channel: "ops",
          text: "alice genuine post",
          at: new Date(dueAt).toISOString(),
        },
        SIGNAL,
      );

      // Concurrent fireDueSchedules calls serialize cleanly and post exactly once
      const counts = await Promise.all([
        backend.fireDueSchedules(dueAt + 1),
        backend.fireDueSchedules(dueAt + 1),
        backend.fireDueSchedules(dueAt + 1),
      ]);
      expect(counts.reduce((sum, n) => sum + n, 0)).toBe(1);

      const msgs = await backend.channelMessages(
        alice,
        { channel: "ops" },
        SIGNAL,
      );
      const alicePosts = msgs.messages.filter(
        (m) => m.text === "alice genuine post",
      );
      expect(alicePosts).toHaveLength(1);
      expect(alicePosts[0]?.by.actor).toBe(alice.identity.actor.id);
    } finally {
      storage.close();
    }
  });

  test("enforces pending schedule cap, due batch limit, and cancels dropped posts without looping", async () => {
    const storage = new ShimStorage(":memory:");
    const recorded = createRecordingAlarm();
    try {
      const store = new BoardStore(storage);
      const scheduleStore = new ScheduleStore(storage);
      const controller = createSchedulesRoutes(store, scheduleStore, {
        alarm: recorded.alarm,
        maxPending: 2,
        batchLimit: 1,
      });

      const due1 = Date.now() + 10_000;
      const due2 = due1 + 1_000;

      await controller.routes.schedule(
        alice,
        {
          channel: "ops",
          text: "batch 1",
          at: new Date(due1).toISOString(),
        },
        SIGNAL,
      );
      await controller.routes.schedule(
        alice,
        {
          channel: "ops",
          text: "batch 2",
          at: new Date(due2).toISOString(),
        },
        SIGNAL,
      );

      // 3rd pending schedule hits maxPending=2 cap
      await expect(
        controller.routes.schedule(
          alice,
          {
            channel: "ops",
            text: "batch 3",
            at: new Date(due2 + 1_000).toISOString(),
          },
          SIGNAL,
        ),
      ).rejects.toMatchObject({ status: 400, code: "too_many_schedules" });

      // Both are due at due2 + 10, but batchLimit=1 fires 1 and re-arms alarm for the 2nd
      expect(await controller.fireDueSchedules(due2 + 10)).toBe(1);
      expect(recorded.calls[recorded.calls.length - 1]?.op).toBe("set");

      // Second pass fires the remaining schedule and deletes the alarm
      expect(await controller.fireDueSchedules(due2 + 10)).toBe(1);
      expect(recorded.calls[recorded.calls.length - 1]).toEqual({
        op: "delete",
      });

      // Permanent store refusal on fire (e.g. reserved label inserted into DB) cancels as dropped
      const badDue = Date.now() + 10_000;
      const bad = scheduleStore.create({
        channel: "ops",
        re: null,
        text: "bad labels",
        labels: { "board.task": "ready" },
        noSync: false,
        firstMs: badDue,
        everyMs: null,
        untilMs: null,
        times: null,
        as: {
          by: alice.identity.author,
          author: alice.identity.actor,
          blind: false,
        },
      });
      expect(await controller.fireDueSchedules(badDue + 1)).toBe(0);
      expect(scheduleStore.get(bad.id)?.canceled?.reason).toBe("dropped");
      expect(scheduleStore.get(bad.id)?.nextMs).toBeNull();
      expect(recorded.calls[recorded.calls.length - 1]).toEqual({
        op: "delete",
      });
    } finally {
      storage.close();
    }
  });
});
