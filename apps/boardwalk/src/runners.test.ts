import { describe, expect, test } from "bun:test";
import { symlinkSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  buildWorktreePath,
  createLocalPushHandler,
  createLocalPushServer,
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

describe("buildWorktreePath (path-traversal, tmpfs & symlink guards)", () => {
  test("creates deterministic isolated paths inside worktreesDir", () => {
    const base = join(homedir(), ".cache", "boardwalk", "worktrees");
    const path = buildWorktreePath(base, "acme/boardwalk", "job-42");
    expect(path).toBe(join(base, "acme__boardwalk", "job-42"));
  });

  test("rejects /tmp, /private/tmp, symlinked /tmp, and path traversal inputs", async () => {
    const tmpRoot = await makeTempCacheDir("symlink-guard-");
    try {
      const base = join(homedir(), ".cache", "boardwalk", "worktrees");
      expect(() => buildWorktreePath("/tmp", "acme/app", "job-1")).toThrow(
        /\/tmp/,
      );
      expect(() => buildWorktreePath("/tmp/wt", "acme/app", "job-1")).toThrow(
        /\/tmp/,
      );
      expect(() =>
        buildWorktreePath("/private/tmp", "acme/app", "job-1"),
      ).toThrow(/\/tmp/);
      expect(() =>
        buildWorktreePath("/private/tmp/wt", "acme/app", "job-1"),
      ).toThrow(/\/tmp/);

      const linkToTmp = join(tmpRoot, "sneaky-link");
      symlinkSync("/tmp", linkToTmp);
      expect(() =>
        buildWorktreePath(join(linkToTmp, "sub"), "acme/app", "job-1"),
      ).toThrow(/symlink/);

      expect(() => buildWorktreePath(base, "../etc/passwd", "job-1")).toThrow();
      expect(() => buildWorktreePath(base, "acme/..", "job-1")).toThrow();
      expect(() => buildWorktreePath(base, ".acme/app", "job-1")).toThrow();
      expect(() => buildWorktreePath(base, "acme/app", "../escape")).toThrow();
      expect(() => buildWorktreePath(base, "acme/app", "a/b")).toThrow();
      expect(() => buildWorktreePath(base, "acme\\app", "job-1")).toThrow();
      expect(() => buildWorktreePath(base, "acme/app", "job\0bad")).toThrow();
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("PushRunner & Web Crypto HMAC-SHA256 dispatch contract", () => {
  test("rejects non-HTTPS URLs, credentials, query/fragment, IP literals, and internal hostnames", () => {
    expect(() => validatePushUrl("http://runner.example.com")).toThrow(/https/);
    expect(() => validatePushUrl("ftp://runner.example.com")).toThrow(/https/);
    expect(() =>
      validatePushUrl("https://user:pass@runner.example.com"),
    ).toThrow(/credentials/);
    expect(() =>
      validatePushUrl("https://runner.example.com/hook?foo=1"),
    ).toThrow(/query/);
    expect(() =>
      validatePushUrl("https://runner.example.com/hook#frag"),
    ).toThrow(/fragment/);
    expect(() => validatePushUrl("https://127.0.0.1/hook")).toThrow(/public/);
    expect(() => validatePushUrl("https://[::1]/hook")).toThrow(/public/);
    expect(() => validatePushUrl("https://localhost/hook")).toThrow(/public/);
    expect(() => validatePushUrl("https://box.local/hook")).toThrow(/public/);
    expect(() => validatePushUrl("https://svc.internal/hook")).toThrow(
      /public/,
    );
    expect(validatePushUrl("https://runner.example.com/hook").origin).toBe(
      "https://runner.example.com",
    );
  });

  test("binds HMAC signature to HTTP method + pathname + body and rejects replays", async () => {
    const secret = "super-secret-hmac-key";
    const body = JSON.stringify({ hello: "boardwalk" });
    const nowMs = 1_750_000_000_000;

    const signed = await signPushDispatch(secret, body, {
      nowMs,
      method: "POST",
      pathname: "/dispatch",
    });
    expect(signed.signature).toMatch(/^sha256=[0-9a-f]{64}$/);

    // Valid within window on matching method & pathname
    expect(
      await verifyPushDispatchSignature(
        secret,
        body,
        signed.timestamp,
        signed.signature,
        { nowMs: nowMs + 60_000, method: "POST", pathname: "/dispatch" },
      ),
    ).toBe(true);

    // Fails when replayed to a different pathname or HTTP method
    expect(
      await verifyPushDispatchSignature(
        secret,
        body,
        signed.timestamp,
        signed.signature,
        { nowMs, method: "POST", pathname: "/runs/job-1/stop" },
      ),
    ).toBe(false);
    expect(
      await verifyPushDispatchSignature(
        secret,
        body,
        signed.timestamp,
        signed.signature,
        { nowMs, method: "GET", pathname: "/dispatch" },
      ),
    ).toBe(false);

    // Tampered body & wrong secret
    expect(
      await verifyPushDispatchSignature(
        secret,
        `${body} `,
        signed.timestamp,
        signed.signature,
        { nowMs, method: "POST", pathname: "/dispatch" },
      ),
    ).toBe(false);
    expect(
      await verifyPushDispatchSignature(
        "wrong-secret",
        body,
        signed.timestamp,
        signed.signature,
        { nowMs, method: "POST", pathname: "/dispatch" },
      ),
    ).toBe(false);

    // Replayed outside 5-minute window
    expect(
      await verifyPushDispatchSignature(
        secret,
        body,
        signed.timestamp,
        signed.signature,
        { nowMs: nowMs + 301_000, method: "POST", pathname: "/dispatch" },
      ),
    ).toBe(false);
  });

  test("local push handler enforces replay cache, 409 conflict on active jobId, runId stop check, and 413 cap", async () => {
    const worktreesDir = await makeTempCacheDir("push-guards-");
    let releaseJob!: () => void;
    const jobGate = new Promise<void>((resolve) => {
      releaseJob = resolve;
    });

    try {
      const secret = "push-guard-secret";
      let nowMs = 1_750_000_000_000;
      const handler = createLocalPushHandler({
        mode: "push",
        boardUrl: "https://board.example",
        boardToken: "tok",
        worktreesDir,
        command: ["bun", "-e", "console.log('ok')"],
        signingSecret: secret,
        maxBodyBytes: 1024,
        now: () => nowMs,
        executor: async () => {
          await jobGate;
          return { exitCode: 0, stdout: "done", stderr: "" };
        },
        fetch: (async () =>
          Response.json({
            task: { id: "1", channel: "swarm/r1", text: "hi" },
            claim: { epoch: 1, token: "tok", until: "2099-01-01T00:00:00Z" },
          })) as unknown as typeof globalThis.fetch,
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
      const hugeBody = "x".repeat(2048);
      const signedHuge = await signPushDispatch(secret, hugeBody, {
        nowMs,
        method: "POST",
        pathname: "/dispatch",
      });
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

      // First valid dispatch starts async job -> 202
      const job: RunnerJob = {
        id: "dup-job-1",
        board: "general",
        channel: "swarm/r1",
        taskId: "1",
        claimEpoch: 1,
        claimToken: "tok",
        repo: "acme/demo",
        prompt: "Hold open",
        role: "work",
        createdAt: "2026-12-20T00:00:00.000Z",
      };
      const rawBody = JSON.stringify({ job });
      const firstSig = await signPushDispatch(secret, rawBody, {
        nowMs,
        method: "POST",
        pathname: "/dispatch",
      });
      const firstRes = await handler(
        new Request("https://runner.example/dispatch", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [BOARDWALK_TIMESTAMP_HEADER]: firstSig.timestamp,
            [BOARDWALK_SIGNATURE_HEADER]: firstSig.signature,
          },
          body: rawBody,
        }),
      );
      expect(firstRes.status).toBe(202);

      // Replaying the EXACT same signature -> 401 replayed_signature
      const replayedRes = await handler(
        new Request("https://runner.example/dispatch", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [BOARDWALK_TIMESTAMP_HEADER]: firstSig.timestamp,
            [BOARDWALK_SIGNATURE_HEADER]: firstSig.signature,
          },
          body: rawBody,
        }),
      );
      expect(replayedRes.status).toBe(401);

      // Fresh timestamp + signature for same active jobId -> 409 conflict
      nowMs += 2_000;
      const freshSig = await signPushDispatch(secret, rawBody, {
        nowMs,
        method: "POST",
        pathname: "/dispatch",
      });
      const conflictRes = await handler(
        new Request("https://runner.example/dispatch", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [BOARDWALK_TIMESTAMP_HEADER]: freshSig.timestamp,
            [BOARDWALK_SIGNATURE_HEADER]: freshSig.signature,
          },
          body: rawBody,
        }),
      );
      expect(conflictRes.status).toBe(409);

      // Mismatched body.runId on POST /runs/:runId/stop -> 400
      const badStopBody = JSON.stringify({ runId: "other-job" });
      const badStopSig = await signPushDispatch(secret, badStopBody, {
        nowMs,
        method: "POST",
        pathname: "/runs/dup-job-1/stop",
      });
      const badStopRes = await handler(
        new Request("https://runner.example/runs/dup-job-1/stop", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [BOARDWALK_TIMESTAMP_HEADER]: badStopSig.timestamp,
            [BOARDWALK_SIGNATURE_HEADER]: badStopSig.signature,
          },
          body: badStopBody,
        }),
      );
      expect(badStopRes.status).toBe(400);

      // Clean abortAll + release
      handler.abortAll();
      releaseJob();
    } finally {
      await rm(worktreesDir, { recursive: true, force: true });
    }
  });

  test("end-to-end PushRunner -> local push handler claims, strips host secrets, executes subprocess, and completes real task", async () => {
    const cluster = createInProcessCluster();
    const worktreesDir = await makeTempCacheDir("push-e2e-");
    const prevPushSecret = process.env.RUNNER_PUSH_SECRET;
    const prevAccessSecret = process.env.CF_ACCESS_CLIENT_SECRET;
    const prevBoardToken = process.env.BOARD_TOKEN;
    process.env.RUNNER_PUSH_SECRET = "host-secret-must-not-leak";
    process.env.CF_ACCESS_CLIENT_SECRET = "host-access-must-not-leak";
    process.env.BOARD_TOKEN = "host-token-must-not-leak";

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
        env: { EXPLICIT_OK: "yes" },
        command: [
          "bun",
          "-e",
          "console.log(JSON.stringify({ taskId: process.env.BOARD_TASK_ID, pushSecret: process.env.RUNNER_PUSH_SECRET ?? null, accessSecret: process.env.CF_ACCESS_CLIENT_SECRET ?? null, boardToken: process.env.BOARD_TOKEN ?? null, explicit: process.env.EXPLICIT_OK ?? null }))",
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

      // Verify host secrets were stripped while explicit config.env passed through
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
      const resultLine = thread.message.task?.result ?? "";
      expect(resultLine).toContain('"pushSecret":null');
      expect(resultLine).toContain('"accessSecret":null');
      expect(resultLine).toContain('"boardToken":null');
      expect(resultLine).toContain('"explicit":"yes"');
      expect(resultLine).not.toContain("host-secret-must-not-leak");
    } finally {
      if (prevPushSecret === undefined) delete process.env.RUNNER_PUSH_SECRET;
      else process.env.RUNNER_PUSH_SECRET = prevPushSecret;
      if (prevAccessSecret === undefined) {
        delete process.env.CF_ACCESS_CLIENT_SECRET;
      } else {
        process.env.CF_ACCESS_CLIENT_SECRET = prevAccessSecret;
      }
      if (prevBoardToken === undefined) delete process.env.BOARD_TOKEN;
      else process.env.BOARD_TOKEN = prevBoardToken;
      cluster.closeAll();
      await rm(worktreesDir, { recursive: true, force: true });
    }
  });

  test("createLocalPushServer().stop() aborts active runs cleanly", async () => {
    const worktreesDir = await makeTempCacheDir("push-server-stop-");
    let aborted = false;
    let markStarted!: () => void;
    const executorStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const serverHandle = createLocalPushServer({
      mode: "push",
      boardUrl: "https://board.example",
      boardToken: "tok",
      worktreesDir,
      command: ["bun", "-e", "await Bun.sleep(60000)"],
      signingSecret: "server-stop-secret",
      port: 0,
      executor: async ({ signal }) => {
        markStarted();
        if (signal.aborted) {
          aborted = true;
          return { exitCode: 143, stdout: "", stderr: "aborted" };
        }
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return { exitCode: 143, stdout: "", stderr: "aborted" };
      },
      fetch: (async () =>
        Response.json({
          task: { id: "1", channel: "swarm/r1", text: "hi" },
          claim: { epoch: 1, token: "tok", until: "2099-01-01T00:00:00Z" },
        })) as unknown as typeof globalThis.fetch,
    });

    try {
      const job: RunnerJob = {
        id: "stop-srv-job",
        board: "general",
        channel: "swarm/r1",
        taskId: "1",
        claimEpoch: 1,
        claimToken: "tok",
        repo: "acme/demo",
        prompt: "Long job",
        role: "work",
        createdAt: "2026-12-20T00:00:00.000Z",
      };
      const rawBody = JSON.stringify({ job });
      const sig = await signPushDispatch("server-stop-secret", rawBody, {
        method: "POST",
        pathname: "/dispatch",
      });
      const res = await fetch(`${serverHandle.url}/dispatch`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [BOARDWALK_TIMESTAMP_HEADER]: sig.timestamp,
          [BOARDWALK_SIGNATURE_HEADER]: sig.signature,
        },
        body: rawBody,
      });
      expect(res.status).toBe(202);
      await executorStarted;
      serverHandle.stop();
      await Bun.sleep(30);
      expect(aborted).toBe(true);
    } finally {
      serverHandle.stop();
      await rm(worktreesDir, { recursive: true, force: true });
    }
  });
});

