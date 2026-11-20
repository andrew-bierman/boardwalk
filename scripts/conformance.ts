/**
 * The conformance harness: runs Board's real conformance suite against an injectable backend —
 * `conformance(board({ backend: createBackend() }))`, from `@vercel/board/conformance` — and
 * writes the machine receipt to evidence/conformance-0.1.0.json.
 *
 * The backend today is the stub (test/helpers/stub-backend.ts), which refuses every protocol
 * method with a 501, so construction runs map the suite's exact contract. When the real DO
 * backend is ready, swap the one line marked INJECTION POINT; nothing else here changes.
 *
 * Flags:
 * - `--json out=<path>` writes the machine receipt to `path` instead of the evidence default.
 * - `--json` alone also prints the receipt JSON to stdout, as `vb conformance --json` does.
 *
 * Exit codes are honest: 0 only when every check passed or skipped ("not kept here" and friends);
 * any failure exits nonzero.
 */
import { board } from "@vercel/board";
import { conformance, type ConformanceReport } from "@vercel/board/conformance";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBackend } from "../src/backend.ts";

// --- INJECTION POINT: replace with the real DO backend's factory ----------------------------
// The real backend factory; the stub remains in test/helpers for the mount tests.
// --------------------------------------------------------------------------------------------

/** Paths under this script's directory, as plain strings (Bun's URL type vs Node's fs types). */
const here = (rel: string): string =>
  fileURLToPath(new URL(rel, import.meta.url) as unknown as string);

const evidenceDir = here("../evidence/");
const defaultReceiptPath = join(evidenceDir, "conformance-0.1.0.json");

const usage = (arg: string): never => {
  console.error(
    `board-cloudflare conformance: unknown argument ${JSON.stringify(arg)}; use --json or --json out=<path>`,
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
      "board-cloudflare conformance: --json needs a path: --json out=<path>",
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
  // conformance() never throws for what the board answers; a throw here is the harness's own
  // (a backend factory that fails, or the suite's pre-check setup being refused outright).
  const report = await conformance(board({ backend: createBackend() }));
  const finishedAt = new Date().toISOString();

  const receipt = {
    backend: "board-cloudflare",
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

  console.log(`board-cloudflare conformance run`);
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
    "board-cloudflare conformance run failed before a report could be written:",
    error,
  );
  process.exit(1);
});
