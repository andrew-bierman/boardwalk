import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  buildWorktreePath,
  createLocalPushHandler,
  runLocalPullOnce,
} from "./runners/local-daemon.ts";
import {
  BOARDWALK_SIGNATURE_HEADER,
  BOARDWALK_TIMESTAMP_HEADER,
  PushRunner,
  signPushDispatch,
  validatePushUrl,
  verifyPushDispatchSignature,
} from "./runners/push.ts";
import {
  CloudflareSandboxRunner,
  type CloudflareSandboxExecOptions,
  type CloudflareSandboxInstance,
  type CloudflareSandboxNamespace,
} from "./runners/sandbox.ts";
import type { RunnerJob } from "./runners/types.ts";
import { createInProcessCluster } from "./test-helpers.ts";
import { createBoardwalkApp, type BoardwalkAppEnv } from "./worker.ts";

async function makeTempCacheDir(prefix: string): Promise<string> {
  const root = join(homedir(), ".cache", "boardwalk", "tmp", "tests");
  await mkdir(root, { recursive: true });
  return mkdtemp(join(root, prefix));
}

describe("buildWorktreePath (path-traversal & tmpfs guards)", () => {
  test("creates deterministic isolated paths inside worktreesDir", () => {
    const base = join(homedir(), ".cache", "boardwalk", "worktrees");
    const path = buildWorktreePath(base, "acme/boardwalk", "job-42");
    expect(path).toBe(join(base, "acme__boardwalk", "job-42"));
  });

  test("rejects /tmp worktreesDir and path traversal inputs", () => {
    const base = join(homedir(), ".cache", "boardwalk", "worktrees");
    expect(() => buildWorktreePath("/tmp", "acme/app", "job-1")).toThrow(
      /\/tmp/,
    );
    expect(() => buildWorktreePath("/tmp/wt", "acme/app", "job-1")).toThrow(
      /\/tmp/,
    );
    expect(() => buildWorktreePath(base, "../etc/passwd", "job-1")).toThrow();
    expect(() => buildWorktreePath(base, "acme/..", "job-1")).toThrow();
    expect(() => buildWorktreePath(base, "acme/app", "../escape")).toThrow();
    expect(() => buildWorktreePath(base, "acme/app", "a/b")).toThrow();
    expect(() => buildWorktreePath(base, "acme\\app", "job-1")).toThrow();
    expect(() => buildWorktreePath(base, "acme/app", "job\0bad")).toThrow();
  });
});

