import { describe, expect, test } from "bun:test";
import { HttpError, type VerifiedCaller } from "@vercel/board";
import { compileAccess } from "@vercel/board/access";
import { createBackend } from "../backend.ts";
import { createBoardWorker, type BoardWorkerEnv } from "../multi-board.ts";
import { cf, type CfBinding, type CfTransport } from "../cf.ts";
import {
  base64ToBytes,
  bytesToBase64,
  handleBackendRequest,
  handleUploadTicketRequest,
  serializeCaller,
  type BackendAnswer,
  type BackendRequest,
} from "../do/core.ts";
import { applyDirectoryMigrations } from "../directory/directory.ts";
import { ShimD1Database } from "../storage/d1-shim.ts";
import { MemoryBlobStore, readAllBytes } from "../storage/blob.ts";
import { ShimStorage } from "../storage/shim.ts";
import { AttachmentsStore } from "../store/attachments-store.ts";
import {
  ATTACHMENT_BYTES_MAX,
  createAttachmentsRoutes,
  DIRECT_UPLOAD_TTL_MS,
  principalIdOf,
  sha256Hex,
  UPLOAD_TICKETS_LIVE_MAX,
} from "./attachments.ts";

const makeCaller = (
  userId: string,
  can: Record<
    string,
    "all" | readonly ("read" | "post" | "react" | "label" | "sync" | "manage")[]
  > = { "*": "all" },
): VerifiedCaller => ({
  identity: {
    principal: {
      id: `vercel:user:${userId}`,
      kind: "person",
      handle: userId,
      expiresAt: null,
      access: compileAccess(can),
      facts: { issuer: "host", iss: "", claims: {} },
    },
    author: {
      actor: `vercel:user:${userId}`,
      principal: `vercel:user:${userId}`,
      profile: null,
    },
    actor: {
      id: `vercel:user:${userId}`,
      kind: "person",
      handle: userId,
      name: userId,
      avatar: null,
    },
  },
  origin: {},
});

