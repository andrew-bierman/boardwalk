/**
 * Verifies the publishable `boardwalk-cf` npm tarball contents via `npm pack --dry-run --json`:
 *  1. The built `packages/boardwalk-cf` package includes all required `dist/*` and package
 *     metadata files and excludes `.wrangler`, `.dev.vars`, and `.env` artifacts.
 *  2. A disposable copy under `TMPDIR` with planted canary secret/state files still ships
 *     every required entry and excludes all canaries, proving `package.json` `files` rules
 *     actively protect against leaking local credentials or Wrangler state.
 */
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = (rel: string): string =>
  fileURLToPath(new URL(rel, import.meta.url) as unknown as string);

const packageDir = here("../packages/boardwalk-cf/");

const REQUIRED_PATHS = [
  "dist/index.js",
  "dist/index.d.ts",
  "dist/do.js",
  "dist/do.d.ts",
  "dist/sync.js",
  "dist/sync.d.ts",
  "package.json",
  "README.md",
  "LICENSE",
] as const;

const FORBIDDEN_PATH = /(^|\/)(\.wrangler(\/|$)|\.dev\.vars|\.env)/;

const CANARY_FILES: readonly { relPath: string; content: string }[] = [
  { relPath: ".dev.vars", content: "BOARD_TOKEN=canary\n" },
  {
    relPath: ".dev.vars.local",
    content: "BOARD_TOKEN=canary-local\n",
  },
  { relPath: ".env", content: "BOARD_TOKEN=canary-env\n" },
  {
    relPath: ".wrangler/state/canary",
    content: "canary-state\n",
  },
];

type PackResultEntry = {
  files?: Array<{ path?: unknown }>;
};

const resolveTempBase = (): string =>
  process.env.TMPDIR?.trim() || join(homedir(), ".cache", "boardwalk", "tmp");

const packDryRunPaths = (cwd: string, tempBase: string): string[] => {
  const result = Bun.spawnSync(["npm", "pack", "--dry-run", "--json"], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, TMPDIR: tempBase },
  });
  if (result.exitCode !== 0) {
    const stderr = new TextDecoder().decode(result.stderr).trim();
    throw new Error(
      `npm pack --dry-run --json failed in ${cwd} (exit ${result.exitCode}): ${stderr}`,
    );
  }
  const stdout = new TextDecoder().decode(result.stdout);
  const parsed = JSON.parse(stdout) as unknown;
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    throw new Error(`unexpected npm pack --dry-run --json output in ${cwd}`);
  }
  const entry = parsed[0] as PackResultEntry | undefined;
  if (!Array.isArray(entry?.files)) {
    throw new Error(`missing files list in npm pack output for ${cwd}`);
  }
  const paths: string[] = [];
  for (const file of entry.files) {
    if (typeof file.path !== "string") {
      throw new Error(`non-string file path in npm pack output for ${cwd}`);
    }
    paths.push(file.path);
  }
  return paths;
};

const assertPackagePaths = (paths: readonly string[], label: string): void => {
  const pathSet = new Set(paths);
  for (const required of REQUIRED_PATHS) {
    if (!pathSet.has(required)) {
      throw new Error(`${label}: missing required package entry: ${required}`);
    }
  }
  for (const file of paths) {
    if (FORBIDDEN_PATH.test(file)) {
      throw new Error(`${label}: forbidden package entry included: ${file}`);
    }
  }
};

const verifyCanaryExclusions = (tempBase: string): string[] => {
  mkdirSync(tempBase, { recursive: true });
  const scratchDir = mkdtempSync(join(tempBase, "verify-package-"));
  try {
    for (const entry of ["package.json", "README.md", "LICENSE", "dist"]) {
      cpSync(join(packageDir, entry), join(scratchDir, entry), {
        recursive: true,
      });
    }
    for (const canary of CANARY_FILES) {
      const target = join(scratchDir, canary.relPath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, canary.content);
    }
    const paths = packDryRunPaths(scratchDir, tempBase);
    assertPackagePaths(paths, "canary check");
    return paths;
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
};

const assertNoWorkspaceSpecifiers = (): void => {
  const pkg = JSON.parse(
    readFileSync(join(packageDir, "package.json"), "utf8"),
  ) as Record<string, unknown>;
  for (const field of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
  ]) {
    const deps = pkg[field];
    if (typeof deps !== "object" || deps === null || Array.isArray(deps)) {
      continue;
    }
    for (const [name, spec] of Object.entries(
      deps as Record<string, unknown>,
    )) {
      if (typeof spec === "string" && spec.startsWith("workspace:")) {
        throw new Error(
          `publishable packages/boardwalk-cf/package.json must not declare workspace protocol in ${field}.${name}: ${spec}`,
        );
      }
    }
  }
};

const main = (): void => {
  const tempBase = resolveTempBase();
  mkdirSync(tempBase, { recursive: true });

  assertNoWorkspaceSpecifiers();

  const packagePaths = packDryRunPaths(packageDir, tempBase);
  assertPackagePaths(packagePaths, "package pack");

  const canaryPaths = verifyCanaryExclusions(tempBase);
  console.log(
    `verified ${packagePaths.length} package entries (${canaryPaths.length} with ${CANARY_FILES.length} secret/state canaries excluded)`,
  );
};

main();