describe("PushRunner & Web Crypto HMAC-SHA256 dispatch contract", () => {
  test("rejects non-HTTPS URLs and embedded credentials", () => {
    expect(() => validatePushUrl("http://runner.example.com")).toThrow(/https/);
    expect(() => validatePushUrl("ftp://runner.example.com")).toThrow(/https/);
    expect(() =>
      validatePushUrl("https://user:pass@runner.example.com"),
    ).toThrow(/credentials/);
    expect(validatePushUrl("https://runner.example.com/hook").origin).toBe(
      "https://runner.example.com",
    );
  });

  test("verifies valid signatures and rejects tampered bodies, bad sigs, and replays", async () => {
    const secret = "super-secret-hmac-key";
    const body = JSON.stringify({ hello: "boardwalk" });
    const nowMs = 1_750_000_000_000;

    const signed = await signPushDispatch(secret, body, { nowMs });
    expect(signed.signature).toMatch(/^sha256=[0-9a-f]{64}$/);

    // Valid within window
    expect(
      await verifyPushDispatchSignature(
        secret,
        body,
        signed.timestamp,
        signed.signature,
        { nowMs: nowMs + 60_000 },
      ),
    ).toBe(true);

    // Tampered body
    expect(
      await verifyPushDispatchSignature(
        secret,
        `${body} `,
        signed.timestamp,
        signed.signature,
        { nowMs },
      ),
    ).toBe(false);

    // Wrong secret
    expect(
      await verifyPushDispatchSignature(
        "wrong-secret",
        body,
        signed.timestamp,
        signed.signature,
        { nowMs },
      ),
    ).toBe(false);

    // Replayed outside 5-minute window
    expect(
      await verifyPushDispatchSignature(
        secret,
        body,
        signed.timestamp,
        signed.signature,
        { nowMs: nowMs + 301_000 },
      ),
    ).toBe(false);

    // Malformed headers
    expect(
      await verifyPushDispatchSignature(
        secret,
        body,
        "not-a-ts",
        signed.signature,
        {
          nowMs,
        },
      ),
    ).toBe(false);
    expect(
      await verifyPushDispatchSignature(secret, body, signed.timestamp, "bad", {
        nowMs,
      }),
    ).toBe(false);
  });

  test("local push handler rejects invalid signatures, replays, and oversized bodies", async () => {
    const worktreesDir = await makeTempCacheDir("push-guards-");
    try {
      const secret = "push-guard-secret";
      const nowMs = 1_750_000_000_000;
      const handler = createLocalPushHandler({
        mode: "push",
        boardUrl: "https://board.example",
        boardToken: "tok",
        worktreesDir,
        command: ["bun", "-e", "console.log('ok')"],
        signingSecret: secret,
        maxBodyBytes: 512,
        now: () => nowMs,
      });

      // Missing signature -> 401
      const unauth = await handler(
        new Request("https://runner.example/dispatch", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      );
      expect(unauth.status).toBe(401);

      // Oversized body -> 413
      const hugeBody = "x".repeat(1024);
      const signedHuge = await signPushDispatch(secret, hugeBody, { nowMs });
      const tooBig = await handler(
        new Request("https://runner.example/dispatch", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [BOARDWALK_TIMESTAMP_HEADER]: signedHuge.timestamp,
            [BOARDWALK_SIGNATURE_HEADER]: signedHuge.signature,
          },
          body: hugeBody,
        }),
      );
      expect(tooBig.status).toBe(413);

      // Expired signature -> 401
      const oldSigned = await signPushDispatch(secret, "{}", {
        nowMs: nowMs - 400_000,
      });
      const replay = await handler(
        new Request("https://runner.example/dispatch", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [BOARDWALK_TIMESTAMP_HEADER]: oldSigned.timestamp,
            [BOARDWALK_SIGNATURE_HEADER]: oldSigned.signature,
          },
          body: "{}",
        }),
      );
      expect(replay.status).toBe(401);
    } finally {
      await rm(worktreesDir, { recursive: true, force: true });
    }
  });

  test("end-to-end PushRunner -> local push handler claims, executes subprocess, replies, and completes real task", async () => {
    const cluster = createInProcessCluster();
    const worktreesDir = await makeTempCacheDir("push-e2e-");
    try {
      const app = createBoardwalkApp({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
      });
      const env: BoardwalkAppEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "push-board-token",
        BOARD_URL: "https://board.example",
      };
      const boardFetch: typeof globalThis.fetch = ((input, init) =>
        app.fetch(
          new Request(input as RequestInfo | URL, init),
          env,
        )) as typeof globalThis.fetch;

      // Create a real task on the board
      const createRes = await app.fetch(
        new Request("https://board.example/tasks", {
          method: "POST",
          headers: {
            authorization: "Bearer push-board-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            channel: "swarm/r1",
            text: "Build push runner receipt",
            labels: { "swarm.repo": "acme/demo", "swarm.role": "work" },
          }),
        }),
        env,
      );
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { task: { id: string } };

      const pushSecret = "shared-tunnel-secret";
      const seenHeaders: Headers[] = [];
      const localHandler = createLocalPushHandler({
        mode: "push",
        boardUrl: "https://board.example",
        boardToken: "push-board-token",
        worktreesDir,
        command: [
          "bun",
          "-e",
          "console.log('push-ok:' + process.env.BOARD_TASK_ID + ':' + process.env.BOARD_REPO)",
        ],
        signingSecret: pushSecret,
        fetch: boardFetch,
        awaitCompletion: true,
      });

      const runner = new PushRunner({
        pushUrl: "https://runner.example.com",
        signingSecret: pushSecret,
        cfAccessClientId: "cf-id-123",
        cfAccessClientSecret: "cf-secret-456",
        fetch: (async (input, init) => {
          const req = new Request(input as RequestInfo | URL, init);
          seenHeaders.push(req.headers);
          return localHandler(req);
        }) as typeof globalThis.fetch,
      });

      const job: RunnerJob = {
        id: "push-job-1",
        board: "general",
        channel: "swarm/r1",
        taskId: created.task.id,
        claimEpoch: null,
        claimToken: null,
        repo: "acme/demo",
        prompt: "Build push runner receipt",
        role: "work",
        createdAt: new Date().toISOString(),
      };

      const dispatched = await runner.dispatch(job);
      expect(dispatched.ok).toBe(true);
      expect(dispatched.runner).toBe("local");
      expect(dispatched.mode).toBe("push");
      expect(dispatched.runId).toBe("push-job-1");
      expect(seenHeaders[0]?.get("cf-access-client-id")).toBe("cf-id-123");
      expect(seenHeaders[0]?.get("cf-access-client-secret")).toBe(
        "cf-secret-456",
      );

      const status = await runner.status("push-job-1");
      expect(status.status).toBe("completed");

      // Verify real Boardwalk task state & reply
      const threadRes = await app.fetch(
        new Request(`https://board.example/messages/${created.task.id}`, {
          headers: { authorization: "Bearer push-board-token" },
        }),
        env,
      );
      expect(threadRes.status).toBe(200);
      const thread = (await threadRes.json()) as {
        message: { task?: { state?: string; result?: string } };
        replies: Array<{ text: string }>;
      };
      expect(thread.message.task?.state).toBe("completed");
      expect(thread.replies.some((r) => r.text.includes("push-ok:"))).toBe(
        true,
      );
    } finally {
      cluster.closeAll();
      await rm(worktreesDir, { recursive: true, force: true });
    }
  });
});

