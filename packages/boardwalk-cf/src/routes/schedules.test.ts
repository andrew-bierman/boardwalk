import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HttpError, type SelfCaller, type VerifiedCaller } from "@vercel/board";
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

/** The board's own caller: it manages grants whatever the grants say. */
const owner: SelfCaller = {
  self: null,
  origin: { via: { kind: "client", name: null } },
};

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

  test("a send that fails on a full database keeps the alarm armed, lets the rest fire, and lands once there is room", async () => {
    const dir = join(
      homedir(),
      ".cache",
      "boardwalk",
      "tmp",
      `sched-full-${crypto.randomUUID()}`,
    );
    mkdirSync(dir, { recursive: true });
    const db = new Database(join(dir, "board.sqlite"));
    const storage = new ShimStorage(db);
    const recorded = createRecordingAlarm();
    try {
      const backend = createBackend({ storage, alarm: recorded.alarm });

      // Fill in every table a send touches, so a small one needs no new page.
      for (const text of ["one", "two", "three"]) {
        await backend.post(alice, { channel: "ops", text }, SIGNAL);
      }
      await backend.schedule(
        alice,
        {
          channel: "ops",
          text: "warm up",
          at: new Date(Date.now() - 50_000).toISOString(),
        },
        SIGNAL,
      );
      expect(await backend.fireDueSchedules()).toBe(1);

      const bigText = "x".repeat(10_000);
      const { schedule: big } = await backend.schedule(
        alice,
        {
          channel: "ops",
          text: bigText,
          at: new Date(Date.now() - 30_000).toISOString(),
        },
        SIGNAL,
      );
      const { schedule: small } = await backend.schedule(
        alice,
        {
          channel: "ops",
          text: "small one",
          at: new Date(Date.now() - 20_000).toISOString(),
        },
        SIGNAL,
      );

      // The engine's own ceiling: no page past the ones the file has now.
      const pages = db.query("PRAGMA page_count").values()[0]?.[0];
      db.exec(`PRAGMA max_page_count = ${Number(pages)}`);

      const before = Date.now();
      const fired = await handleAlarm(backend);
      expect(fired).toBe(1);

      const armed = recorded.calls[recorded.calls.length - 1];
      expect(armed?.op).toBe("set");
      const armedAt = armed?.op === "set" ? armed.at : 0;
      expect(armedAt).toBeGreaterThan(before);
      expect(armedAt).toBeLessThanOrEqual(Date.now() + 60_000);

      const texts = async (): Promise<string[]> =>
        (
          await backend.channelMessages(alice, { channel: "ops" }, SIGNAL)
        ).messages.map((m) => m.text);
      expect(await texts()).toContain("small one");
      expect(await texts()).not.toContain(bigText);

      // Listing still answers while the send can't be written.
      const during = await backend.schedules(alice, {}, SIGNAL);
      expect(during.schedules.map((s) => s.id)).toEqual([big.id]);
      expect(during.schedules[0]?.state).toBe("pending");
      expect(recorded.calls[recorded.calls.length - 1]?.op).toBe("set");

      const all = await backend.schedules(alice, { all: true }, SIGNAL);
      expect(all.schedules.find((s) => s.id === small.id)?.state).toBe("done");

      // Room again: the failed send waits for the retry the alarm is armed
      // for, and that alarm sends it, once.
      db.exec("PRAGMA max_page_count = 1073741823");
      expect(await handleAlarm(backend)).toBe(0);
      expect(await backend.fireDueSchedules(armedAt)).toBe(1);
      expect((await texts()).filter((text) => text === bigText)).toHaveLength(
        1,
      );
      expect(recorded.calls[recorded.calls.length - 1]).toEqual({
        op: "delete",
      });
      expect(await handleAlarm(backend)).toBe(0);
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a creator whose grant was revoked has the schedule canceled as revoked at its next send", async () => {
    const storage = new ShimStorage(":memory:");
    const recorded = createRecordingAlarm();
    try {
      const backend = createBackend({ storage, alarm: recorded.alarm });
      const firstAt = Date.now() + 60_000;
      const { schedule } = await backend.schedule(
        alice,
        {
          channel: "ops",
          text: "heartbeat",
          at: new Date(firstAt).toISOString(),
          every: "1m",
          times: 3,
        },
        SIGNAL,
      );
      expect(schedule).not.toHaveProperty("principal");

      // Under the starting grants people may post: the first send lands.
      expect(await backend.fireDueSchedules(firstAt + 1)).toBe(1);

      const revoked = await backend.revokeGrant(
        alice,
        { id: "g1", lockMeOut: true },
        SIGNAL,
      );
      expect(revoked.revoked).toBe(true);

      expect(await backend.fireDueSchedules(firstAt + 60_001)).toBe(0);
      const all = await backend.schedules(alice, { all: true }, SIGNAL);
      expect(all.schedules).toHaveLength(1);
      expect(all.schedules[0]?.state).toBe("canceled");
      expect(all.schedules[0]?.canceled?.reason).toBe("revoked");
      expect(all.schedules[0]?.sent).toBe(1);
      expect(recorded.calls[recorded.calls.length - 1]).toEqual({
        op: "delete",
      });

      const msgs = await backend.channelMessages(
        alice,
        { channel: "ops" },
        SIGNAL,
      );
      expect(msgs.messages.map((m) => m.text)).toEqual(["heartbeat"]);
      expect(await backend.fireDueSchedules(firstAt + 120_001)).toBe(0);
    } finally {
      storage.close();
    }
  });

  test("a creator who lost only one channel keeps sending elsewhere, and a labelled send needs label", async () => {
    const storage = new ShimStorage(":memory:");
    const recorded = createRecordingAlarm();
    try {
      const backend = createBackend({ storage, alarm: recorded.alarm });
      const dueAt = Date.now() + 60_000;
      const at = new Date(dueAt).toISOString();
      const { schedule: closed } = await backend.schedule(
        alice,
        { channel: "vault", text: "to the vault", at },
        SIGNAL,
      );
      const { schedule: open } = await backend.schedule(
        alice,
        { channel: "ops", text: "to ops", at },
        SIGNAL,
      );
      const { schedule: labelled } = await backend.schedule(
        alice,
        { channel: "notes", text: "labelled", labels: { kind: "note" }, at },
        SIGNAL,
      );

      await backend.createGrant(
        alice,
        {
          principals: [{ kind: "user", userId: "alice" }],
          can: { "*": "all", vault: ["read"], notes: ["read", "post"] },
          lockMeOut: true,
        },
        SIGNAL,
      );

      expect(await backend.fireDueSchedules(dueAt + 1)).toBe(1);
      const all = await backend.schedules(alice, { all: true }, SIGNAL);
      const byId = new Map(all.schedules.map((s) => [s.id, s]));
      expect(byId.get(open.id)?.state).toBe("done");
      expect(byId.get(closed.id)?.canceled?.reason).toBe("revoked");
      expect(byId.get(labelled.id)?.canceled?.reason).toBe("revoked");
    } finally {
      storage.close();
    }
  });

  test("schedules stored without their creator's principal, and deployments an all-projects grant may cover, keep sending", async () => {
    const storage = new ShimStorage(":memory:");
    const recorded = createRecordingAlarm();
    try {
      const backend = createBackend({ storage, alarm: recorded.alarm });
      const scheduleStore = new ScheduleStore(storage);
      const dueAt = Date.now() + 60_000;

      // A row as written before the board kept its creator's principal.
      const legacy = scheduleStore.create({
        channel: "ops",
        re: null,
        text: "from before",
        labels: {},
        noSync: false,
        firstMs: dueAt,
        everyMs: null,
        untilMs: null,
        times: null,
        as: {
          by: alice.identity.author,
          author: alice.identity.actor,
          blind: false,
        },
      });
      expect(legacy.as.principal).toBeUndefined();

      const base = verifiedCaller("vercel:project:prj_abc:production");
      const deployment: VerifiedCaller = {
        ...base,
        identity: {
          ...base.identity,
          principal: {
            ...base.identity.principal,
            kind: "deployment",
            facts: {
              issuer: "vercel",
              iss: "https://oidc.vercel.com/acme",
              claims: { project_id: "prj_abc", environment: "production" },
            },
          },
        },
      };
      const { schedule: deployed } = await backend.schedule(
        deployment,
        {
          channel: "ops",
          text: "from a deployment",
          at: new Date(dueAt).toISOString(),
          every: "1m",
          times: 2,
        },
        SIGNAL,
      );
      expect(
        scheduleStore.get(Number(deployed.id.slice(1)))?.as.principal,
      ).toEqual({
        id: "vercel:project:prj_abc:production",
        kind: "deployment",
        handle: "production",
        facts: {
          issuer: "vercel",
          iss: "https://oidc.vercel.com/acme",
          claims: { project_id: "prj_abc", environment: "production" },
        },
      });

      await backend.revokeGrant(owner, { id: "g1" }, SIGNAL);

      // No grant names people any more, yet the old row sends as it always
      // did; whether the project is the team's isn't known here, so the
      // deployment's send goes ahead while a grant names all-projects.
      expect(await backend.fireDueSchedules(dueAt + 1)).toBe(2);

      // With that grant gone nothing could let the deployment in: revoked.
      await backend.revokeGrant(owner, { id: "g2" }, SIGNAL);
      expect(await backend.fireDueSchedules(dueAt + 60_001)).toBe(0);
      expect(
        scheduleStore.get(Number(deployed.id.slice(1)))?.canceled?.reason,
      ).toBe("revoked");
    } finally {
      storage.close();
    }
  });

  test("refuses scheduled text whose schema block names no schema, as a post is refused", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const backend = createBackend({ storage });
      const text = '```json#missing@1\n{"a":1}\n```';
      await expect(
        backend.post(alice, { channel: "ops", text }, SIGNAL),
      ).rejects.toMatchObject({ status: 400, code: "schema_not_found" });
      await expect(
        backend.schedule(alice, { channel: "ops", text, in: "5m" }, SIGNAL),
      ).rejects.toMatchObject({ status: 400, code: "schema_not_found" });
      expect(
        (await backend.schedules(alice, { all: true }, SIGNAL)).schedules,
      ).toEqual([]);
    } finally {
      storage.close();
    }
  });

  test("a send that throws is retried later without delaying a schedule due sooner or holding back the ones behind it", async () => {
    const storage = new ShimStorage(":memory:");
    const recorded = createRecordingAlarm();
    try {
      const store = new BoardStore(storage);
      const scheduleStore = new ScheduleStore(storage);
      let nowMs = Date.parse("2026-06-01T12:00:00.000Z");
      // Bob's access can't be worked out, so each of his sends throws.
      const controller = createSchedulesRoutes(store, scheduleStore, {
        alarm: recorded.alarm,
        now: () => nowMs,
        batchLimit: 1,
        accessFor: (creator) => {
          if (creator.principal?.id === "vercel:user:bob") {
            throw new Error("access lookup unavailable");
          }
          return alice.identity.principal.access;
        },
      });
      const lastArmed = (): number | null => {
        const last = recorded.calls[recorded.calls.length - 1];
        return last?.op === "set" ? last.at : null;
      };

      const failingAt = nowMs + 60_000;
      const healthyAt = failingAt + 10_000;
      const { schedule: failing } = await controller.routes.schedule(
        bob,
        {
          channel: "ops",
          text: "never lands",
          at: new Date(failingAt).toISOString(),
        },
        SIGNAL,
      );
      await controller.routes.schedule(
        alice,
        {
          channel: "ops",
          text: "lands on time",
          at: new Date(healthyAt).toISOString(),
        },
        SIGNAL,
      );
      const failingId = Number(failing.id.replace(/^s/, ""));

      // The failing send is put off a minute; the alarm is armed for the
      // healthy schedule due sooner than that, not for the retry.
      nowMs = failingAt;
      expect(await controller.fireDueSchedules(nowMs)).toBe(0);
      expect(scheduleStore.get(failingId)?.nextMs).toBe(failingAt + 60_000);
      expect(scheduleStore.get(failingId)?.sent).toBe(0);
      expect(lastArmed()).toBe(healthyAt);

      nowMs = healthyAt;
      expect(await controller.fireDueSchedules(nowMs)).toBe(1);
      expect(lastArmed()).toBe(failingAt + 60_000);

      // Both due at once with one send per pass: the failing one, first in
      // line, steps behind the healthy one instead of being picked forever.
      const { schedule: behind } = await controller.routes.schedule(
        alice,
        {
          channel: "ops",
          text: "behind the failing one",
          at: new Date(failingAt + 61_000).toISOString(),
        },
        SIGNAL,
      );
      nowMs = failingAt + 62_000;
      expect(await controller.fireDueSchedules(nowMs)).toBe(0);
      expect(scheduleStore.get(failingId)?.nextMs).toBe(nowMs + 60_000);
      // The one behind is already due, so the alarm fires again right away.
      expect(lastArmed()).toBe(nowMs);
      expect(await controller.fireDueSchedules(nowMs)).toBe(1);
      expect(
        scheduleStore.get(Number(behind.id.replace(/^s/, "")))?.nextMs,
      ).toBeNull();
      expect(lastArmed()).toBe(nowMs + 60_000);

      const listed = store.channelMessages("ops");
      const texts = listed.ok
        ? listed.value.messages.map((message) => message.text)
        : [];
      expect(texts).toContain("lands on time");
      expect(texts).toContain("behind the failing one");
      expect(texts).not.toContain("never lands");
    } finally {
      storage.close();
    }
  });

  test("a schedule reaches at most a year out, in its interval, first send and stop", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const backend = createBackend({ storage });
      const dayMs = 24 * 60 * 60 * 1000;
      const inDays = (days: number): string =>
        new Date(Date.now() + days * dayMs).toISOString();
      const send = (timing: {
        at?: string;
        in?: string;
        every?: string;
        until?: string;
      }) =>
        backend.schedule(
          alice,
          { channel: "ops", text: "yearly", ...timing },
          SIGNAL,
        );

      for (const timing of [
        { at: inDays(367) },
        { in: "367d" },
        { in: "1h", every: "367d" },
        { in: "1h", every: "1d", until: inDays(367) },
      ]) {
        await expect(send(timing)).rejects.toMatchObject({ status: 400 });
      }
      for (const timing of [
        { at: inDays(365) },
        { in: "365d" },
        { in: "1h", every: "1d", until: inDays(365) },
      ]) {
        expect((await send(timing)).schedule.state).toBe("pending");
      }
    } finally {
      storage.close();
    }
  });

  test("caps a scheduled message's labels at 64", async () => {
    const storage = new ShimStorage(":memory:");
    const recorded = createRecordingAlarm();
    try {
      const backend = createBackend({ storage, alarm: recorded.alarm });
      const labelsOf = (count: number): Record<string, string> =>
        Object.fromEntries(
          Array.from({ length: count }, (_, at) => [`l${at}`, "v"]),
        );

      await expect(
        backend.schedule(
          alice,
          { channel: "ops", text: "too many", labels: labelsOf(65), in: "5m" },
          SIGNAL,
        ),
      ).rejects.toMatchObject({ status: 400, code: "too_many_labels" });

      const { schedule } = await backend.schedule(
        alice,
        { channel: "ops", text: "just enough", labels: labelsOf(64), in: "5m" },
        SIGNAL,
      );
      expect(Object.keys(schedule.labels)).toHaveLength(64);
    } finally {
      storage.close();
    }
  });

  test("updates a pending repeating schedule's cadence in place, and refuses a canceled one", async () => {
    const storage = new ShimStorage(":memory:");
    const recorded = createRecordingAlarm();
    try {
      const backend = createBackend({ storage, alarm: recorded.alarm });
      const { schedule } = await backend.schedule(
        alice,
        {
          channel: "ops",
          text: "cadence",
          labels: { kind: "checkin" },
          noSync: true,
          every: "1h",
        },
        SIGNAL,
      );
      expect(schedule.every).toBe(3_600_000);
      expect(schedule.state).toBe("pending");

      const before = Date.now();
      const { schedule: updated } = await backend.updateSchedule(
        alice,
        { id: schedule.id, every: "20m" },
        SIGNAL,
      );
      expect(updated.id).toBe(schedule.id);
      expect(updated.every).toBe(1_200_000);
      expect(updated.labels).toEqual({ kind: "checkin" });
      expect(updated.state).toBe("pending");
      expect(updated.next).not.toBeNull();
      expect(Date.parse(updated.next!)).toBeGreaterThanOrEqual(
        before + 1_200_000,
      );
      expect(Date.parse(updated.next!)).toBeLessThanOrEqual(
        Date.now() + 1_200_000,
      );

      // The same interval again is a no-op: the next send stays where it is.
      const again = await backend.updateSchedule(
        alice,
        { id: schedule.id, every: "20m" },
        SIGNAL,
      );
      expect(again.schedule.next).toBe(updated.next);

      // Only the creator may update it.
      await expect(
        backend.updateSchedule(bob, { id: schedule.id, every: "10m" }, SIGNAL),
      ).rejects.toMatchObject({ status: 403, code: "forbidden" });

      // An interval under a minute is refused.
      await expect(
        backend.updateSchedule(
          alice,
          { id: schedule.id, every: "30s" },
          SIGNAL,
        ),
      ).rejects.toMatchObject({ status: 400 });

      await backend.cancelSchedule(alice, { id: schedule.id }, SIGNAL);
      await expect(
        backend.updateSchedule(
          alice,
          { id: schedule.id, every: "10m" },
          SIGNAL,
        ),
      ).rejects.toMatchObject({ status: 409, code: "schedule_ended" });
    } finally {
      storage.close();
    }
  });

  test("a send after an updated cadence keeps the new interval, and the alarm moves earlier", async () => {
    const storage = new ShimStorage(":memory:");
    const recorded = createRecordingAlarm();
    try {
      const backend = createBackend({ storage, alarm: recorded.alarm });
      const firstAt = Date.now() + 65 * 60_000;
      const { schedule } = await backend.schedule(
        alice,
        {
          channel: "ops",
          text: "cadence",
          at: new Date(firstAt).toISOString(),
          every: "1h",
        },
        SIGNAL,
      );
      expect(schedule.every).toBe(3_600_000);
      expect(recorded.calls[recorded.calls.length - 1]).toEqual({
        op: "set",
        at: firstAt,
      });

      const { schedule: updated } = await backend.updateSchedule(
        alice,
        { id: schedule.id, every: "20m" },
        SIGNAL,
      );
      expect(updated.every).toBe(1_200_000);
      expect(updated.next).not.toBeNull();
      const updatedNext = Date.parse(updated.next!);
      // Shrinking the interval reschedules the alarm earlier, at the new next.
      expect(recorded.calls[recorded.calls.length - 1]).toEqual({
        op: "set",
        at: updatedNext,
      });
      expect(updatedNext).toBeLessThan(firstAt);

      // Firing the updated send schedules the following one a full
      // interval later, not on the old first-send grid.
      expect(await backend.fireDueSchedules(updatedNext + 1)).toBe(1);
      const listed = await backend.schedules(alice, { all: true }, SIGNAL);
      const after = listed.schedules.find((entry) => entry.id === schedule.id);
      expect(after?.next).toBe(new Date(updatedNext + 1_200_000).toISOString());
      expect(recorded.calls[recorded.calls.length - 1]).toEqual({
        op: "set",
        at: updatedNext + 1_200_000,
      });
    } finally {
      storage.close();
    }
  });

  test("updateSchedule reports 404 for an unreadable channel, 403 without label permission, and refuses an over-long interval or a next send past until", async () => {
    const storage = new ShimStorage(":memory:");
    const recorded = createRecordingAlarm();
    try {
      const backend = createBackend({ storage, alarm: recorded.alarm });
      const { schedule } = await backend.schedule(
        alice,
        {
          channel: "ops",
          text: "labeled cadence",
          labels: { kind: "checkin" },
          every: "1h",
        },
        SIGNAL,
      );

      // A non-creator who cannot read the channel gets 404, not 403.
      const bobOutside = verifiedCaller("vercel:user:bob", null, {
        other: ["read"],
      });
      await expect(
        backend.updateSchedule(
          bobOutside,
          { id: schedule.id, every: "20m" },
          SIGNAL,
        ),
      ).rejects.toMatchObject({ status: 404, code: "schedule_not_found" });

      // The creator without `label` permission on a labeled schedule gets 403.
      const aliceNoLabel = verifiedCaller("vercel:user:alice", null, {
        ops: ["read", "post"],
      });
      await expect(
        backend.updateSchedule(
          aliceNoLabel,
          { id: schedule.id, every: "20m" },
          SIGNAL,
        ),
      ).rejects.toMatchObject({ status: 403, code: "forbidden" });

      // An interval over a year is refused.
      await expect(
        backend.updateSchedule(
          alice,
          { id: schedule.id, every: "367d" },
          SIGNAL,
        ),
      ).rejects.toMatchObject({ status: 400 });

      // A next send past the schedule's stop is refused.
      const { schedule: bounded } = await backend.schedule(
        alice,
        {
          channel: "ops",
          text: "bounded",
          every: "1h",
          until: new Date(Date.now() + 90 * 60_000).toISOString(),
        },
        SIGNAL,
      );
      await expect(
        backend.updateSchedule(alice, { id: bounded.id, every: "2h" }, SIGNAL),
      ).rejects.toMatchObject({ status: 400 });
    } finally {
      storage.close();
    }
  });

  test("refuses to update a one-shot schedule, and moves a channel schedule with its channel on rename", async () => {
    const storage = new ShimStorage(":memory:");
    const recorded = createRecordingAlarm();
    try {
      const backend = createBackend({ storage, alarm: recorded.alarm });
      const { schedule: oneShot } = await backend.schedule(
        alice,
        { channel: "ops", text: "once", in: "1d" },
        SIGNAL,
      );
      await expect(
        backend.updateSchedule(alice, { id: oneShot.id, every: "1h" }, SIGNAL),
      ).rejects.toMatchObject({ status: 400 });

      await backend.createChannel(alice, { path: "ops/rename" }, SIGNAL);
      const { schedule } = await backend.schedule(
        alice,
        { channel: "ops/rename", text: "thread later", in: "1d" },
        SIGNAL,
      );
      expect(schedule.channel).toBe("ops/rename");
      await backend.renameChannel(
        alice,
        { from: "ops/rename", to: "ops/renamed" },
        SIGNAL,
      );
      const listed = await backend.schedules(
        alice,
        { channel: "ops/renamed" },
        SIGNAL,
      );
      expect(
        listed.schedules.find((entry) => entry.id === schedule.id)?.channel,
      ).toBe("ops/renamed");
      const oldChannel = await backend.schedules(
        alice,
        { channel: "ops/rename" },
        SIGNAL,
      );
      expect(
        oldChannel.schedules.some((entry) => entry.id === schedule.id),
      ).toBe(false);
    } finally {
      storage.close();
    }
  });
});
