/**
 * The workerd receipt: proves the real-runtime behaviors the bun:sqlite shim structurally
 * cannot — `board()` serving under workerd, shared-token fail-closed auth, channel/message/
 * thread/task persistence in a real SQLite Durable Object, narrowed `x-board-can` enforcement
 * across the Worker→DO boundary, and exact error statuses crossing the DO boundary. It shells
 * out to the `wrangler dev` CLI (as a Node process — wrangler's programmatic APIs hang or
 * miswire under the Bun runtime) against `templates/worker/` using an ephemeral port,
 * `--var` secret injection (never touching `.dev.vars`), and a disposable `--persist-to`
 * scratch directory, then writes `evidence/workerd-0.1.0.json`.
 *
 * Flags: `--json out=<path>` writes the receipt JSON to `path` (default evidence/).
 */
import { board, type Board } from "@vercel/board";
import { conformance, type ConformanceReport } from "@vercel/board/conformance";
import {
  mkdirSync,
  mkdtempSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Paths under this script's directory, as plain strings (Bun's URL type vs Node's fs types). */
const here = (rel: string): string =>
  fileURLToPath(new URL(rel, import.meta.url) as unknown as string);

const evidenceDir = here("../evidence/");
const defaultReceiptPath = join(evidenceDir, "workerd-0.1.0.json");
const templateDir = here("../templates/worker/");
const wranglerBin = here("../node_modules/wrangler/bin/wrangler.js");
const RECEIPT_TOKEN = "receipt-test-token";
const HEADER_PREFIX = /^\/__h\/([^/]+)(\/.*)?$/;
const MANAGED_ENV_KEYS = [
  "BOARD_URL",
  "BOARD_TOKEN",
  "BOARD_PROFILE",
  "BOARD_AVATAR",
  "VERCEL",
  "VERCEL_AUTOMATION_BYPASS_SECRET",
] as const;

const parseOut = (argv: readonly string[]): string => {
  for (const [index, arg] of argv.entries()) {
    // One quoted argument, or the two an unquoted `--json out=<path>` arrives as.
    const flag = arg === "--json" ? `${arg} ${argv[index + 1] ?? ""}` : arg;
    if (flag.startsWith("--json out=")) {
      const out = flag.slice("--json out=".length).trim();
      if (out === "") break;
      return out.startsWith("/") ? out : join(evidenceDir, out);
    }
  }
  return defaultReceiptPath;
};

type Check = { name: string; ok: boolean; detail: string };

type MessagePayload = {
  id?: string;
  channel?: string;
  text?: string;
  re?: string;
  task?: {
    state?: string;
    result?: string;
  };
};

type BoardEntryPayload = {
  id?: string;
  slug?: string;
  title?: string;
};

type EventPayload = {
  type?: string;
  payload?: { channel?: string };
  message?: { channel?: string };
};

const eventChannel = (entry: EventPayload): string | undefined =>
  entry.message?.channel ?? entry.payload?.channel;

/** Allocates a free ephemeral TCP port on 127.0.0.1. */
const allocateFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("failed to allocate an ephemeral TCP port"));
        return;
      }
      const { port } = address;
      server.close((closeError) => {
        if (closeError) reject(closeError);
        else resolve(port);
      });
    });
  });

/** Resolves the worker listen port from WORKERD_PORT if set, otherwise an ephemeral port. */
const resolveWorkerPort = async (): Promise<number> => {
  const raw = process.env.WORKERD_PORT?.trim();
  if (!raw) return allocateFreePort();
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`invalid WORKERD_PORT: ${raw}`);
  }
  return parsed;
};