describe("Local pull runner daemon (real Boardwalk DO + git worktree + lease renewal + cancellation)", () => {
  test("claims ready task, creates git worktree, renews lease, caps noisy output, and completes task", async () => {
    const cluster = createInProcessCluster();
    const tmpRoot = await makeTempCacheDir("pull-e2e-");
    const repoDir = join(tmpRoot, "repo");
    const worktreesDir = join(tmpRoot, "worktrees");

    try {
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

      // Print > maxOutputBytes to verify bounded streaming capture without OOM/hang
      const pullResult = await runLocalPullOnce({
        boardUrl: "https://board.example",
        boardToken: "pull-secret",
        channel: "swarm/",
        worktreesDir,
        repoDir,
        leaseSeconds: 60,
        renewIntervalMs: 60,
        maxOutputBytes: 256,
        waitSeconds: 0,
        command: [
          "bun",
          "-e",
          "const fs = require('node:fs'); await Bun.sleep(150); console.log('wt-readme:' + fs.readFileSync('README.md', 'utf8').trim() + ':' + 'A'.repeat(2000));",
        ],
        fetch: boardFetch,
      });

      expect(pullResult.claimed).toBe(true);
      expect(pullResult.taskId).toBe(taskId);
      expect(pullResult.ok).toBe(true);
      expect(pullResult.exitCode).toBe(0);
      expect(pullResult.renewals).toBeGreaterThanOrEqual(1);
      expect(pullResult.summary).toContain("wt-readme:# demo");
      expect(pullResult.summary).toContain("[output truncated]");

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

  test("aborts running child (escalating SIGTERM -> SIGKILL) and skips settlement when task is canceled mid-run", async () => {
    const cluster = createInProcessCluster();
    const worktreesDir = await makeTempCacheDir("pull-cancel-");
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
            text: "Long task to cancel",
            labels: { "factory.repo": "acme/demo" },
          }),
        }),
        env,
      );
      const created = (await createRes.json()) as { task: { id: string } };

      // Child deliberately ignores SIGTERM so killGraceMs -> SIGKILL escalation is exercised
      const pullPromise = runLocalPullOnce({
        boardUrl: "https://board.example",
        boardToken: "pull-secret",
        channel: "factory",
        worktreesDir,
        leaseSeconds: 60,
        renewIntervalMs: 60,
        killGraceMs: 120,
        waitSeconds: 0,
        command: [
          "bun",
          "-e",
          "process.on('SIGTERM', () => {}); await Bun.sleep(30000);",
        ],
        fetch: boardFetch,
      });

      // Cancel the task externally after the pull daemon claims it
      await Bun.sleep(100);
      const cancelRes = await app.fetch(
        new Request(`https://board.example/tasks/${created.task.id}/cancel`, {
          method: "POST",
          headers: {
            authorization: "Bearer pull-secret",
            "content-type": "application/json",
          },
          body: JSON.stringify({ reason: "operator stopped run" }),
        }),
        env,
      );
      expect(cancelRes.status).toBe(200);

      const started = Date.now();
      const res = await pullPromise;
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(res.claimed).toBe(true);
      expect(res.claimLost).toBe(true);
      expect(res.ok).toBe(false);

      // Task remains canceled with no erroneous settlement failure reply
      const threadRes = await app.fetch(
        new Request(`https://board.example/messages/${created.task.id}`, {
          headers: { authorization: "Bearer pull-secret" },
        }),
        env,
      );
      const thread = (await threadRes.json()) as {
        message: { task?: { state?: string } };
      };
      expect(thread.message.task?.state).toBe("canceled");
    } finally {
      cluster.closeAll();
      await rm(worktreesDir, { recursive: true, force: true });
    }
  });

  test("settles task with invalid repo label as failed cleanly instead of looping forever", async () => {
    const cluster = createInProcessCluster();
    const worktreesDir = await makeTempCacheDir("pull-bad-repo-");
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
            text: "Bad repo label",
            labels: { "factory.repo": "../evil" },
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
        command: ["bun", "-e", "console.log('should not run')"],
        fetch: boardFetch,
      });
      expect(res.claimed).toBe(true);
      expect(res.ok).toBe(false);
      expect(res.summary).toContain("Invalid repository identifier");

      const threadRes = await app.fetch(
        new Request(`https://board.example/messages/${created.task.id}`, {
          headers: { authorization: "Bearer pull-secret" },
        }),
        env,
      );
      const thread = (await threadRes.json()) as {
        message: { task?: { state?: string } };
      };
      expect(thread.message.task?.state).toBe("failed");
    } finally {
      cluster.closeAll();
      await rm(worktreesDir, { recursive: true, force: true });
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
  test("writes non-secret job file, passes credentials only via exec env, supports waitUntil + cross-isolate status, and stop()", async () => {
    const writtenFiles = new Map<string, string>();
    const execCalls: Array<{
      command: string;
      options?: CloudflareSandboxExecOptions;
    }> = [];
    const destroyedNames: string[] = [];
    const backgroundTasks: Promise<unknown>[] = [];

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
          async readFile(path: string) {
            const content = writtenFiles.get(`${name}:${path}`);
            if (content === undefined) throw new Error("ENOENT");
            return content;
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
      waitUntil: (promise) => {
        backgroundTasks.push(promise);
      },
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
    expect(backgroundTasks).toHaveLength(1);
    await Promise.all(backgroundTasks);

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

    // A brand new isolate's CloudflareSandboxRunner recovers durable status from sandbox.readFile
    const freshIsolateRunner = new CloudflareSandboxRunner({
      namespace,
      boardUrl: "https://board.example",
    });
    const durableStatus = await freshIsolateRunner.status(res.runId);
    expect(durableStatus.status).toBe("completed");
    expect(durableStatus.detail).toContain("sandbox-ran-ok");

    const stopped = await freshIsolateRunner.stop(res.runId);
    expect(stopped.ok).toBe(true);
    expect(stopped.stopped).toBe(true);
    expect(destroyedNames).toEqual(["bw-job-sbx-job-99"]);
    expect((await freshIsolateRunner.status(res.runId)).status).toBe("stopped");
  });
});

