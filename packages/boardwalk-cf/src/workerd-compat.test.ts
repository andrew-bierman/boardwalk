import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");

describe("workerd compatibility", () => {
  // workerd throws a TypeError on `redirect: "error"`; Bun accepts it, so
  // only a source check catches it here.
  test('no source passes redirect: "error" to fetch', () => {
    const offenders: string[] = [];
    for (const group of ["packages", "apps", "templates"]) {
      for (const name of readdirSync(join(ROOT, group))) {
        const src = join(ROOT, group, name, "src");
        for (const file of readdirSync(src, { recursive: true })) {
          const path = String(file);
          if (!path.endsWith(".ts") || path.endsWith(".test.ts")) continue;
          const source = readFileSync(join(src, path), "utf8");
          if (/redirect:\s*["']error["']/.test(source)) {
            offenders.push(join(group, name, "src", path));
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
