/**
 * End-to-end lifecycle of the local runner daemon: real child processes, real
 * loopback HTTP, and the real Worker app on the `bun:sqlite` board. Covers what
 * happens to a run's processes, worktree, and task when the run ends oddly.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  buildWorktreePath,
  createLocalPushServer,
  runLocalPullOnce,
  type LocalPullConfig,
  type LocalPushConfig,
} from "./runners/local-daemon.ts";
import {
  BOARDWALK_SIGNATURE_HEADER,
  BOARDWALK_TIMESTAMP_HEADER,
  PushRunner,
  signPushDispatch,
} from "./runners/push.ts";
import {
  CloudflareSandboxRunner,
  type CloudflareSandboxNamespace,
} from "./runners/sandbox.ts";
import type { RunnerJob } from "./runners/types.ts";
import { createInProcessCluster } from "./test-helpers.ts";
import { createBoardwalkApp, type BoardwalkAppEnv } from "./worker.ts";

const TOKEN = "lifecycle-board-token";
const PUSH_SECRET = "lifecycle-push-secret";
const CLI_PATH = join(import.meta.dir, "runners", "local-cli.ts");

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Rejects a wait that outlives its bound, naming what it was waiting for. */
function within<T>(promise: Promise<T>, what: string, ms = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`timed out waiting for ${what}`)),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Re-checks a condition outside this process until it holds. */
async function eventually(
  check: () => boolean | Promise<boolean>,
  what: string,
  ms = 10_000,
): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Waits for a child to write its pid, and makes sure that process dies with the test. */
async function pidFrom(path: string): Promise<number> {
  let pid = 0;
  await eventually(async () => {
    if (!existsSync(path)) return false;
    const raw = await readFile(path, "utf8");
    if (!raw.endsWith("\n")) return false;
    pid = Number(raw.trim());
    return pid > 0;
  }, `a pid in ${path}`);
  cleanups.push(() => {
    if (isAlive(pid)) process.kill(pid, "SIGKILL");
  });
  return pid;
}

interface TaskOnBoard {
  state: string;
  result: string | null;
  reason: string | null;
}

async function stage() {
  const root = join(homedir(), ".cache", "boardwalk", "tmp", "tests");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "lifecycle-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));

  const cluster = createInProcessCluster();
  cleanups.push(() => cluster.closeAll());
  const app = createBoardwalkApp({
    transportFor: cluster.transportFor,
    blobsFor: cluster.blobsFor,
    adminFor: cluster.adminFor,
  });
  const env: BoardwalkAppEnv = {
    BOARD: cluster.binding,
    BOARD_TOKEN: TOKEN,
    BOARD_URL: "https://board.example",
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => app.fetch(request, env),
  });
  cleanups.push(() => server.stop(true));
  const boardUrl = `http://127.0.0.1:${server.port}`;

  const call = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const res = await fetch(`${boardUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status}`);
    return res.json();
  };

  const worktreesDir = join(dir, "worktrees");
  const base = {
    boardUrl,
    boardToken: TOKEN,
    worktreesDir,
    leaseSeconds: 60,
    renewIntervalMs: 25,
    killGraceMs: 100,
  };
  const pullConfig = (
    command: readonly string[],
    extra: Partial<LocalPullConfig> = {},
  ): LocalPullConfig => ({
    ...base,
    channel: "swarm/",
    waitSeconds: 0,
    command,
    ...extra,
  });
  const pushServer = (
    command: readonly string[],
    extra: Partial<LocalPushConfig> = {},
  ) => {
    const handle = createLocalPushServer({
      ...base,
      signingSecret: PUSH_SECRET,
      port: 0,
      command,
      ...extra,
    });
    cleanups.push(() => handle.stop());
    return handle;
  };

  return {
    dir,
    boardUrl,
    worktreesDir,
    pullConfig,
    pushServer,
    async createTask(text = "do the work"): Promise<string> {
      const created = (await call("POST", "/tasks", {
        channel: "swarm/r1",
        text,
        labels: { "swarm.repo": "acme/demo" },
      })) as { task: { id: string } };
      return created.task.id;
    },
    async task(id: string): Promise<TaskOnBoard> {
      const thread = (await call("GET", `/messages/${id}`)) as {
        message: { task: TaskOnBoard };
      };
      return thread.message.task;
    },
    cancel: (id: string) =>
      call("POST", `/tasks/${id}/cancel`, { reason: "called off" }),
  };
}