describe("CloudflareSandboxRunner stop", () => {
  for (const outcome of ["rejects", "finishes"] as const) {
    test(`a stopped run stays stopped when its exec ${outcome} after the stop`, async () => {
      const files = new Map<string, string>();
      let settleExec: () => void = () => {};
      const execGate = new Promise<void>((resolve) => {
        settleExec = resolve;
      });
      const namespace: CloudflareSandboxNamespace = {
        idFromName: (name) => name,
        get: (): CloudflareSandboxInstance => ({
          async writeFile(path, content) {
            files.set(path, content);
          },
          async readFile(path) {
            const content = files.get(path);
            if (content === undefined) throw new Error("ENOENT");
            return content;
          },
          async exec() {
            await execGate;
            if (outcome === "rejects") throw new Error("sandbox destroyed");
            return { stdout: "", stderr: "late", exitCode: 1 };
          },
          async destroy() {},
        }),
      };
      const background: Promise<unknown>[] = [];
      const runner = new CloudflareSandboxRunner({
        namespace,
        boardUrl: "https://board.example",
        waitUntil: (promise) => background.push(promise),
      });
      const job: RunnerJob = {
        id: `sbx-stop-${outcome}`,
        board: "general",
        channel: "swarm/r1",
        taskId: "7",
        claimEpoch: null,
        claimToken: null,
        repo: "acme/cloud",
        prompt: "p",
        role: "plan",
        createdAt: "2026-12-20T00:00:00.000Z",
      };
      const dispatched = await runner.dispatch(job);
      expect(dispatched.ok).toBe(true);

      expect((await runner.stop(dispatched.runId)).stopped).toBe(true);
      settleExec();
      await Promise.all(background);

      expect((await runner.status(dispatched.runId)).status).toBe("stopped");
    });
  }
});

