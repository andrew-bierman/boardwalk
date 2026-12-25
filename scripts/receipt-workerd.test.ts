import { afterEach, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = (rel: string): string =>
  fileURLToPath(new URL(rel, import.meta.url) as unknown as string);

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Runs a copy of the receipt script from a root of its own, so its default
 * receipt never lands on the committed one. With no `node` on PATH wrangler
 * cannot start: the run ends at once with a failing receipt, which is enough
 * to see where it is written and what is left behind.
 */
async function runWithoutNode(args: readonly string[]): Promise<{
  root: string;
  scratch: string;
  code: number;
}> {
  const base =
    process.env.TMPDIR?.trim() || join(homedir(), ".cache", "boardwalk", "tmp");
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "receipt-test-"));
  roots.push(root);
  const scratch = join(root, "tmp");
  mkdirSync(join(root, "scripts"));
  mkdirSync(scratch);
  symlinkSync(here("../node_modules"), join(root, "node_modules"), "dir");
  copyFileSync(
    here("./receipt-workerd.ts"),
    join(root, "scripts", "receipt-workerd.ts"),
  );
  const child = Bun.spawn(
    [process.execPath, join(root, "scripts", "receipt-workerd.ts"), ...args],
    {
      cwd: root,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      env: { PATH: join(root, "no-such-bin"), HOME: root, TMPDIR: scratch },
    },
  );
  return { root, scratch, code: await child.exited };
}

test("the receipt goes where --json out=<path> says, given as one argument or two", async () => {
  for (const args of [
    ["--json out=named.json"],
    ["--json", "out=named.json"],
  ]) {
    const { root, scratch, code } = await runWithoutNode(args);
    expect(code).toBe(1);
    const receipt = JSON.parse(
      readFileSync(join(root, "evidence", "named.json"), "utf8"),
    ) as { ok: boolean };
    expect(receipt.ok).toBe(false);
    expect(existsSync(join(root, "evidence", "workerd-0.1.0.json"))).toBe(
      false,
    );
    expect(readdirSync(scratch)).toEqual([]);
  }
});