function jobFor(taskId: string, id = `r1-${taskId}`): RunnerJob {
  return {
    id,
    board: "general",
    channel: "swarm/r1",
    taskId,
    claimEpoch: null,
    claimToken: null,
    repo: "acme/demo",
    prompt: "do the work",
    role: "work",
    createdAt: "2026-12-20T00:00:00.000Z",
  };
}

let clockSkew = 0;

/** A signed call to a push daemon. Each is signed for a second of its own, so none reads as a replay. */
async function signedCall(
  url: string,
  method: "GET" | "POST",
  pathname: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const rawBody = body === undefined ? "" : JSON.stringify(body);
  clockSkew = (clockSkew + 1) % 100;
  const signed = await signPushDispatch(PUSH_SECRET, rawBody, {
    method,
    pathname,
    nowMs: Date.now() - clockSkew * 1000,
  });
  const res = await fetch(`${url}${pathname}`, {
    method,
    headers: {
      "content-type": "application/json",
      [BOARDWALK_TIMESTAMP_HEADER]: signed.timestamp,
      [BOARDWALK_SIGNATURE_HEADER]: signed.signature,
    },
    ...(method === "POST" ? { body: rawBody } : {}),
  });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

describe("a run's processes", () => {
  test("a background process the agent leaves behind neither holds the run open nor outlives it", async () => {
    const s = await stage();
    const taskId = await s.createTask();
    const pidFile = join(s.dir, "pid");
    const run = runLocalPullOnce(
      s.pullConfig(
        ["sh", "-c", 'sleep 300 & echo $! > "$PID_FILE"; echo agent-finished'],
        { env: { PID_FILE: pidFile } },
      ),
    );
    const pid = await pidFrom(pidFile);
    const result = await within(run, "the run to end with its agent");
    expect(result.ok).toBe(true);
    expect(result.summary).toBe("agent-finished");
    expect(await s.task(taskId)).toMatchObject({
      state: "completed",
      result: "agent-finished",
    });
    await eventually(() => !isAlive(pid), "the background process to die");
  });

  test("a process that left the run's group cannot hold the run open through its output pipe", async () => {
    const s = await stage();
    const taskId = await s.createTask();
    const pidFile = join(s.dir, "pid");
    const run = runLocalPullOnce(
      s.pullConfig(
        [
          "bun",
          "-e",
          `const p = Bun.spawn(["sleep", "300"], { detached: true, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
           p.unref();
           require("node:fs").writeFileSync(process.env.PID_FILE, p.pid + "\\n");
           console.log("agent-finished");
           process.exit(0);`,
        ],
        { env: { PID_FILE: pidFile } },
      ),
    );
    await pidFrom(pidFile);
    const result = await within(run, "the run to end with its agent");
    expect(result.ok).toBe(true);
    expect(await s.task(taskId)).toMatchObject({
      state: "completed",
      result: "agent-finished",
    });
  });

  test("a task canceled mid-run ends the agent's whole process tree, SIGTERM ignored or not", async () => {
    const s = await stage();
    const taskId = await s.createTask();
    const pidFile = join(s.dir, "pid");
    // An ignored signal is inherited, so only the escalation ends the grandchild.
    const run = runLocalPullOnce(
      s.pullConfig(
        ["sh", "-c", 'trap "" TERM; sleep 300 & echo $! > "$PID_FILE"; wait'],
        { env: { PID_FILE: pidFile } },
      ),
    );
    const pid = await pidFrom(pidFile);
    await s.cancel(taskId);
    const result = await within(run, "the canceled run to end");
    expect(result.claimLost).toBe(true);
    await eventually(() => !isAlive(pid), "the grandchild to die");
    expect((await s.task(taskId)).state).toBe("canceled");
    expect(
      existsSync(buildWorktreePath(s.worktreesDir, "acme/demo", result.jobId!)),
    ).toBe(false);
  });
});

describe("a run's wall-clock timeout", () => {
  test("a pull job that exceeds jobTimeoutMs has its process group killed and settles failed", async () => {
    const s = await stage();
    const taskId = await s.createTask();
    const pidFile = join(s.dir, "pid");
    const started = Date.now();
    const run = runLocalPullOnce(
      s.pullConfig(
        ["sh", "-c", 'trap "" TERM; sleep 30 & echo $! > "$PID_FILE"; wait'],
        {
          env: { PID_FILE: pidFile },
          jobTimeoutMs: 250,
          killGraceMs: 100,
        },
      ),
    );
    const pid = await pidFrom(pidFile);
    const result = await within(run, "the timed-out run to end", 5_000);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.claimed).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.claimLost).toBe(false);
    expect(result.summary).toContain("job timed out after 250ms");
    expect(await s.task(taskId)).toMatchObject({
      state: "failed",
      reason: "job timed out after 250ms",
    });
    await eventually(() => !isAlive(pid), "the timed-out process tree to die");
    expect(
      existsSync(buildWorktreePath(s.worktreesDir, "acme/demo", result.jobId!)),
    ).toBe(false);
  });

  test("a push job that exceeds jobTimeoutMs reports failed with the timeout detail", async () => {
    const s = await stage();
    const taskId = await s.createTask();
    const pidFile = join(s.dir, "pid");
    const daemon = s.pushServer(
      ["sh", "-c", 'trap "" TERM; sleep 30 & echo $! > "$PID_FILE"; wait'],
      {
        env: { PID_FILE: pidFile },
        jobTimeoutMs: 250,
        killGraceMs: 100,
        awaitCompletion: true,
      },
    );
    const job = jobFor(taskId);
    const done = await within(
      signedCall(daemon.url, "POST", "/dispatch", { job }),
      "the timed-out push run to settle",
      5_000,
    );
    expect(done.body).toMatchObject({
      ok: false,
      runId: job.id,
      status: "failed",
    });
    expect(String(done.body.detail)).toContain("job timed out after 250ms");
    const pid = await pidFrom(pidFile);
    await eventually(() => !isAlive(pid), "the timed-out process tree to die");
    expect(await s.task(taskId)).toMatchObject({
      state: "failed",
      reason: "job timed out after 250ms",
    });
  });

  test("a jobTimeoutMs above setTimeout's 32-bit limit is capped instead of killing the job at once", async () => {
    const s = await stage();
    for (const jobTimeoutMs of [3_000_000_000, 9_999_999_999]) {
      const taskId = await s.createTask();
      const result = await runLocalPullOnce(
        s.pullConfig(["sh", "-c", "sleep 0.05; echo done"], { jobTimeoutMs }),
      );
      expect(result.ok).toBe(true);
      expect(result.summary).toBe("done");
      expect(await s.task(taskId)).toMatchObject({ state: "completed" });
    }
  });

  test("the --job-timeout-ms CLI flag stops a job and settles it failed", async () => {
    const s = await stage();
    const taskId = await s.createTask();
    const pidFile = join(s.dir, "pid");
    const daemon = Bun.spawn(
      [
        "bun",
        CLI_PATH,
        "--channel",
        "swarm/",
        "--worktrees-dir",
        s.worktreesDir,
        "--job-timeout-ms",
        "300",
        "--",
        "sh",
        "-c",
        'echo $$ > "$PID_FILE"; exec sleep 30',
      ],
      {
        env: {
          ...process.env,
          BOARD_URL: s.boardUrl,
          BOARD_TOKEN: TOKEN,
          PID_FILE: pidFile,
        },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    cleanups.push(() => {
      if (daemon.exitCode === null) daemon.kill("SIGKILL");
    });
    await pidFrom(pidFile);
    await eventually(
      async () => (await s.task(taskId)).state === "failed",
      "the CLI job timeout settlement",
      5_000,
    );
    expect(await s.task(taskId)).toMatchObject({
      state: "failed",
      reason: "job timed out after 300ms",
    });
    daemon.kill("SIGTERM");
    await within(daemon.exited, "the runner daemon to exit", 5_000);
  });

  for (const value of ["", "0", "-5", "soon"]) {
    test(`--job-timeout-ms="${value}" is refused`, async () => {
      const daemon = Bun.spawn(
        ["bun", CLI_PATH, "--job-timeout-ms", value, "--", "true"],
        {
          env: {
            ...process.env,
            BOARD_URL: "http://127.0.0.1:9",
            BOARD_TOKEN: TOKEN,
          },
          stdout: "ignore",
          stderr: "pipe",
        },
      );
      cleanups.push(() => daemon.kill("SIGKILL"));
      expect(await within(daemon.exited, "the runner to refuse")).toBe(1);
      expect(await new Response(daemon.stderr).text()).toContain(
        `Invalid --job-timeout-ms value: ${value}`,
      );
    });
  }
});

describe("a run's output", () => {
  test("a NUL in the output, or a cut through an emoji, still completes a run that succeeded", async () => {
    const s = await stage();
    const outputs = [
      `process.stdout.write("before\\0after")`,
      // The settle note is cut at 897 characters: one ASCII first, so the cut lands inside a pair.
      `process.stdout.write("😀".repeat(5000))`,
      `process.stdout.write("a" + "😀".repeat(5000))`,
    ];
    for (const script of outputs) {
      const taskId = await s.createTask();
      const result = await runLocalPullOnce(
        s.pullConfig(["bun", "-e", script]),
      );
      expect(result.ok).toBe(true);
      expect((await s.task(taskId)).state).toBe("completed");
    }
  });
});

describe("push daemon runs", () => {
  test("a stopped run keeps its id until its process is gone, then the id can run again", async () => {
    const s = await stage();
    const taskId = await s.createTask();
    const pidFile = join(s.dir, "pid");
    const release = join(s.dir, "release");
    // Outlives SIGTERM until told to go, so the stopped run is still there to collide with.
    const daemon = s.pushServer(
      [
        "sh",
        "-c",
        'trap "" TERM; echo $$ > "$PID_FILE"; while [ ! -e "$RELEASE" ]; do sleep 0.02; done; [ -d "$BOARD_WORKTREE" ]',
      ],
      { killGraceMs: 60_000, env: { PID_FILE: pidFile, RELEASE: release } },
    );
    const job = jobFor(taskId);
    expect(
      (await signedCall(daemon.url, "POST", "/dispatch", { job })).status,
    ).toBe(202);
    await pidFrom(pidFile);

    const stop = await signedCall(daemon.url, "POST", `/runs/${job.id}/stop`, {
      runId: job.id,
    });
    expect(stop.body).toMatchObject({ ok: true, stopped: true });

    const again = await signedCall(daemon.url, "POST", "/dispatch", { job });
    expect(again.status).toBe(409);
    const worktree = buildWorktreePath(s.worktreesDir, job.repo, job.id);
    expect(existsSync(worktree)).toBe(true);

    await writeFile(release, "");
    await eventually(
      async () => (await s.task(taskId)).state === "failed",
      "the stopped run to settle",
    );
    await eventually(() => !existsSync(worktree), "the worktree to go");
    const nextTask = await s.createTask();
    let status = 0;
    await eventually(async () => {
      const res = await signedCall(daemon.url, "POST", "/dispatch", {
        job: jobFor(nextTask, job.id),
      });
      status = res.status;
      return status !== 409;
    }, "the id to be free");
    expect(status).toBe(202);
    await eventually(
      async () => (await s.task(nextTask)).state === "completed",
      "the second run to complete",
    );
  });

  test("stopping a run that already finished leaves its outcome as it was", async () => {
    const s = await stage();
    const taskId = await s.createTask();
    const daemon = s.pushServer(["sh", "-c", "echo all-good"], {
      awaitCompletion: true,
    });
    const job = jobFor(taskId);
    const done = await signedCall(daemon.url, "POST", "/dispatch", { job });
    expect(done.body).toMatchObject({ ok: true, status: "completed" });

    const stop = await signedCall(daemon.url, "POST", `/runs/${job.id}/stop`, {
      runId: job.id,
    });
    expect(stop.body).toMatchObject({ ok: true, stopped: false });
    const status = await signedCall(daemon.url, "GET", `/runs/${job.id}`);
    expect(status.body).toMatchObject({
      status: "completed",
      detail: "all-good",
    });
  });

  test("a worktree a crashed daemon left behind does not fail the run that takes its id over", async () => {
    const s = await stage();
    const repoDir = join(s.dir, "repo");
    await mkdir(repoDir);
    const git = (...args: string[]) => {
      const res = Bun.spawnSync(
        [
          "git",
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@boardwalk.local",
          ...args,
        ],
        { cwd: repoDir },
      );
      if (res.exitCode !== 0) throw new Error(res.stderr.toString());
    };
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "init");

    const leftovers = [
      // Killed mid-run: the checkout and git's record of it are both there.
      { directoryStays: true },
      // Directory swept away, git's record of it not.
      { directoryStays: false },
    ];
    for (const { directoryStays } of leftovers) {
      const taskId = await s.createTask();
      const job = jobFor(taskId);
      const worktree = buildWorktreePath(s.worktreesDir, job.repo, job.id);
      git("worktree", "add", "--detach", worktree, "HEAD");
      await writeFile(join(worktree, "stale.txt"), "from the crashed run");
      if (!directoryStays) await rm(worktree, { recursive: true });

      const daemon = s.pushServer(
        ["sh", "-c", "test ! -e stale.txt && echo fresh"],
        { repoDir, awaitCompletion: true },
      );
      const done = await signedCall(daemon.url, "POST", "/dispatch", { job });
      expect(done.body).toMatchObject({ ok: true, detail: "fresh" });
      expect((await s.task(taskId)).state).toBe("completed");
    }

    // One the daemon was told to keep still holds its work after its id comes round again.
    const job = jobFor(await s.createTask());
    const kept = buildWorktreePath(s.worktreesDir, job.repo, job.id);
    git("worktree", "add", "--detach", kept, "HEAD");
    await writeFile(join(kept, "work.txt"), "not collected yet");
    const keeper = s.pushServer(["true"], {
      repoDir,
      awaitCompletion: true,
      cleanupWorktree: false,
    });
    await signedCall(keeper.url, "POST", "/dispatch", { job });
    expect(await Bun.file(join(kept, "work.txt")).text()).toBe(
      "not collected yet",
    );
  });
});

