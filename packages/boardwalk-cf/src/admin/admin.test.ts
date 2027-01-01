import { describe, expect, test } from "bun:test";
import type { SelfCaller } from "@vercel/board";
import { boardStoreFor, createBackend } from "../backend.ts";
import type { CfBinding, CfTransport } from "../cf.ts";
import { applyDirectoryMigrations } from "../directory/directory.ts";
import {
  handleBackendRequest,
  serializeCaller,
  storageFromContext,
  type BackendAnswer,
  type BackendRequest,
} from "../do/core.ts";
import type { AuthorBlob } from "../model/types.ts";
import { createBoardWorker, type BoardWorkerEnv } from "../multi-board.ts";
import { dataKey, MemoryBlobStore } from "../storage/blob.ts";
import { ShimD1Database } from "../storage/d1-shim.ts";
import { ShimStorage } from "../storage/shim.ts";
import { AttachmentsStore } from "../store/attachments-store.ts";
import { BoardStore } from "../store/store.ts";
import {
  ADMIN_CONTROL_BYTES_MAX,
  ADMIN_IMPORT_BYTES_MAX,
  DO_STORAGE_LIMIT_BYTES,
  handleAdminRequest,
  MAX_RETENTION_MS,
  recordDeadLetter,
  runRetentionGc,
  type AdminHealthResponse,
  type AdminImportResult,
  type DeadLetterRecord,
  type RetentionGcResult,
} from "./admin.ts";

interface BoardInstance {
  storage: ShimStorage;
  blobs: MemoryBlobStore;
  backend: ReturnType<typeof createBackend>;
}

function createInProcessCluster(options: { now?: () => number } = {}) {
  const boards = new Map<string, BoardInstance>();
  const getBoard = (name: string): BoardInstance => {
    let instance = boards.get(name);
    if (!instance) {
      const storage = new ShimStorage(":memory:");
      const blobs = new MemoryBlobStore();
      const backend = createBackend({ storage, blobs });
      instance = { storage, blobs, backend };
      boards.set(name, instance);
    }
    return instance;
  };
  const binding: CfBinding = {
    idFromName(name: string) {
      return name;
    },
    get() {
      throw new Error("transportFor/adminFor handle calls in-process");
    },
  };
  const transportFor = (name: string): CfTransport => {
    const target = getBoard(name).backend;
    return async (method, caller, input, signal) => {
      const request = JSON.parse(
        JSON.stringify({ method, caller: serializeCaller(caller), input }),
      ) as BackendRequest;
      const answer = await handleBackendRequest(target, request, signal);
      return JSON.parse(JSON.stringify(answer)) as BackendAnswer;
    };
  };
  const blobsFor = (name: string) => getBoard(name).blobs;
  const adminFor = (name: string) => async (request: Request) => {
    const instance = getBoard(name);
    const boardName = request.headers.get("x-boardwalk-board") ?? name;
    const actor = request.headers.get("x-boardwalk-actor") ?? undefined;
    const rawBindings = request.headers.get("x-boardwalk-bindings");
    let bindings: { d1?: boolean; r2?: boolean; assets?: boolean } = {
      r2: true,
    };
    if (rawBindings) {
      bindings = JSON.parse(rawBindings) as {
        d1?: boolean;
        r2?: boolean;
        assets?: boolean;
      };
    }
    return handleAdminRequest(instance.storage, request, {
      board: boardName,
      actor,
      blobs: instance.blobs,
      bindings,
      now: options.now,
    });
  };
  const closeAll = () => {
    for (const instance of boards.values()) {
      instance.storage.close();
    }
  };
  return {
    binding,
    boards,
    getBoard,
    transportFor,
    blobsFor,
    adminFor,
    closeAll,
  };
}

