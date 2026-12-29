/**
 * Compares the pinned `@vercel/board` with the latest published version and
 * renders what a run of the gates against that version showed. The scheduled
 * workflow `.github/workflows/upstream-drift.yml` drives it. Nothing here
 * touches the network: the caller passes the latest version in.
 *
 * Usage:
 *   bun run scripts/upstream-drift.ts status --latest 0.89.0
 *   bun run scripts/upstream-drift.ts rewrite --latest 0.89.0
 *   bun run scripts/upstream-drift.ts report --pinned 0.87.1 --latest 0.89.0 \
 *     --gate build=success --gate "bun test=failure" \
 *     --receipt path/to/conformance.json --run-url https://... --out report.md
 *
 * `status` prints `key=value` lines for `$GITHUB_OUTPUT`. `rewrite` changes the
 * pins in the working copy, which is only ever meant for a throwaway checkout.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const UPSTREAM_PACKAGE = "@vercel/board";

/** How the workflow finds the one tracking issue again; it repeats this text. */
export const ISSUE_TITLE_PREFIX = `Upstream drift: ${UPSTREAM_PACKAGE}`;

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

const GATE_OUTCOMES = ["success", "failure", "cancelled", "skipped"] as const;

const EXACT_VERSION =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const PIN_IN_TEXT = /("@vercel\/board"\s*:\s*")[^"]*(")/g;

const MAX_LISTED_FAILURES = 25;
const MAX_NAME_LENGTH = 200;

const REPO_ROOT = resolve(
  fileURLToPath(new URL("..", import.meta.url) as unknown as string),
);

type DependencyField = (typeof DEPENDENCY_FIELDS)[number];
export type GateOutcome = (typeof GATE_OUTCOMES)[number];

interface PackageManifest {
  workspaces?: string[];
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

export interface UpstreamPin {
  /** Path of the package.json, relative to the repo root. */
  file: string;
  field: DependencyField;
  version: string;
}

export interface GateResult {
  name: string;
  outcome: GateOutcome;
}

export interface ConformanceCounts {
  passed: number;
  failed: number;
  skipped: number;
  failures: ReadonlyArray<{ group: string; name: string }>;
}

export interface DriftReport {
  pinned: string;
  latest: string;
  gates: readonly GateResult[];
  /** Null when the harness stopped before it wrote a receipt. */
  conformance: ConformanceCounts | null;
  runUrl?: string;
}

function readManifest(path: string): PackageManifest {
  return JSON.parse(readFileSync(path, "utf8")) as PackageManifest;
}

function assertExactVersion(version: string, source: string): void {
  if (!EXACT_VERSION.test(version)) {
    throw new Error(
      `${source} is not an exact version: ${JSON.stringify(version)}`,
    );
  }
}

/** Every package.json of the workspace that names `@vercel/board`, root first. */
export function findPins(repoRoot: string = REPO_ROOT): UpstreamPin[] {
  const patterns = readManifest(join(repoRoot, "package.json")).workspaces;
  const members = (patterns ?? []).flatMap((pattern) => [
    ...new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: repoRoot }),
  ]);
  const files = ["package.json", ...[...new Set(members)].sort()];

  const pins: UpstreamPin[] = [];
  for (const file of files) {
    const manifest = readManifest(join(repoRoot, file));
    for (const field of DEPENDENCY_FIELDS) {
      const version = manifest[field]?.[UPSTREAM_PACKAGE];
      if (version !== undefined) {
        pins.push({ file, field, version });
      }
    }
  }
  return pins;
}

/** The one exact version all pins agree on; anything else is an error. */
export function readPinnedVersion(pins: readonly UpstreamPin[]): string {
  const first = pins[0];
  if (first === undefined) {
    throw new Error(`No package.json pins ${UPSTREAM_PACKAGE}`);
  }
  if (pins.some((pin) => pin.version !== first.version)) {
    const list = pins.map((pin) => `${pin.file} ${pin.version}`).join(", ");
    throw new Error(`${UPSTREAM_PACKAGE} pins disagree: ${list}`);
  }
  assertExactVersion(first.version, `The pin in ${first.file}`);
  return first.version;
}

/** True only when `latest` is newer, so a rolled-back release is not drift. */
export function isDrifted(pinned: string, latest: string): boolean {
  assertExactVersion(pinned, "The pinned version");
  assertExactVersion(latest, "The latest version");
  return Bun.semver.order(pinned, latest) < 0;
}

/**
 * Points every pin at `version` and returns the files that changed. Only the
 * version text is replaced, so the rest of each file keeps its formatting.
 */
export function rewritePins(
  version: string,
  repoRoot: string = REPO_ROOT,
): string[] {
  assertExactVersion(version, "The new version");
  const changed: string[] = [];
  for (const file of new Set(findPins(repoRoot).map((pin) => pin.file))) {
    const path = join(repoRoot, file);
    const before = readFileSync(path, "utf8");
    const after = before.replace(
      PIN_IN_TEXT,
      (_match, open: string, close: string) => `${open}${version}${close}`,
    );
    if (after !== before) {
      writeFileSync(path, after);
      changed.push(file);
    }
  }
  return changed;
}

