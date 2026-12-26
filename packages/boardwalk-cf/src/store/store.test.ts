import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "./store.ts";
import { ScheduleStore } from "./schedule-store.ts";
import { LABELS_MAX } from "../model/labels.ts";
import { PAYLOAD_LIMIT_BYTES, REACTION_EMOJI_MAX } from "../model/messages.ts";
import { ShimStorage } from "../storage/shim.ts";
import { commit, fenceless } from "./commit.ts";
import type { AuthorBlob } from "../model/types.ts";

const AUTHOR: AuthorBlob = {
  by: { actor: "ada", principal: "prj_1", profile: null },
  view: { kind: "person", handle: "ada", name: "Ada", avatar: null },
};

const OTHER: AuthorBlob = {
  by: { actor: "bob", principal: "prj_1", profile: null },
  view: { kind: "agent", handle: "bob", name: "Bob", avatar: null },
};

interface Fixture {
  store: BoardStore;
  close(): void;
}

/**
 * Builds one fixture per suite run. Every suite run gets an independent
 * storage — the tests know the seam, not which SQLite instance sits behind it.
 * The clock ticks one second per call, so activity orderings are deterministic.
 */
function makeFixture(kind: "memory" | "file"): Fixture {
  if (kind === "memory") {
    const store = new BoardStore(new ShimStorage(":memory:"), { now: clock });
    return { store, close: () => undefined };
  }
  const dir = mkdtempSync(join(tmpdir(), "board-store-"));
  const path = join(dir, "board.db");
  const store = new BoardStore(new ShimStorage(path), { now: clock });
  return {
    store,
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

let tick = 0;
const clock = (): string =>
  new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + tick++ * 1000).toISOString();

for (const kind of ["memory", "file"] as const) {
  describe(`the board store on ${kind}`, () => {
    test("a post creates a readable message at version 1, revision 1", () => {
      const { store, close } = makeFixture(kind);
      try {
        const written = store.post({
          channel: "dev",
          text: "hello board",
          labels: { triage: "" },
          author: AUTHOR,
        });
        expect(written.ok).toBe(true);
        if (!written.ok) return;
        expect(written.value).toMatchObject({
          id: "1",
          channel: "dev",
          text: "hello board",
          re: null,
          replyTo: null,
          version: 1,
          revision: 1,
          deleted: false,
          labels: { triage: "" },
          author: AUTHOR.view,
        });
        const read = store.getMessage("1");
        expect(read).toMatchObject({
          ok: true,
          value: { text: "hello board" },
        });
        expect(store.getMessage("999")).toEqual({
          ok: false,
          code: "not_found",
        });
      } finally {
        close();
      }
    });

    test("an edit bumps version and revision together; a stale revision loses", () => {
      const { store, close } = makeFixture(kind);
      try {
        const made = store.post({
          channel: "dev",
          text: "one",
          author: AUTHOR,
        });
        if (!made.ok) throw new Error("fixture post failed");
        const id = made.value.id;

        const edited = store.edit(id, {
          text: "two",
          revision: 1,
          actor: "ada",
        });
        expect(edited).toMatchObject({
          ok: true,
          value: { text: "two", version: 2, revision: 2 },
        });
        expect(store.getMessage(id)).toMatchObject({
          ok: true,
          value: { editedAt: expect.any(String), revision: 2 },
        });

        // A write fencing on the revision it saw comes after someone else: refused.
        const stale = store.edit(id, {
          text: "three",
          revision: 1,
          actor: "ada",
        });
        expect(stale).toEqual({
          ok: false,
          refusal: { code: "revision_conflict", revision: 2 },
        });
        expect(store.getMessage(id)).toMatchObject({
          ok: true,
          value: { text: "two", version: 2, revision: 2 },
        });

        // Without a revision the edit lands unconditionally.
        const unconditional = store.edit(id, { text: "three", actor: "ada" });
        expect(unconditional).toMatchObject({
          ok: true,
          value: { text: "three", version: 3, revision: 3 },
        });
      } finally {
        close();
      }
    });

    test("a react bumps version only, never revision", () => {
      const { store, close } = makeFixture(kind);
      try {
        const made = store.post({
          channel: "dev",
          text: "react to me",
          author: AUTHOR,
        });
        if (!made.ok) throw new Error("fixture post failed");
        const id = made.value.id;
        const first = store.react(id, { emoji: "👍", actor: "bob" });
        expect(first).toMatchObject({
          ok: true,
          value: { version: 2, revision: 1, reactions: { "👍": ["bob"] } },
        });
        // The same actor reacting again dedupes in the list, but the event still counts.
        const again = store.react(id, { emoji: "👍", actor: "bob" });
        expect(again).toMatchObject({
          ok: true,
          value: { version: 3, revision: 1, reactions: { "👍": ["bob"] } },
        });
        const removed = store.react(id, {
          emoji: "👍",
          actor: "bob",
          remove: true,
        });
        expect(removed).toMatchObject({
          ok: true,
          value: { version: 4, revision: 1, reactions: {} },
        });
      } finally {
        close();
      }
    });

    test("a delete tombstones: the message stays readable with its flag, and refuses writes", () => {
      const { store, close } = makeFixture(kind);
      try {
        const made = store.post({
          channel: "dev",
          text: "gone soon",
          author: AUTHOR,
        });
        if (!made.ok) throw new Error("fixture post failed");
        const id = made.value.id;
        const deleted = store.deleteMessage(id, { revision: 1, actor: "ada" });
        expect(deleted).toMatchObject({
          ok: true,
          value: { deleted: true, text: "", version: 2, revision: 2 },
        });
        expect(store.getMessage(id)).toMatchObject({
          ok: true,
          value: { deleted: true, text: "" },
        });
        expect(store.edit(id, { text: "no", actor: "ada" })).toEqual({
          ok: false,
          refusal: { ok: false, code: "not_found" },
        });
        expect(store.deleteMessage(id, { actor: "ada" })).toEqual({
          ok: false,
          refusal: { ok: false, code: "not_found" },
        });
        expect(store.react(id, { emoji: "👍", actor: "ada" })).toEqual({
          ok: false,
          refusal: { ok: false, code: "not_found" },
        });
      } finally {
        close();
      }
    });

    test("a reply records its thread, and a second reply on the same after slot loses", () => {
      const { store, close } = makeFixture(kind);
      try {
        const root = store.post({
          channel: "dev",
          text: "root",
          author: AUTHOR,
        });
        if (!root.ok) throw new Error("fixture post failed");
        const thread = root.value.id;

        const first = store.reply({
          channel: "dev",
          thread,
          after: null,
          replyTo: null,
          text: "first reply",
          author: OTHER,
        });
        if (!first.ok) throw new Error("fixture reply failed");
        expect(first.value).toMatchObject({
          re: thread,
          replyTo: null,
          thread,
          version: 1,
          revision: 1,
        });

        // Replying to the root follows the first reply in thread order, but
        // its reply target stays the root (null), never the ordering cursor.
        const second = store.reply({
          channel: "dev",
          thread,
          after: first.value.id,
          replyTo: null,
          text: "second reply",
          author: AUTHOR,
          clientId: "reply-2",
        });
        if (!second.ok) throw new Error("fixture reply failed");
        expect(second.value).toMatchObject({
          re: thread,
          replyTo: null,
        });
        expect(store.findByClient("reply-2")).toMatchObject({
          ok: true,
          value: { id: second.value.id, re: thread, replyTo: null },
        });

        // Another writer fenced on the same slot: the transaction refused it.
        const loser = store.reply({
          channel: "dev",
          thread,
          after: first.value.id,
          replyTo: null,
          text: "too late",
          author: AUTHOR,
        });
        expect(loser).toEqual({
          ok: false,
          refusal: { code: "newer_message", newer: second.value.id },
        });

        // A nested reply answers the first reply while following the second in
        // thread order: replyTo and after persist independently.
        const nested = store.reply({
          channel: "dev",
          thread,
          after: second.value.id,
          replyTo: first.value.id,
          text: "nested reply",
          author: OTHER,
        });
        if (!nested.ok) throw new Error("fixture reply failed");
        expect(nested.value).toMatchObject({
          re: thread,
          replyTo: first.value.id,
        });

        const posted = store
          .eventsAfter(0)
          .filter((event) => event.type === "message.posted");
        expect(posted[2]?.payload).toMatchObject({
          id: Number(second.value.id),
          re: Number(thread),
          replyTo: null,
        });
        expect(posted[3]?.payload).toMatchObject({
          id: Number(nested.value.id),
          re: Number(thread),
          replyTo: Number(first.value.id),
        });

        const replies = store.getReplies(thread);
        expect(replies.map((reply) => reply.id)).toEqual([
          first.value.id,
          second.value.id,
          nested.value.id,
        ]);
        expect(
          store.reply({
            channel: "dev",
            thread: "999",
            after: null,
            replyTo: null,
            text: "x",
            author: AUTHOR,
          }),
        ).toEqual({
          ok: false,
          refusal: { ok: false, code: "not_found" },
        });
      } finally {
        close();
      }
    });

    test("label writes guard caller names, merge atomically, and fence on their conditions", () => {
      const { store, close } = makeFixture(kind);
      try {
        const made = store.post({
          channel: "dev",
          text: "label me",
          labels: { n: "claimed" },
          author: AUTHOR,
        });
        if (!made.ok) throw new Error("fixture post failed");
        const id = made.value.id;

        expect(
          store.setLabels(id, { set: { "board.task": "ready" }, actor: "ada" }),
        ).toEqual({
          ok: false,
          refusal: { code: "reserved_label", label: "board.task" },
        });
        expect(
          store.setLabels(id, { set: { "bc.x": "1" }, actor: "ada" }),
        ).toEqual({
          ok: false,
          refusal: { code: "reserved_label", label: "bc.x" },
        });
        expect(
          store.setLabels(id, { set: { "a=b": "" }, actor: "ada" }),
        ).toEqual({
          ok: false,
          refusal: { code: "invalid_label", label: "a=b" },
        });

        const set = store.setLabels(id, {
          set: { triage: "", n: "ready" },
          actor: "ada",
        });
        expect(set).toMatchObject({
          ok: true,
          value: { labels: { n: "ready", triage: "" } },
        });

        // A condition that no longer matches refuses the whole write.
        const conflicted = store.setLabels(id, {
          set: { n: "done" },
          if: { n: "claimed" },
          actor: "ada",
        });
        expect(conflicted).toEqual({
          ok: false,
          refusal: { code: "label_conflict", label: "n" },
        });
        expect(store.getMessage(id)).toMatchObject({
          ok: true,
          value: { labels: { n: "ready", triage: "" } },
        });

        // A condition on an absent label matches null.
        const conditioned = store.setLabels(id, {
          set: { picked: "" },
          if: { picked: null, n: "ready" },
          actor: "ada",
        });
        expect(conditioned).toMatchObject({
          ok: true,
          value: { labels: { n: "ready", picked: "", triage: "" } },
        });

        const unset = store.setLabels(id, { unset: ["triage"], actor: "ada" });
        expect(unset).toMatchObject({
          ok: true,
          value: { labels: { n: "ready", picked: "" } },
        });
      } finally {
        close();
      }
    });

    test("an oversized post answers the typed refusal before anything is written", () => {
      const { store, close } = makeFixture(kind);
      try {
        const oversized = store.post({
          channel: "dev",
          text: "a".repeat(9 * 1024 * 1024),
          author: AUTHOR,
        });
        expect(oversized).toMatchObject({
          ok: false,
          refusal: { code: "too_large" },
        });
        if (!oversized.ok && oversized.refusal.code === "too_large") {
          expect(oversized.refusal.limit).toBeLessThan(8 * 1024 * 1024);
        }
        const justUnder = store.post({
          channel: "dev",
          text: "a".repeat(6 * 1024 * 1024),
          author: AUTHOR,
        });
        expect(justUnder.ok).toBe(true);
      } finally {
        close();
      }
    });

    test("a task's claim races end with exactly one winner and typed losers", () => {
      const { store, close } = makeFixture(kind);
      try {
        const made = store.createTask({
          channel: "dev",
          text: "ship it",
          author: AUTHOR,
          owner: "prj_1",
        });
        expect(made).toMatchObject({
          ok: true,
          value: {
            message: { labels: { "board.task": "ready" } },
            claim: null,
          },
        });
        if (!made.ok) return;
        const id = made.value.message.id;

        // Three claims race for one task. The transaction arbitrates: one wins.
        const claims = [
          { token: "token-a", actor: "agent-a", leaseSeconds: 60 },
          { token: "token-b", actor: "agent-b", leaseSeconds: 60 },
          { token: "token-c", actor: "agent-c", leaseSeconds: 60 },
        ].map((input) => ({ input, outcome: store.claimTask(id, input) }));
        const winners = claims.filter((attempt) => attempt.outcome.ok);
        expect(winners).toHaveLength(1);
        expect(winners[0]?.input.token).toBe("token-a");
        const losers = claims.filter((attempt) => !attempt.outcome.ok);
        for (const loser of losers) {
          expect(loser.outcome).toMatchObject({
            ok: false,
            refusal: { code: "task_claimed", holder: "agent-a" },
          });
        }

        const winner = store.getMessage(id);
        expect(winner).toMatchObject({
          ok: true,
          value: {
            labels: { "board.task": "claimed" },
            task: { state: "claimed", epoch: 1, claim: { actor: "agent-a" } },
          },
        });

        // A claim write carrying the stale epoch and token is over: claim_lost.
        const staleWrite = store.completeTask(id, {
          epoch: 1,
          token: "token-c",
          result: "done",
        });
        expect(staleWrite).toEqual({
          ok: false,
          refusal: { code: "claim_lost" },
        });
        expect(store.getMessage(id)).toMatchObject({
          ok: true,
          value: { task: { state: "claimed" } },
        });
      } finally {
        close();
      }
    });

    test("an expired lease releases its holder lazily and the task claims again", () => {
      const { store, close } = makeFixture(kind);
      try {
        const made = store.createTask({
          channel: "dev",
          text: "expiring",
          author: AUTHOR,
          owner: "prj_1",
        });
        if (!made.ok) throw new Error("fixture task failed");
        const id = made.value.message.id;
        const first = store.claimTask(id, {
          token: "t1",
          actor: "agent-a",
          leaseSeconds: 0,
        });
        expect(first.ok).toBe(true);
        // The lease is already over: the view says ready with no claim held.
        expect(store.getMessage(id)).toMatchObject({
          ok: true,
          value: {
            labels: { "board.task": "ready" },
            task: { state: "ready", claim: null },
          },
        });
        const second = store.claimTask(id, {
          token: "t2",
          actor: "agent-b",
          leaseSeconds: 60,
        });
        expect(second).toMatchObject({
          ok: true,
          value: { claim: { epoch: 2, token: "t2" } },
        });
      } finally {
        close();
      }
    });

    test("renew extends a live claim; the wrong token or a spent lease loses it", () => {
      const { store, close } = makeFixture(kind);
      try {
        const made = store.createTask({
          channel: "dev",
          text: "renew me",
          author: AUTHOR,
          owner: "prj_1",
        });
        if (!made.ok) throw new Error("fixture task failed");
        const id = made.value.message.id;
        store.claimTask(id, {
          token: "t1",
          actor: "agent-a",
          leaseSeconds: 60,
        });

        const renewed = store.renewTask(id, {
          epoch: 1,
          token: "t1",
          leaseSeconds: 120,
        });
        expect(renewed).toMatchObject({
          ok: true,
          value: { until: expect.any(String) },
        });

        const wrongToken = store.renewTask(id, {
          epoch: 1,
          token: "other",
          leaseSeconds: 60,
        });
        expect(wrongToken).toEqual({
          ok: false,
          refusal: { code: "claim_lost" },
        });
        const wrongEpoch = store.renewTask(id, {
          epoch: 0,
          token: "t1",
          leaseSeconds: 60,
        });
        expect(wrongEpoch).toEqual({
          ok: false,
          refusal: { code: "claim_lost" },
        });
      } finally {
        close();
      }
    });

    test("release hands the task back; complete finishes it and readies its waiters", () => {
      const { store, close } = makeFixture(kind);
      try {
        const prerequisite = store.createTask({
          channel: "dev",
          text: "prerequisite",
          author: AUTHOR,
          owner: "prj_1",
        });
        const dependent = store.createTask({
          channel: "dev",
          text: "dependent",
          author: AUTHOR,
          owner: "prj_1",
          needs: prerequisite.ok ? [prerequisite.value.message.id] : [],
        });
        if (!prerequisite.ok || !dependent.ok)
          throw new Error("fixture tasks failed");
        expect(dependent.value.message).toMatchObject({
          labels: { "board.task": "waiting" },
          task: { state: "waiting", needs: [prerequisite.value.message.id] },
        });

        // The prerequisite claims, releases, and comes back ready.
        const id = prerequisite.value.message.id;
        store.claimTask(id, {
          token: "t1",
          actor: "agent-a",
          leaseSeconds: 60,
        });
        const released = store.releaseTask(id, { epoch: 1, token: "t1" });
        expect(released).toMatchObject({
          ok: true,
          value: {
            labels: { "board.task": "ready" },
            task: { state: "ready", claim: null },
          },
        });
        const releasedAgain = store.releaseTask(id, { epoch: 1, token: "t1" });
        expect(releasedAgain).toEqual({
          ok: false,
          refusal: { code: "claim_lost" },
        });

        // Completing the prerequisite readies the dependent.
        store.claimTask(id, {
          token: "t2",
          actor: "agent-b",
          leaseSeconds: 60,
        });
        const completed = store.completeTask(id, {
          epoch: 2,
          token: "t2",
          result: "built",
        });
        expect(completed).toMatchObject({
          ok: true,
          value: { task: { state: "completed", result: "built", claim: null } },
        });
        expect(store.getMessage(dependent.value.message.id)).toMatchObject({
          ok: true,
          value: {
            labels: { "board.task": "ready" },
            task: { state: "ready" },
          },
        });

        // The journal carries the whole story, gapless.
        const events = store.eventsAfter(0);
        expect(events.map((event) => event.type)).toEqual([
          "task.created",
          "task.created",
          "task.claimed",
          "task.released",
          "task.claimed",
          "task.completed",
          "task.ready",
        ]);
        expect(events.map((event) => event.seq)).toEqual(
          events.map((_, index) => index + 1),
        );
        // No claim token ever reaches the journal.
        for (const event of events) {
          expect(JSON.stringify(event.payload)).not.toContain("t1");
          expect(JSON.stringify(event.payload)).not.toContain("t2");
        }
      } finally {
        close();
      }
    });

    test("fail, block, unblock, reopen, assign, needs, and cancel behave as their contracts say", () => {
      const { store, close } = makeFixture(kind);
      try {
        const made = store.createTask({
          channel: "dev",
          text: "troubled",
          author: AUTHOR,
          owner: "prj_1",
        });
        if (!made.ok) throw new Error("fixture task failed");
        const id = made.value.message.id;

        const assigned = store.assignTask(id, { for: "agent-a" });
        expect(assigned).toMatchObject({
          ok: true,
          value: { task: { for: "agent-a" } },
        });

        store.claimTask(id, {
          token: "t1",
          actor: "agent-a",
          leaseSeconds: 60,
        });
        const blocked = store.blockTask(id, {
          epoch: 1,
          token: "t1",
          kind: "person",
          reason: "waiting on ada",
        });
        expect(blocked).toMatchObject({
          ok: true,
          value: {
            task: {
              state: "blocked",
              blocked: { kind: "person", reason: "waiting on ada" },
            },
          },
        });
        // A hold ends the claim: its fencing dies, and unblocking restores the
        // needs-driven state.
        const unblocked = store.unblockTask(id);
        expect(unblocked).toMatchObject({
          ok: true,
          value: { task: { state: "ready", blocked: null, claim: null } },
        });
        const unblockAgain = store.unblockTask(id);
        expect(unblockAgain).toMatchObject({
          ok: true,
          value: { task: { state: "ready" } },
        });

        const reclaimed = store.claimTask(id, {
          token: "t2",
          actor: "agent-a",
          leaseSeconds: 60,
        });
        expect(reclaimed).toMatchObject({
          ok: true,
          value: { claim: { epoch: 3 } },
        });
        const failed = store.failTask(id, {
          epoch: 3,
          token: "t2",
          reason: "boom",
        });
        expect(failed).toMatchObject({
          ok: true,
          value: { task: { state: "failed", reason: "boom", claim: null } },
        });
        const reopened = store.reopenTask(id);
        expect(reopened).toMatchObject({
          ok: true,
          value: { task: { state: "ready", reason: null } },
        });
        // A task that isn't failed is left as it is.
        const reopenAgain = store.reopenTask(id);
        expect(reopenAgain).toMatchObject({
          ok: true,
          value: { task: { state: "ready" } },
        });

        const canceled = store.cancelTask(id, { reason: "obsolete" });
        expect(canceled).toMatchObject({
          ok: true,
          value: { task: { state: "canceled", reason: "obsolete" } },
        });
        const cancelAgain = store.cancelTask(id, { reason: "again" });
        expect(cancelAgain).toMatchObject({
          ok: true,
          value: { task: { state: "canceled", reason: "obsolete" } },
        });
      } finally {
        close();
      }
    });

    test("setTaskNeeds validates its prerequisites and refuses cycles", () => {
      const { store, close } = makeFixture(kind);
      try {
        const a = store.createTask({
          channel: "dev",
          text: "a",
          author: AUTHOR,
          owner: "p",
        });
        const b = store.createTask({
          channel: "dev",
          text: "b",
          author: AUTHOR,
          owner: "p",
        });
        if (!a.ok || !b.ok) throw new Error("fixture tasks failed");
        const aId = a.value.message.id;
        const bId = b.value.message.id;

        expect(store.setTaskNeeds(aId, { needs: ["999"] })).toEqual({
          ok: false,
          refusal: { code: "invalid_needs" },
        });
        expect(store.setTaskNeeds(aId, { needs: [aId] })).toEqual({
          ok: false,
          refusal: { code: "invalid_needs" },
        });
        expect(store.setTaskNeeds(aId, { needs: [bId] })).toMatchObject({
          ok: true,
          value: { task: { state: "waiting", needs: [bId] } },
        });
        // b waiting on a while a waits on b would make each wait for itself.
        expect(store.setTaskNeeds(bId, { needs: [aId] })).toEqual({
          ok: false,
          refusal: { code: "invalid_needs" },
        });
        expect(store.setTaskNeeds(aId, { needs: [] })).toMatchObject({
          ok: true,
          value: { task: { state: "ready", needs: [] } },
        });

        // Canceled prerequisites are refused; failed ones are accepted as waiting.
        expect(store.cancelTask(bId, { reason: "dropped" }).ok).toBe(true);
        expect(store.setTaskNeeds(aId, { needs: [bId] })).toEqual({
          ok: false,
          refusal: { code: "invalid_needs" },
        });
        expect(
          store.createTask({
            channel: "dev",
            text: "waits on canceled",
            author: AUTHOR,
            owner: "p",
            needs: [bId],
          }),
        ).toEqual({
          ok: false,
          refusal: { code: "invalid_needs" },
        });

        const failedTask = store.createTask({
          channel: "dev",
          text: "fails",
          author: AUTHOR,
          owner: "p",
          claim: true,
          token: "tok-fail",
          leaseSeconds: 60,
        });
        if (!failedTask.ok || !failedTask.value.claim) {
          throw new Error("fixture failedTask failed");
        }
        const failId = failedTask.value.message.id;
        expect(
          store.failTask(failId, {
            epoch: failedTask.value.claim.epoch,
            token: failedTask.value.claim.token,
            reason: "boom",
          }).ok,
        ).toBe(true);
        expect(store.setTaskNeeds(failId, { needs: [] })).toEqual({
          ok: false,
          refusal: { code: "task_finished" },
        });

        const thread = store.post({
          channel: "dev",
          text: "promote me",
          author: AUTHOR,
        });
        if (!thread.ok) throw new Error("fixture thread failed");
        const threadId = thread.value.id;
        expect(
          store.adoptTask(threadId, {
            owner: "p",
            actor: "a",
            needs: [threadId],
          }),
        ).toEqual({
          ok: false,
          refusal: { code: "invalid_needs" },
        });
        expect(
          store.adoptTask(threadId, {
            owner: "p",
            actor: "a",
            needs: [bId],
          }),
        ).toEqual({
          ok: false,
          refusal: { code: "invalid_needs" },
        });
        expect(
          store.adoptTask(threadId, {
            owner: "p",
            actor: "a",
            needs: [failId],
            for: "alice",
          }),
        ).toMatchObject({
          ok: true,
          value: {
            task: { state: "waiting", needs: [failId], for: "alice" },
          },
        });
      } finally {
        close();
      }
    });

    test("createTasks is atomic and enforces batch idempotency", () => {
      const { store, close } = makeFixture(kind);
      try {
        const single = store.createTask({
          channel: "dev",
          text: "single",
          author: AUTHOR,
          owner: "p",
          clientId: "single-client-id",
        });
        expect(single.ok).toBe(true);

        // Colliding with a single message clientId refuses with duplicate_id.
        expect(
          store.createTasks({
            channel: "dev",
            author: AUTHOR,
            owner: "p",
            clientId: "single-client-id",
            tasks: [{ text: "one" }],
          }),
        ).toEqual({
          ok: false,
          refusal: { code: "duplicate_id" },
        });

        // Invalid external need in the second entry rolls back the entire batch.
        const beforeCount = store.tasksByState().length;
        expect(
          store.createTasks({
            channel: "dev",
            author: AUTHOR,
            owner: "p",
            clientId: "atomic-fail",
            tasks: [
              { text: "valid first" },
              { text: "invalid second", needs: [{ kind: "id", ref: "9999" }] },
            ],
          }),
        ).toEqual({
          ok: false,
          refusal: { code: "invalid_needs" },
        });
        expect(store.tasksByState().length).toBe(beforeCount);
        expect(store.findBatch("atomic-fail")).toEqual({
          ok: false,
          code: "not_found",
        });

        // Valid batch with request hash is stored, idempotent on match, and refused on mismatch.
        const made = store.createTasks({
          channel: "dev",
          author: AUTHOR,
          owner: "p",
          clientId: "batch-req-1",
          request: "hash-a",
          tasks: [
            { text: "first", needs: [{ kind: "key", index: 1 }] },
            { text: "second" },
          ],
        });
        if (!made.ok) throw new Error("expected batch creation to succeed");
        expect(made.value.reused).toBe(false);
        expect(made.value.tasks.length).toBe(2);
        expect(made.value.tasks[0]?.task?.state).toBe("waiting");
        expect(made.value.tasks[1]?.task?.state).toBe("ready");

        const retry = store.createTasks({
          channel: "dev",
          author: AUTHOR,
          owner: "p",
          clientId: "batch-req-1",
          request: "hash-a",
          tasks: [
            { text: "first", needs: [{ kind: "key", index: 1 }] },
            { text: "second" },
          ],
        });
        expect(retry).toMatchObject({
          ok: true,
          value: {
            reused: true,
            tasks: [
              { id: made.value.tasks[0]!.id },
              { id: made.value.tasks[1]!.id },
            ],
          },
        });

        expect(
          store.createTasks({
            channel: "dev",
            author: AUTHOR,
            owner: "p",
            clientId: "batch-req-1",
            request: "hash-b",
            tasks: [{ text: "different" }],
          }),
        ).toEqual({
          ok: false,
          refusal: { code: "duplicate_id" },
        });
      } finally {
        close();
      }
    });

    test("channels create once, count their messages, and page", () => {
      const { store, close } = makeFixture(kind);
      try {
        expect(store.createChannel("dev")).toEqual({
          path: "dev",
          created: true,
          channel: { path: "dev", messages: 0, threads: 0, lastIndex: 0 },
        });
        expect(store.createChannel("dev").created).toBe(false);
        store.post({ channel: "dev", text: "one", author: AUTHOR });
        const root = store.post({
          channel: "dev",
          text: "two",
          author: AUTHOR,
        });
        if (!root.ok) throw new Error("fixture post failed");
        store.reply({
          channel: "dev",
          thread: root.value.id,
          after: null,
          replyTo: null,
          text: "r",
          author: OTHER,
        });
        store.post({ channel: "dev/inner", text: "elsewhere", author: AUTHOR });

        const view = store.channelView("dev");
        expect(view).toMatchObject({ path: "dev", messages: 3, threads: 2 });
        expect(store.channelView("absent")).toBeNull();

        const page = store.channelsPage({ prefix: "dev/" });
        if (!page.ok) throw new Error("channels page failed");
        expect(page.value.channels.map((channel) => channel.path)).toEqual([
          "dev/inner",
        ]);
        const all = store.channelsPage({});
        if (!all.ok) throw new Error("channels page failed");
        expect(all.value.channels.map((channel) => channel.path)).toEqual([
          "dev",
          "dev/inner",
        ]);
        expect(all.value.next).toBeNull();
        const first = store.channelsPage({ limit: 1 });
        if (!first.ok) throw new Error("channels page failed");
        expect(first.value.channels.map((channel) => channel.path)).toEqual([
          "dev",
        ]);
        expect(first.value.next).toBe("dev");
        const rest = store.channelsPage({ after: "dev" });
        if (!rest.ok) throw new Error("channels page failed");
        expect(rest.value.channels.map((c) => c.path)).toEqual(["dev/inner"]);
      } finally {
        close();
      }
    });

    test("channel messages page by the message-id cursor, oldest first", () => {
      const { store, close } = makeFixture(kind);
      try {
        for (const text of ["one", "two", "three"]) {
          const made = store.post({ channel: "dev", text, author: AUTHOR });
          if (!made.ok) throw new Error("fixture post failed");
        }
        const channel = store.channelMessages("dev", { limit: 2 });
        if (!channel.ok) throw new Error("channel page failed");
        expect(channel.value.messages.map((message) => message.text)).toEqual([
          "one",
          "two",
        ]);
        expect(channel.value.cursor).toBe("2");
        const next = store.channelMessages("dev", {
          after: channel.value.cursor,
        });
        if (!next.ok) throw new Error("channel page failed");
        expect(next.value.messages.map((message) => message.text)).toEqual([
          "three",
        ]);
        expect(next.value.cursor).toBe("3");
        expect(
          store.channelMessages("dev", { after: next.value.cursor }),
        ).toMatchObject({
          ok: true,
          value: { messages: [], cursor: "3" },
        });
        expect(store.channelMessages("dev", { after: "garbage!" })).toEqual({
          ok: false,
          refusal: { code: "invalid_cursor" },
        });
      } finally {
        close();
      }
    });

    test("threads page by the activity boundary cursor, newest thread first", () => {
      const { store, close } = makeFixture(kind);
      try {
        const roots: string[] = [];
        for (const text of ["older", "middle", "newer"]) {
          const made = store.post({ channel: "dev", text, author: AUTHOR });
          if (!made.ok) throw new Error("fixture post failed");
          roots.push(made.value.id);
        }
        // Activity, not creation, orders threads: a late reply bumps the oldest.
        store.reply({
          channel: "dev",
          thread: roots[0]!,
          after: null,
          replyTo: null,
          text: "late reply",
          author: OTHER,
        });

        const first = store.threadsPage({ limit: 2 });
        if (!first.ok) throw new Error("threads page failed");
        expect(first.value.threads.map((thread) => thread.message.id)).toEqual([
          roots[2]!,
          roots[0]!,
        ]);
        expect(first.value.threads[1]).toMatchObject({ replies: 1 });
        expect(first.value.older).toBeString();
        if (typeof first.value.older !== "string")
          throw new Error("no boundary cursor");

        const second = store.threadsPage({ boundary: first.value.older });
        if (!second.ok) throw new Error("threads page failed");
        expect(second.value.threads.map((thread) => thread.message.id)).toEqual(
          [roots[1]!],
        );
        expect(second.value.older).toBeNull();

        // Deleted replies don't count in the summary.
        const bumped = first.value.threads[1];
        if (!bumped?.last) throw new Error("expected a live last reply");
        store.deleteMessage(bumped.last.id, { actor: "ada" });
        const recount = store.threadsPage({ limit: 2 });
        if (!recount.ok) throw new Error("threads page failed");
        expect(recount.value.threads[1]).toMatchObject({
          replies: 0,
          last: null,
        });
      } finally {
        close();
      }
    });

    test("newest-first thread pages expose the newest boundary as cursor and the oldest as older", () => {
      const { store, close } = makeFixture(kind);
      try {
        const older = store.post({
          channel: "dev",
          text: "older",
          author: AUTHOR,
        });
        const middle = store.post({
          channel: "dev",
          text: "middle",
          author: AUTHOR,
        });
        const newer = store.post({
          channel: "dev",
          text: "newer",
          author: AUTHOR,
        });
        const other = store.post({
          channel: "ops",
          text: "elsewhere",
          author: AUTHOR,
        });
        if (!older.ok || !middle.ok || !newer.ok || !other.ok) {
          throw new Error("fixture post failed");
        }
        const bumped = store.reply({
          channel: "dev",
          thread: older.value.id,
          after: null,
          replyTo: null,
          text: "late reply",
          author: OTHER,
        });
        if (!bumped.ok) throw new Error("fixture reply failed");

        // Unfiltered: the page holds the two newest threads oldest-first.
        // `cursor` is the newest boundary, so polling after it is caught up;
        // `older` is the page's oldest boundary, so paging back reaches the
        // rest.
        const first = store.threadsPage({ limit: 2 });
        if (!first.ok) throw new Error("threads page failed");
        expect(first.value.threads.map((thread) => thread.message.id)).toEqual([
          other.value.id,
          older.value.id,
        ]);
        const newestCursor = first.value.cursor;
        if (newestCursor === null) throw new Error("expected a newest cursor");
        expect(store.threadsPage({ after: newestCursor })).toMatchObject({
          ok: true,
          value: { threads: [], cursor: newestCursor },
        });
        const olderBoundary = first.value.older;
        if (olderBoundary === null) throw new Error("expected an older cursor");
        const back = store.threadsPage({ boundary: olderBoundary, limit: 2 });
        if (!back.ok) throw new Error("threads page failed");
        expect(back.value.threads.map((thread) => thread.message.id)).toEqual([
          middle.value.id,
          newer.value.id,
        ]);
        const backCursor = back.value.cursor;
        if (backCursor === null) throw new Error("expected a page cursor");
        const onward = store.threadsPage({ after: backCursor, limit: 2 });
        if (!onward.ok) throw new Error("threads page failed");
        expect(onward.value.threads.map((thread) => thread.message.id)).toEqual(
          [other.value.id, older.value.id],
        );
        expect(back.value.older).toBeNull();

        // Channel-scoped newest-first pages keep the same boundary meaning.
        const scoped = store.threadsPage({ channel: "dev", limit: 2 });
        if (!scoped.ok) throw new Error("threads page failed");
        expect(scoped.value.threads.map((thread) => thread.message.id)).toEqual(
          [newer.value.id, older.value.id],
        );
        const scopedCursor = scoped.value.cursor;
        if (scopedCursor === null) throw new Error("expected a scoped cursor");
        expect(
          store.threadsPage({ channel: "dev", after: scopedCursor }),
        ).toMatchObject({
          ok: true,
          value: { threads: [], cursor: scopedCursor },
        });
        const scopedOlder = scoped.value.older;
        if (scopedOlder === null) throw new Error("expected an older cursor");
        const scopedBack = store.threadsPage({
          channel: "dev",
          boundary: scopedOlder,
        });
        if (!scopedBack.ok) throw new Error("threads page failed");
        expect(
          scopedBack.value.threads.map((thread) => thread.message.id),
        ).toEqual([middle.value.id]);
      } finally {
        close();
      }
    });

    test("bare-label thread filters match present bare and valued labels and exclude absent ones", () => {
      const { store, close } = makeFixture(kind);
      try {
        const bare = store.post({
          channel: "dev",
          text: "bare label",
          labels: { urgent: "" },
          author: AUTHOR,
        });
        const valued = store.post({
          channel: "dev",
          text: "valued label",
          labels: { urgent: "high" },
          author: AUTHOR,
        });
        const onReplyRoot = store.post({
          channel: "dev",
          text: "reply carries label",
          author: AUTHOR,
        });
        const absent = store.post({
          channel: "dev",
          text: "no label",
          author: AUTHOR,
        });
        const deletedLabeled = store.post({
          channel: "dev",
          text: "deleted label",
          labels: { urgent: "" },
          author: AUTHOR,
        });
        if (
          !bare.ok ||
          !valued.ok ||
          !onReplyRoot.ok ||
          !absent.ok ||
          !deletedLabeled.ok
        ) {
          throw new Error("fixture post failed");
        }
        store.reply({
          channel: "dev",
          thread: onReplyRoot.value.id,
          after: null,
          replyTo: null,
          text: "tagged reply",
          labels: { urgent: "" },
          author: OTHER,
        });
        store.deleteMessage(deletedLabeled.value.id, { actor: "ada" });

        const matched = store.threadsPage({
          channel: "dev",
          labels: [["urgent", null]],
        });
        if (!matched.ok) throw new Error("threads page failed");
        const ids = matched.value.threads.map((thread) => thread.message.id);
        expect(ids).toContain(bare.value.id);
        expect(ids).toContain(valued.value.id);
        expect(ids).toContain(onReplyRoot.value.id);
        expect(ids).not.toContain(absent.value.id);
        expect(ids).not.toContain(deletedLabeled.value.id);
        expect(ids).toHaveLength(3);

        const protoKey = store.threadsPage({
          channel: "dev",
          labels: [["constructor", null]],
        });
        if (!protoKey.ok) throw new Error("threads page failed");
        expect(protoKey.value.threads).toEqual([]);
      } finally {
        close();
      }
    });

    test("journal reads answer the events after a sequence, and the head", () => {
      const { store, close } = makeFixture(kind);
      try {
        store.post({ channel: "dev", text: "one", author: AUTHOR });
        store.post({ channel: "dev", text: "two", author: AUTHOR });
        expect(store.journalHead()).toBe(2);
        const rest = store.eventsAfter(1);
        expect(rest.map((event) => event.seq)).toEqual([2]);
        expect(rest[0]?.type).toBe("message.posted");
        expect(rest[0]?.actor).toBe("ada");
        expect(store.eventsAfter(2)).toEqual([]);
        const everything = store.eventsAfter(0, 1);
        expect(everything.map((event) => event.seq)).toEqual([1]);
      } finally {
        close();
      }
    });

    test("a failed write leaves no journal sequence gap and no spent message id", () => {
      const { store, close } = makeFixture(kind);
      try {
        const first = store.post({
          channel: "dev",
          text: "one",
          author: AUTHOR,
        });
        expect(first).toMatchObject({ ok: true, value: { id: "1" } });
        // This write loses its race and must leave nothing behind.
        store.post({
          channel: "dev",
          text: "x",
          labels: { "board.task": "" },
          author: AUTHOR,
        });
        const second = store.post({
          channel: "dev",
          text: "two",
          author: AUTHOR,
        });
        expect(second).toMatchObject({ ok: true, value: { id: "2" } });
        expect(store.journalHead()).toBe(2);
        const seqs = store.eventsAfter(0).map((event) => event.seq);
        expect(seqs).toEqual([1, 2]);
      } finally {
        close();
      }
    });

    test("a post's client id is findable again", () => {
      const { store, close } = makeFixture(kind);
      try {
        store.post({
          channel: "dev",
          text: "once",
          author: AUTHOR,
          clientId: "client-1",
        });
        const found = store.findByClient("client-1");
        expect(found).toMatchObject({ ok: true, value: { text: "once" } });
        expect(store.findByClient("absent")).toEqual({
          ok: false,
          code: "not_found",
        });
      } finally {
        close();
      }
    });
  });
}

describe("the board store's durability", () => {
  test("a closed and reopened database keeps every row it committed", () => {
    const dir = mkdtempSync(join(tmpdir(), "board-store-durability-"));
    try {
      const path = join(dir, "board.db");
      const root = (() => {
        const store = new BoardStore(new ShimStorage(path));
        const made = store.post({
          channel: "dev",
          text: "durable",
          labels: { kept: "" },
          author: AUTHOR,
          clientId: "c-1",
        });
        if (!made.ok) throw new Error("fixture post failed");
        const reply = store.reply({
          channel: "dev",
          thread: made.value.id,
          after: null,
          replyTo: null,
          text: "kept too",
          author: OTHER,
        });
        if (!reply.ok) throw new Error("fixture reply failed");
        store.createTask({
          channel: "dev",
          text: "task",
          author: AUTHOR,
          owner: "prj_1",
          claim: true,
          token: "keep-token",
          leaseSeconds: 600,
        });
        store.close();
        return made.value.id;
      })();
      const reopened = new BoardStore(new ShimStorage(path));
      expect(reopened.getMessage(root)).toMatchObject({
        ok: true,
        value: {
          text: "durable",
          labels: { kept: "" },
          version: 1,
          revision: 1,
        },
      });
      expect(reopened.getReplies(root)).toHaveLength(1);
      expect(reopened.findByClient("c-1")).toMatchObject({ ok: true });
      expect(reopened.journalHead()).toBe(3);
      const tasks = reopened.tasksByState();
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({
        labels: { "board.task": "claimed" },
        task: {
          state: "claimed",
          epoch: 1,
          claim: { actor: "ada", until: expect.any(String) },
        },
      });
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("re-initializing the schema on an existing database changes nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "board-store-schema-"));
    try {
      const path = join(dir, "board.db");
      const first = new BoardStore(new ShimStorage(path));
      first.post({ channel: "dev", text: "kept", author: AUTHOR });
      first.close();
      const second = new BoardStore(new ShimStorage(path));
      expect(second.getMessage("1")).toMatchObject({
        ok: true,
        value: { text: "kept" },
      });
      expect(second.journalHead()).toBe(1);
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the storage seam swap", () => {
  test("the same operations run over a fresh in-memory instance built through the seam", () => {
    // The store only ever sees the Storage interface, so a second independent
    // SQLite instance behaves identically — the seam, not the engine.
    const a = new BoardStore(new ShimStorage(":memory:"));
    const b = new BoardStore(new ShimStorage(":memory:"));
    const madeA = a.post({ channel: "dev", text: "in a", author: AUTHOR });
    const madeB = b.post({ channel: "dev", text: "in b", author: AUTHOR });
    expect(madeA).toMatchObject({ ok: true, value: { id: "1", text: "in a" } });
    expect(madeB).toMatchObject({ ok: true, value: { id: "1", text: "in b" } });
    expect(b.getMessage("1")).toMatchObject({
      ok: true,
      value: { text: "in b" },
    });
    expect(a.getMessage("1")).toMatchObject({
      ok: true,
      value: { text: "in a" },
    });
  });
});

describe("task state reporting and edit claim invalidation", () => {
  test("createTask with met needs readies the task and allows immediate claim", () => {
    const store = new BoardStore(new ShimStorage(":memory:"));
    try {
      const dep = store.createTask({
        channel: "dev",
        text: "dep",
        author: AUTHOR,
        owner: "prj_1",
        claim: true,
        token: "tok-dep",
        leaseSeconds: 60,
      });
      if (!dep.ok) throw new Error("dep failed");
      store.completeTask(dep.value.message.id, { epoch: 1, token: "tok-dep" });

      const ready = store.createTask({
        channel: "dev",
        text: "ready on create",
        author: AUTHOR,
        owner: "prj_1",
        needs: [dep.value.message.id],
        claim: false,
      });
      expect(ready).toMatchObject({
        ok: true,
        value: {
          message: {
            labels: { "board.task": "ready" },
            task: { state: "ready" },
          },
        },
      });

      const claimed = store.createTask({
        channel: "dev",
        text: "claimed on create",
        author: AUTHOR,
        owner: "prj_1",
        needs: [dep.value.message.id],
        claim: true,
        token: "tok-child",
        leaseSeconds: 60,
      });
      expect(claimed).toMatchObject({
        ok: true,
        value: {
          message: {
            labels: { "board.task": "claimed" },
            task: { state: "claimed", epoch: 1 },
          },
          claim: { epoch: 1, token: "tok-child" },
        },
      });
    } finally {
      store.close();
    }
  });

  test("non-owner root edit clears active claim and blocks the task while owner edit leaves it intact", () => {
    const store = new BoardStore(new ShimStorage(":memory:"));
    try {
      const made = store.createTask({
        channel: "dev",
        text: "root task",
        author: AUTHOR,
        owner: "prj_1",
        claim: true,
        token: "tok-1",
        leaseSeconds: 60,
      });
      if (!made.ok) throw new Error("create failed");
      const id = made.value.message.id;

      // Owner edit (principal matches owner) does not block.
      const ownerEdited = store.edit(id, {
        text: "owner updated",
        actor: "ada",
        principal: "prj_1",
      });
      expect(ownerEdited).toMatchObject({
        ok: true,
        value: {
          text: "owner updated",
          task: { state: "claimed", epoch: 1 },
        },
      });

      // Non-owner edit clears claim, bumps epoch, and blocks with kind "edited".
      const otherEdited = store.edit(id, {
        text: "external updated",
        actor: "prj_1+ext",
      });
      expect(otherEdited).toMatchObject({
        ok: true,
        value: {
          text: "external updated",
          labels: { "board.task": "blocked" },
          task: {
            state: "blocked",
            epoch: 2,
            claim: null,
            blocked: { kind: "edited" },
          },
        },
      });
      expect(
        store.completeTask(id, { epoch: 1, token: "tok-1" }),
      ).toMatchObject({
        ok: false,
        refusal: { code: "claim_lost" },
      });
    } finally {
      store.close();
    }
  });

  test("profile editing principal's task blocks it, while principal editing profile's task keeps it ready", () => {
    const store = new BoardStore(new ShimStorage(":memory:"));
    try {
      const principalAuthor = {
        by: { actor: "prj_1", principal: "prj_1", profile: null },
        view: {
          kind: "deployment" as const,
          handle: "prj_1",
          name: "prj_1",
          avatar: null,
        },
      };
      const profileAuthor = {
        by: { actor: "prj_1:worker", principal: "prj_1", profile: "worker" },
        view: {
          kind: "agent" as const,
          handle: "worker",
          name: "worker",
          avatar: null,
        },
      };

      const principalTask = store.createTask({
        channel: "dev",
        text: "principal owned",
        author: principalAuthor,
        owner: "prj_1",
      });
      if (!principalTask.ok) throw new Error("principalTask failed");

      const profileEdited = store.edit(principalTask.value.message.id, {
        text: "edited by profile",
        actor: "prj_1:worker",
        principal: "prj_1",
      });
      expect(profileEdited).toMatchObject({
        ok: true,
        value: {
          task: { state: "blocked", blocked: { kind: "edited" } },
        },
      });

      const profileTask = store.createTask({
        channel: "dev",
        text: "profile created",
        author: profileAuthor,
        owner: "prj_1",
      });
      if (!profileTask.ok) throw new Error("profileTask failed");

      const principalEdited = store.edit(profileTask.value.message.id, {
        text: "edited by principal",
        actor: "prj_1",
        principal: "prj_1",
      });
      expect(principalEdited).toMatchObject({
        ok: true,
        value: {
          task: { state: "ready" },
        },
      });
    } finally {
      store.close();
    }
  });

  test("messages_fts stays in sync across post, reply, edit, delete, createTask, createTasks, and backfills existing rows idempotently", () => {
    const storage = new ShimStorage(":memory:");
    const store = new BoardStore(storage);
    try {
      const literal = store.post({
        channel: "work",
        text: "Deploy FAILED at 100% on a_b",
        author: AUTHOR,
      });
      const lookalike = store.post({
        channel: "work/ci",
        text: "deploy failed at 1000 on axb",
        author: OTHER,
      });
      if (!literal.ok || !lookalike.ok) throw new Error("posts failed");

      store.reply({
        channel: "work/ci",
        thread: lookalike.value.id,
        after: null,
        replyTo: null,
        text: "Crème Brûlée served",
        author: AUTHOR,
      });

      const taskOne = store.createTask({
        channel: "work/tasks",
        text: "SingleTaskToken alpha",
        author: AUTHOR,
        owner: "ada",
      });
      const taskBatch = store.createTasks({
        channel: "work/tasks",
        author: AUTHOR,
        owner: "ada",
        tasks: [
          { text: "BatchTaskToken first" },
          { text: "BatchTaskToken second" },
        ],
      });
      if (!taskOne.ok || !taskBatch.ok) throw new Error("tasks failed");

      const idsOf = (
        opts: Parameters<BoardStore["threadsPage"]>[0],
      ): string[] => {
        const res = store.threadsPage(opts);
        if (!res.ok) throw new Error("threadsPage failed");
        return res.value.threads.map((t) => t.message.id);
      };

      expect(idsOf({ text: "DEPLOY failed" })).toEqual([
        literal.value.id,
        lookalike.value.id,
      ]);
      expect(idsOf({ text: "100%" })).toEqual([literal.value.id]);
      expect(idsOf({ text: "a_b" })).toEqual([literal.value.id]);
      expect(idsOf({ text: "crème BRÛLÉE" })).toEqual([lookalike.value.id]);
      expect(idsOf({ text: "SingleTaskToken" })).toEqual([
        taskOne.value.message.id,
      ]);
      expect(idsOf({ text: "BatchTaskToken" })).toHaveLength(2);
      // Two-char fallback matches even below trigram length.
      expect(idsOf({ re: literal.value.id, text: "a_" })).toEqual([
        literal.value.id,
      ]);

      // Edit updates FTS immediately.
      const edited = store.edit(lookalike.value.id, {
        text: "deploy fixed cleanly",
        actor: OTHER.by.actor,
      });
      expect(edited.ok).toBe(true);
      expect(idsOf({ text: "1000" })).toEqual([]);
      expect(idsOf({ text: "deploy fixed" })).toEqual([lookalike.value.id]);

      // Delete removes message from FTS so tombstones never match.
      const deleted = store.deleteMessage(literal.value.id, {
        actor: AUTHOR.by.actor,
      });
      expect(deleted.ok).toBe(true);
      expect(idsOf({ text: "100%" })).toEqual([]);

      // NUL byte in text search must not crash FTS5 query parsing.
      expect(idsOf({ text: "deploy\0fixed" })).toEqual([]);

      // Simulate an older v2 DB whose messages_fts was empty, then migrate v2 -> v3 idempotently.
      storage.sql.exec("DELETE FROM messages_fts");
      storage.sql.exec(
        "UPDATE meta SET value = '2' WHERE key = 'schema_version'",
      );
      const reopened = new BoardStore(storage);
      expect(reopened.threadsPage({ text: "crème BRÛLÉE" })).toMatchObject({
        ok: true,
        value: {
          threads: [{ message: { id: lookalike.value.id } }],
        },
      });
      expect(reopened.threadsPage({ text: "100%" })).toMatchObject({
        ok: true,
        value: { threads: [] },
      });
      // Re-running initSchema a second time does not duplicate FTS entries.
      const reopenedAgain = new BoardStore(storage);
      const count = storage.sql
        .exec("SELECT COUNT(*) AS n FROM messages_fts")
        .toArray()[0];
      expect(Number(count?.n)).toBe(5);
      expect(
        reopenedAgain.threadsPage({ text: "BatchTaskToken" }),
      ).toMatchObject({
        ok: true,
        value: { threads: [{}, {}] },
      });
    } finally {
      store.close();
    }
  });

  test("reaction and label journal rows carry protocol payloads with the writer", () => {
    const storage = new ShimStorage(":memory:");
    const store = new BoardStore(storage);
    try {
      const posted = store.post({
        channel: "dev",
        text: "react and label me",
        author: AUTHOR,
      });
      if (!posted.ok) throw new Error("fixture post failed");
      const id = posted.value.id;
      expect(
        store.react(id, {
          emoji: "eyes",
          actor: "bob",
          by: OTHER.by,
          from: "slack:C1",
        }),
      ).toMatchObject({ ok: true });
      expect(
        store.setLabels(id, {
          set: { triage: "urgent" },
          unset: ["owner"],
          actor: "bob",
          by: OTHER.by,
        }),
      ).toMatchObject({ ok: true });

      const rows = store.eventsAfter(0);
      const reaction = rows.find((row) => row.type === "reaction.added");
      expect(reaction?.payload).toEqual({
        id: Number(id),
        thread: id,
        emoji: "eyes",
        by: OTHER.by,
        from: "slack:C1",
      });
      expect(Object.hasOwn(reaction?.payload as object, "actor")).toBe(false);
      const labels = rows.find((row) => row.type === "labels.changed");
      expect(labels?.payload).toEqual({
        id: Number(id),
        thread: id,
        set: { triage: "urgent" },
        unset: ["owner"],
        was: {},
        by: OTHER.by,
      });
      expect(Object.hasOwn(labels?.payload as object, "actor")).toBe(false);
    } finally {
      store.close();
    }
  });

  test("deleting a message scrubs label deltas from its journal rows", () => {
    const storage = new ShimStorage(":memory:");
    const store = new BoardStore(storage);
    try {
      const posted = store.post({
        channel: "dev",
        text: "secret",
        author: AUTHOR,
      });
      if (!posted.ok) throw new Error("fixture post failed");
      const id = posted.value.id;
      store.setLabels(id, {
        set: { triage: "secret-label-value" },
        unset: ["secret-label-name"],
        actor: "ada",
        by: AUTHOR.by,
      });
      store.react(id, {
        emoji: "secret-emoji",
        actor: "ada",
        by: AUTHOR.by,
        from: "slack:secret-source",
      });
      commit(storage, {
        claim: fenceless,
        conflict: () => null,
        apply: (tx) => {
          tx.journal("labels.changed", "ada", {
            id: Number(id),
            thread: id,
            set: { triage: "secret-inline-value" },
            unset: ["secret-inline-name"],
            by: AUTHOR.by,
          });
          return { ok: true, value: null };
        },
      });
      store.deleteMessage(id, { actor: "ada" });
      const rows = store.eventsAfter(0);
      const serialized = JSON.stringify(rows);
      expect(serialized).not.toContain("secret-label-value");
      expect(serialized).not.toContain("secret-label-name");
      expect(serialized).not.toContain("secret-inline-value");
      expect(serialized).not.toContain("secret-inline-name");
      expect(serialized).not.toContain("secret-emoji");
      expect(serialized).not.toContain("slack:secret-source");
      const redactedBy = { actor: "", principal: "", profile: null };
      const labels = rows.find((row) => row.type === "labels.changed");
      expect(labels?.payload).toEqual({
        id: Number(id),
        thread: id,
        set: {},
        unset: [],
        was: {},
        by: redactedBy,
      });
      const reaction = rows.find((row) => row.type === "reaction.added");
      expect(reaction?.payload).toEqual({
        id: Number(id),
        thread: id,
        emoji: "",
        by: redactedBy,
        from: null,
      });
    } finally {
      store.close();
    }
  });

  test("deleting a task root drops stored results and reasons from its task row and every table", () => {
    const storage = new ShimStorage(":memory:");
    const store = new BoardStore(storage);
    try {
      const created = store.createTask({
        channel: "dev",
        text: "secret completed prompt",
        author: AUTHOR,
        owner: "prj_1",
        claim: true,
        token: "tok-complete",
        leaseSeconds: 60,
      });
      if (!created.ok || created.value.claim === null)
        throw new Error("createTask failed");
      const completedId = created.value.message.id;
      const completed = store.completeTask(completedId, {
        epoch: created.value.claim.epoch,
        token: "tok-complete",
        result: "secret-stored-task-result",
      });
      if (!completed.ok) throw new Error("completeTask failed");

      const canceledTask = store.createTask({
        channel: "dev",
        text: "secret canceled prompt",
        author: AUTHOR,
        owner: "prj_1",
      });
      if (!canceledTask.ok) throw new Error("second createTask failed");
      const canceledId = canceledTask.value.message.id;
      const canceled = store.cancelTask(canceledId, {
        reason: "secret-stored-cancel-reason",
      });
      if (!canceled.ok) throw new Error("cancelTask failed");

      store.deleteMessage(completedId, { actor: "ada" });
      store.deleteMessage(canceledId, { actor: "ada" });

      const tables = storage.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        )
        .toArray();
      for (const table of tables) {
        const rows = storage.sql
          .exec(`SELECT * FROM "${String(table.name)}"`)
          .toArray();
        const serialized = JSON.stringify(rows);
        expect(serialized).not.toContain("secret-stored-task-result");
        expect(serialized).not.toContain("secret-stored-cancel-reason");
      }
      const taskRows = storage.sql
        .exec("SELECT state, data FROM task_state ORDER BY message_id")
        .toArray();
      expect(taskRows[0]?.state).toBe("completed");
      expect(taskRows[1]?.state).toBe("canceled");
      for (const row of taskRows) {
        const data = JSON.parse(String(row.data)) as Record<string, unknown>;
        expect(data.result).toBeNull();
        expect(data.reason === null || data.reason === "deleted").toBe(true);
      }
    } finally {
      store.close();
    }
  });
});

describe("per-message caps", () => {
  const rootIn = (store: BoardStore, labels?: Record<string, string>) => {
    const made = store.post({
      channel: "dev",
      text: "capped",
      author: AUTHOR,
      ...(labels !== undefined ? { labels } : {}),
    });
    if (!made.ok) throw new Error("fixture post failed");
    return made.value.id;
  };

  test("a capped label write refuses the label past the cap, and still sheds and rewrites", () => {
    const store = new BoardStore(new ShimStorage(":memory:"), { now: clock });
    try {
      const id = rootIn(store);
      for (let at = 0; at < LABELS_MAX; at++) {
        const written = store.setLabels(id, {
          set: { [`l${at}`]: "" },
          actor: "ada",
          capped: true,
        });
        expect(written.ok).toBe(true);
      }
      const over = store.setLabels(id, {
        set: { extra: "" },
        actor: "ada",
        capped: true,
      });
      expect(over).toEqual({
        ok: false,
        refusal: {
          code: "too_many_labels",
          count: LABELS_MAX + 1,
          limit: LABELS_MAX,
        },
      });
      const before = store.getMessage(id);
      if (!before.ok) throw new Error("message should read");
      expect(Object.keys(before.value.labels)).toHaveLength(LABELS_MAX);
      expect(before.value.labels.extra).toBeUndefined();

      // Rewriting a label it already carries, and swapping one for another,
      // leave the count where it was.
      expect(
        store.setLabels(id, {
          set: { l0: "again" },
          actor: "ada",
          capped: true,
        }).ok,
      ).toBe(true);
      expect(
        store.setLabels(id, {
          set: { extra: "" },
          unset: ["l1"],
          actor: "ada",
          capped: true,
        }).ok,
      ).toBe(true);
    } finally {
      store.close();
    }
  });

  test("a task's state label and an uncapped write sit outside the count", () => {
    const store = new BoardStore(new ShimStorage(":memory:"), { now: clock });
    try {
      const full: Record<string, string> = {};
      for (let at = 0; at < LABELS_MAX; at++) full[`l${at}`] = "";
      const made = store.createTask({
        channel: "dev",
        text: "a task at the cap",
        labels: full,
        author: AUTHOR,
        owner: "prj_1",
      });
      if (!made.ok) throw new Error("fixture task failed");
      const id = made.value.message.id;
      // board.task rides along as a 65th stored label, and doesn't count.
      expect(
        store.setLabels(id, {
          set: { l3: "x" },
          actor: "ada",
          capped: true,
        }).ok,
      ).toBe(true);

      // A write that doesn't ask for the cap isn't counted, and a message
      // left over the cap can still shed labels through a capped write.
      const uncapped = store.setLabels(id, {
        set: { "github.a": "1", "github.b": "2" },
        actor: "sync",
      });
      expect(uncapped.ok).toBe(true);
      expect(
        store.setLabels(id, {
          set: { more: "" },
          actor: "ada",
          capped: true,
        }),
      ).toMatchObject({ ok: false, refusal: { code: "too_many_labels" } });
      expect(
        store.setLabels(id, { unset: ["l0"], actor: "ada", capped: true }).ok,
      ).toBe(true);
    } finally {
      store.close();
    }
  });

  test("a label merge past the payload guard answers too_large and writes nothing", () => {
    const store = new BoardStore(new ShimStorage(":memory:"), { now: clock });
    try {
      const id = rootIn(store);
      const chunk = "v".repeat(Math.ceil(PAYLOAD_LIMIT_BYTES / 4));
      for (const name of ["a", "b", "c"]) {
        expect(
          store.setLabels(id, { set: { [name]: chunk }, actor: "ada" }).ok,
        ).toBe(true);
      }
      const over = store.setLabels(id, { set: { d: chunk }, actor: "ada" });
      expect(over).toMatchObject({
        ok: false,
        refusal: { code: "too_large", limit: PAYLOAD_LIMIT_BYTES },
      });
      const read = store.getMessage(id);
      if (!read.ok) throw new Error("message should read");
      expect(Object.keys(read.value.labels)).toEqual(["a", "b", "c"]);
      expect(read.value.version).toBe(4);
    } finally {
      store.close();
    }
  });

  test("a capped reaction refuses a new emoji at the cap; a held one still toggles", () => {
    const store = new BoardStore(new ShimStorage(":memory:"), { now: clock });
    try {
      const id = rootIn(store);
      for (let at = 0; at < REACTION_EMOJI_MAX; at++) {
        expect(
          store.react(id, { emoji: `e${at}`, actor: "ada", capped: true }).ok,
        ).toBe(true);
      }
      expect(
        store.react(id, { emoji: "one_more", actor: "ada", capped: true }),
      ).toEqual({
        ok: false,
        refusal: {
          code: "too_many_reactions",
          count: REACTION_EMOJI_MAX,
          limit: REACTION_EMOJI_MAX,
        },
      });
      const joined = store.react(id, {
        emoji: "e0",
        actor: "bob",
        capped: true,
      });
      expect(joined).toMatchObject({
        ok: true,
        value: { reactions: { e0: ["ada", "bob"] } },
      });
      // Removing the last actor frees a slot for a new emoji.
      expect(
        store.react(id, {
          emoji: "e1",
          actor: "ada",
          remove: true,
          capped: true,
        }).ok,
      ).toBe(true);
      const fresh = store.react(id, {
        emoji: "one_more",
        actor: "ada",
        capped: true,
      });
      expect(fresh.ok).toBe(true);
      if (!fresh.ok) return;
      expect(Object.keys(fresh.value.reactions)).toHaveLength(
        REACTION_EMOJI_MAX,
      );
    } finally {
      store.close();
    }
  });

  test("an emoji named like an object's own machinery is just another emoji", () => {
    const store = new BoardStore(new ShimStorage(":memory:"), { now: clock });
    try {
      const id = rootIn(store);
      const added = store.react(id, { emoji: "constructor", actor: "ada" });
      expect(added).toMatchObject({
        ok: true,
        value: { reactions: { constructor: ["ada"] } },
      });
      expect(
        store.react(id, { emoji: "constructor", actor: "ada", remove: true }),
      ).toMatchObject({ ok: true, value: { reactions: {} } });
    } finally {
      store.close();
    }
  });
});

describe("renaming a channel with schedules", () => {
  test("a channel's schedules move with it, so a later fire can't bring the old path back", () => {
    const storage = new ShimStorage(":memory:");
    const store = new BoardStore(storage, { now: clock });
    try {
      const schedules = new ScheduleStore(storage, { now: clock });
      const root = store.post({ channel: "dev", text: "root", author: AUTHOR });
      if (!root.ok) throw new Error("fixture post failed");
      store.post({ channel: "ops", text: "elsewhere", author: AUTHOR });
      const as = {
        by: AUTHOR.by,
        author: {
          kind: "person" as const,
          handle: "ada",
          name: "Ada",
          avatar: null,
        },
        blind: false,
      };
      const timing = {
        labels: {},
        noSync: false,
        firstMs: Date.UTC(2027, 0, 1),
        everyMs: 60_000,
        untilMs: null,
        times: null,
        as,
      };
      const pending = schedules.create({
        ...timing,
        channel: "dev",
        re: null,
        text: "standup",
      });
      const inThread = schedules.create({
        ...timing,
        channel: "dev",
        re: Number(root.value.id),
        text: "nudge",
      });
      const finished = schedules.create({
        ...timing,
        channel: "dev",
        re: null,
        text: "over",
      });
      schedules.cancel(finished.id, AUTHOR.by, "canceled");
      const other = schedules.create({
        ...timing,
        channel: "ops",
        re: null,
        text: "untouched",
      });

      const renamed = store.renameChannel("dev", "eng", AUTHOR.by);
      expect(renamed).toMatchObject({ ok: true, value: { path: "eng" } });

      expect(schedules.get(pending.id)?.channel).toBe("eng");
      expect(schedules.get(pending.id)?.nextMs).toBe(pending.nextMs);
      expect(schedules.get(inThread.id)?.channel).toBe("eng");
      expect(schedules.get(finished.id)?.channel).toBe("eng");
      expect(schedules.get(finished.id)?.nextMs).toBeNull();
      expect(schedules.get(other.id)?.channel).toBe("ops");

      // The fire posts into whatever channel the schedule's row names.
      const due = schedules.get(pending.id);
      if (!due) throw new Error("schedule should read");
      const fired = store.post({
        channel: due.channel,
        text: due.text,
        author: AUTHOR,
      });
      expect(fired).toMatchObject({ ok: true, value: { channel: "eng" } });
      const listed = store.channelsPage();
      if (!listed.ok) throw new Error("channels should list");
      expect(listed.value.channels.map((channel) => channel.path)).toEqual([
        "eng",
        "ops",
      ]);
      expect(store.channelView("eng")).toMatchObject({
        messages: 2,
        threads: 2,
      });
    } finally {
      store.close();
    }
  });

  test("a board that never made a schedule renames without one", () => {
    const store = new BoardStore(new ShimStorage(":memory:"), { now: clock });
    try {
      store.post({ channel: "dev", text: "root", author: AUTHOR });
      expect(store.renameChannel("dev", "eng", AUTHOR.by)).toMatchObject({
        ok: true,
        value: { path: "eng", messages: 1 },
      });
    } finally {
      store.close();
    }
  });
});
