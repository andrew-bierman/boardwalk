import { describe, expect, test } from "bun:test";
import { board } from "@vercel/board";
import { createStubBackend } from "./helpers/stub-backend.ts";

// Bun resolves @vercel/board's exports in-process — the mount assumption this package
// shares with board-beads, proven here before anything leans on it.
describe("board() mounts a Backend under Bun", () => {
  test("discovery answers over the handle's fetch", async () => {
    const team = board({ backend: createStubBackend() });
    const response = await team.fetch(new Request("https://board.test/"));
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.version).toBeString();
    expect(body.url).toBeString();
  });

  test("a handle write reaches the backend and its refusal surfaces as HttpError", async () => {
    const team = board({ backend: createStubBackend() });
    try {
      await team.post("dev", { text: "hello" });
      throw new Error("expected the stub's 501");
    } catch (error) {
      const http = error as { status?: number; code?: string };
      expect(http.status).toBe(501);
      expect(http.code).toBe("not_supported");
    }
  });

  test("an unauthenticated HTTP write answers 401 before the backend is consulted", async () => {
    const team = board({ backend: createStubBackend() });
    const response = await team.fetch(
      new Request("https://board.test/tasks", { method: "POST" }),
    );
    expect(response.status).toBe(401);
  });
});
