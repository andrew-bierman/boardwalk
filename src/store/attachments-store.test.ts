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
});
