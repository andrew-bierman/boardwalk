/**
 * The workerd receipt: proves the real-runtime behaviors the bun:sqlite shim structurally
 * cannot — `board()` serving under workerd, an authenticated request reaching the DO backend,
 * an unauthenticated request failing closed (401), and exact error statuses crossing the
 * Worker→DO boundary. It shells out to the `wrangler dev` CLI (as a Node process — wrangler's
 * programmatic APIs hang or miswire under the Bun runtime) against `templates/worker/`
 * and writes evidence/workerd-0.1.0.json.
 *
 * Flags: `--json out=<path>` writes the receipt JSON to `path` (default evidence/).
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Paths under this script's directory, as plain strings (Bun's URL type vs Node's fs types). */
const here = (rel: string): string =>
  fileURLToPath(new URL(rel, import.meta.url) as unknown as string);

const evidenceDir = here("../evidence/");
const defaultReceiptPath = join(evidenceDir, "workerd-0.1.0.json");
const templateDir = here("../templates/worker/");
const wranglerBin = here("../node_modules/wrangler/bin/wrangler.js");
const DEV_VARS = "BOARD_TOKEN=receipt-test-token\n";

const parseOut = (argv: readonly string[]): string => {
  for (const arg of argv) {
    if (arg.startsWith("--json out=")) {
      const out = arg.slice("--json out=".length).trim();
      if (out === "") break;
      return out.startsWith("/") ? out : join(evidenceDir, out);
    }
  }
  return defaultReceiptPath;
};

type Check = { name: string; ok: boolean; detail: string };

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
    const chunk = await Promise.race([
      reader.read(),
      new Promise<"timeout">((resolve) =>
        setTimeout(
          () => resolve("timeout"),
          Math.max(deadline - Date.now(), 250),
        ),
      ),
    ]);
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

type Proc = ReturnType<typeof Bun.spawn>;

const run = async (): Promise<void> => {
  const receiptPath = parseOut(process.argv.slice(2));
  const checks: Check[] = [];
  const startedAt = new Date().toISOString();
  const port = 18790;
  const base = `http://127.0.0.1:${port}`;
  let proc: Proc | null = null;

  const record = (name: string, ok: boolean, detail = ""): void => {
    checks.push({ name, ok, detail });
    console.log(`  ${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
  };

  // wrangler dev forwards worker vars from .dev.vars (not the shell environment); the
  // receipt writes a disposable one so the verifier's credential exists in dev.
  await Bun.write(`${templateDir}.dev.vars`, DEV_VARS);
  try {
    proc = Bun.spawn(
      ["node", wranglerBin, "dev", "--port", String(port), "--ip", "127.0.0.1"],
      {
        cwd: templateDir,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, WRANGLER_SEND: "false" },
      },
    );
    const ready = await waitUntilReady(
      proc.stdout as ReadableStream<Uint8Array>,
      60_000,
    );
    if (!ready) {
      const stderr = await new Response(
        proc.stderr as ReadableStream<Uint8Array>,
      ).text();
      record("wrangler dev started", false, stderr.slice(-600));
    } else {
      // wrangler's outer server answers 503 until the user worker is actually serving.
      let discovery: Response;
      let attempts = 0;
      do {
        await new Promise((resolve) => setTimeout(resolve, 400));
        discovery = await fetch(`${base}/`);
        attempts += 1;
      } while (discovery.status === 503 && attempts < 25);

      // 1. Discovery: board() imports and serves under workerd — the runtime fact.
      const discoveryBody = (await discovery
        .json()
        .catch(() => null)) as Record<string, unknown> | null;
      record(
        "discovery",
        discovery.status === 200 &&
          typeof discoveryBody?.version === "string" &&
          typeof discoveryBody?.url === "string",
        `status ${discovery.status} after ${attempts} polls`,
      );

      // 2. An authenticated request reaches the DO backend: GET /tasks answers 200
      //    with a tasks array, proving auth passed AND the DO backend served the read.
      const tasks = await fetch(`${base}/tasks`, {
        headers: { authorization: "Bearer receipt-test-token" },
      });
      const tasksBody = (await tasks.json().catch(() => null)) as {
        tasks?: unknown;
      } | null;
      record(
        "authenticated request reaches the backend",
        tasks.status === 200 && Array.isArray(tasksBody?.tasks),
        `status ${tasks.status}`,
      );

      // 3. Fail closed: the same request without the token answers 401.
      const unauthed = await fetch(`${base}/tasks`);
      record(
        "unauthenticated request answers 401",
        unauthed.status === 401,
        `status ${unauthed.status}`,
      );

      // 4. Error crossing: a DO refusal crosses the Worker→DO boundary with status and code intact.
      const missing = await fetch(`${base}/tasks/nonexistent/claim`, {
        method: "POST",
        headers: {
          authorization: "Bearer receipt-test-token",
          "content-type": "application/json",
        },
        body: "{}",
      });
      const missingBody = (await missing.json().catch(() => null)) as {
        error?: { code?: string };
      } | null;
      record(
        "error status and code cross the DO boundary",
        missing.status === 404 &&
          missingBody?.error?.code === "message_not_found",
        `status ${missing.status} code ${missingBody?.error?.code ?? "none"}`,
      );
    }
  } catch (error) {
    record("workerd runtime started", false, String(error));
  } finally {
    proc?.kill();
    rmSync(`${templateDir}.dev.vars`, { force: true });
  }

  const receipt = {
    backend: "board-cloudflare",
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
  console.error("board-cloudflare workerd receipt crashed:", error);
  process.exit(1);
});