describe("local runner Boardwalk HTTP timeouts", () => {
  test("a board that never answers fails the claim after the request timeout instead of hanging the pull loop", async () => {
    const worktreesDir = await makeTempCacheDir("pull-timeout-claim");
    const paths: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        paths.push(new URL(request.url).pathname);
        return new Promise<Response>(() => {});
      },
    });
    try {
      const startedAt = Date.now();
      let failure: unknown = null;
      try {
        await runLocalPullOnce({
          boardUrl: `http://127.0.0.1:${server.port}`,
          boardToken: "tok",
          worktreesDir,
          channel: "swarm/",
          command: ["bun", "-e", "console.log('unused')"],
          waitSeconds: 0,
          requestTimeoutMs: 150,
        });
      } catch (error) {
        failure = error;
      }
      const elapsedMs = Date.now() - startedAt;
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).name).toBe("TimeoutError");
      expect(paths).toEqual(["/tasks/claim"]);
      expect(elapsedMs).toBeGreaterThanOrEqual(100);
      expect(elapsedMs).toBeLessThan(5_000);

      // A caller abort still ends the request before the timeout does.
      const abort = new AbortController();
      setTimeout(() => abort.abort(), 50);
      const abortStartedAt = Date.now();
      let abortFailure: unknown = null;
      try {
        await runLocalPullOnce(
          {
            boardUrl: `http://127.0.0.1:${server.port}`,
            boardToken: "tok",
            worktreesDir,
            channel: "swarm/",
            command: ["bun", "-e", "console.log('unused')"],
            waitSeconds: 0,
            requestTimeoutMs: 30_000,
          },
          abort.signal,
        );
      } catch (error) {
        abortFailure = error;
      }
      expect(abortFailure).toBeInstanceOf(Error);
      expect((abortFailure as Error).name).toBe("AbortError");
      expect(Date.now() - abortStartedAt).toBeLessThan(5_000);
    } finally {
      await server.stop(true);
      await rm(worktreesDir, { recursive: true, force: true });
    }
  });

  test("stalled reply and settle calls time out so a finished job still returns", async () => {
    const worktreesDir = await makeTempCacheDir("pull-timeout-settle");
    const paths: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const pathname = new URL(request.url).pathname;
        paths.push(pathname);
        if (pathname === "/tasks/claim") {
          return Response.json({
            task: { id: "t1", channel: "swarm/r1", text: "do the thing" },
            claim: {
              epoch: 1,
              token: "claim-tok",
              until: "2099-01-01T00:00:00Z",
            },
          });
        }
        return new Promise<Response>(() => {});
      },
    });
    try {
      const startedAt = Date.now();
      const result = await runLocalPullOnce({
        boardUrl: `http://127.0.0.1:${server.port}`,
        boardToken: "tok",
        worktreesDir,
        channel: "swarm/",
        command: ["bun", "-e", "console.log('unused')"],
        waitSeconds: 0,
        requestTimeoutMs: 150,
        executor: async () => ({ exitCode: 0, stdout: "done", stderr: "" }),
      });
      expect(Date.now() - startedAt).toBeLessThan(10_000);
      expect(result.claimed).toBe(true);
      // The completion never landed, so the job is reported as not settled ok.
      expect(result.ok).toBe(false);
      expect(paths).toEqual([
        "/tasks/claim",
        "/messages",
        // Tried again, and never turned into a failure of work that succeeded.
        "/tasks/t1/complete",
        "/tasks/t1/complete",
        "/tasks/t1/complete",
        "/tasks/t1/complete",
      ]);
    } finally {
      await server.stop(true);
      await rm(worktreesDir, { recursive: true, force: true });
    }
  });
});
