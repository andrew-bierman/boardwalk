/**
 * Copies the `@vercel/board` inspector static JS bundles from
 * `node_modules/@vercel/board/dist/inspect/` into one or more Workers Static
 * Assets directories (defaulting to `apps/boardwalk/public/inspect/`).
 *
 * Usage:
 *   bun run scripts/stage-inspect-assets.ts
 *   bun run scripts/stage-inspect-assets.ts templates/inspector/public/inspect
 *   bun run scripts/stage-inspect-assets.ts --out path/to/public/inspect
 */
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const INSPECT_ASSET_FILES = [
  "app.js",
  "engine.js",
  "sheet-presentation.js",
] as const;

const REPO_ROOT = resolve(
  fileURLToPath(new URL("..", import.meta.url) as unknown as string),
);
const DEFAULT_TARGET_DIR = resolve(REPO_ROOT, "apps/boardwalk/public/inspect");

export interface StageInspectAssetsResult {
  sourceDir: string;
  targetDir: string;
  files: Array<{ name: string; bytes: number }>;
}

function findInspectSourceDir(fromRoot: string): string {
  const candidates = [
    resolve(fromRoot, "node_modules/@vercel/board/dist/inspect"),
    resolve(
      fromRoot,
      "packages/boardwalk-cf/node_modules/@vercel/board/dist/inspect",
    ),
    resolve(fromRoot, "apps/boardwalk/node_modules/@vercel/board/dist/inspect"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Could not locate @vercel/board/dist/inspect in node_modules (checked: ${candidates.join(", ")}). Run \`bun install\` first.`,
  );
}

export function stageInspectAssets(
  targetDir: string = DEFAULT_TARGET_DIR,
  repoRoot: string = REPO_ROOT,
): StageInspectAssetsResult {
  const sourceDir = findInspectSourceDir(repoRoot);
  const resolvedTarget = resolve(targetDir);
  mkdirSync(resolvedTarget, { recursive: true });

  const files: Array<{ name: string; bytes: number }> = [];
  for (const name of INSPECT_ASSET_FILES) {
    const src = resolve(sourceDir, name);
    if (!existsSync(src)) {
      throw new Error(`Missing inspector bundle in @vercel/board: ${src}`);
    }
    const dest = resolve(resolvedTarget, name);
    copyFileSync(src, dest);
    const bytes = statSync(dest).size;
    files.push({ name, bytes });
  }

  return { sourceDir, targetDir: resolvedTarget, files };
}

function parseTargetDirs(argv: readonly string[]): string[] {
  const targets: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--out" || arg === "-o") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error(`Missing directory path after ${arg}`);
      }
      targets.push(resolve(process.cwd(), next));
      i += 1;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun run scripts/stage-inspect-assets.ts [--out <dir>] [<dir> ...]",
      );
      process.exit(0);
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    targets.push(resolve(process.cwd(), arg));
  }
  return targets.length > 0 ? targets : [DEFAULT_TARGET_DIR];
}

if (import.meta.main) {
  const targets = parseTargetDirs(process.argv.slice(2));
  for (const target of targets) {
    const result = stageInspectAssets(target);
    const totalKb = (
      result.files.reduce((sum, file) => sum + file.bytes, 0) / 1024
    ).toFixed(1);
    console.log(
      `Staged ${result.files.length} inspector assets (${totalKb} KiB) -> ${result.targetDir}`,
    );
  }
}
