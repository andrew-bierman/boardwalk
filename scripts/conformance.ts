/**
 * The conformance harness: runs Board's real conformance suite over HTTP through
 * `cf()` and the Worker→DO JSON boundary (`serializeCaller` → JSON → `handleBackendRequest`
 * → `createBackend()`), served on an ephemeral loopback port with bearer auth and
 * header-injecting `withHeaders` / `withCan` handles so every header-driven check
 * (`x-board-can`, `x-board-profile`, profile ownership, narrowed tasks/watchers/sync)
 * executes against the real proxy path. Writes the machine receipt to
 * evidence/conformance-0.1.0.json.
 *
 * Flags:
 * - `--json out=<path>` writes the machine receipt to `path` instead of the evidence default.
 * - `--json` alone also prints the receipt JSON to stdout, as `vb conformance --json` does.
 *
 * Exit codes are honest: 0 only when every check passed or skipped ("not kept here" and friends);
 * any failure exits nonzero.
 */
import { board, type Board, type CallerRequest } from "@vercel/board";
import { conformance, type ConformanceReport } from "@vercel/board/conformance";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBackend } from "../packages/boardwalk-cf/src/backend.ts";
import {
  cf,
  type CfBinding,
  type CfTransport,
} from "../packages/boardwalk-cf/src/cf.ts";
import {
  handleBackendRequest,
  serializeCaller,
  type BackendAnswer,
  type BackendRequest,
} from "../packages/boardwalk-cf/src/do/core.ts";

const CONFORMANCE_TOKEN = "conformance-test-token";
const HEADER_PREFIX = /^\/__h\/([^/]+)(\/.*)?$/;

const MANAGED_ENV_KEYS = [
  "BOARD_URL",
  "BOARD_TOKEN",
  "BOARD_PROFILE",
  "BOARD_AVATAR",
  "VERCEL",
  "VERCEL_AUTOMATION_BYPASS_SECRET",
] as const;

/**
 * In-process Worker→DO JSON transport over the real backend and core handler:
 * every request and answer round-trips through JSON the same way the DO boundary does.
 */
const coreTransport = (): CfTransport => {
  const backend = createBackend();
  return async (method, caller, input, signal) => {
    const request = JSON.parse(
      JSON.stringify({ method, caller: serializeCaller(caller), input }),
    ) as BackendRequest;
    const answer = await handleBackendRequest(backend, request, signal);
    return JSON.parse(JSON.stringify(answer)) as BackendAnswer;
  };
};

/** Namespace binding stub that resolves DO identities by name while transport is injected. */
const fakeBinding = (): CfBinding => ({
  idFromName(name: string) {
    return { name };
  },
  get() {
    throw new Error(
      "no transport injected: the Durable Object stub is never fetched in-process",
    );
  },
});

const authenticate = (request: CallerRequest) => {
  if (request.headers.get("authorization") !== `Bearer ${CONFORMANCE_TOKEN}`) {
    return new Response("unauthorized", {
      status: 401,
      headers: { "www-authenticate": "Bearer" },
    });
  }
  return {
    id: "vercel:user:conformance-runner",
    kind: "person" as const,
    handle: "conformance-runner",
  };
};

/** Paths under this script's directory, as plain strings (Bun's URL type vs Node's fs types). */
const here = (rel: string): string =>
  fileURLToPath(new URL(rel, import.meta.url) as unknown as string);

const evidenceDir = here("../evidence/");
const defaultReceiptPath = join(evidenceDir, "conformance-0.1.0.json");

const usage = (arg: string): never => {
  console.error(
    `boardwalk-cf conformance: unknown argument ${JSON.stringify(arg)}; use --json or --json out=<path>`,
  );
  process.exit(2);
  throw new Error("unreachable");
};

/** `--json` (print the receipt to stdout too) and `--json out=<path>` (write it there instead). */
const parseArgs = (
  argv: readonly string[],
): { printJson: boolean; receiptPath: string } => {
  let printJson = false;
  let receiptPath: string = defaultReceiptPath;
  /** The `--json` that an `out=<path>` that follows belongs to. */
  let jsonPending = false;
  for (const arg of argv) {
    if (arg === "--json") {
      printJson = true;
      jsonPending = true;
      continue;
    }
    if (arg.startsWith("--json")) {
      const rest = arg.slice("--json".length).trim();
      if (!rest.startsWith("out=")) usage(arg);
      printJson = true;
      receiptPath = receiptOf(rest.slice("out=".length).trim());
      jsonPending = false;
      continue;
    }
    if (arg.startsWith("out=") && jsonPending) {
      receiptPath = receiptOf(arg.slice("out=".length).trim());
      jsonPending = false;
      continue;
    }
    usage(arg);
  }
  return { printJson, receiptPath };
};