describe("runner mode", () => {
  for (const value of ["Push", "poll"]) {
    test(`RUNNER_MODE="${value}" is refused, not run as pull`, async () => {
      const daemon = Bun.spawn(
        ["bun", CLI_PATH, "--channel", "swarm/", "--", "true"],
        {
          env: {
            ...process.env,
            BOARD_URL: "http://127.0.0.1:9",
            BOARD_TOKEN: TOKEN,
            RUNNER_PUSH_SECRET: PUSH_SECRET,
            RUNNER_MODE: value,
          },
          stdout: "ignore",
          stderr: "pipe",
        },
      );
      cleanups.push(() => daemon.kill("SIGKILL"));
      expect(await within(daemon.exited, "the runner to refuse")).toBe(1);
      expect(await new Response(daemon.stderr).text()).toContain(
        `Invalid RUNNER_MODE value: ${value}`,
      );
    });
  }
});

describe("daemon shutdown", () => {
  for (const [mode, signal] of [
    ["push", "SIGTERM"],
    ["pull", "SIGTERM"],
    ["push", "SIGHUP"],
    ["pull", "SIGHUP"],
  ] as const) {
    test(`${signal} to the ${mode} daemon ends the running agent, settles its task and removes its worktree before exiting`, async () => {
      const s = await stage();
      const taskId = await s.createTask();
      const pidFile = join(s.dir, "pid");
      const probe = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => new Response(),
      });
      const port = probe.port!;
      await probe.stop(true);
      const daemon = Bun.spawn(
        [
          "bun",
          CLI_PATH,
          "--mode",
          mode,
          "--port",
          String(port),
          "--worktrees-dir",
          s.worktreesDir,
          "--",
          "sh",
          "-c",
          'trap "" TERM; echo $$ > "$PID_FILE"; while :; do sleep 0.05; done',
        ],
        {
          env: {
            ...process.env,
            BOARD_URL: s.boardUrl,
            BOARD_TOKEN: TOKEN,
            RUNNER_PUSH_SECRET: PUSH_SECRET,
            PID_FILE: pidFile,
          },
          stdout: "pipe",
          stderr: "inherit",
        },
      );
      cleanups.push(() => {
        if (daemon.exitCode === null) daemon.kill("SIGKILL");
      });
      if (mode === "push") {
        const reader = daemon.stdout.getReader();
        await within(reader.read(), "the daemon to listen");
        reader.releaseLock();
        const res = await signedCall(
          `http://127.0.0.1:${port}`,
          "POST",
          "/dispatch",
          { job: jobFor(taskId) },
        );
        expect(res.status).toBe(202);
      }
      const pid = await pidFrom(pidFile);
      expect((await s.task(taskId)).state).toBe("claimed");

      daemon.kill(signal);
      expect(await within(daemon.exited, "the daemon to exit")).toBe(0);
      expect(isAlive(pid)).toBe(false);
      expect(await s.task(taskId)).toMatchObject({
        state: "failed",
        reason: "job stopped by runner",
      });
      const jobId = mode === "push" ? `r1-${taskId}` : `pull-${taskId}-1`;
      expect(
        existsSync(buildWorktreePath(s.worktreesDir, "acme/demo", jobId)),
      ).toBe(false);
    });
  }
});