/** Waits until wrangler's stdout says Ready (or the deadline passes). */
const waitUntilReady = async (
  stream: ReadableStream<Uint8Array>,
  deadlineMs: number,
): Promise<boolean> => {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let text = "";
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const chunk = await Promise.race([
      reader.read(),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(
          () => resolve("timeout"),
          Math.max(deadline - Date.now(), 250),
        );
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (chunk === "timeout") break;
    if (chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
    if (text.includes("Ready on") || text.includes("Listening at")) {
      reader.releaseLock();
      return true;
    }
  }
  reader.releaseLock();
  return false;
};

/** Drains remaining chunks from a stream so a child process never blocks on a full pipe. */
const drainStream = async (
  stream: ReadableStream<Uint8Array>,
): Promise<void> => {
  const reader = stream.getReader();
  try {
    while (!(await reader.read()).done) {
      // Discard output after startup readiness has been observed.
    }
  } catch {
    // Ignore close/cancel errors during process shutdown.
  } finally {
    reader.releaseLock();
  }
};

type Proc = ReturnType<typeof Bun.spawn>;

/** Terminates the spawned wrangler process and waits cleanly for exit. */
const stopProcess = async (proc: Proc | null): Promise<void> => {
  if (proc === null || proc.exitCode !== null) return;
  proc.kill("SIGTERM");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exited = await Promise.race([
    proc.exited.then(() => true),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), 5_000);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (!exited && proc.exitCode === null) {
    proc.kill("SIGKILL");
    await proc.exited;
  }
};

const fetchWithTimeout = (
  url: string,
  init: RequestInit = {},
  timeoutMs = 15_000,
): Promise<Response> =>
  fetch(url, {
    ...init,
    signal: init.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs),
  });

const readJson = async <T>(response: Response): Promise<T | null> =>
  (await response.json().catch(() => null)) as T | null;

/** Removes a directory only if it is empty, preserving concurrent or developer state. */
const tryRemoveEmptyDir = (dir: string): void => {
  try {
    rmdirSync(dir);
  } catch {
    // Absent or non-empty (e.g. concurrent receipt run or existing local state).
  }
};

const run = async (): Promise<void> => {
  const receiptPath = parseOut(process.argv.slice(2));
  const checks: Check[] = [];
  const startedAt = new Date().toISOString();
  const port = await resolveWorkerPort();
  let inspectorPort = await allocateFreePort();
  while (inspectorPort === port) {
    inspectorPort = await allocateFreePort();
  }
  const base = `http://127.0.0.1:${port}`;
  const tempBase =
    process.env.TMPDIR?.trim() || join(homedir(), ".cache", "boardwalk", "tmp");
  mkdirSync(tempBase, { recursive: true });
  const scratchDir = mkdtempSync(join(tempBase, "workerd-receipt-"));
  let proc: Proc | null = null;
  let cleanupPromise: Promise<void> | null = null;

  const cleanup = (): Promise<void> => {
    if (cleanupPromise === null) {
      cleanupPromise = (async () => {
        const current = proc;
        proc = null;
        await stopProcess(current);
        rmSync(scratchDir, { recursive: true, force: true });
        tryRemoveEmptyDir(join(templateDir, ".wrangler", "tmp"));
        tryRemoveEmptyDir(join(templateDir, ".wrangler"));
      })();
    }
    return cleanupPromise;
  };

  const onSignal = (signal: NodeJS.Signals): void => {
    void cleanup().finally(() => {
      process.exit(signal === "SIGINT" ? 130 : 143);
    });
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const record = (name: string, ok: boolean, detail = ""): void => {
    checks.push({ name, ok, detail });
    console.log(`  ${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
  };

  const authHeaders = (
    extra: Record<string, string> = {},
  ): Record<string, string> => ({
    authorization: `Bearer ${RECEIPT_TOKEN}`,
    ...extra,
  });

  const jsonHeaders = (
    extra: Record<string, string> = {},
  ): Record<string, string> =>
    authHeaders({ "content-type": "application/json", ...extra });

  const wranglerEnv = {
    ...process.env,
    TMPDIR: scratchDir,
    WRANGLER_CACHE_DIR: join(scratchDir, "cache"),
    WRANGLER_SEND: "false",
    WRANGLER_SEND_METRICS: "false",
  };
  const stateDir = join(scratchDir, "state");

  try {
    // Apply D1 directory migrations into the disposable local state directory before starting workerd.
    const migrateProc = Bun.spawn(
      [
        "node",
        wranglerBin,
        "d1",
        "migrations",
        "apply",
        "BOARDS_DB",
        "--local",
        "--config",
        join(templateDir, "wrangler.jsonc"),
        "--persist-to",
        stateDir,
      ],
      {
        cwd: scratchDir,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...wranglerEnv, CI: "true" },
      },
    );
    proc = migrateProc;
    const migrateStdoutPromise = new Response(
      migrateProc.stdout as ReadableStream<Uint8Array>,
    ).text();
    const migrateStderrPromise = new Response(
      migrateProc.stderr as ReadableStream<Uint8Array>,
    ).text();
    let migrateTimer: ReturnType<typeof setTimeout> | undefined;
    const migrateCode = await Promise.race([
      migrateProc.exited,
      new Promise<"timeout">((resolve) => {
        migrateTimer = setTimeout(() => resolve("timeout"), 60_000);
      }),
    ]);
    if (migrateTimer !== undefined) clearTimeout(migrateTimer);
    if (migrateCode === "timeout") {
      await stopProcess(migrateProc);
      proc = null;
      record("D1 directory migrations applied", false, "timed out after 60s");
      throw new Error("D1 local migrations timed out");
    }
    proc = null;
    const [migrateStdout, migrateStderr] = await Promise.all([
      migrateStdoutPromise,
      migrateStderrPromise,
    ]);
    if (migrateCode !== 0) {
      record(
        "D1 directory migrations applied",
        false,
        `exit ${migrateCode}: ${(migrateStderr || migrateStdout).slice(-500)}`,
      );
      throw new Error("D1 local migrations failed");
    }

    proc = Bun.spawn(
      [
        "node",
        wranglerBin,
        "dev",
        "--config",
        join(templateDir, "wrangler.jsonc"),
        "--port",
        String(port),
        "--ip",
        "127.0.0.1",
        "--inspector-ip",
        "127.0.0.1",
        "--inspector-port",
        String(inspectorPort),
        "--var",
        `BOARD_TOKEN:${RECEIPT_TOKEN}`,
        // Run the Worker as it is deployed: with BOARD_URL set, whatever NODE_ENV the caller exports.
        "--var",
        `BOARD_URL:http://127.0.0.1:${port}`,
        "--persist-to",
        stateDir,
      ],
      {
        cwd: scratchDir,
        stdout: "pipe",
        stderr: "pipe",
        env: wranglerEnv,
      },
    );
    const stderrPromise = new Response(
      proc.stderr as ReadableStream<Uint8Array>,
    ).text();
    const ready = await waitUntilReady(
      proc.stdout as ReadableStream<Uint8Array>,
      60_000,
    );
    if (!ready) {
      await stopProcess(proc);
      proc = null;
      const stderr = await stderrPromise;
      record("wrangler dev started", false, stderr.slice(-600));
    } else {
      // Keep draining stdout/stderr while wrangler runs so pipes cannot block on backpressure.
      void drainStream(proc.stdout as ReadableStream<Uint8Array>);
      void stderrPromise.catch(() => "");

      // wrangler's outer server answers 503 until the user worker is actually serving.
      let discovery: Response;
      let attempts = 0;
      do {
        await new Promise((resolve) => setTimeout(resolve, 400));
        discovery = await fetchWithTimeout(`${base}/`);
        attempts += 1;
      } while (discovery.status === 503 && attempts < 25);

      // 1. Discovery: board() imports and serves under workerd.
      const discoveryBody = await readJson<Record<string, unknown>>(discovery);
      record(
        "discovery",
        discovery.status === 200 &&
          typeof discoveryBody?.version === "string" &&
          typeof discoveryBody?.url === "string",
        `status ${discovery.status} after ${attempts} polls`,
      );

      // 2. Unauthenticated request fails closed with 401 and WWW-Authenticate: Bearer.
      const unauthed = await fetchWithTimeout(`${base}/tasks`);
      const unauthedChallenge = unauthed.headers.get("www-authenticate") ?? "";
      record(
        "unauthenticated request fails closed",
        unauthed.status === 401 && unauthedChallenge.includes("Bearer"),
        `status ${unauthed.status} www-authenticate=${unauthedChallenge || "none"}`,
      );

      // 3. Wrong bearer token fails closed with 401.
      const wrongToken = await fetchWithTimeout(`${base}/tasks`, {
        headers: { authorization: "Bearer wrong-token" },
      });
      record(
        "wrong bearer token fails closed",
        wrongToken.status === 401,
        `status ${wrongToken.status}`,
      );

      // 4. Channel creation and post persistence in real DO SQLite.
      const createDev = await fetchWithTimeout(`${base}/channels`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ path: "dev" }),
      });
      const postRoot = await fetchWithTimeout(`${base}/messages`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ channel: "dev", text: "hello from workerd" }),
      });
      const postRootBody = await readJson<{ message?: MessagePayload }>(
        postRoot,
      );
      const rootId = postRootBody?.message?.id;
      const listDev = await fetchWithTimeout(`${base}/messages?channel=dev`, {
        headers: authHeaders(),
      });
      const listDevBody = await readJson<{ messages?: MessagePayload[] }>(
        listDev,
      );
      const persistedRoot = listDevBody?.messages?.find(
        (entry) => entry.id === rootId,
      );
      record(
        "channel creation and post persistence",
        (createDev.status === 200 || createDev.status === 201) &&
          postRoot.status === 201 &&
          typeof rootId === "string" &&
          listDev.status === 200 &&
          persistedRoot?.text === "hello from workerd",
        `channel ${createDev.status}, post ${postRoot.status}, list ${listDev.status}`,
      );

      // 5. Reply and thread read.
      let replyOk = false;
      let replyDetail = "skipped: missing rootId";
      if (typeof rootId === "string") {
        const postReply = await fetchWithTimeout(`${base}/messages`, {
          method: "POST",
          headers: jsonHeaders(),
          body: JSON.stringify({ re: rootId, text: "reply from workerd" }),
        });
        const postReplyBody = await readJson<{ message?: MessagePayload }>(
          postReply,
        );
        const replyId = postReplyBody?.message?.id;
        const threadRes = await fetchWithTimeout(
          `${base}/messages/${encodeURIComponent(rootId)}`,
          {
            headers: authHeaders(),
          },
        );
        const threadBody = await readJson<{
          message?: MessagePayload;
          replies?: MessagePayload[];
        }>(threadRes);
        const matchedReply = threadBody?.replies?.find(
          (entry) => entry.id === replyId,
        );
        replyOk =
          postReply.status === 201 &&
          typeof replyId === "string" &&
          threadRes.status === 200 &&
          threadBody?.message?.id === rootId &&
          threadBody?.message?.text === "hello from workerd" &&
          matchedReply?.text === "reply from workerd";
        replyDetail = `reply ${postReply.status}, thread ${threadRes.status} (${threadBody?.replies?.length ?? 0} replies)`;
      }
      record("reply and thread read", replyOk, replyDetail);

      // 6. Task create, claim, and complete lifecycle with fencing epoch + token.
      const createTask = await fetchWithTimeout(`${base}/tasks`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ channel: "dev", text: "workerd e2e task" }),
      });
      const createTaskBody = await readJson<{ task?: MessagePayload }>(
        createTask,
      );
      const taskId = createTaskBody?.task?.id;
      let taskOk = false;
      let taskDetail = `create ${createTask.status}`;
      if (createTask.status === 201 && typeof taskId === "string") {
        const claimTask = await fetchWithTimeout(
          `${base}/tasks/${encodeURIComponent(taskId)}/claim`,
          {
            method: "POST",
            headers: jsonHeaders(),
            body: "{}",
          },
        );
        const claimBody = await readJson<{
          task?: MessagePayload;
          claim?: { epoch?: number; token?: string };
        }>(claimTask);
        const epoch = claimBody?.claim?.epoch;
        const token = claimBody?.claim?.token;
        taskDetail = `create ${createTask.status}, claim ${claimTask.status}`;
        if (
          claimTask.status === 200 &&
          typeof epoch === "number" &&
          typeof token === "string" &&
          token.length > 0
        ) {
          const completeTask = await fetchWithTimeout(
            `${base}/tasks/${encodeURIComponent(taskId)}/complete`,
            {
              method: "POST",
              headers: jsonHeaders(),
              body: JSON.stringify({
                epoch,
                token,
                result: "completed from workerd",
              }),
            },
          );
          const completeBody = await readJson<{ task?: MessagePayload }>(
            completeTask,
          );
          taskOk =
            completeTask.status === 200 &&
            completeBody?.task?.task?.state === "completed" &&
            completeBody?.task?.task?.result === "completed from workerd";
          taskDetail = `create ${createTask.status}, claim ${claimTask.status}, complete ${completeTask.status} state=${completeBody?.task?.task?.state ?? "none"}`;
        }
      }
      record("task create, claim, and complete lifecycle", taskOk, taskDetail);

      // 7. Narrowed x-board-can authorization across the Worker→DO boundary.
      const createSecret = await fetchWithTimeout(`${base}/channels`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ path: "secret" }),
      });
      const secretText = "secret payload from workerd";
      const postSecret = await fetchWithTimeout(`${base}/messages`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ channel: "secret", text: secretText }),
      });
      const postSecretBody = await readJson<{ message?: MessagePayload }>(
        postSecret,
      );
      const secretId = postSecretBody?.message?.id;
      const narrowedHeaders = authHeaders({ "x-board-can": "dev/=read" });
      const secretList = await fetchWithTimeout(
        `${base}/messages?channel=secret`,
        {
          headers: narrowedHeaders,
        },
      );
      const secretListBody = await readJson<{ messages?: MessagePayload[] }>(
        secretList,
      );
      const secretDirect =
        typeof secretId === "string"
          ? await fetchWithTimeout(
              `${base}/messages/${encodeURIComponent(secretId)}`,
              {
                headers: narrowedHeaders,
              },
            )
          : null;
      const narrowedEvents = await fetchWithTimeout(`${base}/events?after=0`, {
        headers: narrowedHeaders,
      });
      const narrowedEventsRaw = await narrowedEvents.text();
      let narrowedEventsBody: { events?: EventPayload[] } | null = null;
      try {
        narrowedEventsBody = JSON.parse(narrowedEventsRaw) as {
          events?: EventPayload[];
        };
      } catch {
        narrowedEventsBody = null;
      }
      const events = narrowedEventsBody?.events ?? [];
      const devEventCount = events.filter(
        (entry) => eventChannel(entry) === "dev",
      ).length;
      const secretEventCount = events.filter(
        (entry) => eventChannel(entry) === "secret",
      ).length;
      record(
        "narrowed x-board-can authorization across DO boundary",
        (createSecret.status === 200 || createSecret.status === 201) &&
          postSecret.status === 201 &&
          typeof secretId === "string" &&
          secretList.status === 200 &&
          Array.isArray(secretListBody?.messages) &&
          secretListBody.messages.length === 0 &&
          secretDirect?.status === 404 &&
          narrowedEvents.status === 200 &&
          devEventCount > 0 &&
          secretEventCount === 0 &&
          !narrowedEventsRaw.includes(secretText),
        `secret list=${secretListBody?.messages?.length ?? -1}, direct=${secretDirect?.status ?? 0}, events dev=${devEventCount} secret=${secretEventCount}`,
      );

      // 8. Error crossing: a DO refusal crosses the Worker→DO boundary with status and code intact.
      const missing = await fetchWithTimeout(
        `${base}/tasks/nonexistent/claim`,
        {
          method: "POST",
          headers: jsonHeaders(),
          body: "{}",
        },
      );
      const missingBody = await readJson<{ error?: { code?: string } }>(
        missing,
      );
      record(
        "error status and code cross the DO boundary",
        missing.status === 404 &&
          missingBody?.error?.code === "message_not_found",
        `status ${missing.status} code ${missingBody?.error?.code ?? "none"}`,
      );

      // 9. D1 /boards directory fails closed without auth.
      const unauthedBoards = await fetchWithTimeout(`${base}/boards`);
      const unauthedBoardsChallenge =
        unauthedBoards.headers.get("www-authenticate") ?? "";
      record(
        "D1 /boards endpoint fails closed without auth",
        unauthedBoards.status === 401 &&
          unauthedBoardsChallenge.includes("Bearer"),
        `status ${unauthedBoards.status} www-authenticate=${unauthedBoardsChallenge || "none"}`,
      );

      // 10. D1 board directory CRUD (list, create, conflict, validation, rename, 404).
      const initialBoards = await fetchWithTimeout(`${base}/boards`, {
        headers: authHeaders(),
      });
      const initialBoardsBody = await readJson<{
        boards?: BoardEntryPayload[];
      }>(initialBoards);
      const createAlpha = await fetchWithTimeout(`${base}/boards`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ slug: "alpha", title: "Alpha Board" }),
      });
      const createAlphaBody = await readJson<{ board?: BoardEntryPayload }>(
        createAlpha,
      );
      const duplicateAlpha = await fetchWithTimeout(`${base}/boards`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ slug: "alpha", title: "Duplicate" }),
      });
      const invalidSlug = await fetchWithTimeout(`${base}/boards`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ slug: "Bad_Slug!", title: "Invalid" }),
      });
      const renameAlpha = await fetchWithTimeout(`${base}/boards/alpha`, {
        method: "PATCH",
        headers: jsonHeaders(),
        body: JSON.stringify({ title: "Alpha Renamed" }),
      });
      const renameAlphaBody = await readJson<{ board?: BoardEntryPayload }>(
        renameAlpha,
      );
      const renameMissing = await fetchWithTimeout(`${base}/boards/missing`, {
        method: "PATCH",
        headers: jsonHeaders(),
        body: JSON.stringify({ title: "Nope" }),
      });
      record(
        "D1 board directory CRUD",
        initialBoards.status === 200 &&
          Array.isArray(initialBoardsBody?.boards) &&
          initialBoardsBody.boards.length === 0 &&
          createAlpha.status === 201 &&
          createAlphaBody?.board?.slug === "alpha" &&
          duplicateAlpha.status === 409 &&
          invalidSlug.status === 400 &&
          renameAlpha.status === 200 &&
          renameAlphaBody?.board?.title === "Alpha Renamed" &&
          renameMissing.status === 404,
        `create ${createAlpha.status}, dup ${duplicateAlpha.status}, bad ${invalidSlug.status}, patch ${renameAlpha.status}, missing ${renameMissing.status}`,
      );

      // 11. Multi-board Durable Object SQLite isolation across /boards/:slug and root.
      const createBeta = await fetchWithTimeout(`${base}/boards`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ slug: "beta", title: "Beta Board" }),
      });
      const alphaChannel = await fetchWithTimeout(
        `${base}/boards/alpha/channels`,
        {
          method: "POST",
          headers: jsonHeaders(),
          body: JSON.stringify({ path: "ops" }),
        },
      );
      const betaChannel = await fetchWithTimeout(
        `${base}/boards/beta/channels`,
        {
          method: "POST",
          headers: jsonHeaders(),
          body: JSON.stringify({ path: "ops" }),
        },
      );
      const alphaPost = await fetchWithTimeout(
        `${base}/boards/alpha/messages`,
        {
          method: "POST",
          headers: jsonHeaders(),
          body: JSON.stringify({ channel: "ops", text: "only-in-alpha" }),
        },
      );
      const betaPost = await fetchWithTimeout(`${base}/boards/beta/messages`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({ channel: "ops", text: "only-in-beta" }),
      });
      const alphaList = await fetchWithTimeout(
        `${base}/boards/alpha/messages?channel=ops`,
        { headers: authHeaders() },
      );
      const betaList = await fetchWithTimeout(
        `${base}/boards/beta/messages?channel=ops`,
        { headers: authHeaders() },
      );
      const rootOpsList = await fetchWithTimeout(
        `${base}/messages?channel=ops`,
        {
          headers: authHeaders(),
        },
      );
      const alphaMessages =
        (await readJson<{ messages?: MessagePayload[] }>(alphaList))
          ?.messages ?? [];
      const betaMessages =
        (await readJson<{ messages?: MessagePayload[] }>(betaList))?.messages ??
        [];
      const rootOpsMessages =
        (await readJson<{ messages?: MessagePayload[] }>(rootOpsList))
          ?.messages ?? [];
      record(
        "multi-board DO SQLite isolation across /boards/:slug",
        createBeta.status === 201 &&
          (alphaChannel.status === 200 || alphaChannel.status === 201) &&
          (betaChannel.status === 200 || betaChannel.status === 201) &&
          alphaPost.status === 201 &&
          betaPost.status === 201 &&
          alphaMessages.map((m) => m.text).join(",") === "only-in-alpha" &&
          betaMessages.map((m) => m.text).join(",") === "only-in-beta" &&
          rootOpsMessages.length === 0,
        `alpha=${alphaMessages.length} beta=${betaMessages.length} root=${rootOpsMessages.length}`,
      );

      // 12. D1 board delete removes directory entry and blocks routing.
      const deleteBeta = await fetchWithTimeout(`${base}/boards/beta`, {
        method: "DELETE",
        headers: authHeaders(),
      });
      const betaAfterDelete = await fetchWithTimeout(
        `${base}/boards/beta/messages?channel=ops`,
        { headers: authHeaders() },
      );
      const boardsAfterDelete = await fetchWithTimeout(`${base}/boards`, {
        headers: authHeaders(),
      });
      const boardsAfterDeleteBody = await readJson<{
        boards?: BoardEntryPayload[];
      }>(boardsAfterDelete);
      const remainingSlugs = (boardsAfterDeleteBody?.boards ?? []).map(
        (entry) => entry.slug,
      );
      record(
        "D1 board delete removes directory entry and blocks routing",
        deleteBeta.status === 200 &&
          betaAfterDelete.status === 404 &&
          remainingSlugs.length === 1 &&
          remainingSlugs[0] === "alpha",
        `delete ${deleteBeta.status}, post-delete route ${betaAfterDelete.status}, remaining=${remainingSlugs.join(",")}`,
      );

      // 13. Full @vercel/board/conformance suite running live against workerd /boards/conformance-e2e.
      const createConfBoard = await fetchWithTimeout(`${base}/boards`, {
        method: "POST",
        headers: jsonHeaders(),
        body: JSON.stringify({
          slug: "conformance-e2e",
          title: "Conformance E2E",
        }),
      });
      const headerRoutes = new Map<string, Record<string, string>>();
      const proxyServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 30,
        async fetch(request) {
          const parsed = new URL(request.url);
          const match = HEADER_PREFIX.exec(parsed.pathname);
          let targetPath = parsed.pathname;
          const headers = new Headers(request.headers);
          if (match !== null) {
            const routeId = match[1];
            const extra = routeId ? headerRoutes.get(routeId) : undefined;
            if (extra === undefined) {
              return new Response("not found", { status: 404 });
            }
            targetPath = match[2] || "/";
            for (const [name, value] of Object.entries(extra)) {
              headers.set(name, value);
            }
          }
          // fetch decodes a compressed answer but leaves its content-encoding
          // on, so handing it back would have the client decode it twice.
          headers.set("accept-encoding", "identity");
          const upstreamUrl = `${base}/boards/conformance-e2e${targetPath}${parsed.search}`;
          const hasBody = request.method !== "GET" && request.method !== "HEAD";
          const body = hasBody ? await request.arrayBuffer() : undefined;
          return fetch(upstreamUrl, {
            method: request.method,
            headers,
            ...(body !== undefined ? { body } : {}),
            signal: request.signal,
          });
        },
      });
      const proxyUrl = `http://127.0.0.1:${proxyServer.port}`;
      const savedEnv = new Map<
        (typeof MANAGED_ENV_KEYS)[number],
        string | undefined
      >();
      for (const key of MANAGED_ENV_KEYS) {
        savedEnv.set(key, process.env[key]);
        delete process.env[key];
      }
      process.env.BOARD_URL = proxyUrl;
      process.env.BOARD_TOKEN = RECEIPT_TOKEN;

      const clientAt = (url: string): Board => {
        const previousUrl = process.env.BOARD_URL;
        process.env.BOARD_URL = url;
        try {
          return board();
        } finally {
          if (previousUrl === undefined) delete process.env.BOARD_URL;
          else process.env.BOARD_URL = previousUrl;
        }
      };

      const withHeaders = (headers: Record<string, string>): Board => {
        const id = crypto.randomUUID();
        headerRoutes.set(id, { ...headers });
        return clientAt(`${proxyUrl}/__h/${id}`);
      };

      let confReport: ConformanceReport | null = null;
      try {
        if (createConfBoard.status === 201) {
          confReport = await conformance(clientAt(proxyUrl), {
            withHeaders,
            withCan: (can) => withHeaders({ "x-board-can": can }),
          });
        }
      } finally {
        proxyServer.stop(true);
        for (const [key, value] of savedEnv) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      const confPassed =
        confReport?.checks.filter((check) => check.status === "passed")
          .length ?? 0;
      const confFailed =
        confReport?.checks.filter((check) => check.status === "failed") ?? [];
      const confSkipped =
        confReport?.checks.filter((check) => check.status === "skipped")
          .length ?? 0;
      const failureSummary =
        confFailed.length > 0
          ? ` failures=[${confFailed.map((c) => `${c.group}:${c.name}`).join("; ")}]`
          : "";
      record(
        "live @vercel/board/conformance over workerd /boards/:slug",
        createConfBoard.status === 201 &&
          confReport !== null &&
          confReport.ok &&
          confFailed.length === 0 &&
          confPassed >= 60,
        `passed=${confPassed} failed=${confFailed.length} skipped=${confSkipped}${failureSummary}`,
      );
    }
  } catch (error) {
    record("workerd runtime started", false, String(error));
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await cleanup();
  }

  const receipt = {
    backend: "boardwalk-cf",
    suite: "scripts/receipt-workerd.ts",
    startedAt,
    finishedAt: new Date().toISOString(),
    ok: checks.every((check) => check.ok),
    checks,
  };

  mkdirSync(dirname(receiptPath), { recursive: true });
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);

  console.log(`  receipt: ${receiptPath}`);
  console.log(`  ok: ${receipt.ok}`);
  process.exitCode = receipt.ok ? 0 : 1;
};

run().catch((error: unknown) => {
  console.error("boardwalk-cf workerd receipt crashed:", error);
  process.exit(1);
});