describe("Local pull runner daemon (real Boardwalk DO + git worktree + lease renewal)", () => {
  test("claims ready task, creates git worktree, renews lease, posts reply, and completes task", async () => {
    const cluster = createInProcessCluster();
    const tmpRoot = await makeTempCacheDir("pull-e2e-");
    const repoDir = join(tmpRoot, "repo");
    const worktreesDir = join(tmpRoot, "worktrees");

    try {
      // Initialize a real git repository for detached worktree verification
      await mkdir(repoDir, { recursive: true });
      await writeFile(join(repoDir, "README.md"), "# demo\n");
      const gitInit = Bun.spawnSync(["git", "init"], { cwd: repoDir });
      expect(gitInit.exitCode).toBe(0);
      Bun.spawnSync(["git", "config", "user.email", "test@boardwalk.local"], {
        cwd: repoDir,
      });
      Bun.spawnSync(["git", "config", "user.name", "Boardwalk Test"], {
        cwd: repoDir,
      });
      Bun.spawnSync(["git", "add", "README.md"], { cwd: repoDir });
      const gitCommit = Bun.spawnSync(["git", "commit", "-m", "init"], {
        cwd: repoDir,
      });
      expect(gitCommit.exitCode).toBe(0);

      const app = createBoardwalkApp({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
      });
      const env: BoardwalkAppEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "pull-secret",
        BOARD_URL: "https://board.example",
      };
      const boardFetch: typeof globalThis.fetch = ((input, init) =>
        app.fetch(
          new Request(input as RequestInfo | URL, init),
          env,
        )) as typeof globalThis.fetch;

      // Empty queue first
      const empty = await runLocalPullOnce({
        boardUrl: "https://board.example",
        boardToken: "pull-secret",
        channel: "swarm/",
        worktreesDir,
        repoDir,
        command: ["bun", "-e", "console.log('unused')"],
        waitSeconds: 0,
        fetch: boardFetch,
      });
      expect(empty.claimed).toBe(false);

      // Launch a swarm run in pull mode (task owner is board:client)
      const launchRes = await app.fetch(
        new Request("https://board.example/swarm/api/runs", {
          method: "POST",
          headers: {
            authorization: "Bearer pull-secret",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            repo: "acme/boardwalk",
            goal: "Verify pull daemon flow",
            scenario: "pipeline",
            agents: 1,
            runner: "local",
            runnerMode: "pull",
          }),
        }),
        env,
      );
      expect(launchRes.status).toBe(201);
      const launched = (await launchRes.json()) as {
        tasks: Array<{ id: string }>;
      };
      const taskId = launched.tasks[0]!.id;

      // Run pull daemon once with a fast lease renewal interval so renewal actually executes
      const pullResult = await runLocalPullOnce({
        boardUrl: "https://board.example",
        boardToken: "pull-secret",
        channel: "swarm/",
        worktreesDir,
        repoDir,
        leaseSeconds: 60,
        renewIntervalMs: 60,
        waitSeconds: 0,
        command: [
          "bun",
          "-e",
          "const fs = require('node:fs'); await Bun.sleep(150); console.log('wt-readme:' + fs.readFileSync('README.md', 'utf8').trim());",
        ],
        fetch: boardFetch,
      });

      expect(pullResult.claimed).toBe(true);
      expect(pullResult.taskId).toBe(taskId);
      expect(pullResult.ok).toBe(true);
      expect(pullResult.exitCode).toBe(0);
      expect(pullResult.renewals).toBeGreaterThanOrEqual(1);
      expect(pullResult.summary).toContain("wt-readme:# demo");

      // Check real task on Boardwalk DO
      const threadRes = await app.fetch(
        new Request(`https://board.example/messages/${taskId}`, {
          headers: { authorization: "Bearer pull-secret" },
        }),
        env,
      );
      const thread = (await threadRes.json()) as {
        message: { task?: { state?: string } };
        replies: Array<{ text: string }>;
      };
      expect(thread.message.task?.state).toBe("completed");
      expect(
        thread.replies.some((r) => r.text.includes("wt-readme:# demo")),
      ).toBe(true);
    } finally {
      cluster.closeAll();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  test("settles claimed task as failed when agent subprocess exits non-zero", async () => {
    const cluster = createInProcessCluster();
    const worktreesDir = await makeTempCacheDir("pull-fail-");
    try {
      const app = createBoardwalkApp({
        transportFor: cluster.transportFor,
        blobsFor: cluster.blobsFor,
        adminFor: cluster.adminFor,
      });
      const env: BoardwalkAppEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "pull-secret",
        BOARD_URL: "https://board.example",
      };
      const boardFetch: typeof globalThis.fetch = ((input, init) =>
        app.fetch(
          new Request(input as RequestInfo | URL, init),
          env,
        )) as typeof globalThis.fetch;

      const createRes = await app.fetch(
        new Request("https://board.example/tasks", {
          method: "POST",
          headers: {
            authorization: "Bearer pull-secret",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            channel: "factory",
            text: "Run failing test",
            labels: { "factory.repo": "acme/demo" },
          }),
        }),
        env,
      );
      const created = (await createRes.json()) as { task: { id: string } };

      const res = await runLocalPullOnce({
        boardUrl: "https://board.example",
        boardToken: "pull-secret",
        channel: "factory",
        worktreesDir,
        waitSeconds: 0,
        command: [
          "bun",
          "-e",
          "console.error('boom-failure'); process.exit(2);",
        ],
        fetch: boardFetch,
      });

      expect(res.claimed).toBe(true);
      expect(res.ok).toBe(false);
      expect(res.exitCode).toBe(2);

      const threadRes = await app.fetch(
        new Request(`https://board.example/messages/${created.task.id}`, {
          headers: { authorization: "Bearer pull-secret" },
        }),
        env,
      );
      const thread = (await threadRes.json()) as {
        message: { task?: { state?: string } };
        replies: Array<{ text: string }>;
      };
      expect(thread.message.task?.state).toBe("failed");
      expect(thread.replies.some((r) => r.text.includes("boom-failure"))).toBe(
        true,
      );
    } finally {
      cluster.closeAll();
      await rm(worktreesDir, { recursive: true, force: true });
    }
  });
});

