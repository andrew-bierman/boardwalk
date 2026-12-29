import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  findPins,
  isDrifted,
  ISSUE_TITLE_PREFIX,
  issueTitle,
  parseGate,
  readConformance,
  readPinnedVersion,
  renderReport,
  rewritePins,
} from "./upstream-drift.ts";

const here = (rel: string): string =>
  fileURLToPath(new URL(rel, import.meta.url) as unknown as string);

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A directory of its own holding `files`, removed after the test. */
function tree(files: Record<string, string>): string {
  const base =
    process.env.TMPDIR?.trim() || join(homedir(), ".cache", "boardwalk", "tmp");
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "upstream-drift-test-"));
  roots.push(root);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** Runs the script the way the workflow does, as a process of its own. */
function cli(args: readonly string[]): { code: number; stdout: string } {
  const result = Bun.spawnSync(
    [process.execPath, "run", here("./upstream-drift.ts"), ...args],
    { stdout: "pipe", stderr: "pipe" },
  );
  return {
    code: result.exitCode,
    stdout: new TextDecoder().decode(result.stdout),
  };
}

/** A workspace shaped like this repo: some members pin upstream, one does not. */
function workspace(version = "0.87.1"): string {
  return tree({
    "package.json": json({
      name: "root",
      version: "0.0.0",
      workspaces: ["packages/*", "apps/*", "templates/*"],
      devDependencies: { "@vercel/board": version, typescript: "^5.8.0" },
    }),
    "packages/core/package.json": json({
      name: "core",
      dependencies: { "@vercel/board": version, "drizzle-orm": "^0.45.4" },
    }),
    "templates/swarm/package.json": json({
      name: "swarm",
      dependencies: { "@vercel/board": version },
    }),
    "templates/worker/package.json": json({
      name: "worker",
      dependencies: { core: "workspace:*" },
    }),
    "packages/core/node_modules/dep/package.json": json({
      name: "dep",
      dependencies: { "@vercel/board": "0.1.0" },
    }),
  });
}