const expectHttp = async (
  fn: () => Promise<unknown>,
  status: number,
  code: string,
): Promise<HttpError> => {
  try {
    await fn();
    throw new Error(`expected ${status} ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    const http = error as HttpError;
    expect(http.status).toBe(status);
    expect(http.code).toBe(code);
    return http;
  }
};

describe("attachments routes: upload, download, validation, readability, and tasks", () => {
  test("rejects dotfiles, invisible formatting chars, empty files, oversized files, and read-only callers", async () => {
    const backend = createBackend();
    const signal = new AbortController().signal;
    const alice = makeCaller("alice");
    const reader = makeCaller("reader", { "*": ["read"] });
    const bytes = new TextEncoder().encode("hello");

    await expectHttp(
      () =>
        backend.upload(
          alice,
          { data: bytes, name: ".env", type: "text/plain" },
          signal,
        ),
      400,
      "invalid_attachment",
    );
    await expectHttp(
      () =>
        backend.upload(
          alice,
          { data: bytes, name: "bad\u202Etxt", type: "text/plain" },
          signal,
        ),
      400,
      "invalid_attachment",
    );
    await expectHttp(
      () =>
        backend.upload(
          alice,
          { data: new Uint8Array(0), name: "empty.txt", type: "text/plain" },
          signal,
        ),
      400,
      "invalid_request",
    );
    await expectHttp(
      () =>
        backend.upload(
          alice,
          {
            data: new Uint8Array(ATTACHMENT_BYTES_MAX + 1),
            name: "too-big.bin",
            type: "application/octet-stream",
          },
          signal,
        ),
      413,
      "too_large",
    );
    await expectHttp(
      () =>
        backend.upload(
          reader,
          { data: bytes, name: "nope.txt", type: "text/plain" },
          signal,
        ),
      403,
      "forbidden",
    );
  });

  test("enforces attachment readability across uploader, channel readers, non-readers, and deletions", async () => {
    const backend = createBackend();
    const signal = new AbortController().signal;
    const alice = makeCaller("alice", { "secret/": ["read", "post"] });
    const bobSecretReader = makeCaller("bob", { "secret/": ["read"] });
    const carolOutsider = makeCaller("carol", { "public/": ["read"] });

    const payload = new TextEncoder().encode("classified notes");
    const { attachment } = await backend.upload(
      alice,
      { data: payload, name: "notes.txt", type: "text/plain" },
      signal,
    );

    // Uploader can read before attaching; everyone else gets 404 attachment_not_found.
    const own = await backend.attachment(alice, { id: attachment.id }, signal);
    expect(await readAllBytes(own.data)).toEqual(payload);
    await expectHttp(
      () => backend.attachment(bobSecretReader, { id: attachment.id }, signal),
      404,
      "attachment_not_found",
    );

    // Once posted in secret/ops, bob (who reads secret/) can download it, while carol still cannot.
    const { message } = await backend.post(
      alice,
      {
        channel: "secret/ops",
        text: "see attached",
        attachments: [attachment.id],
      },
      signal,
    );
    expect(message.attachments).toEqual([attachment]);

    const bobRead = await backend.attachment(
      bobSecretReader,
      { id: attachment.id },
      signal,
    );
    expect(await readAllBytes(bobRead.data)).toEqual(payload);
    await expectHttp(
      () => backend.attachment(carolOutsider, { id: attachment.id }, signal),
      404,
      "attachment_not_found",
    );

    // Deleting the message drops its attachments so bob can no longer read it.
    await backend.delete(alice, { id: message.id }, signal);
    await expectHttp(
      () => backend.attachment(bobSecretReader, { id: attachment.id }, signal),
      404,
      "attachment_not_found",
    );
  });

  test("wires attachments into reply, createTask, and createTasks", async () => {
    const backend = createBackend();
    const signal = new AbortController().signal;
    const alice = makeCaller("alice");

    const file1 = (
      await backend.upload(
        alice,
        {
          data: new TextEncoder().encode("one"),
          name: "one.txt",
          type: "text/plain",
        },
        signal,
      )
    ).attachment;
    const file2 = (
      await backend.upload(
        alice,
        {
          data: new TextEncoder().encode("two"),
          name: "two.txt",
          type: "text/plain",
        },
        signal,
      )
    ).attachment;

    const root = (
      await backend.post(alice, { channel: "dev", text: "thread root" }, signal)
    ).message;
    const reply = (
      await backend.post(
        alice,
        { re: root.id, text: "", attachments: [file1.id] },
        signal,
      )
    ).message;
    expect(reply.attachments).toEqual([file1]);

    const task = (
      await backend.createTask(
        alice,
        { channel: "dev", text: "single task", attachments: [file1.id] },
        signal,
      )
    ).task;
    expect(task.attachments).toEqual([file1]);

    const batch = (
      await backend.createTasks(
        alice,
        {
          channel: "dev",
          tasks: [
            { text: "batch 1", attachments: [file1.id] },
            { text: "batch 2", attachments: [file2.id] },
          ],
        },
        signal,
      )
    ).tasks;
    expect(batch[0]?.attachments).toEqual([file1]);
    expect(batch[1]?.attachments).toEqual([file2]);
  });

  test("round-trips binary upload and download across Worker->DO JSON boundary", async () => {
    const inner = createBackend();
    const transport: CfTransport = async (method, caller, input, signal) => {
      const request = JSON.parse(
        JSON.stringify({ method, caller: serializeCaller(caller), input }),
      ) as BackendRequest;
      const answer = await handleBackendRequest(inner, request, signal);
      return JSON.parse(JSON.stringify(answer)) as BackendAnswer;
    };
    const binding: CfBinding = {
      idFromName: (name) => ({ name }),
      get: () => {
        throw new Error("unused");
      },
    };
    const proxy = cf(binding, { name: "bin-test", transport });
    const signal = new AbortController().signal;
    const caller = { self: null, origin: {} };

    // Full byte spectrum 0..255 repeated past base64 chunk boundary.
    const binary = new Uint8Array(40_000);
    for (let i = 0; i < binary.length; i++) binary[i] = i & 0xff;
    expect(base64ToBytes(bytesToBase64(binary))).toEqual(binary);

    const { attachment } = await proxy.upload(
      caller,
      { data: binary, name: "blob.bin", type: "application/octet-stream" },
      signal,
    );
    expect(attachment.size).toBe(binary.byteLength);

    const downloaded = await proxy.attachment(
      caller,
      { id: attachment.id },
      signal,
    );
    expect(downloaded.attachment).toEqual(attachment);
    expect(await readAllBytes(downloaded.data)).toEqual(binary);
  });

  test("supports direct uploadStart -> PUT /uploads/:ticket -> uploadFinish in single-board and multi-board Worker modes", async () => {
    const storages = new Map<string, ShimStorage>();
    const blobs = new MemoryBlobStore();
    const backends = new Map<string, ReturnType<typeof createBackend>>();
    const d1 = new ShimD1Database();
    await applyDirectoryMigrations(d1);

    const getRuntime = (name: string) => {
      let storage = storages.get(name);
      if (!storage) {
        storage = new ShimStorage(":memory:");
        storages.set(name, storage);
      }
      let backend = backends.get(name);
      if (!backend) {
        backend = createBackend({ storage, blobs });
        backends.set(name, backend);
      }
      return { storage, backend };
    };

    const worker = createBoardWorker({
      transportFor: (name) => async (method, caller, input, signal) => {
        const { backend } = getRuntime(name);
        const request = JSON.parse(
          JSON.stringify({ method, caller: serializeCaller(caller), input }),
        ) as BackendRequest;
        const answer = await handleBackendRequest(backend, request, signal);
        return JSON.parse(JSON.stringify(answer)) as BackendAnswer;
      },
      blobsFor: () => blobs,
      verifyUploadTicket: async (name, id, token) =>
        handleUploadTicketRequest(getRuntime(name).storage, { id, token }),
    });

    const env: BoardWorkerEnv = {
      BOARD: {
        idFromName: (name) => ({ name }),
        get: () => {
          throw new Error("unused");
        },
      },
      BOARDS_DB: d1,
      BOARD_TOKEN: "test-token",
      BOARD_URL: "https://worker.example",
    };

    try {
      const payload = new TextEncoder().encode(
        "large direct upload payload streamed through worker",
      );

      // 1. Start direct upload on root board.
      const startRes = await worker.fetch(
        new Request("https://worker.example/attachments/uploads", {
          method: "POST",
          headers: {
            authorization: "Bearer test-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: "video.bin",
            type: "application/octet-stream",
            size: payload.byteLength,
          }),
        }),
        env,
      );
      expect(startRes.status).toBe(200);
      const ticket = (await startRes.json()) as {
        id: string;
        url: string;
        headers: Record<string, string>;
        expiresAt: string;
      };
      expect(ticket.url).toBe(`https://worker.example/uploads/${ticket.id}`);
      expect(ticket.headers["x-upload-token"]).toBeTruthy();

      // 2. Finishing before PUT answers 409 not_uploaded.
      const earlyFinish = await worker.fetch(
        new Request(`https://worker.example/attachments/uploads/${ticket.id}`, {
          method: "POST",
          headers: { authorization: "Bearer test-token" },
        }),
        env,
      );
      expect(earlyFinish.status).toBe(409);
      expect(
        ((await earlyFinish.json()) as { error?: { code?: string } }).error
          ?.code,
      ).toBe("not_uploaded");

      // 3. PUT with wrong token is rejected with 401.
      const badToken = await worker.fetch(
        new Request(ticket.url, {
          method: "PUT",
          headers: {
            "x-upload-token": "wrong",
            "content-type": "application/octet-stream",
            "content-length": String(payload.byteLength),
          },
          body: payload,
        }),
        env,
      );
      expect(badToken.status).toBe(401);

      // 4. PUT with wrong content-length is rejected with 400 size_mismatch.
      const wrongLen = await worker.fetch(
        new Request(ticket.url, {
          method: "PUT",
          headers: {
            ...ticket.headers,
            "content-length": String(payload.byteLength + 10),
          },
          body: payload,
        }),
        env,
      );
      expect(wrongLen.status).toBe(400);

      // 5. Valid PUT streams bytes to BlobStore, then uploadFinish succeeds and is idempotent.
      const putRes = await worker.fetch(
        new Request(ticket.url, {
          method: "PUT",
          headers: {
            ...ticket.headers,
            "content-length": String(payload.byteLength),
          },
          body: payload,
        }),
        env,
      );
      expect(putRes.status).toBe(200);

      const finish1 = await worker.fetch(
        new Request(`https://worker.example/attachments/uploads/${ticket.id}`, {
          method: "POST",
          headers: { authorization: "Bearer test-token" },
        }),
        env,
      );
      expect(finish1.status).toBe(201);
      const finished1 = (await finish1.json()) as {
        attachment: { id: string; name: string; type: string; size: number };
      };
      expect(finished1.attachment).toEqual({
        id: ticket.id,
        name: "video.bin",
        type: "application/octet-stream",
        size: payload.byteLength,
      });

      const finish2 = await worker.fetch(
        new Request(`https://worker.example/attachments/uploads/${ticket.id}`, {
          method: "POST",
          headers: { authorization: "Bearer test-token" },
        }),
        env,
      );
      expect(finish2.status).toBe(201);
      expect(await finish2.json()).toEqual(finished1);

      // 6. Download returns exact uploaded bytes via direct BlobStore streaming.
      const downloadRes = await worker.fetch(
        new Request(`https://worker.example/attachments/${ticket.id}`, {
          headers: { authorization: "Bearer test-token" },
        }),
        env,
      );
      expect(downloadRes.status).toBe(200);
      expect(
        Array.from(new Uint8Array(await downloadRes.arrayBuffer())),
      ).toEqual(Array.from(payload));

      // 7. Multi-board tenant direct upload: /boards/acme/uploads/:ticket
      const createBoard = await worker.fetch(
        new Request("https://worker.example/boards", {
          method: "POST",
          headers: {
            authorization: "Bearer test-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({ slug: "acme", title: "Acme" }),
        }),
        env,
      );
      expect(createBoard.status).toBe(201);

      const mbStart = await worker.fetch(
        new Request("https://worker.example/boards/acme/attachments/uploads", {
          method: "POST",
          headers: {
            authorization: "Bearer test-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: "tenant.txt",
            type: "text/plain",
            size: payload.byteLength,
          }),
        }),
        env,
      );
      expect(mbStart.status).toBe(200);
      const mbTicket = (await mbStart.json()) as {
        id: string;
        url: string;
        headers: Record<string, string>;
      };
      expect(mbTicket.url).toBe(
        `https://worker.example/boards/acme/uploads/${mbTicket.id}`,
      );

      const mbPut = await worker.fetch(
        new Request(mbTicket.url, {
          method: "PUT",
          headers: {
            ...mbTicket.headers,
            "content-length": String(payload.byteLength),
          },
          body: payload,
        }),
        env,
      );
      expect(mbPut.status).toBe(200);

      const mbFinish = await worker.fetch(
        new Request(
          `https://worker.example/boards/acme/attachments/uploads/${mbTicket.id}`,
          {
            method: "POST",
            headers: { authorization: "Bearer test-token" },
          },
        ),
        env,
      );
      expect(mbFinish.status).toBe(201);

      // 8. Re-PUTting the ticket after uploadFinish is rejected with 409 already_uploaded
      // and never overwrites the published attachment's bytes.
      const overwriteAttempt = await worker.fetch(
        new Request(ticket.url, {
          method: "PUT",
          headers: {
            ...ticket.headers,
            "content-length": String(payload.byteLength),
          },
          body: new Uint8Array(payload.byteLength).fill(0x41),
        }),
        env,
      );
      expect(overwriteAttempt.status).toBe(409);
      expect(
        ((await overwriteAttempt.json()) as { error?: { code?: string } }).error
          ?.code,
      ).toBe("already_uploaded");
      const stillOriginal = await worker.fetch(
        new Request(`https://worker.example/attachments/${ticket.id}`, {
          headers: { authorization: "Bearer test-token" },
        }),
        env,
      );
      expect(
        Array.from(new Uint8Array(await stillOriginal.arrayBuffer())),
      ).toEqual(Array.from(payload));

      // 9. P1 #4: /boards/:slug/uploads/:ticket rejects non-PUT and missing token BEFORE touching D1,
      // and returns 404 upload_not_found for unknown slugs without disclosing board existence.
      const badMethod = await worker.fetch(
        new Request(
          "https://worker.example/boards/nonexistent/uploads/abc123",
          {
            method: "GET",
          },
        ),
        env,
      );
      expect(badMethod.status).toBe(405);

      const noToken = await worker.fetch(
        new Request(
          "https://worker.example/boards/nonexistent/uploads/abc123",
          {
            method: "PUT",
            body: payload,
          },
        ),
        env,
      );
      expect(noToken.status).toBe(401);

      const unknownSlug = await worker.fetch(
        new Request(
          "https://worker.example/boards/nonexistent/uploads/abc123",
          {
            method: "PUT",
            headers: { "x-upload-token": "some-token" },
            body: payload,
          },
        ),
        env,
      );
      expect(unknownSlug.status).toBe(404);
      expect(
        ((await unknownSlug.json()) as { error?: { code?: string } }).error
          ?.code,
      ).toBe("upload_not_found");
    } finally {
      for (const s of storages.values()) s.close();
      d1.close();
    }
  });

  test("enforces sha256 digest and streamed byte size on direct PUT, deleting blobs on mismatch", async () => {
    const storage = new ShimStorage(":memory:");
    const blobs = new MemoryBlobStore();
    const backend = createBackend({ storage, blobs });

    const worker = createBoardWorker({
      transportFor: () => async (method, caller, input, signal) => {
        const request = JSON.parse(
          JSON.stringify({ method, caller: serializeCaller(caller), input }),
        ) as BackendRequest;
        const answer = await handleBackendRequest(backend, request, signal);
        return JSON.parse(JSON.stringify(answer)) as BackendAnswer;
      },
      blobsFor: () => blobs,
      verifyUploadTicket: async (_name, id, token) =>
        handleUploadTicketRequest(storage, { id, token }),
    });
    const env: BoardWorkerEnv = {
      BOARD: {
        idFromName: (name) => ({ name }),
        get: () => {
          throw new Error("unused");
        },
      },
      BOARD_TOKEN: "test-token",
      BOARD_URL: "https://worker.example",
    };

    try {
      // Invalid sha256 rejected by uploadStart.
      await expectHttp(
        () =>
          backend.uploadStart(
            makeCaller("alice"),
            {
              name: "a.bin",
              type: "application/octet-stream",
              size: 5,
              sha256: "not-hex",
            },
            new AbortController().signal,
          ),
        400,
        "invalid_request",
      );

      const payload = new TextEncoder().encode("verified-bytes-1234");
      const digestHex = await sha256Hex(payload);
      // Standard base64 SHA-256 accepted over HTTP UploadStartBody.
      const digestBytes = new Uint8Array(
        digestHex.match(/.{2}/g)!.map((h) => Number.parseInt(h, 16)),
      );
      const digestBase64 = btoa(String.fromCharCode(...digestBytes));

      const startRes = await worker.fetch(
        new Request("https://worker.example/attachments/uploads", {
          method: "POST",
          headers: {
            authorization: "Bearer test-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: "checked.bin",
            type: "application/octet-stream",
            size: payload.byteLength,
            sha256: digestBase64,
          }),
        }),
        env,
      );
      expect(startRes.status).toBe(200);
      const ticket = (await startRes.json()) as {
        id: string;
        url: string;
        headers: Record<string, string>;
      };

      // Forged Content-Length with wrong actual streamed body size -> 400 size_mismatch and no blob stored.
      const forgedSize = await worker.fetch(
        new Request(ticket.url, {
          method: "PUT",
          headers: {
            ...ticket.headers,
            "content-length": String(payload.byteLength),
          },
          body: new Uint8Array(payload.byteLength - 3),
        }),
        env,
      );
      expect(forgedSize.status).toBe(400);
      expect(
        ((await forgedSize.json()) as { error?: { code?: string } }).error
          ?.code,
      ).toBe("size_mismatch");
      expect(await blobs.head(`board/attachments/${ticket.id}`)).toBeNull();

      // Same size, wrong bytes -> 400 sha256_mismatch and no blob stored.
      const wrongBytes = new Uint8Array(payload.byteLength).fill(0x5a);
      const badSha = await worker.fetch(
        new Request(ticket.url, {
          method: "PUT",
          headers: {
            ...ticket.headers,
            "content-length": String(payload.byteLength),
          },
          body: wrongBytes,
        }),
        env,
      );
      expect(badSha.status).toBe(400);
      expect(
        ((await badSha.json()) as { error?: { code?: string } }).error?.code,
      ).toBe("sha256_mismatch");
      expect(await blobs.head(`board/attachments/${ticket.id}`)).toBeNull();

      // Exact matching bytes succeed.
      const goodPut = await worker.fetch(
        new Request(ticket.url, {
          method: "PUT",
          headers: {
            ...ticket.headers,
            "content-length": String(payload.byteLength),
          },
          body: payload,
        }),
        env,
      );
      expect(goodPut.status).toBe(200);
    } finally {
      storage.close();
    }
  });

  test("refuses all file operations with 501 no_files when blobs is null, caps wire payloads, and uses HEAD on streamDirect", async () => {
    const disabled = createBackend({ blobs: null });
    const alice = makeCaller("alice");
    const signal = new AbortController().signal;

    await expectHttp(
      () =>
        disabled.upload(
          alice,
          {
            data: new TextEncoder().encode("x"),
            name: "a.txt",
            type: "text/plain",
          },
          signal,
        ),
      501,
      "no_files",
    );
    await expectHttp(
      () =>
        disabled.uploadStart(
          alice,
          { name: "a.txt", type: "text/plain", size: 10 },
          signal,
        ),
      501,
      "no_files",
    );
    await expectHttp(
      () => disabled.attachment(alice, { id: "abc123" }, signal),
      501,
      "no_files",
    );
    await expectHttp(
      () =>
        disabled.post(
          alice,
          { channel: "dev", text: "hi", attachments: ["abc123"] },
          signal,
        ),
      501,
      "no_files",
    );

    // Oversized base64 input is rejected with 413 before decoding.
    const enabled = createBackend();
    const oversizedAnswer = await handleBackendRequest(enabled, {
      method: "upload",
      caller: serializeCaller(alice),
      input: {
        name: "huge.bin",
        type: "application/octet-stream",
        data: { __bytes_b64: "A".repeat(6_000_000) },
      },
    });
    expect(oversizedAnswer.ok).toBe(false);
    if (!oversizedAnswer.ok) {
      expect(oversizedAnswer.status).toBe(413);
      expect(oversizedAnswer.code).toBe("too_large");
    }

    // streamDirect checks HEAD without opening a blob GET stream in the DO.
    let getCalls = 0;
    const baseBlobs = new MemoryBlobStore();
    const trackingBlobs = {
      put: baseBlobs.put.bind(baseBlobs),
      head: baseBlobs.head.bind(baseBlobs),
      delete: baseBlobs.delete.bind(baseBlobs),
      get: async (key: string) => {
        getCalls += 1;
        return baseBlobs.get(key);
      },
    };
    const trackedBackend = createBackend({ blobs: trackingBlobs });
    const uploaded = await trackedBackend.upload(
      alice,
      {
        data: new TextEncoder().encode("stream-direct"),
        name: "sd.txt",
        type: "text/plain",
      },
      signal,
    );
    const directAnswer = await handleBackendRequest(trackedBackend, {
      method: "attachment",
      caller: serializeCaller(alice),
      input: { id: uploaded.attachment.id, __stream_direct: true },
    });
    expect(directAnswer.ok).toBe(true);
    expect(getCalls).toBe(0);

    // Reject attachments on thread adoption and detect attachment mismatch on createTasks retry.
    const root = (
      await trackedBackend.post(alice, { channel: "dev", text: "root" }, signal)
    ).message;
    await expectHttp(
      () =>
        trackedBackend.createTask(
          alice,
          { re: root.id, attachments: [uploaded.attachment.id] },
          signal,
        ),
      400,
      "invalid_request",
    );
    await trackedBackend.createTasks(
      alice,
      {
        channel: "dev",
        id: "batch-att-1",
        tasks: [{ text: "t1", attachments: [uploaded.attachment.id] }],
      },
      signal,
    );
    await expectHttp(
      () =>
        trackedBackend.createTasks(
          alice,
          {
            channel: "dev",
            id: "batch-att-1",
            tasks: [{ text: "t1" }],
          },
          signal,
        ),
      409,
      "duplicate_id",
    );

    // PrincipalIdOf mirrors selfIdentity across watcher, middleware, sync, and client callers.
    expect(
      principalIdOf({
        self: "triage",
        origin: { via: { kind: "watcher", id: "triage" } },
      }),
    ).toBe("board:watch:triage");
    expect(
      principalIdOf({
        self: "middleware",
        origin: { via: { kind: "middleware" } },
      }),
    ).toBe("board:middleware");
    expect(
      principalIdOf({ self: null, origin: { via: { kind: "engine" } } }),
    ).toBe("board:sync");
    expect(principalIdOf({ self: "fixer", origin: {} })).toBe(
      "board:client:fixer",
    );

    // DO ticket verification transport failure returns structured 502 do_transport_error.
    const failingWorker = createBoardWorker({
      blobsFor: () => new MemoryBlobStore(),
    });
    const badRes = await failingWorker.fetch(
      new Request("https://worker.example/uploads/abc123", {
        method: "PUT",
        headers: { "x-upload-token": "tok" },
        body: new TextEncoder().encode("hi"),
      }),
      {
        BOARD: {
          idFromName: (name) => ({ name }),
          get: () => ({
            fetch: async () => {
              throw new Error("do down");
            },
          }),
        },
        BOARD_TOKEN: "test-token",
      },
    );
    expect(badRes.status).toBe(502);
    expect(
      ((await badRes.json()) as { error?: { code?: string } }).error?.code,
    ).toBe("do_transport_error");
  });

  test("caps a principal's live upload tickets with 429 and reaps their expired tickets and orphan blobs on uploadStart", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      expect(UPLOAD_TICKETS_LIVE_MAX).toBe(32);
      let nowMs = Date.parse("2026-06-01T12:00:00.000Z");
      const store = new AttachmentsStore(storage, {
        now: () => new Date(nowMs).toISOString(),
      });
      const blobs = new MemoryBlobStore();
      const routes = createAttachmentsRoutes(store, blobs, {
        now: () => nowMs,
        maxLiveUploadTickets: 3,
      });
      const signal = new AbortController().signal;
      const alice = makeCaller("alice");
      const bob = makeCaller("bob");
      const start = (caller: VerifiedCaller) =>
        routes.uploadStart(
          caller,
          { name: "a.bin", type: "application/octet-stream", size: 5 },
          signal,
        );
      const ticketCount = () =>
        Number(
          storage.sql
            .exec("SELECT COUNT(*) AS n FROM upload_tickets")
            .toArray()[0]?.n,
        );

      const first = await start(alice);
      nowMs += 60_000;
      await start(alice);
      await start(alice);
      expect(ticketCount()).toBe(3);

      // At the cap: refused without writing a row, with a retry hint timed to
      // the earliest live ticket's expiry.
      const refused = await expectHttp(
        () => start(alice),
        429,
        "too_many_uploads",
      );
      expect(refused.retryAfter).toBe((DIRECT_UPLOAD_TTL_MS - 60_000) / 1000);
      expect(ticketCount()).toBe(3);

      // The cap is per principal.
      await start(bob);
      expect(ticketCount()).toBe(4);

      // Bytes land for the first ticket but it is never finished.
      const { dataKey } = await import("../storage/blob.ts");
      await blobs.put(
        dataKey(first.id),
        new Uint8Array([1, 2, 3, 4, 5]),
        "application/octet-stream",
      );
      expect(await blobs.head(dataKey(first.id))).not.toBeNull();

      // Once the first ticket expires, the next uploadStart reaps it (and its
      // orphan blob) and succeeds; the other principal's tickets are untouched.
      nowMs = Date.parse(first.expiresAt) + 1;
      const next = await start(alice);
      expect(next.id).not.toBe(first.id);
      expect(store.getTicket(first.id)).toBeNull();
      expect(await blobs.head(dataKey(first.id))).toBeNull();
      expect(ticketCount()).toBe(4);
      await expectHttp(() => start(alice), 429, "too_many_uploads");

      // After everything expires, one call clears the principal's backlog.
      nowMs += DIRECT_UPLOAD_TTL_MS + 1;
      await start(alice);
      expect(
        storage.sql
          .exec(
            "SELECT COUNT(*) AS n FROM upload_tickets WHERE uploaded_by = ?",
            "vercel:user:alice",
          )
          .toArray()[0]?.n,
      ).toBe(1);
      expect(
        storage.sql
          .exec(
            "SELECT COUNT(*) AS n FROM upload_tickets WHERE uploaded_by = ?",
            "vercel:user:bob",
          )
          .toArray()[0]?.n,
      ).toBe(1);
    } finally {
      storage.close();
    }
  });

  test("drops an expired ticket even when its orphan blob cannot be deleted, and still starts the next upload", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      let nowMs = Date.parse("2026-06-01T12:00:00.000Z");
      const store = new AttachmentsStore(storage, {
        now: () => new Date(nowMs).toISOString(),
      });
      class UndeletableBlobStore extends MemoryBlobStore {
        override async delete(): Promise<void> {
          throw new Error("blob store unavailable");
        }
      }
      const routes = createAttachmentsRoutes(
        store,
        new UndeletableBlobStore(),
        {
          now: () => nowMs,
          maxLiveUploadTickets: 1,
        },
      );
      const signal = new AbortController().signal;
      const alice = makeCaller("alice");
      const input = {
        name: "a.bin",
        type: "application/octet-stream",
        size: 5,
      };
      const first = await routes.uploadStart(alice, input, signal);
      nowMs += DIRECT_UPLOAD_TTL_MS + 1;
      const second = await routes.uploadStart(alice, input, signal);
      expect(store.getTicket(first.id)).toBeNull();
      expect(store.getTicket(second.id)).not.toBeNull();
    } finally {
      storage.close();
    }
  });

  test("a finish and a reap of the same expired upload never leave an attachment without its bytes", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      let nowMs = Date.parse("2026-06-01T12:00:00.000Z");
      const store = new AttachmentsStore(storage, {
        now: () => new Date(nowMs).toISOString(),
      });
      const signal = new AbortController().signal;
      const alice = makeCaller("alice");
      const input = {
        name: "a.bin",
        type: "application/octet-stream",
        size: 5,
      };
      const bytes = new Uint8Array([1, 2, 3, 4, 5]);
      // A store whose size lookup can be made to yield to another request,
      // the way a real one does while a finish is checking the bytes.
      let duringHead: (() => Promise<void>) | null = null;
      class YieldingBlobStore extends MemoryBlobStore {
        override async head(key: string): ReturnType<MemoryBlobStore["head"]> {
          const found = await super.head(key);
          const yielded = duringHead;
          duringHead = null;
          if (yielded !== null) await yielded();
          return found;
        }
      }
      const blobs = new YieldingBlobStore();
      const routes = createAttachmentsRoutes(store, blobs, {
        now: () => nowMs,
      });
      const { dataKey } = await import("../storage/blob.ts");

      // Finish first, then reap: the attachment and its bytes stay.
      const kept = await routes.uploadStart(alice, input, signal);
      await blobs.put(dataKey(kept.id), bytes, input.type);
      nowMs = Date.parse(kept.expiresAt) + 1;
      const finished = await routes.uploadFinish(
        alice,
        { id: kept.id },
        signal,
      );
      expect(finished.attachment.id).toBe(kept.id);
      await routes.uploadStart(alice, input, signal);
      expect(store.getAttachment(kept.id)).not.toBeNull();
      expect(await blobs.head(dataKey(kept.id))).not.toBeNull();
      // Finishing again still answers the same attachment.
      expect(
        (await routes.uploadFinish(alice, { id: kept.id }, signal)).attachment,
      ).toEqual(finished.attachment);

      // Reap first, then finish: not found, and nothing is published.
      const reaped = await routes.uploadStart(alice, input, signal);
      await blobs.put(dataKey(reaped.id), bytes, input.type);
      nowMs = Date.parse(reaped.expiresAt) + 1;
      await routes.uploadStart(alice, input, signal);
      expect(await blobs.head(dataKey(reaped.id))).toBeNull();
      await expectHttp(
        () => routes.uploadFinish(alice, { id: reaped.id }, signal),
        404,
        "upload_not_found",
      );
      expect(store.getAttachment(reaped.id)).toBeNull();

      // Reaped while the finish is between reading the ticket and publishing.
      const raced = await routes.uploadStart(alice, input, signal);
      await blobs.put(dataKey(raced.id), bytes, input.type);
      nowMs = Date.parse(raced.expiresAt) + 1;
      duringHead = async () => {
        await routes.uploadStart(alice, input, signal);
      };
      await expectHttp(
        () => routes.uploadFinish(alice, { id: raced.id }, signal),
        404,
        "upload_not_found",
      );
      expect(store.getAttachment(raced.id)).toBeNull();
      expect(store.getTicket(raced.id)).toBeNull();
      expect(await blobs.head(dataKey(raced.id))).toBeNull();
    } finally {
      storage.close();
    }
  });
});