/** Counts from a `scripts/conformance.ts` receipt, or null when there is none. */
export function readConformance(receiptPath: string): ConformanceCounts | null {
  if (!existsSync(receiptPath)) {
    return null;
  }
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as {
    checks?: Array<{ group: string; name: string; status: string }>;
  };
  const checks = receipt.checks;
  if (!Array.isArray(checks)) {
    throw new Error(`Conformance receipt has no checks: ${receiptPath}`);
  }
  const failures = checks
    .filter((check) => check.status === "failed")
    .map(({ group, name }) => ({ group, name }));
  return {
    passed: checks.filter((check) => check.status === "passed").length,
    failed: failures.length,
    skipped: checks.filter((check) => check.status === "skipped").length,
    failures,
  };
}

export function issueTitle(pinned: string, latest: string): string {
  return `${ISSUE_TITLE_PREFIX} ${latest} is out (pinned ${pinned})`;
}

/**
 * Check names come from the upstream package, so they are shown as code: no
 * mention, link or markup in one takes effect in the issue.
 */
function inlineCode(text: string): string {
  const flat = text.replace(/[`\s]+/g, " ").trim();
  return `\`${flat.slice(0, MAX_NAME_LENGTH)}\``;
}

function renderConformance(conformance: ConformanceCounts | null): string[] {
  const lines = ["## Conformance", ""];
  if (conformance === null) {
    lines.push("No receipt: the harness did not get far enough to write one.");
    return lines;
  }
  const { passed, failed, skipped, failures } = conformance;
  lines.push(`${passed} passed, ${failed} failed, ${skipped} skipped.`);
  if (failures.length > 0) {
    lines.push("");
    for (const { group, name } of failures.slice(0, MAX_LISTED_FAILURES)) {
      lines.push(`- ${inlineCode(`${group}: ${name}`)}`);
    }
    if (failures.length > MAX_LISTED_FAILURES) {
      lines.push(`- and ${failures.length - MAX_LISTED_FAILURES} more`);
    }
  }
  return lines;
}

/** Markdown for the job summary and the tracking issue. */
export function renderReport(report: DriftReport): string {
  const { pinned, latest, gates, conformance, runUrl } = report;
  if (!isDrifted(pinned, latest)) {
    return `\`${UPSTREAM_PACKAGE}\` is in sync: pinned ${pinned}, latest ${latest}.\n`;
  }

  const notPassed = gates.filter((gate) => gate.outcome !== "success").length;
  const verdict =
    notPassed === 0
      ? `All ${gates.length} gates passed against ${latest}.`
      : `${notPassed} of ${gates.length} gates did not pass against ${latest}.`;

  const lines = [
    `\`${UPSTREAM_PACKAGE}\` is pinned at **${pinned}**; the latest release is **[${latest}](https://www.npmjs.com/package/${UPSTREAM_PACKAGE}/v/${latest})**.`,
    "",
    verdict,
    "",
    "| Gate | Outcome |",
    "| --- | --- |",
    ...gates.map((gate) => `| ${gate.name} | ${gate.outcome} |`),
    "",
    ...renderConformance(conformance),
    "",
    "The pins were changed only in the CI checkout. A gate that also fails in `ci` on `main` is not caused by the new version. Later runs update this report; close the issue once the pins are raised.",
  ];
  if (runUrl !== undefined) {
    lines.push("", `[Workflow run](${runUrl})`);
  }
  return `${lines.join("\n")}\n`;
}

/** Parses `name=outcome`, where outcome is what `steps.<id>.outcome` says. */
export function parseGate(value: string): GateResult {
  const split = value.lastIndexOf("=");
  const name = value.slice(0, Math.max(split, 0)).trim();
  const outcome = GATE_OUTCOMES.find((it) => it === value.slice(split + 1));
  if (name === "" || outcome === undefined) {
    throw new Error(
      `Bad --gate ${JSON.stringify(value)}; use <name>=<${GATE_OUTCOMES.join("|")}>`,
    );
  }
  return { name, outcome };
}

function required(value: string | undefined, flag: string): string {
  if (value === undefined || value === "") {
    throw new Error(`Missing ${flag}`);
  }
  return value;
}

function main(argv: readonly string[]): void {
  const { positionals, values } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      latest: { type: "string" },
      pinned: { type: "string" },
      gate: { type: "string", multiple: true },
      receipt: { type: "string" },
      "run-url": { type: "string" },
      out: { type: "string" },
    },
  });
  const latest = required(values.latest, "--latest");
  const command = positionals[0];

  if (command === "status") {
    const pinned = readPinnedVersion(findPins());
    console.log(`pinned=${pinned}`);
    console.log(`latest=${latest}`);
    console.log(`drift=${isDrifted(pinned, latest)}`);
    console.log(`title=${issueTitle(pinned, latest)}`);
    return;
  }
  if (command === "rewrite") {
    for (const file of rewritePins(latest)) {
      console.log(`${file} -> ${UPSTREAM_PACKAGE}@${latest}`);
    }
    return;
  }
  if (command === "report") {
    const markdown = renderReport({
      pinned: required(values.pinned, "--pinned"),
      latest,
      gates: (values.gate ?? []).map(parseGate),
      conformance:
        values.receipt === undefined ? null : readConformance(values.receipt),
      runUrl: values["run-url"],
    });
    writeFileSync(required(values.out, "--out"), markdown);
    return;
  }
  throw new Error(
    `Unknown command ${JSON.stringify(command ?? "")}; use status, rewrite or report`,
  );
}

if (import.meta.main) {
  main(process.argv.slice(2));
}