describe("admin ops surface (/admin/* and /boards/:slug/admin/*)", () => {
  test("fails closed on unauthenticated callers, narrowed x-board-can callers, and non-manage callers", async () => {
    const cluster = createInProcessCluster();
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "admin-secret",
        BOARD_URL: "https://boards.example",
      };
      const auth = {
        authorization: "Bearer admin-secret",
        "content-type": "application/json",
      };

      // Create a multi-board entry
      const created = await worker.fetch(
        new Request("https://boards.example/boards", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ slug: "ops", title: "Ops" }),
        }),
        env,
      );
      expect(created.status).toBe(201);

      // Unauthenticated requests fail closed with 401 (both single-board and multi-board)
      const unauthRoot = await worker.fetch(
        new Request("https://boards.example/admin/health"),
        env,
      );
      expect(unauthRoot.status).toBe(401);

      const unauthMultiMissing = await worker.fetch(
        new Request("https://boards.example/boards/nonexistent/admin/health"),
        env,
      );
      expect(unauthMultiMissing.status).toBe(401);

      const unauthMultiExisting = await worker.fetch(
        new Request("https://boards.example/boards/ops/admin/health"),
        env,
      );
      expect(unauthMultiExisting.status).toBe(401);

      // Narrowed x-board-can callers are refused with 403 forbidden (even with *=all)
      for (const canHeader of ["*=read", "general=manage", "*=all", ""]) {
        const narrowedRoot = await worker.fetch(
          new Request("https://boards.example/admin/health", {
            headers: {
              authorization: "Bearer admin-secret",
              "x-board-can": canHeader,
            },
          }),
          env,
        );
        expect(narrowedRoot.status).toBe(403);
        const body = (await narrowedRoot.json()) as {
          error: { code: string };
        };
        expect(body.error.code).toBe("forbidden");

        const narrowedMulti = await worker.fetch(
          new Request("https://boards.example/boards/ops/admin/health", {
            headers: {
              authorization: "Bearer admin-secret",
              "x-board-can": canHeader,
            },
          }),
          env,
        );
        expect(narrowedMulti.status).toBe(403);
      }

      // Non-admin caller whose board grant removes manage on * is refused with 403 forbidden
      const restrictedStorage = cluster.getBoard("general").storage;
      // Ensure grants table is initialized, then narrow g1 (all-users) to read+post only
      const initialHealth = await worker.fetch(
        new Request("https://boards.example/admin/health", {
          headers: { authorization: "Bearer admin-secret" },
        }),
        env,
      );
      expect(initialHealth.status).toBe(200);

      restrictedStorage.sql.exec(
        "UPDATE grants SET can = ? WHERE id = 1",
        JSON.stringify({ "*": ["read", "post"] }),
      );
      const nonManage = await worker.fetch(
        new Request("https://boards.example/admin/health", {
          headers: { authorization: "Bearer admin-secret" },
        }),
        env,
      );
      expect(nonManage.status).toBe(403);
      expect(
        ((await nonManage.json()) as { error: { code: string } }).error.code,
      ).toBe("forbidden");
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });

  test("GET /admin/health reports storage usage, live counts, and binding flags on single-board and multi-board routes", async () => {
    const cluster = createInProcessCluster();
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        ASSETS: {
          fetch: async () => new Response("ok"),
        },
        BOARD_TOKEN: "health-secret",
        BOARD_URL: "https://boards.example",
      };
      const auth = {
        authorization: "Bearer health-secret",
        "content-type": "application/json",
      };

      const created = await worker.fetch(
        new Request("https://boards.example/boards", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ slug: "alpha", title: "Alpha" }),
        }),
        env,
      );
      expect(created.status).toBe(201);
      const { board: alphaBoard } = (await created.json()) as {
        board: { id: string; slug: string };
      };

      // Post two messages and delete one, plus a task, schema, and dead letter
      const m1 = await worker.fetch(
        new Request("https://boards.example/boards/alpha/messages", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ channel: "general", text: "live message" }),
        }),
        env,
      );
      expect(m1.status).toBe(201);

      const m2 = await worker.fetch(
        new Request("https://boards.example/boards/alpha/messages", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ channel: "general", text: "to delete" }),
        }),
        env,
      );
      expect(m2.status).toBe(201);
      const m2Body = (await m2.json()) as { message: { id: string } };

      const del = await worker.fetch(
        new Request(
          `https://boards.example/boards/alpha/messages/${m2Body.message.id}/delete`,
          {
            method: "POST",
            headers: auth,
            body: "{}",
          },
        ),
        env,
      );
      expect(del.status).toBe(200);

      const taskRes = await worker.fetch(
        new Request("https://boards.example/boards/alpha/tasks", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ channel: "work", text: "build admin" }),
        }),
        env,
      );
      expect(taskRes.status).toBe(201);

      const schemaRes = await worker.fetch(
        new Request("https://boards.example/boards/alpha/schemas", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            name: "deploy",
            version: 1,
            schema: { type: "object" },
          }),
        }),
        env,
      );
      expect(schemaRes.status).toBe(200);

      recordDeadLetter(cluster.getBoard(alphaBoard.id).storage, {
        source: "sync.slack",
        target: "slack:C123",
        payload: { msg: 1 },
        error: "timeout",
      });

      const healthRes = await worker.fetch(
        new Request("https://boards.example/boards/alpha/admin/health", {
          headers: { authorization: "Bearer health-secret" },
        }),
        env,
      );
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as AdminHealthResponse;

      expect(health.ok).toBe(true);
      expect(health.board).toBe("alpha");
      expect(health.schemaVersion).toBe(6);
      expect(health.storage.databaseSizeBytes).toBeGreaterThan(0);
      expect(health.storage.limitBytes).toBe(DO_STORAGE_LIMIT_BYTES);
      expect(health.storage.usageRatio).toBeCloseTo(
        health.storage.databaseSizeBytes / DO_STORAGE_LIMIT_BYTES,
        12,
      );
      expect(health.counts.channels).toBe(2);
      expect(health.counts.messages).toBe(3);
      expect(health.counts.activeMessages).toBe(2);
      expect(health.counts.tasks).toBe(1);
      expect(health.counts.schemas).toBe(1);
      expect(health.counts.grants).toBeGreaterThanOrEqual(3);
      expect(health.counts.deadLettersPending).toBe(1);
      expect(health.counts.journalHead).toBeGreaterThanOrEqual(4);
      expect(health.bindings).toEqual({ d1: true, r2: true, assets: true });
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });

  test("dead-letter endpoints record, list with status/limit filters, and retry with optional onRetry hook", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      let nowMs = Date.parse("2026-06-01T00:00:00.000Z");
      const now = () => nowMs;

      const createRes = await handleAdminRequest(
        storage,
        new Request("https://do.internal/__admin/dead-letters", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "dl-1",
            source: "schedule",
            target: "general",
            payload: { scheduleId: "s1" },
            error: "channel locked",
          }),
        }),
        { now },
      );
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        ok: true;
        deadLetter: DeadLetterRecord;
      };
      expect(created.deadLetter.id).toBe("dl-1");
      expect(created.deadLetter.attempts).toBe(1);
      expect(created.deadLetter.status).toBe("pending");

      nowMs += 1000;
      recordDeadLetter(
        storage,
        {
          id: "dl-2",
          source: "sync.github",
          target: "repo/issues#4",
          payload: '{"event":"comment"}',
          error: "rate limited",
        },
        { now },
      );

      const listPending = await handleAdminRequest(
        storage,
        new Request(
          "https://do.internal/__admin/dead-letters?status=pending&limit=1",
        ),
        { now },
      );
      expect(listPending.status).toBe(200);
      const pendingBody = (await listPending.json()) as {
        deadLetters: DeadLetterRecord[];
      };
      expect(pendingBody.deadLetters).toHaveLength(1);
      expect(pendingBody.deadLetters[0]!.id).toBe("dl-2");

      // Missing ID returns 404 dead_letter_not_found
      const missingRetry = await handleAdminRequest(
        storage,
        new Request("https://do.internal/__admin/dead-letters/nope/retry", {
          method: "POST",
        }),
        { now },
      );
      expect(missingRetry.status).toBe(404);
      expect(
        ((await missingRetry.json()) as { error: { code: string } }).error.code,
      ).toBe("dead_letter_not_found");

      // Failing async onRetry hook runs outside transactionSync and keeps status pending without leaking stack
      nowMs += 1000;
      const failedRetry = await handleAdminRequest(
        storage,
        new Request("https://do.internal/__admin/dead-letters/dl-1/retry", {
          method: "POST",
        }),
        {
          now,
          onRetry: async () => {
            await Promise.resolve();
            throw new Error("secret upstream SQL stack detail");
          },
        },
      );
      expect(failedRetry.status).toBe(502);
      const failedBody = (await failedRetry.json()) as {
        ok: false;
        error: { code: string; message: string };
        deadLetter: DeadLetterRecord;
      };
      expect(failedBody.error.code).toBe("retry_failed");
      expect(failedBody.error.message).not.toContain("SQL");
      expect(failedBody.deadLetter.attempts).toBe(2);
      expect(failedBody.deadLetter.status).toBe("pending");

      // Succeeding async onRetry hook marks status retried and increments attempts
      const retriedIds: string[] = [];
      nowMs += 1000;
      const okRetry = await handleAdminRequest(
        storage,
        new Request("https://do.internal/__admin/dead-letters/dl-1/retry", {
          method: "POST",
        }),
        {
          now,
          onRetry: async (dl) => {
            await Promise.resolve();
            retriedIds.push(dl.id);
          },
        },
      );
      expect(okRetry.status).toBe(200);
      const okBody = (await okRetry.json()) as {
        ok: true;
        deadLetter: DeadLetterRecord;
      };
      expect(retriedIds).toEqual(["dl-1"]);
      expect(okBody.deadLetter.attempts).toBe(3);
      expect(okBody.deadLetter.status).toBe("retried");

      // Default retry without hook also transitions status to retried
      const defaultRetry = await handleAdminRequest(
        storage,
        new Request("https://do.internal/__admin/dead-letters/dl-2/retry", {
          method: "POST",
        }),
        { now },
      );
      expect(defaultRetry.status).toBe(200);
      expect(
        ((await defaultRetry.json()) as { deadLetter: DeadLetterRecord })
          .deadLetter,
      ).toMatchObject({ id: "dl-2", attempts: 2, status: "retried" });

      const listAll = await handleAdminRequest(
        storage,
        new Request("https://do.internal/__admin/dead-letters?status=all"),
      );
      expect(
        ((await listAll.json()) as { deadLetters: DeadLetterRecord[] })
          .deadLetters,
      ).toHaveLength(2);
    } finally {
      storage.close();
    }
  });

  test("GET /admin/audit lists entries newest-first with action/actor filters and before/limit pagination", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      await handleAdminRequest(
        storage,
        new Request("https://do.internal/__admin/health"),
      );

      const seeded: Array<{
        action: string;
        actor: string | null;
        target: string;
        detail: string;
        createdAt: string;
      }> = [
        {
          action: "message.redacted",
          actor: "alice",
          target: "1",
          detail: '{"reason":"a"}',
          createdAt: "2026-06-01T00:00:00.000Z",
        },
        {
          action: "dead_letter.retried",
          actor: "bob",
          target: "dl-1",
          detail: '{"attempt":1}',
          createdAt: "2026-06-01T00:00:01.000Z",
        },
        {
          action: "message.redacted",
          actor: "bob",
          target: "2",
          detail: '{"reason":"b"}',
          createdAt: "2026-06-01T00:00:02.000Z",
        },
        {
          action: "message.redacted",
          actor: "alice",
          target: "3",
          detail: '{"reason":"c"}',
          createdAt: "2026-06-01T00:00:03.000Z",
        },
        {
          action: "config.updated",
          actor: "alice",
          target: "general",
          detail: "{}",
          createdAt: "2026-06-01T00:00:04.000Z",
        },
      ];
      for (const entry of seeded) {
        storage.sql.exec(
          `INSERT INTO admin_audit (action, actor, target, detail, created_at)
           VALUES (?, ?, ?, ?, ?)`,
          entry.action,
          entry.actor,
          entry.target,
          entry.detail,
          entry.createdAt,
        );
      }

      type AuditBody = {
        ok: true;
        entries: Array<{
          id: number;
          action: string;
          actor: string | null;
          target: string;
          detail: string;
          createdAt: string;
        }>;
        next: string | null;
        nextBefore: number | null;
        hasMore: boolean;
      };

      const allRes = await handleAdminRequest(
        storage,
        new Request("https://do.internal/__admin/audit"),
      );
      expect(allRes.status).toBe(200);
      const all = (await allRes.json()) as AuditBody;
      expect(all.ok).toBe(true);
      expect(all.entries.map((entry) => entry.id)).toEqual([5, 4, 3, 2, 1]);
      expect(all.entries[4]).toEqual({
        id: 1,
        ...seeded[0]!,
      });
      expect(all.hasMore).toBe(false);
      expect(all.next).toBeNull();
      expect(all.nextBefore).toBeNull();

      const byAction = (await (
        await handleAdminRequest(
          storage,
          new Request(
            "https://do.internal/__admin/audit?action=message.redacted",
          ),
        )
      ).json()) as AuditBody;
      expect(byAction.entries.map((entry) => entry.id)).toEqual([4, 3, 1]);

      const byActor = (await (
        await handleAdminRequest(
          storage,
          new Request("https://do.internal/__admin/audit?actor=alice"),
        )
      ).json()) as AuditBody;
      expect(byActor.entries.map((entry) => entry.id)).toEqual([5, 4, 1]);

      const combined = (await (
        await handleAdminRequest(
          storage,
          new Request(
            "https://do.internal/__admin/audit?action=message.redacted&actor=alice",
          ),
        )
      ).json()) as AuditBody;
      expect(combined.entries.map((entry) => entry.id)).toEqual([4, 1]);

      const page1 = (await (
        await handleAdminRequest(
          storage,
          new Request("https://do.internal/__admin/audit?limit=2"),
        )
      ).json()) as AuditBody;
      expect(page1.entries.map((entry) => entry.id)).toEqual([5, 4]);
      expect(page1.next).toBe("4");
      expect(page1.nextBefore).toBe(4);
      expect(page1.hasMore).toBe(true);

      const page2 = (await (
        await handleAdminRequest(
          storage,
          new Request("https://do.internal/__admin/audit?limit=2&before=4"),
        )
      ).json()) as AuditBody;
      expect(page2.entries.map((entry) => entry.id)).toEqual([3, 2]);
      expect(page2.next).toBe("2");
      expect(page2.hasMore).toBe(true);

      const page3 = (await (
        await handleAdminRequest(
          storage,
          new Request("https://do.internal/__admin/audit?limit=2&before=2"),
        )
      ).json()) as AuditBody;
      expect(page3.entries.map((entry) => entry.id)).toEqual([1]);
      expect(page3.next).toBeNull();
      expect(page3.nextBefore).toBeNull();
      expect(page3.hasMore).toBe(false);

      const byTimestamp = (await (
        await handleAdminRequest(
          storage,
          new Request(
            "https://do.internal/__admin/audit?before=2026-06-01T00:00:03.000Z",
          ),
        )
      ).json()) as AuditBody;
      expect(byTimestamp.entries.map((entry) => entry.id)).toEqual([3, 2, 1]);

      for (const query of [
        "limit=0",
        "limit=501",
        "limit=abc",
        "before=not-a-cursor",
      ]) {
        const bad = await handleAdminRequest(
          storage,
          new Request(`https://do.internal/__admin/audit?${query}`),
        );
        expect(bad.status).toBe(400);
        expect(
          ((await bad.json()) as { error: { code: string } }).error.code,
        ).toBe("invalid_request");
      }

      const wrongMethod = await handleAdminRequest(
        storage,
        new Request("https://do.internal/__admin/audit", { method: "POST" }),
      );
      expect(wrongMethod.status).toBe(405);
      expect(wrongMethod.headers.get("allow")).toBe("GET");
    } finally {
      storage.close();
    }
  });

  test("GET /admin/audit uses the same admin authorization on single-board and multi-board routes", async () => {
    const cluster = createInProcessCluster();
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "audit-secret",
        BOARD_URL: "https://boards.example",
      };
      const auth = {
        authorization: "Bearer audit-secret",
        "content-type": "application/json",
      };

      expect(
        (
          await worker.fetch(
            new Request("https://boards.example/admin/audit"),
            env,
          )
        ).status,
      ).toBe(401);

      expect(
        (
          await worker.fetch(
            new Request("https://boards.example/admin/audit", {
              headers: {
                authorization: "Bearer audit-secret",
                "x-board-can": "*=all",
              },
            }),
            env,
          )
        ).status,
      ).toBe(403);

      expect(
        (
          await worker.fetch(
            new Request("https://boards.example/admin/audit", {
              headers: { authorization: "Bearer audit-secret" },
            }),
            env,
          )
        ).status,
      ).toBe(200);

      const created = await worker.fetch(
        new Request("https://boards.example/boards", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ slug: "ops", title: "Ops" }),
        }),
        env,
      );
      expect(created.status).toBe(201);
      const { board: opsBoard } = (await created.json()) as {
        board: { id: string };
      };

      // Initialize schema via health, then seed one audit row.
      expect(
        (
          await worker.fetch(
            new Request("https://boards.example/boards/ops/admin/health", {
              headers: { authorization: "Bearer audit-secret" },
            }),
            env,
          )
        ).status,
      ).toBe(200);
      cluster.getBoard(opsBoard.id).storage.sql.exec(
        `INSERT INTO admin_audit (action, actor, target, detail, created_at)
         VALUES ('message.redacted', 'operator', '7', '{}', '2026-06-01T00:00:00.000Z')`,
      );

      expect(
        (
          await worker.fetch(
            new Request("https://boards.example/boards/ops/admin/audit"),
            env,
          )
        ).status,
      ).toBe(401);

      const multiRes = await worker.fetch(
        new Request("https://boards.example/boards/ops/admin/audit", {
          headers: { authorization: "Bearer audit-secret" },
        }),
        env,
      );
      expect(multiRes.status).toBe(200);
      const multiBody = (await multiRes.json()) as {
        entries: Array<{ action: string; actor: string | null }>;
      };
      expect(multiBody.entries).toHaveLength(1);
      expect(multiBody.entries[0]).toMatchObject({
        action: "message.redacted",
        actor: "operator",
      });
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });

  test("NDJSON export redacts deleted messages and import atomically restores FTS, tasks, schemas, grants, and counters idempotently", async () => {
    const sourceCluster = createInProcessCluster();
    const targetCluster = createInProcessCluster();
    try {
      const sourceWorker = createBoardWorker({
        transportFor: sourceCluster.transportFor,
        blobsFor: sourceCluster.blobsFor,
        adminFor: sourceCluster.adminFor,
      });
      const targetWorker = createBoardWorker({
        transportFor: targetCluster.transportFor,
        blobsFor: targetCluster.blobsFor,
        adminFor: targetCluster.adminFor,
      });
      const sourceEnv: BoardWorkerEnv = {
        BOARD: sourceCluster.binding,
        BOARD_TOKEN: "export-secret",
        BOARD_URL: "https://src.example",
      };
      const targetEnv: BoardWorkerEnv = {
        BOARD: targetCluster.binding,
        BOARD_TOKEN: "export-secret",
        BOARD_URL: "https://dst.example",
      };
      const auth = {
        authorization: "Bearer export-secret",
        "content-type": "application/json",
      };

      // Populate source board: live message, deleted message with secret text & label, task, custom schema, custom grant
      const livePost = await sourceWorker.fetch(
        new Request("https://src.example/messages", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            channel: "engineering",
            text: "boardwalk searchable lighthouse beacon",
            labels: { priority: "high" },
          }),
        }),
        sourceEnv,
      );
      expect(livePost.status).toBe(201);

      const secretPost = await sourceWorker.fetch(
        new Request("https://src.example/messages", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            channel: "engineering",
            text: "TOP-SECRET-SSN-999-99-9999",
            labels: { pii: "true" },
          }),
        }),
        sourceEnv,
      );
      expect(secretPost.status).toBe(201);
      const secretMsg = (await secretPost.json()) as {
        message: { id: string };
      };

      const delRes = await sourceWorker.fetch(
        new Request(
          `https://src.example/messages/${secretMsg.message.id}/delete`,
          {
            method: "POST",
            headers: auth,
            body: "{}",
          },
        ),
        sourceEnv,
      );
      expect(delRes.status).toBe(200);

      const taskRes = await sourceWorker.fetch(
        new Request("https://src.example/tasks", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            channel: "engineering",
            text: "ship ndjson restore",
          }),
        }),
        sourceEnv,
      );
      expect(taskRes.status).toBe(201);

      const schemaRes = await sourceWorker.fetch(
        new Request("https://src.example/schemas", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            name: "release",
            version: 1,
            schema: { type: "object", properties: { tag: { type: "string" } } },
          }),
        }),
        sourceEnv,
      );
      expect(schemaRes.status).toBe(200);

      const grantRes = await sourceWorker.fetch(
        new Request("https://src.example/grants", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            principals: [{ kind: "github", repository: "acme/boardwalk" }],
            can: { engineering: ["read"] },
          }),
        }),
        sourceEnv,
      );
      expect(grantRes.status).toBe(200);

      // Export NDJSON from source board
      const exportRes = await sourceWorker.fetch(
        new Request("https://src.example/admin/export", {
          headers: { authorization: "Bearer export-secret" },
        }),
        sourceEnv,
      );
      expect(exportRes.status).toBe(200);
      expect(exportRes.headers.get("content-type")).toBe(
        "application/x-ndjson; charset=utf-8",
      );
      const ndjson = await exportRes.text();

      // Deleted message content and labels must NOT appear in export
      expect(ndjson).not.toContain("TOP-SECRET-SSN");
      expect(ndjson).not.toContain('"pii"');
      expect(ndjson).toContain("lighthouse beacon");

      const lines = ndjson.trim().split("\n");
      const types = lines.map(
        (line) => (JSON.parse(line) as { type: string }).type,
      );
      expect(types).toContain("channel");
      expect(types).toContain("message");
      expect(types).toContain("task");
      expect(types).toContain("schema");
      expect(types).toContain("grant");

      // Invalid NDJSON is rejected atomically with 400 and writes zero rows
      const badImport = await targetWorker.fetch(
        new Request("https://dst.example/admin/import", {
          method: "POST",
          headers: {
            authorization: "Bearer export-secret",
            "content-type": "application/x-ndjson",
          },
          body: `${lines[0]}\n{not valid json\n`,
        }),
        targetEnv,
      );
      expect(badImport.status).toBe(400);
      expect(
        targetCluster
          .getBoard("general")
          .storage.sql.exec("SELECT COUNT(*) AS n FROM channels")
          .toArray()[0]?.n,
      ).toBe(0);

      // Oversized import is rejected with 413
      const tooLarge = await handleAdminRequest(
        targetCluster.getBoard("general").storage,
        new Request("https://do.internal/__admin/import", {
          method: "POST",
          headers: {
            "content-type": "application/x-ndjson",
            "content-length": String(ADMIN_IMPORT_BYTES_MAX + 1),
          },
          body: "",
        }),
      );
      expect(tooLarge.status).toBe(413);

      // Valid import into target board succeeds
      const importRes = await targetWorker.fetch(
        new Request("https://dst.example/admin/import", {
          method: "POST",
          headers: {
            authorization: "Bearer export-secret",
            "content-type": "application/x-ndjson",
          },
          body: ndjson,
        }),
        targetEnv,
      );
      expect(importRes.status).toBe(200);
      const importBody = (await importRes.json()) as AdminImportResult;
      expect(importBody.ok).toBe(true);
      expect(importBody.imported.channels).toBe(1);
      expect(importBody.imported.messages).toBe(3);
      expect(importBody.imported.tasks).toBe(1);
      expect(importBody.imported.schemas).toBe(1);
      // Target board had only untouched seeded default grants g1..g3 while backup carries custom g4,
      // so the seeded defaults are replaced with the backup's full grant set cleanly.
      expect(importBody.imported.grants).toBe(4);
      expect(importBody.imported.attachments).toBe(0);
      expect(importBody.skipped).toBe(0);

      // Re-importing the exact same NDJSON is completely idempotent
      const reimportRes = await targetWorker.fetch(
        new Request("https://dst.example/admin/import", {
          method: "POST",
          headers: {
            authorization: "Bearer export-secret",
            "content-type": "application/x-ndjson",
          },
          body: ndjson,
        }),
        targetEnv,
      );
      expect(reimportRes.status).toBe(200);
      const reimportBody = (await reimportRes.json()) as AdminImportResult;
      expect(reimportBody.imported).toEqual({
        channels: 0,
        messages: 0,
        tasks: 0,
        schemas: 0,
        grants: 0,
        attachments: 0,
      });
      expect(reimportBody.skipped).toBe(lines.length);

      // Full-text search works on imported messages (messages_fts populated!)
      const searchRes = await targetWorker.fetch(
        new Request(
          "https://dst.example/threads?channel=engineering&text=lighthouse",
          {
            headers: { authorization: "Bearer export-secret" },
          },
        ),
        targetEnv,
      );
      expect(searchRes.status).toBe(200);
      const searchBody = (await searchRes.json()) as {
        threads: Array<{ message: { text: string } }>;
      };
      expect(searchBody.threads.map((t) => t.message.text)).toContain(
        "boardwalk searchable lighthouse beacon",
      );

      // Counters were advanced so new messages and grants never collide with imported IDs
      const afterPost = await targetWorker.fetch(
        new Request("https://dst.example/messages", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            channel: "engineering",
            text: "after import",
          }),
        }),
        targetEnv,
      );
      expect(afterPost.status).toBe(201);
      const afterMsg = (await afterPost.json()) as { message: { id: string } };
      expect(Number(afterMsg.message.id)).toBeGreaterThan(3);

      const afterGrant = await targetWorker.fetch(
        new Request("https://dst.example/grants", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            principals: [{ kind: "github", repository: "acme/docs" }],
            can: { public: ["read"] },
          }),
        }),
        targetEnv,
      );
      expect(afterGrant.status).toBe(200);
    } finally {
      sourceCluster.closeAll();
      targetCluster.closeAll();
    }
  });

  test("POST /admin/messages/:id/redact irreversibly scrubs message, removes FTS/attachments/R2 blobs, and appends audit journal", async () => {
    const cluster = createInProcessCluster();
    try {
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "redact-secret",
        BOARD_URL: "https://boards.example",
      };
      const auth = {
        authorization: "Bearer redact-secret",
        "content-type": "application/json",
      };

      // Upload an attachment and post a message referencing it
      const uploadRes = await worker.fetch(
        new Request("https://boards.example/attachments", {
          method: "POST",
          headers: {
            authorization: "Bearer redact-secret",
            "content-type": "text/plain",
            "x-board-filename": "sensitive.txt",
          },
          body: "private customer payload",
        }),
        env,
      );
      expect(uploadRes.status).toBe(201);
      const uploaded = (await uploadRes.json()) as {
        attachment: { id: string };
      };

      const postRes = await worker.fetch(
        new Request("https://boards.example/messages", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            channel: "support",
            text: "Customer API key: sk_live_secret_token",
            labels: { ticket: "T-123" },
            attachments: [uploaded.attachment.id],
          }),
        }),
        env,
      );
      expect(postRes.status).toBe(201);
      const posted = (
        (await postRes.json()) as { message: { id: string; thread: string } }
      ).message;

      // Verify blob exists before redaction
      const blobs = cluster.getBoard("general").blobs;
      expect(await blobs.head(dataKey(uploaded.attachment.id))).not.toBeNull();

      // Missing message returns 404 message_not_found
      const missingRes = await worker.fetch(
        new Request("https://boards.example/admin/messages/9999/redact", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ reason: "nope" }),
        }),
        env,
      );
      expect(missingRes.status).toBe(404);
      expect(
        ((await missingRes.json()) as { error: { code: string } }).error.code,
      ).toBe("message_not_found");

      // Redact the posted message
      const redactRes = await worker.fetch(
        new Request(
          `https://boards.example/admin/messages/${posted.id}/redact`,
          {
            method: "POST",
            headers: auth,
            body: JSON.stringify({ reason: "gdpr erasure request" }),
          },
        ),
        env,
      );
      expect(redactRes.status).toBe(200);
      expect(await redactRes.json()).toEqual({
        ok: true,
        id: posted.id,
        redacted: true,
      });

      // Verify SQLite row is irreversibly scrubbed (including origin = NULL)
      const storage = cluster.getBoard("general").storage;
      const row = storage.sql
        .exec(
          "SELECT text, labels, reactions, origin, deleted, version, revision FROM messages WHERE id = ?",
          Number(posted.id),
        )
        .toArray()[0];
      expect(row).toEqual({
        text: "",
        labels: "{}",
        reactions: "{}",
        origin: null,
        deleted: 1,
        version: 2,
        revision: 2,
      });

      // Verify FTS, message_attachments, and orphaned attachments metadata row are removed
      expect(
        storage.sql
          .exec(
            "SELECT COUNT(*) AS n FROM messages_fts WHERE rowid = ?",
            Number(posted.id),
          )
          .toArray()[0]?.n,
      ).toBe(0);
      expect(
        storage.sql
          .exec(
            "SELECT COUNT(*) AS n FROM message_attachments WHERE message_id = ?",
            Number(posted.id),
          )
          .toArray()[0]?.n,
      ).toBe(0);
      expect(
        storage.sql
          .exec(
            "SELECT COUNT(*) AS n FROM attachments WHERE id = ?",
            uploaded.attachment.id,
          )
          .toArray()[0]?.n,
      ).toBe(0);

      // Verify existing journal rows targeting this message had plaintext scrubbed
      const journalRows = storage.sql
        .exec("SELECT type, payload FROM journal")
        .toArray();
      expect(journalRows.some((r) => r.type === "message.redacted")).toBe(
        false,
      );
      for (const j of journalRows) {
        expect(String(j.payload)).not.toContain("sk_live_secret_token");
        expect(String(j.payload)).not.toContain("T-123");
      }

      // Verify R2 blob was deleted best-effort
      expect(await blobs.head(dataKey(uploaded.attachment.id))).toBeNull();

      // Verify audit entry was recorded in dedicated admin_audit table
      const auditRow = storage.sql
        .exec(
          "SELECT action, actor, target, detail FROM admin_audit WHERE action = 'message.redacted' ORDER BY id DESC LIMIT 1",
        )
        .toArray()[0];
      expect(auditRow).toBeDefined();
      expect(auditRow?.action).toBe("message.redacted");
      expect(auditRow?.actor).toBe("vercel:user:operator");
      expect(auditRow?.target).toBe(posted.id);
      expect(JSON.parse(String(auditRow?.detail))).toEqual({
        id: Number(posted.id),
        thread: Number(posted.thread),
        reason: "gdpr erasure request",
      });
    } finally {
      cluster.closeAll();
    }
  });

  test("POST /admin/messages/:id/redact scrubs protocol label and reaction journal payloads", async () => {
    const storage = new ShimStorage(":memory:");
    const store = new BoardStore(storage);
    const author: AuthorBlob = {
      by: { actor: "ada", principal: "prj_1", profile: null },
      view: { kind: "person", handle: "ada", name: "Ada", avatar: null },
    };
    try {
      const posted = store.post({
        channel: "dev",
        text: "body text",
        labels: { "secret-label-name": "secret-label-value" },
        author,
      });
      if (!posted.ok) throw new Error("fixture post failed");
      const id = posted.value.id;
      expect(
        store.setLabels(id, {
          set: { "secret-set-name": "secret-set-value" },
          unset: ["secret-unset-name"],
          actor: "ada",
          by: author.by,
        }),
      ).toMatchObject({ ok: true });
      expect(
        store.react(id, {
          emoji: "secret-emoji",
          actor: "ada",
          by: author.by,
          from: "slack:secret-source",
        }),
      ).toMatchObject({ ok: true });

      const res = await handleAdminRequest(
        storage,
        new Request(`https://do.internal/__admin/messages/${id}/redact`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: "gdpr" }),
        }),
      );
      expect(res.status).toBe(200);

      const rows = storage.sql
        .exec("SELECT type, payload FROM journal ORDER BY seq")
        .toArray();
      const serialized = JSON.stringify(rows);
      expect(serialized).not.toContain("secret-label-value");
      expect(serialized).not.toContain("secret-label-name");
      expect(serialized).not.toContain("secret-set-value");
      expect(serialized).not.toContain("secret-set-name");
      expect(serialized).not.toContain("secret-unset-name");
      expect(serialized).not.toContain("secret-emoji");
      expect(serialized).not.toContain("slack:secret-source");

      const redactedBy = { actor: "", principal: "", profile: null };
      const labels = rows.find((row) => row.type === "labels.changed");
      expect(JSON.parse(String(labels?.payload))).toEqual({
        id: Number(id),
        thread: id,
        set: {},
        unset: [],
        by: redactedBy,
      });
      const reaction = rows.find((row) => row.type === "reaction.added");
      expect(JSON.parse(String(reaction?.payload))).toEqual({
        id: Number(id),
        thread: id,
        emoji: "",
        by: redactedBy,
        from: null,
      });
      const postedRow = rows.find((row) => row.type === "message.posted");
      expect(JSON.parse(String(postedRow?.payload))).toMatchObject({
        labels: {},
        by: redactedBy,
        from: null,
      });
    } finally {
      store.close();
    }
  });

  test("runRetentionGc and Worker scheduled() cron prune expired/old rows across default and D1 boards", async () => {
    const baseMs = Date.parse("2026-07-01T00:00:00.000Z");
    const dayMs = 24 * 60 * 60 * 1000;
    const cluster = createInProcessCluster({ now: () => baseMs });
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
        now: () => baseMs,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "gc-secret",
        BOARD_URL: "https://boards.example",
      };

      // Register a second board in D1
      const created = await worker.fetch(
        new Request("https://boards.example/boards", {
          method: "POST",
          headers: {
            authorization: "Bearer gc-secret",
            "content-type": "application/json",
          },
          body: JSON.stringify({ slug: "beta", title: "Beta" }),
        }),
        env,
      );
      expect(created.status).toBe(201);
      const { board: betaBoard } = (await created.json()) as {
        board: { id: string };
      };

      const seedBoardForGc = (name: string) => {
        const storage = cluster.getBoard(name).storage;
        const attachments = new AttachmentsStore(storage, {
          now: () => new Date(baseMs - 10 * dayMs).toISOString(),
        });
        // 1 expired ticket, 1 active ticket
        attachments.createTicket({
          id: "t-expired",
          token: "tok-1",
          name: "old.bin",
          type: "application/octet-stream",
          size: 10,
          sha256: null,
          uploadedBy: "u1",
          expiresAt: new Date(baseMs - 1000).toISOString(),
        });
        attachments.createTicket({
          id: "t-valid",
          token: "tok-2",
          name: "new.bin",
          type: "application/octet-stream",
          size: 10,
          sha256: null,
          uploadedBy: "u1",
          expiresAt: new Date(baseMs + 60_000).toISOString(),
        });

        // 1 old acked inbox event, 1 recent acked, 1 old unacked
        storage.sql.exec(
          `INSERT INTO inbox_events
             (id, owner, key, dedupe, thread, arrival, event, raw, lease_until, acked, attempt, created_at)
           VALUES
             ('ib-old-ack', 'o', 'k', 'd1', 't', 1, '{}', NULL, NULL, 1, 1, ?),
             ('ib-new-ack', 'o', 'k', 'd2', 't', 2, '{}', NULL, NULL, 1, 1, ?),
             ('ib-old-open', 'o', 'k', 'd3', 't', 3, '{}', NULL, NULL, 0, 0, ?)`,
          new Date(baseMs - 8 * dayMs).toISOString(),
          new Date(baseMs - 2 * dayMs).toISOString(),
          new Date(baseMs - 20 * dayMs).toISOString(),
        );

        // 1 old acked watcher match, 1 recent acked, 1 old unacked
        storage.sql.exec(
          `INSERT INTO watcher_matches (watcher, seq, lease_until, acked, created_at)
           VALUES
             ('w1', 1, NULL, 1, ?),
             ('w1', 2, NULL, 1, ?),
             ('w1', 3, NULL, 0, ?)`,
          new Date(baseMs - 9 * dayMs).toISOString(),
          new Date(baseMs - 1 * dayMs).toISOString(),
          new Date(baseMs - 15 * dayMs).toISOString(),
        );

        // 1 old retried dead letter, 1 old pending dead letter, 1 recent retried dead letter
        storage.sql.exec(
          `INSERT INTO dead_letters
             (id, source, target, payload, error, attempts, status, last_attempt_at, created_at)
           VALUES
             ('dl-old-retried', 'sync', 't', '{}', 'err', 2, 'retried', ?, ?),
             ('dl-old-pending', 'sync', 't', '{}', 'err', 1, 'pending', ?, ?),
             ('dl-new-retried', 'sync', 't', '{}', 'err', 2, 'retried', ?, ?)`,
          new Date(baseMs - 31 * dayMs).toISOString(),
          new Date(baseMs - 35 * dayMs).toISOString(),
          new Date(baseMs - 40 * dayMs).toISOString(),
          new Date(baseMs - 40 * dayMs).toISOString(),
          new Date(baseMs - 5 * dayMs).toISOString(),
          new Date(baseMs - 35 * dayMs).toISOString(),
        );
      };

      // Verify direct POST /admin/gc on default board first
      seedBoardForGc("general");
      const gcRes = await worker.fetch(
        new Request("https://boards.example/admin/gc", {
          method: "POST",
          headers: {
            authorization: "Bearer gc-secret",
            "content-type": "application/json",
          },
          body: "{}",
        }),
        env,
      );
      expect(gcRes.status).toBe(200);
      const gcBody = (await gcRes.json()) as RetentionGcResult;
      expect(gcBody).toEqual({
        ok: true,
        pruned: {
          uploadTickets: 1,
          inboxEvents: 1,
          watcherMatches: 1,
          deadLetters: 1,
        },
      });

      // Re-seed both default and D1-registered beta board and trigger scheduled() cron
      const directResult = await runRetentionGc(
        cluster.getBoard("general").storage,
        {
          nowMs: baseMs,
        },
      );
      expect(directResult.pruned).toEqual({
        uploadTickets: 0,
        inboxEvents: 0,
        watcherMatches: 0,
        deadLetters: 0,
      });

      seedBoardForGc(betaBoard.id);
      await worker.scheduled({ cron: "0 3 * * *", scheduledTime: baseMs }, env);

      const betaStorage = cluster.getBoard(betaBoard.id).storage;
      expect(
        betaStorage.sql
          .exec("SELECT id FROM upload_tickets")
          .toArray()
          .map((r) => r.id),
      ).toEqual(["t-valid"]);
      expect(
        betaStorage.sql
          .exec("SELECT id FROM inbox_events ORDER BY id")
          .toArray()
          .map((r) => r.id),
      ).toEqual(["ib-new-ack", "ib-old-open"]);
      expect(
        betaStorage.sql
          .exec("SELECT seq FROM watcher_matches ORDER BY seq")
          .toArray()
          .map((r) => r.seq),
      ).toEqual([2, 3]);
      expect(
        betaStorage.sql
          .exec("SELECT id FROM dead_letters ORDER BY id")
          .toArray()
          .map((r) => r.id),
      ).toEqual(["dl-new-retried", "dl-old-pending"]);
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });

  test("blocks cross-origin cookie-authenticated admin mutations (CSRF), legacy x-board-scope, non-JSON control POSTs, and oversized control bodies", async () => {
    const encoder = new TextEncoder();
    const b64u = (bytes: Uint8Array): string => {
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary)
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
    };
    const pair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey(
      "jwk",
      pair.publicKey,
    )) as JsonWebKey;
    const sign = async (payload: Record<string, unknown>): Promise<string> => {
      const h = b64u(
        encoder.encode(JSON.stringify({ alg: "RS256", kid: "k-csrf" })),
      );
      const p = b64u(encoder.encode(JSON.stringify(payload)));
      const sig = new Uint8Array(
        await crypto.subtle.sign(
          "RSASSA-PKCS1-v1_5",
          pair.privateKey,
          encoder.encode(`${h}.${p}`),
        ),
      );
      return `${h}.${p}.${b64u(sig)}`;
    };

    const nowMs = Date.now();
    const cookieJwt = await sign({
      iss: "https://acme.cloudflareaccess.com",
      aud: ["aud-admin-csrf"],
      sub: "u-admin",
      email: "admin@acme.test",
      exp: Math.floor(nowMs / 1000) + 600,
    });

    const cluster = createInProcessCluster({ now: () => nowMs });
    const d1 = new ShimD1Database(":memory:");
    try {
      await applyDirectoryMigrations(d1);
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
        jwksFetch: (async () =>
          Response.json({
            keys: [{ ...jwk, kid: "k-csrf", use: "sig", alg: "RS256" }],
          })) as unknown as typeof globalThis.fetch,
        now: () => nowMs,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARDS_DB: d1,
        BOARD_TOKEN: "csrf-bearer-token",
        BOARD_URL: "https://boards.example",
        CF_ACCESS_TEAM_DOMAIN: "acme.cloudflareaccess.com",
        CF_ACCESS_AUD: "aud-admin-csrf",
      };

      expect(
        (
          await worker.fetch(
            new Request("https://boards.example/boards", {
              method: "POST",
              headers: {
                authorization: "Bearer csrf-bearer-token",
                "content-type": "application/json",
              },
              body: JSON.stringify({ slug: "sec", title: "Sec" }),
            }),
            env,
          )
        ).status,
      ).toBe(201);

      // Cross-origin cookie-authenticated POST to /admin/import (text/plain) -> 403 forbidden
      const crossImport = await worker.fetch(
        new Request("https://boards.example/admin/import", {
          method: "POST",
          headers: {
            cookie: `CF_Authorization=${cookieJwt}`,
            origin: "https://evil.example",
            "sec-fetch-site": "cross-site",
            "content-type": "text/plain",
          },
          body: "",
        }),
        env,
      );
      expect(crossImport.status).toBe(403);
      expect(
        ((await crossImport.json()) as { error: { code: string } }).error.code,
      ).toBe("forbidden");

      // Missing Origin on cookie-authenticated POST to /admin/messages/1/redact -> 403 forbidden
      const noOriginRedact = await worker.fetch(
        new Request("https://boards.example/admin/messages/1/redact", {
          method: "POST",
          headers: {
            cookie: `CF_Authorization=${cookieJwt}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ reason: "csrf" }),
        }),
        env,
      );
      expect(noOriginRedact.status).toBe(403);

      // Cross-origin cookie-authenticated POST on multi-board /boards/sec/admin/gc -> 403 forbidden
      const crossMultiGc = await worker.fetch(
        new Request("https://boards.example/boards/sec/admin/gc", {
          method: "POST",
          headers: {
            cookie: `CF_Authorization=${cookieJwt}`,
            origin: "https://evil.example",
            "content-type": "application/json",
          },
          body: "{}",
        }),
        env,
      );
      expect(crossMultiGc.status).toBe(403);

      // Same-origin cookie-authenticated POST succeeds
      const sameOriginGc = await worker.fetch(
        new Request("https://boards.example/admin/gc", {
          method: "POST",
          headers: {
            cookie: `CF_Authorization=${cookieJwt}`,
            origin: "https://boards.example",
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: "{}",
        }),
        env,
      );
      expect(sameOriginGc.status).toBe(200);

      // Legacy x-board-scope header is refused on both root and multi-board /admin/*
      for (const path of ["/admin/health", "/boards/sec/admin/health"]) {
        const scoped = await worker.fetch(
          new Request(`https://boards.example${path}`, {
            headers: {
              authorization: "Bearer csrf-bearer-token",
              "x-board-scope": "general=read",
            },
          }),
          env,
        );
        expect(scoped.status).toBe(403);
      }

      // Non-JSON content-type on JSON control POST returns 415 unsupported_media_type
      const nonJsonControl = await worker.fetch(
        new Request("https://boards.example/admin/dead-letters", {
          method: "POST",
          headers: {
            authorization: "Bearer csrf-bearer-token",
            "content-type": "text/plain",
          },
          body: '{"source":"s","target":"t","error":"e"}',
        }),
        env,
      );
      expect(nonJsonControl.status).toBe(415);

      // Control POST exceeding 256 KB returns 413 too_large
      const oversizedControl = await worker.fetch(
        new Request("https://boards.example/admin/dead-letters", {
          method: "POST",
          headers: {
            authorization: "Bearer csrf-bearer-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            source: "s",
            target: "t",
            error: "e",
            payload: "x".repeat(ADMIN_CONTROL_BYTES_MAX + 1024),
          }),
        }),
        env,
      );
      expect(oversizedControl.status).toBe(413);
    } finally {
      d1.close();
      cluster.closeAll();
    }
  });

  test("redacting a claimed task cancels it, drops the claim, and wakes a held feed", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const backend = createBackend({ storage });
      const operator: SelfCaller = {
        self: null,
        origin: { via: { kind: "client", name: null } },
      };
      const signal = new AbortController().signal;
      const { task } = await backend.createTask(
        operator,
        { channel: "ops", text: "rotate secret_xyz" },
        signal,
      );
      const { claim } = await backend.claimTask(
        operator,
        { id: task.id, lease: 600 },
        signal,
      );
      const { cursor } = await backend.events(operator, {}, signal);
      const held = backend.events(
        operator,
        { after: cursor, wait: 10 },
        signal,
      );
      await Bun.sleep(20);

      const redact = () =>
        handleAdminRequest(
          storage,
          new Request(
            `https://do.internal/__admin/messages/${task.id}/redact`,
            { method: "POST" },
          ),
          { store: boardStoreFor(backend) },
        );
      const startedAt = Date.now();
      expect((await redact()).status).toBe(200);
      const page = await held;
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      expect(page.events.map((event) => event.type)).toEqual([
        "task.canceled",
        "message.deleted",
      ]);

      expect(
        storage.sql
          .exec(
            "SELECT state, claim_token, claim_holder FROM task_state WHERE message_id = ?",
            Number(task.id),
          )
          .toArray()[0],
      ).toEqual({ state: "canceled", claim_token: null, claim_holder: null });
      // The worker that held it cannot write a result onto the redacted message.
      await expect(
        backend.completeTask(
          operator,
          {
            id: task.id,
            epoch: claim.epoch,
            token: claim.token,
            result: "secret_xyz rotated",
          },
          signal,
        ),
      ).rejects.toMatchObject({ status: 404 });

      // Redacting again is allowed and tells the feed nothing new.
      expect((await redact()).status).toBe(200);
      const after = await backend.events(
        operator,
        { after: page.cursor },
        signal,
      );
      expect(after.events).toEqual([]);
    } finally {
      storage.close();
    }
  });

  test("redaction preserves attachments referenced by pending schedules and scrubs task_state.data", async () => {
    const cluster = createInProcessCluster();
    try {
      const worker = createBoardWorker({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
      });
      const env: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "sched-secret",
        BOARD_URL: "https://boards.example",
      };
      const auth = {
        authorization: "Bearer sched-secret",
        "content-type": "application/json",
      };

      // Upload a shared attachment
      const uploadRes = await worker.fetch(
        new Request("https://boards.example/attachments", {
          method: "POST",
          headers: {
            authorization: "Bearer sched-secret",
            "content-type": "text/plain",
            "x-board-filename": "shared.txt",
          },
          body: "shared schedule payload",
        }),
        env,
      );
      expect(uploadRes.status).toBe(201);
      const attId = ((await uploadRes.json()) as { attachment: { id: string } })
        .attachment.id;

      // Create a task message carrying the attachment and sensitive task result data
      const taskRes = await worker.fetch(
        new Request("https://boards.example/tasks", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            channel: "ops",
            text: "Sensitive task secret_xyz",
            attachments: [attId],
          }),
        }),
        env,
      );
      expect(taskRes.status).toBe(201);
      const taskBody = (await taskRes.json()) as {
        task?: { id: string };
        message?: { id: string };
      };
      const taskId = taskBody.task?.id ?? taskBody.message?.id ?? "";
      expect(taskId).not.toBe("");

      // Plant sensitive result in task_state.data and a pending schedule referencing the same attachment
      const storage = cluster.getBoard("general").storage;
      storage.sql.exec(
        "UPDATE task_state SET data = ? WHERE message_id = ?",
        JSON.stringify({
          owner: "vercel:user:operator",
          result: "secret_task_output",
          reason: "secret_reason",
        }),
        Number(taskId),
      );
      storage.sql.exec(
        `INSERT INTO schedules
           (id, nonce, channel, re, text, labels, no_sync, attachments, first_ms, every_ms,
            until_ms, times, sent, next_ms, last_msg_id, canceled_json, as_json, created_at)
         VALUES (1, 'n1', 'ops', NULL, 'scheduled reminder', '{}', 0, ?, ?, NULL, NULL, NULL, 0, ?, NULL, NULL, '{}', ?)`,
        JSON.stringify([
          { id: attId, name: "shared.txt", type: "text/plain", size: 23 },
        ]),
        Date.now() + 60_000,
        Date.now() + 60_000,
        new Date().toISOString(),
      );

      // Redact the task message
      const redactRes = await worker.fetch(
        new Request(`https://boards.example/admin/messages/${taskId}/redact`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ reason: "erasure" }),
        }),
        env,
      );
      expect(redactRes.status).toBe(200);

      // Task data sensitive fields were scrubbed while structural owner remains
      const taskRow = storage.sql
        .exec(
          "SELECT data FROM task_state WHERE message_id = ?",
          Number(taskId),
        )
        .toArray()[0];
      const parsedTaskData = JSON.parse(String(taskRow?.data)) as Record<
        string,
        unknown
      >;
      expect(parsedTaskData.result).toBeUndefined();
      expect(parsedTaskData.reason).toBeUndefined();
      expect(parsedTaskData.owner).toBe("vercel:user:operator");

      // Attachment metadata row AND R2 blob are preserved because pending schedule still references it
      expect(
        storage.sql
          .exec("SELECT COUNT(*) AS n FROM attachments WHERE id = ?", attId)
          .toArray()[0]?.n,
      ).toBe(1);
      expect(
        await cluster.getBoard("general").blobs.head(dataKey(attId)),
      ).not.toBeNull();
    } finally {
      cluster.closeAll();
    }
  });

  test("import validates grants/schemas/messages strictly, replaces untouched default grants, restores attachments, and reconciles channel counts", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const validAuthor = JSON.stringify({
        by: {
          actor: "vercel:user:op",
          principal: "vercel:user:op",
          profile: null,
        },
        view: { kind: "person", handle: "op", name: "op", avatar: null },
      });

      // Reject invalid grant.can, invalid grant.principals, built-in schema, mismatched schema id, malformed message author/labels/reactions
      const invalidLines = [
        JSON.stringify({
          type: "grant",
          data: {
            id: 1,
            principals: [{ kind: "all-users" }],
            can: { "*": ["not_a_real_permission"] },
            by: null,
            at: null,
          },
        }),
        JSON.stringify({
          type: "grant",
          data: {
            id: 1,
            principals: [{ kind: "bogus" }],
            can: { "*": "all" },
            by: null,
            at: null,
          },
        }),
        JSON.stringify({
          type: "schema",
          data: {
            id: "wrong@2",
            name: "custom",
            version: 1,
            description: null,
            schema: { type: "object" },
            by: "op",
            created_at: "2026-01-01T00:00:00.000Z",
          },
        }),
        JSON.stringify({
          type: "schema",
          data: {
            id: "git-commit@1",
            name: "git-commit",
            version: 1,
            description: null,
            schema: { type: "object" },
            by: "op",
            created_at: "2026-01-01T00:00:00.000Z",
          },
        }),
        JSON.stringify({
          type: "message",
          data: {
            id: 1,
            channel: "general",
            thread: 1,
            author: JSON.stringify({ invalid: true }),
            text: "hi",
            labels: "{}",
            reactions: "{}",
            created_at: "2026-01-01T00:00:00.000Z",
          },
        }),
        JSON.stringify({
          type: "message",
          data: {
            id: 1,
            channel: "general",
            thread: 1,
            author: validAuthor,
            text: "hi",
            labels: JSON.stringify({ k: 123 }),
            reactions: "{}",
            created_at: "2026-01-01T00:00:00.000Z",
          },
        }),
        JSON.stringify({
          type: "message",
          data: {
            id: 1,
            channel: "general",
            thread: 1,
            author: validAuthor,
            text: "hi",
            labels: "{}",
            reactions: JSON.stringify({ "👍": "not-an-array" }),
            created_at: "2026-01-01T00:00:00.000Z",
          },
        }),
      ];

      for (const badLine of invalidLines) {
        const res = await handleAdminRequest(
          storage,
          new Request("https://do.internal/__admin/import", {
            method: "POST",
            headers: { "content-type": "application/x-ndjson" },
            body: `${badLine}\n`,
          }),
        );
        expect(res.status).toBe(400);
        expect(
          ((await res.json()) as { error: { code: string } }).error.code,
        ).toBe("invalid_request");
      }

      // Import messages WITHOUT channel records + attachment record + modified grant g1 replacing untouched defaults
      // First seed untouched defaults via backend initialization
      const backend = createBackend({ storage });
      await backend.trust!.grants();

      const ndjson = [
        JSON.stringify({
          type: "message",
          data: {
            id: 10,
            channel: "imported-ch",
            thread: 10,
            parent: null,
            after: null,
            client: null,
            author: validAuthor,
            text: "root msg",
            labels: "{}",
            reactions: "{}",
            origin: null,
            from_key: null,
            no_sync: 0,
            version: 1,
            revision: 1,
            deleted: 0,
            edited_at: null,
            created_at: "2026-01-01T00:00:00.000Z",
          },
        }),
        JSON.stringify({
          type: "message",
          data: {
            id: 11,
            channel: "imported-ch",
            thread: 10,
            parent: 10,
            after: null,
            client: null,
            author: validAuthor,
            text: "reply msg",
            labels: "{}",
            reactions: "{}",
            origin: null,
            from_key: null,
            no_sync: 0,
            version: 1,
            revision: 1,
            deleted: 0,
            edited_at: null,
            created_at: "2026-01-01T00:00:01.000Z",
          },
        }),
        JSON.stringify({
          type: "attachment",
          data: {
            id: "att_abc123",
            name: "doc.pdf",
            type: "application/pdf",
            size: 1024,
            sha256: null,
            uploaded_by: "vercel:user:op",
            created_at: "2026-01-01T00:00:00.000Z",
          },
        }),
        JSON.stringify({
          type: "grant",
          data: {
            id: 1,
            principals: [{ kind: "all-users" }],
            can: { "*": ["read", "manage"] },
            by: "vercel:user:op",
            at: "2026-01-01T00:00:00.000Z",
          },
        }),
      ].join("\n");

      const importRes = await handleAdminRequest(
        storage,
        new Request("https://do.internal/__admin/import", {
          method: "POST",
          headers: { "content-type": "application/x-ndjson" },
          body: `${ndjson}\n`,
        }),
      );
      expect(importRes.status).toBe(200);
      const body = (await importRes.json()) as AdminImportResult;
      expect(body.imported).toEqual({
        channels: 0,
        messages: 2,
        tasks: 0,
        schemas: 0,
        grants: 1,
        attachments: 1,
      });

      // Channel counts reconciled accurately from imported messages
      const chRow = storage.sql
        .exec(
          "SELECT path, messages, threads, last_index FROM channels WHERE path = 'imported-ch'",
        )
        .toArray()[0];
      expect(chRow).toEqual({
        path: "imported-ch",
        messages: 2,
        threads: 1,
        last_index: 11,
      });

      // Seeded defaults (g1..g3) were replaced by the backup's single modified g1
      const grantRows = storage.sql
        .exec("SELECT id, can FROM grants ORDER BY id ASC")
        .toArray();
      expect(grantRows).toEqual([
        { id: 1, can: JSON.stringify({ "*": ["read", "manage"] }) },
      ]);

      // Attachment exported back out in streaming NDJSON export
      const expRes = await handleAdminRequest(
        storage,
        new Request("https://do.internal/__admin/export"),
      );
      expect(expRes.status).toBe(200);
      const exported = await expRes.text();
      expect(exported).toContain('"type":"attachment"');
      expect(exported).toContain('"id":"att_abc123"');
    } finally {
      storage.close();
    }
  });

  test("duplicate dead-letter ID returns 409 conflict, GC bounds retentionMs & cleans expired upload blobs, and scheduled() survives D1 errors", async () => {
    const storage = new ShimStorage(":memory:");
    const blobs = new MemoryBlobStore();
    try {
      recordDeadLetter(storage, {
        id: "dup-1",
        source: "sync",
        target: "ch",
        payload: {},
        error: "err",
      });
      const dupRes = await handleAdminRequest(
        storage,
        new Request("https://do.internal/__admin/dead-letters", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "dup-1",
            source: "sync",
            target: "ch",
            payload: {},
            error: "err2",
          }),
        }),
      );
      expect(dupRes.status).toBe(409);
      expect(
        ((await dupRes.json()) as { error: { code: string } }).error.code,
      ).toBe("conflict");

      // Out-of-range retentionMs returns 400 invalid_request instead of RangeError 500
      const badRetention = await handleAdminRequest(
        storage,
        new Request("https://do.internal/__admin/gc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ inboxRetentionMs: MAX_RETENTION_MS + 1 }),
        }),
      );
      expect(badRetention.status).toBe(400);
      expect(
        ((await badRetention.json()) as { error: { code: string } }).error.code,
      ).toBe("invalid_request");

      // Expired unfinalized upload ticket has its R2 blob deleted by runRetentionGc,
      // while finalized attachment blob is preserved.
      const baseMs = Date.parse("2026-08-01T00:00:00.000Z");
      const attachments = new AttachmentsStore(storage, {
        now: () => new Date(baseMs - 10_000).toISOString(),
      });
      attachments.createTicket({
        id: "orphan-ticket",
        token: "tok",
        name: "orphan.bin",
        type: "application/octet-stream",
        size: 4,
        sha256: null,
        uploadedBy: "u1",
        expiresAt: new Date(baseMs - 1_000).toISOString(),
      });
      attachments.createTicket({
        id: "finalized-ticket",
        token: "tok2",
        name: "final.bin",
        type: "application/octet-stream",
        size: 4,
        sha256: null,
        uploadedBy: "u1",
        expiresAt: new Date(baseMs - 1_000).toISOString(),
      });
      attachments.putAttachment({
        id: "finalized-ticket",
        name: "final.bin",
        type: "application/octet-stream",
        size: 4,
        sha256: null,
        uploadedBy: "u1",
      });
      await blobs.put(
        dataKey("orphan-ticket"),
        new Uint8Array([1, 2, 3, 4]),
        "application/octet-stream",
      );
      await blobs.put(
        dataKey("finalized-ticket"),
        new Uint8Array([5, 6, 7, 8]),
        "application/octet-stream",
      );

      const gc = await runRetentionGc(storage, { nowMs: baseMs, blobs });
      expect(gc.pruned.uploadTickets).toBe(2);
      expect(await blobs.head(dataKey("orphan-ticket"))).toBeNull();
      expect(await blobs.head(dataKey("finalized-ticket"))).not.toBeNull();

      // scheduled() still runs GC on default board when BOARDS_DB throws a transient error
      let defaultGcRan = false;
      const worker = createBoardWorker({
        adminFor: (name) => async () => {
          if (name === "general") defaultGcRan = true;
          return Response.json({ ok: true });
        },
      });
      const failingD1 = {
        prepare() {
          throw new Error("transient D1 outage");
        },
        async batch() {
          throw new Error("transient D1 outage");
        },
        async exec() {
          throw new Error("transient D1 outage");
        },
      };
      await worker.scheduled(
        { cron: "0 3 * * *" },
        {
          BOARD: {
            idFromName: (n) => n,
            get: () => {
              throw new Error("adminFor handles calls");
            },
          },
          BOARDS_DB: failingD1 as unknown as BoardWorkerEnv["BOARDS_DB"],
        },
      );
      expect(defaultGcRan).toBe(true);

      // authorizeAdmin propagates 5xx from /me as 502/503 instead of masking as 403
      const failingClusterWorker = createBoardWorker({
        transportFor: () => async () => {
          throw new Error("DO unavailable");
        },
      });
      const upstreamErr = await failingClusterWorker.fetch(
        new Request("https://boards.example/admin/health", {
          headers: { authorization: "Bearer tok" },
        }),
        {
          BOARD: {
            idFromName: (n) => n,
            get: () => {
              throw new Error("transportFor handles calls");
            },
          },
          BOARD_TOKEN: "tok",
          BOARD_URL: "https://boards.example",
        },
      );
      expect(upstreamErr.status).toBe(502);

      // storageFromContext preserves `this` binding for method-based sql.databaseSize
      const methodSql = {
        bytes: 4096,
        exec: () => ({ toArray: () => [] }),
        databaseSize(this: { bytes: number }) {
          return this.bytes;
        },
      };
      const adapted = storageFromContext({
        storage: {
          sql: methodSql,
          transactionSync: (cb) => cb(),
        },
      });
      expect(adapted.sql.databaseSize?.()).toBe(4096);
    } finally {
      storage.close();
    }
  });

  test("streaming NDJSON export handles multi-page (>500 rows) boards cleanly", async () => {
    const storage = new ShimStorage(":memory:");
    try {
      const validAuthor = JSON.stringify({
        by: {
          actor: "vercel:user:op",
          principal: "vercel:user:op",
          profile: null,
        },
        view: { kind: "person", handle: "op", name: "op", avatar: null },
      });
      // Seed 550 messages directly to exercise multi-chunk keyset streaming (> EXPORT_PAGE_SIZE=500)
      storage.transactionSync(() => {
        // initSchema via health or direct call
      });
      await handleAdminRequest(
        storage,
        new Request("https://do.internal/__admin/health"),
      );
      storage.transactionSync(() => {
        for (let i = 1; i <= 550; i++) {
          storage.sql.exec(
            `INSERT INTO messages
              (id, channel, thread, parent, after, client, author, text, labels, reactions,
               origin, from_key, no_sync, version, revision, deleted, edited_at, created_at)
             VALUES (?, 'bulk', ?, NULL, NULL, NULL, ?, ?, '{}', '{}', NULL, NULL, 0, 1, 1, 0, NULL, '2026-01-01T00:00:00.000Z')`,
            i,
            i,
            validAuthor,
            `bulk message ${i}`,
          );
        }
      });

      const expRes = await handleAdminRequest(
        storage,
        new Request("https://do.internal/__admin/export"),
      );
      expect(expRes.status).toBe(200);
      expect(expRes.body).not.toBeNull();
      const lines = (await expRes.text()).trim().split("\n");
      expect(lines).toHaveLength(550);
      expect((JSON.parse(lines[0]!) as { data: { id: number } }).data.id).toBe(
        1,
      );
      expect(
        (JSON.parse(lines[549]!) as { data: { id: number } }).data.id,
      ).toBe(550);
    } finally {
      storage.close();
    }
  });
});
