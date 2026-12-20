import { describe, expect, test } from "bun:test";
import { ShimStorage } from "../storage/shim.ts";
import { GrantsStore, grantRef, parseGrantRef } from "./grants-store.ts";

describe("GrantsStore", () => {
  test("seeds starting grants g1-g3 once and never re-seeds after revocation", () => {
    const storage = new ShimStorage(":memory:");
    try {
      const store = new GrantsStore(storage, {
        now: () => "2026-05-01T00:00:00.000Z",
      });
      const initial = store.list();
      expect(initial.map((row) => grantRef(row.id))).toEqual([
        "g1",
        "g2",
        "g3",
      ]);
      expect(initial[0]?.principals).toEqual([{ kind: "all-users" }]);
      expect(initial[0]?.can).toEqual({ "*": "all" });
      expect(initial[1]?.principals).toEqual([
        {
          kind: "all-projects",
          environments: ["production", "preview", "development"],
        },
      ]);
      expect(initial[2]?.principals).toEqual([{ kind: "all-apps" }]);

      // Revoke every starting grant, then re-open the store on the same DB.
      expect(store.revoke(1)).toBe(true);
      expect(store.revoke(2)).toBe(true);
      expect(store.revoke(3)).toBe(true);
      expect(store.revoke(3)).toBe(false);
      expect(store.list()).toEqual([]);

      const reopened = new GrantsStore(storage);
      expect(reopened.list()).toEqual([]);

      const created = reopened.createMany([
        {
          principals: [{ kind: "user", userId: "alice" }],
          can: { "*": "all" },
          by: "vercel:user:alice",
        },
      ]);
      expect(created[0]?.id).toBe(4);
    } finally {
      storage.close();
    }
  });

  test("allocates monotonic IDs across createMany, update, and revoke", () => {
    const storage = new ShimStorage(":memory:");
    try {
      let tick = 1;
      const store = new GrantsStore(storage, {
        now: () => `2026-05-01T00:00:0${tick++}.000Z`,
      });
      const made = store.createMany([
        {
          principals: [{ kind: "github", repository: "acme/web" }],
          can: { "ci/": ["post"] },
          by: "vercel:user:alice",
        },
        {
          principals: [{ kind: "everyone" }],
          can: { "secret/": [] },
          by: "vercel:user:alice",
        },
      ]);
      expect(made.map((row) => row.id)).toEqual([4, 5]);
      expect(made[0]?.at).toBe("2026-05-01T00:00:01.000Z");

      const updated = store.update(4, {
        principals: [
          { kind: "github", repository: "acme/web", branch: "main" },
        ],
        can: { "ci/": ["read", "post"] },
        by: "vercel:user:bob",
      });
      expect(updated?.id).toBe(4);
      expect(updated?.by).toBe("vercel:user:bob");
      expect(updated?.can).toEqual({ "ci/": ["read", "post"] });

      expect(
        store.update(999, {
          principals: [{ kind: "everyone" }],
          can: { "x/": [] },
          by: "vercel:user:bob",
        }),
      ).toBeNull();

      expect(parseGrantRef("g4")).toBe(4);
      expect(parseGrantRef("g0")).toBeNull();
      expect(parseGrantRef("bad")).toBeNull();
    } finally {
      storage.close();
    }
  });
});