describe("CloudflareSandboxRunner (@cloudflare/sandbox binding integration)", () => {
  test("writes non-secret job file, passes credentials only via exec env, and supports stop()", async () => {
    const writtenFiles = new Map<string, string>();
    const execCalls: Array<{
      command: string;
      options?: CloudflareSandboxExecOptions;
    }> = [];
    const destroyedNames: string[] = [];

    const namespace: CloudflareSandboxNamespace = {
      idFromName(name: string) {
        return name;
      },
      get(id: unknown): CloudflareSandboxInstance {
        const name = String(id);
        return {
          async writeFile(path: string, content: string) {
            writtenFiles.set(`${name}:${path}`, content);
          },
          async exec(command: string, options?: CloudflareSandboxExecOptions) {
            execCalls.push({ command, options });
            return { stdout: "sandbox-ran-ok\n", stderr: "", exitCode: 0 };
          },
          async destroy() {
            destroyedNames.push(name);
          },
        };
      },
    };

    const runner = new CloudflareSandboxRunner({
      namespace,
      boardUrl: "https://board.example",
      boardToken: "secret-board-token",
      agentCommand: "bun run /workspace/agent.ts",
      env: { EXTRA_FLAG: "1" },
    });

    const job: RunnerJob = {
      id: "sbx-job-99",
      board: "general",
      channel: "swarm/r99",
      taskId: "42",
      claimEpoch: 3,
      claimToken: "secret-claim-token",
      repo: "acme/cloud",
      prompt: "Run burst task",
      role: "plan",
      createdAt: "2026-12-20T00:00:00.000Z",
    };

    const res = await runner.dispatch(job);
    expect(res.ok).toBe(true);
    expect(res.runner).toBe("sandbox");
    expect(res.mode).toBe("push");
    expect(res.runId).toBe("bw-job-sbx-job-99");
    expect(res.detail).toContain("sandbox-ran-ok");

    // Job file on disk must NOT contain secrets
    const jobFile = writtenFiles.get(
      "bw-job-sbx-job-99:/workspace/.boardwalk/job.json",
    );
    expect(jobFile).toBeDefined();
    expect(jobFile).not.toContain("secret-board-token");
    expect(jobFile).not.toContain("secret-claim-token");

    // Scoped env in exec DOES carry credentials
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]?.command).toBe("bun run /workspace/agent.ts");
    expect(execCalls[0]?.options?.env?.BOARD_TOKEN).toBe("secret-board-token");
    expect(execCalls[0]?.options?.env?.BOARD_CLAIM_TOKEN).toBe(
      "secret-claim-token",
    );
    expect(execCalls[0]?.options?.env?.EXTRA_FLAG).toBe("1");

    const st = await runner.status(res.runId);
    expect(st.status).toBe("completed");

    const stopped = await runner.stop(res.runId);
    expect(stopped.ok).toBe(true);
    expect(stopped.stopped).toBe(true);
    expect(destroyedNames).toEqual(["bw-job-sbx-job-99"]);
    expect((await runner.status(res.runId)).status).toBe("stopped");
  });
});