describe("Worker-side runners", () => {
  test("a 200 that is not the daemon's answer is not a dispatch", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response("<html>Sign in</html>", {
          headers: { "content-type": "text/html" },
        }),
    });
    cleanups.push(() => server.stop(true));
    const runner = new PushRunner({
      pushUrl: "https://runner.example.com",
      signingSecret: PUSH_SECRET,
      fetch: ((input: string, init?: RequestInit) =>
        fetch(
          `http://127.0.0.1:${server.port}${new URL(input).pathname}`,
          init,
        )) as typeof globalThis.fetch,
    });
    const res = await runner.dispatch(jobFor("1"));
    expect(res.ok).toBe(false);
  });

  test("a sandbox run read as running from its status file is read again, not remembered", async () => {
    const files = new Map<string, string>();
    const namespace: CloudflareSandboxNamespace = {
      idFromName: (name) => name,
      get: () => ({
        exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
        writeFile: async (path, content) => {
          files.set(path, content);
        },
        readFile: async (path) => ({ content: files.get(path) ?? "" }),
        destroy: async () => {},
      }),
    };
    const path = "/workspace/.boardwalk/status.json";
    const runner = new CloudflareSandboxRunner({
      namespace,
      boardUrl: "https://board.example",
    });
    files.set(path, JSON.stringify({ status: "running" }));
    expect((await runner.status("bw-job-x")).status).toBe("running");
    files.set(path, JSON.stringify({ status: "completed" }));
    expect((await runner.status("bw-job-x")).status).toBe("completed");
  });
});

describe("runner port", () => {
  for (const value of ["", "http", "70000"]) {
    test(`RUNNER_PUSH_PORT="${value}" is refused`, async () => {
      const daemon = Bun.spawn(
        ["bun", CLI_PATH, "--mode", "push", "--", "true"],
        {
          env: {
            ...process.env,
            BOARD_URL: "http://127.0.0.1:9",
            BOARD_TOKEN: TOKEN,
            RUNNER_PUSH_SECRET: PUSH_SECRET,
            RUNNER_PUSH_PORT: value,
          },
          stdout: "ignore",
          stderr: "pipe",
        },
      );
      cleanups.push(() => daemon.kill("SIGKILL"));
      expect(await within(daemon.exited, "the runner to refuse")).toBe(1);
      expect(await new Response(daemon.stderr).text()).toContain(
        `Invalid RUNNER_PUSH_PORT value: ${value}`,
      );
    });
  }
});