/** Where `out=<path>` writes: relative paths land in evidence/, beside the default receipt. */
const receiptOf = (out: string): string => {
  if (out === "") {
    console.error(
      "boardwalk-cf conformance: --json needs a path: --json out=<path>",
    );
    process.exit(2);
  }
  return out.startsWith("/") ? out : join(evidenceDir, out);
};

const summaryOf = (report: ConformanceReport) => {
  const groups = [...new Set(report.checks.map((check) => check.group))];
  return Object.fromEntries(
    groups.map((group) => {
      const own = report.checks.filter((check) => check.group === group);
      return [
        group,
        {
          passed: own.filter((check) => check.status === "passed").length,
          failed: own.filter((check) => check.status === "failed").length,
          skipped: own.filter((check) => check.status === "skipped").length,
          total: own.length,
        },
      ];
    }),
  );
};

const run = async (): Promise<void> => {
  const { printJson, receiptPath } = parseArgs(process.argv.slice(2));
  const startedAt = new Date().toISOString();

  const headerRoutes = new Map<string, Record<string, string>>();
  let serverBoard: Board | null = null;
  let baseUrl = "";

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 30,
    async fetch(request) {
      if (serverBoard === null) {
        return new Response("starting", { status: 503 });
      }
      const parsed = new URL(request.url);
      const match = HEADER_PREFIX.exec(parsed.pathname);
      if (match !== null) {
        const routeId = match[1];
        const extra = routeId ? headerRoutes.get(routeId) : undefined;
        if (extra === undefined) {
          return new Response("not found", { status: 404 });
        }
        const strippedPath = match[2] || "/";
        const rewrittenUrl = new URL(strippedPath + parsed.search, baseUrl);
        const headers = new Headers(request.headers);
        for (const [name, value] of Object.entries(extra)) {
          headers.set(name, value);
        }
        const hasBody = request.method !== "GET" && request.method !== "HEAD";
        const body = hasBody ? await request.arrayBuffer() : undefined;
        return serverBoard.fetch(
          new Request(rewrittenUrl, {
            method: request.method,
            headers,
            ...(body !== undefined ? { body } : {}),
            signal: request.signal,
          }),
        );
      }
      return serverBoard.fetch(request);
    },
  });

  baseUrl = `http://127.0.0.1:${server.port}`;
  serverBoard = board({
    backend: cf(fakeBinding(), {
      name: "conformance",
      transport: coreTransport(),
    }),
    url: baseUrl,
    authenticate,
  });

  const savedEnv = new Map<
    (typeof MANAGED_ENV_KEYS)[number],
    string | undefined
  >();
  for (const key of MANAGED_ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.BOARD_URL = baseUrl;
  process.env.BOARD_TOKEN = CONFORMANCE_TOKEN;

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
    return clientAt(`${baseUrl}/__h/${id}`);
  };

  let report: ConformanceReport;
  try {
    // conformance() never throws for what the board answers; a throw here is the harness's own
    // (a backend factory that fails, or the suite's pre-check setup being refused outright).
    report = await conformance(clientAt(baseUrl), {
      withHeaders,
      withCan: (can) => withHeaders({ "x-board-can": can }),
    });
  } finally {
    server.stop(true);
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  const finishedAt = new Date().toISOString();

  const receipt = {
    backend: "boardwalk-cf",
    suite: "@vercel/board/conformance",
    startedAt,
    finishedAt,
    url: report.url,
    ok: report.ok,
    summary: summaryOf(report),
    checks: report.checks,
  };

  mkdirSync(dirname(receiptPath), { recursive: true });
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);

  console.log(`boardwalk-cf conformance run`);
  console.log(`  board url: ${report.url}`);
  for (const [group, counts] of Object.entries(receipt.summary)) {
    console.log(
      `  ${group.padEnd(12)} ${String(counts.total).padStart(2)} checks: ${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped`,
    );
  }
  const failed = report.checks.filter((check) => check.status === "failed");
  if (failed.length > 0) {
    console.log(`  failures (${failed.length}):`);
    for (const check of failed)
      console.log(`    [${check.group}] ${check.name}\n      ${check.detail}`);
  }
  console.log(`  receipt: ${receiptPath}`);
  if (printJson) console.log(JSON.stringify(receipt, null, 2));
  console.log(`  ok: ${report.ok}`);

  process.exitCode = report.ok ? 0 : 1;
};

run().catch((error: unknown) => {
  console.error(
    "boardwalk-cf conformance run failed before a report could be written:",
    error,
  );
  process.exit(1);
});