describe("findPins", () => {
  test("lists the root and every workspace member that pins upstream", () => {
    expect(findPins(workspace())).toEqual([
      { file: "package.json", field: "devDependencies", version: "0.87.1" },
      {
        file: "packages/core/package.json",
        field: "dependencies",
        version: "0.87.1",
      },
      {
        file: "templates/swarm/package.json",
        field: "dependencies",
        version: "0.87.1",
      },
    ]);
  });

  test("finds one agreed exact version in this repo", () => {
    const pins = findPins(here(".."));
    expect(pins.map((pin) => pin.file)).toContain(
      "packages/boardwalk-cf/package.json",
    );
    expect(readPinnedVersion(pins)).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe("readPinnedVersion", () => {
  test("rejects pins that disagree, are missing or are ranges", () => {
    const pin = {
      file: "package.json",
      field: "dependencies",
      version: "0.87.1",
    } as const;
    expect(() =>
      readPinnedVersion([pin, { ...pin, file: "b.json", version: "0.88.0" }]),
    ).toThrow("pins disagree");
    expect(() => readPinnedVersion([])).toThrow("No package.json pins");
    expect(() => readPinnedVersion([{ ...pin, version: "^0.87.1" }])).toThrow(
      "not an exact version",
    );
  });
});

describe("isDrifted", () => {
  test("is true only when the latest version is newer", () => {
    expect(isDrifted("0.87.1", "0.89.0")).toBe(true);
    expect(isDrifted("0.9.0", "0.10.0")).toBe(true);
    expect(isDrifted("0.89.0", "0.89.0")).toBe(false);
    expect(isDrifted("0.89.0", "0.88.0")).toBe(false);
  });

  test("rejects a latest version that is not a version", () => {
    expect(() => isDrifted("0.87.1", "")).toThrow("not an exact version");
    expect(() => isDrifted("0.87.1", "0.89.0\ndrift=false")).toThrow(
      "not an exact version",
    );
  });
});

describe("rewritePins", () => {
  test("changes every pin and nothing else", () => {
    const root = workspace();
    const files = [
      "package.json",
      "packages/core/package.json",
      "templates/swarm/package.json",
    ];
    const before = files.map((file) => readFileSync(join(root, file), "utf8"));

    expect(rewritePins("0.89.0", root)).toEqual(files);

    expect(readPinnedVersion(findPins(root))).toBe("0.89.0");
    files.forEach((file, index) => {
      expect(readFileSync(join(root, file), "utf8")).toBe(
        before[index]!.replace("0.87.1", "0.89.0"),
      );
    });
    expect(
      readFileSync(
        join(root, "packages/core/node_modules/dep/package.json"),
        "utf8",
      ),
    ).toContain("0.1.0");
  });

  test("changes no file when the pins are already current", () => {
    expect(rewritePins("0.89.0", workspace("0.89.0"))).toEqual([]);
  });

  test("refuses anything but an exact version", () => {
    expect(() => rewritePins("latest", workspace())).toThrow(
      "not an exact version",
    );
  });
});

describe("readConformance", () => {
  test("counts checks by status and keeps the failed ones", () => {
    const root = tree({
      "receipt.json": json({
        ok: false,
        checks: [
          { group: "core", name: "posts", status: "passed", detail: "" },
          { group: "core", name: "edits", status: "passed", detail: "" },
          { group: "tasks", name: "claims", status: "failed", detail: "500" },
          { group: "grants", name: "teams", status: "skipped", detail: "" },
        ],
      }),
    });
    expect(readConformance(join(root, "receipt.json"))).toEqual({
      passed: 2,
      failed: 1,
      skipped: 1,
      failures: [{ group: "tasks", name: "claims" }],
    });
  });

  test("is null without a receipt", () => {
    expect(readConformance(join(tree({}), "receipt.json"))).toBeNull();
  });

  test("rejects a receipt that has no list of checks", () => {
    const root = tree({ "receipt.json": json({ ok: true }) });
    expect(() => readConformance(join(root, "receipt.json"))).toThrow(
      "has no checks",
    );
  });
});

describe("parseGate", () => {
  test("splits a gate name from its step outcome", () => {
    expect(parseGate("bun test=failure")).toEqual({
      name: "bun test",
      outcome: "failure",
    });
  });

  test("rejects an unknown outcome or a missing name", () => {
    for (const value of ["build=", "build=ok", "=success", "success"]) {
      expect(() => parseGate(value)).toThrow("Bad --gate");
    }
  });
});

describe("renderReport", () => {
  const drifted = {
    pinned: "0.87.1",
    latest: "0.89.0",
    gates: [
      { name: "build", outcome: "success" },
      { name: "conformance", outcome: "failure" },
    ],
    conformance: {
      passed: 130,
      failed: 1,
      skipped: 5,
      failures: [{ group: "tasks", name: "claims `x`\n@someone" }],
    },
    runUrl: "https://example.test/run/1",
  } as const;

  test("shows both versions, each gate and the conformance counts", () => {
    const report = renderReport(drifted);
    expect(report).toContain("**0.87.1**");
    expect(report).toContain("[0.89.0]");
    expect(report).toContain("1 of 2 gates did not pass against 0.89.0.");
    expect(report).toContain("| build | success |");
    expect(report).toContain("| conformance | failure |");
    expect(report).toContain("130 passed, 1 failed, 5 skipped.");
    expect(report).toContain("- `tasks: claims x @someone`\n");
    expect(report).toContain("(https://example.test/run/1)");
  });

  test("says when everything passed", () => {
    const report = renderReport({
      ...drifted,
      gates: [{ name: "build", outcome: "success" }],
      conformance: { passed: 139, failed: 0, skipped: 0, failures: [] },
    });
    expect(report).toContain("All 1 gates passed against 0.89.0.");
    expect(report).toContain("139 passed, 0 failed, 0 skipped.");
  });

  test("says when conformance wrote no receipt", () => {
    const report = renderReport({ ...drifted, conformance: null });
    expect(report).toContain("No receipt");
  });

  test("caps a long list of failures", () => {
    const failures = Array.from({ length: 30 }, (_, index) => ({
      group: "core",
      name: `check ${index}`,
    }));
    const report = renderReport({
      ...drifted,
      conformance: { passed: 0, failed: 30, skipped: 0, failures },
    });
    expect(report).toContain("`core: check 24`");
    expect(report).not.toContain("`core: check 25`");
    expect(report).toContain("- and 5 more");
  });

  test("is one line when the pin is already current", () => {
    expect(
      renderReport({
        pinned: "0.89.0",
        latest: "0.89.0",
        gates: [],
        conformance: null,
      }),
    ).toBe("`@vercel/board` is in sync: pinned 0.89.0, latest 0.89.0.\n");
  });
});

describe("the command line", () => {
  test("status prints the step outputs the workflow reads", () => {
    const pinned = readPinnedVersion(findPins(here("..")));
    const { code, stdout } = cli(["status", "--latest", "999.0.0"]);
    expect(code).toBe(0);
    expect(stdout.split("\n")).toEqual([
      `pinned=${pinned}`,
      "latest=999.0.0",
      "drift=true",
      `title=${issueTitle(pinned, "999.0.0")}`,
      "",
    ]);
  });

  test("status reports no drift at the pinned version", () => {
    const pinned = readPinnedVersion(findPins(here("..")));
    const { code, stdout } = cli(["status", "--latest", pinned]);
    expect(code).toBe(0);
    expect(stdout.split("\n")).toContain("drift=false");
  });

  test("status fails before a drift line when latest is not a version", () => {
    const { code, stdout } = cli(["status", "--latest", "latest"]);
    expect(code).not.toBe(0);
    expect(stdout).not.toContain("drift=");
  });

  test("report writes the gates and the receipt it is given", () => {
    const root = tree({
      "receipt.json": json({
        checks: [
          { group: "core", name: "posts", status: "passed" },
          { group: "tasks", name: "claims", status: "failed" },
        ],
      }),
    });
    const out = join(root, "report.md");
    const { code } = cli([
      "report",
      "--pinned",
      "0.87.1",
      "--latest",
      "0.89.0",
      "--gate",
      "bun test=failure",
      "--gate",
      "conformance=skipped",
      "--receipt",
      join(root, "receipt.json"),
      "--run-url",
      "https://example.test/run/1",
      "--out",
      out,
    ]);
    expect(code).toBe(0);
    expect(readFileSync(out, "utf8")).toBe(
      renderReport({
        pinned: "0.87.1",
        latest: "0.89.0",
        gates: [
          { name: "bun test", outcome: "failure" },
          { name: "conformance", outcome: "skipped" },
        ],
        conformance: {
          passed: 1,
          failed: 1,
          skipped: 0,
          failures: [{ group: "tasks", name: "claims" }],
        },
        runUrl: "https://example.test/run/1",
      }),
    );
  });

  test("an unknown command fails", () => {
    expect(cli(["bump", "--latest", "0.89.0"]).code).not.toBe(0);
  });
});

test("the workflow looks for the tracking issue by the title prefix used here", () => {
  expect(issueTitle("0.87.1", "0.89.0")).toStartWith(`${ISSUE_TITLE_PREFIX} `);
  expect(
    readFileSync(here("../.github/workflows/upstream-drift.yml"), "utf8"),
  ).toContain(`TITLE_PREFIX: "${ISSUE_TITLE_PREFIX} "`);
});
