import { describe, expect, test } from "bun:test";
import { ShimStorage } from "../storage/shim.ts";
import { AttachmentsStore } from "./attachments-store.ts";
import { BoardStore } from "./store.ts";

describe("AttachmentsStore", () => {
  test("persists attachment metadata idempotently and verifies upload tickets with expiry", () => {
    const storage = new ShimStorage(":memory:");
    try {
      const store = new AttachmentsStore(storage, {
        now: () => "2026-06-01T12:00:00.000Z",
      });
      const first = store.putAttachment({
        id: "att_1",
        name: "report.pdf",
        type: "application/pdf",
        size: 1234,
        sha256: "deadbeef",
        uploadedBy: "vercel:user:alice",
      });
      expect(first.attachment).toEqual({
        id: "att_1",
        name: "report.pdf",
        type: "application/pdf",
        size: 1234,
      });
      expect(first.sha256).toBe("deadbeef");

      // Idempotent duplicate insert preserves original record.
      const again = store.putAttachment({
        id: "att_1",
        name: "other.pdf",
        type: "text/plain",
        size: 99,
        sha256: "other",
        uploadedBy: "vercel:user:bob",
      });
      expect(again).toEqual(first);

      store.createTicket({
        id: "up_1",
        token: "secret-upload-token",
        name: "archive.tar.gz",
        type: "application/gzip",
        size: 5_000_000,
        sha256: null,
        uploadedBy: "vercel:user:alice",
        expiresAt: "2026-06-01T12:30:00.000Z",
      });

      expect(
        store.verifyTicket(
          "up_1",
          "secret-upload-token",
          Date.parse("2026-06-01T12:15:00.000Z"),
        ).ok,
      ).toBe(true);
      expect(
        store.verifyTicket(
          "up_1",
          "wrong-token",
          Date.parse("2026-06-01T12:15:00.000Z"),
        ),
      ).toEqual({ ok: false, code: "unauthorized" });
      expect(
        store.verifyTicket(
          "up_1",
          "secret-upload-token",
          Date.parse("2026-06-01T12:30:00.000Z"),
        ),
      ).toEqual({ ok: false, code: "expired" });
      expect(store.verifyTicket("missing", "secret-upload-token")).toEqual({
        ok: false,
        code: "upload_not_found",
      });
    } finally {
      storage.close();
    }
  });

  test("tracks readable channels across message attachments and link snapshots, dropping deleted messages", () => {
    const storage = new ShimStorage(":memory:");
    try {
      const boardStore = new BoardStore(storage);
      const attachments = new AttachmentsStore(storage);
      const author = {
        by: {
          actor: "vercel:user:alice",
          principal: "vercel:user:alice",
          profile: null,
        },
        view: {
          id: "vercel:user:alice",
          kind: "person" as const,
          handle: "alice",
          name: "Alice",
          avatar: null,
        },
      };

      const fileA = {
        id: "att_direct",
        name: "direct.txt",
        type: "text/plain",
        size: 10,
      };
      const fileB = {
        id: "att_linked",
        name: "linked.txt",
        type: "text/plain",
        size: 20,
      };

      const posted = boardStore.post({
        channel: "eng/builds",
        text: "with attachment",
        author,
        attachments: [fileA],
        links: [
          {
            url: "https://example.invalid/msg/1",
            message: null,
            unavailable: null,
            snapshot: {
              author: "Bob",
              text: "linked",
              createdAt: null,
              files: [{ name: "linked.txt", url: null, attachment: fileB }],
            },
          },
        ],
      });
      expect(posted.ok).toBe(true);
      if (!posted.ok) throw new Error("expected post");

      expect(attachments.channelsWithAttachment("att_direct")).toEqual([
        "eng/builds",
      ]);
      expect(attachments.channelsWithAttachment("att_linked")).toEqual([
        "eng/builds",
      ]);

      // Updating links without fileB drops it from link index.
      boardStore.setMessageLinks(posted.value.id, []);
      expect(attachments.channelsWithAttachment("att_linked")).toEqual([]);
      expect(attachments.channelsWithAttachment("att_direct")).toEqual([
        "eng/builds",
      ]);

      // Deleting the message drops its direct attachments too.
      boardStore.deleteMessage(posted.value.id, { actor: "vercel:user:alice" });
      expect(attachments.channelsWithAttachment("att_direct")).toEqual([]);
    } finally {
      storage.close();
    }
  });

  test("caps live tickets per uploader atomically and only ever deletes expired tickets", () => {
    const storage = new ShimStorage(":memory:");
    try {
      const store = new AttachmentsStore(storage, {
        now: () => "2026-06-01T12:00:00.000Z",
      });
      const nowMs = Date.parse("2026-06-01T12:00:00.000Z");
      const ticket = (id: string, uploadedBy: string, expiresAt: string) => ({
        id,
        token: `token-${id}`,
        name: "a.bin",
        type: "application/octet-stream",
        size: 5,
        sha256: null,
        uploadedBy,
        expiresAt,
      });
      const alice = "vercel:user:alice";
      const bob = "vercel:user:bob";

      // Already-expired tickets do not count toward the cap.
      store.createTicket(ticket("old_1", alice, "2026-06-01T11:00:00.000Z"));
      store.createTicket(ticket("old_2", alice, "2026-06-01T12:00:00.000Z"));
      // A finalized-but-expired ticket row left behind by a legacy path.
      store.createTicket(ticket("old_done", alice, "2026-06-01T11:30:00.000Z"));
      store.putAttachment({
        id: "old_done",
        name: "a.bin",
        type: "application/octet-stream",
        size: 5,
        sha256: null,
        uploadedBy: alice,
      });

      expect(
        store.createTicketWithinCap(
          ticket("live_1", alice, "2026-06-01T12:20:00.000Z"),
          2,
          nowMs,
        ).ok,
      ).toBe(true);
      expect(
        store.createTicketWithinCap(
          ticket("live_2", alice, "2026-06-01T12:30:00.000Z"),
          2,
          nowMs,
        ).ok,
      ).toBe(true);
      expect(
        store.createTicketWithinCap(
          ticket("live_3", alice, "2026-06-01T12:30:00.000Z"),
          2,
          nowMs,
        ),
      ).toEqual({
        ok: false,
        live: 2,
        earliestExpiresAt: "2026-06-01T12:20:00.000Z",
      });
      expect(store.getTicket("live_3")).toBeNull();
      // Another uploader has their own allowance.
      expect(
        store.createTicketWithinCap(
          ticket("bob_1", bob, "2026-06-01T12:30:00.000Z"),
          2,
          nowMs,
        ).ok,
      ).toBe(true);

      // Reaping drops expired rows oldest first, up to the limit, and
      // answers only the ones never published: their bytes are orphans.
      expect(store.reapExpiredTickets(bob, 10, nowMs)).toEqual([]);
      expect(store.reapExpiredTickets(alice, 2, nowMs)).toEqual(["old_1"]);
      expect(store.getTicket("old_1")).toBeNull();
      expect(store.getTicket("old_done")).toBeNull();
      expect(store.getTicket("old_2")).not.toBeNull();
      expect(store.getTicket("live_1")).not.toBeNull();
      expect(store.getTicket("bob_1")).not.toBeNull();
    } finally {
      storage.close();
    }
  });

  test("publishes an upload only while its ticket is held, and answers a published one again", () => {
    const storage = new ShimStorage(":memory:");
    try {
      const store = new AttachmentsStore(storage, {
        now: () => "2026-06-01T12:00:00.000Z",
      });
      const alice = "vercel:user:alice";
      const upload = (id: string) => ({
        id,
        name: "a.bin",
        type: "application/octet-stream",
        size: 5,
        sha256: null,
        uploadedBy: alice,
      });
      const hold = (id: string, expiresAt: string) =>
        store.createTicket({
          ...upload(id),
          token: `token-${id}`,
          expiresAt,
        });
      const afterExpiry = Date.parse("2026-06-01T13:00:00.000Z");

      // Finished, then reaped: the attachment stays and is not an orphan.
      hold("done", "2026-06-01T12:30:00.000Z");
      const published = store.finalizeUpload(upload("done"));
      expect(published?.attachment.id).toBe("done");
      expect(store.getTicket("done")).toBeNull();
      expect(store.reapExpiredTickets(alice, 10, afterExpiry)).toEqual([]);
      expect(store.getAttachment("done")).not.toBeNull();
      // A repeated finish answers the attachment it already published.
      expect(store.finalizeUpload(upload("done"))).toEqual(published);

      // Reaped, then finished: nothing is published.
      hold("late", "2026-06-01T12:30:00.000Z");
      expect(store.reapExpiredTickets(alice, 10, afterExpiry)).toEqual([
        "late",
      ]);
      expect(store.finalizeUpload(upload("late"))).toBeNull();
      expect(store.getAttachment("late")).toBeNull();

      // A live ticket is never reaped.
      hold("live", "2026-06-01T14:00:00.000Z");
      expect(store.reapExpiredTickets(alice, 10, afterExpiry)).toEqual([]);
      expect(store.getTicket("live")).not.toBeNull();
    } finally {
      storage.close();
    }
  });
});
