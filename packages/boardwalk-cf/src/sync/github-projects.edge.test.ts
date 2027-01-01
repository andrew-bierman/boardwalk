import { describe, expect, test } from "bun:test";
import { board } from "@vercel/board";
import { createBackend } from "../backend.ts";
import { computeHmacSha256Hex } from "./crypto.ts";
import {
  createGitHubProjectsWebhookHandler,
  GitHubGraphQLError,
  GitHubProjectsClient,
  syncTaskToGitHubProject,
  type FetchLike,
} from "./github-projects.ts";

const makeBoard = () =>
  board({
    backend: createBackend(),
    url: "https://board.test",
  });

const respondWith =
  (body: string, status = 200): FetchLike =>
  async () =>
    new Response(body, { status });

async function caught(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
}

async function signedRequest(
  secret: string,
  event: string,
  payload: unknown,
): Promise<Request> {
  const rawBody = JSON.stringify(payload);
  return new Request("https://worker.test/webhooks/github-projects", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${await computeHmacSha256Hex(secret, rawBody)}`,
    },
    body: rawBody,
  });
}

describe("GitHubProjectsClient response handling", () => {
  test("a 200 whose data is null, absent or not an object is a typed error, never a TypeError", async () => {
    for (const body of [
      '{"data":null}',
      "{}",
      '{"data":"ok"}',
      '{"data":[]}',
      "[]",
      "",
    ]) {
      const client = new GitHubProjectsClient({
        token: "ghp_ok",
        fetch: respondWith(body),
      });
      for (const call of [
        () => client.fetchProjectStatusField("PVT_1"),
        () => client.addProjectItem("PVT_1", "I_1"),
        () => client.updateProjectItemStatus("PVT_1", "PVTI_1", "F_1", "opt_1"),
      ]) {
        const error = await caught(call);
        expect(error).toBeInstanceOf(GitHubGraphQLError);
        expect((error as GitHubGraphQLError).message).toBe(
          "GitHub GraphQL response did not include a data object",
        );
      }
    }
  });

  test("keeps the upstream status and error types for rate limits and gateway pages, and never echoes the token", async () => {
    const token = "ghp_do_not_leak_98765";
    // A primary rate limit answers 200 with a typed error and no data.
    const limited = await caught(() =>
      new GitHubProjectsClient({
        token,
        fetch: respondWith(
          JSON.stringify({
            errors: [
              { type: "RATE_LIMITED", message: "API rate limit exceeded" },
            ],
          }),
        ),
      }).addProjectItem("PVT_1", "I_1"),
    );
    expect(limited).toBeInstanceOf(GitHubGraphQLError);
    expect((limited as GitHubGraphQLError).errors).toEqual([
      { type: "RATE_LIMITED", message: "API rate limit exceeded" },
    ]);

    // A secondary limit answers 403 with a top-level message.
    const secondary = await caught(() =>
      new GitHubProjectsClient({
        token,
        fetch: respondWith(
          JSON.stringify({
            message: `You have exceeded a secondary rate limit (token ${token})`,
          }),
          403,
        ),
      }).addProjectItem("PVT_1", "I_1"),
    );
    expect((secondary as GitHubGraphQLError).status).toBe(403);
    expect((secondary as GitHubGraphQLError).message).toBe(
      "You have exceeded a secondary rate limit (token [REDACTED])",
    );

    // A gateway's HTML page is not quoted back, whatever it holds.
    const gateway = await caught(() =>
      new GitHubProjectsClient({
        token,
        fetch: respondWith(`<html>upstream said ${token}</html>`, 502),
      }).addProjectItem("PVT_1", "I_1"),
    );
    expect(gateway).toBeInstanceOf(GitHubGraphQLError);
    expect((gateway as GitHubGraphQLError).status).toBe(502);
    expect((gateway as GitHubGraphQLError).message).toBe(
      "GitHub GraphQL request failed with HTTP 502",
    );

    // A mutation that answers without the id it was asked for did not land.
    const hollow = await caught(() =>
      new GitHubProjectsClient({
        token,
        fetch: respondWith(
          JSON.stringify({ data: { addProjectV2ItemById: { item: null } } }),
        ),
      }).addProjectItem("PVT_1", "I_1"),
    );
    expect((hollow as GitHubGraphQLError).status).toBe(502);
  });

  test("reports how long to wait from Retry-After and x-ratelimit-reset on failed calls", async () => {
    const failWith =
      (
        headers: Record<string, string>,
        status = 403,
        body: unknown = { message: "API rate limit exceeded" },
      ): FetchLike =>
      async () =>
        new Response(JSON.stringify(body), { status, headers });

    const fromSeconds = await caught(() =>
      new GitHubProjectsClient({
        token: "ghp_ok",
        fetch: failWith({ "retry-after": "120" }, 429),
      }).addProjectItem("PVT_1", "I_1"),
    );
    expect(fromSeconds).toBeInstanceOf(GitHubGraphQLError);
    expect((fromSeconds as GitHubGraphQLError).status).toBe(429);
    expect((fromSeconds as GitHubGraphQLError).retryAfterMs).toBe(120_000);

    // Retry-After may also be an HTTP-date.
    const retryAt = new Date(Date.now() + 90_000);
    const fromDate = await caught(() =>
      new GitHubProjectsClient({
        token: "ghp_ok",
        fetch: failWith({ "retry-after": retryAt.toUTCString() }, 403),
      }).addProjectItem("PVT_1", "I_1"),
    );
    const dateWait = (fromDate as GitHubGraphQLError).retryAfterMs;
    expect(dateWait).toBeDefined();
    expect(dateWait!).toBeGreaterThan(88_000);
    expect(dateWait!).toBeLessThanOrEqual(90_000);

    // x-ratelimit-reset is a Unix timestamp in seconds.
    const resetAt = Math.ceil((Date.now() + 60_000) / 1000);
    const fromReset = await caught(() =>
      new GitHubProjectsClient({
        token: "ghp_ok",
        fetch: failWith({
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(resetAt),
        }),
      }).addProjectItem("PVT_1", "I_1"),
    );
    const resetWait = (fromReset as GitHubGraphQLError).retryAfterMs;
    expect(resetWait).toBeDefined();
    expect(resetWait!).toBeGreaterThan(58_000);
    expect(resetWait!).toBeLessThanOrEqual(61_000);

    // Retry-After wins over x-ratelimit-reset, and a malformed one falls back.
    const both = await caught(() =>
      new GitHubProjectsClient({
        token: "ghp_ok",
        fetch: failWith({
          "retry-after": "5",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(resetAt),
        }),
      }).addProjectItem("PVT_1", "I_1"),
    );
    expect((both as GitHubGraphQLError).retryAfterMs).toBe(5_000);

    const malformed = await caught(() =>
      new GitHubProjectsClient({
        token: "ghp_ok",
        fetch: failWith({
          "retry-after": "soon",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(resetAt),
        }),
      }).addProjectItem("PVT_1", "I_1"),
    );
    expect((malformed as GitHubGraphQLError).retryAfterMs).toBeGreaterThan(
      58_000,
    );

    // A primary rate limit answers 200 with GraphQL errors and the reset header.
    const primary = await caught(() =>
      new GitHubProjectsClient({
        token: "ghp_ok",
        fetch: failWith(
          {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(resetAt),
          },
          200,
          {
            errors: [
              { type: "RATE_LIMITED", message: "API rate limit exceeded" },
            ],
          },
        ),
      }).addProjectItem("PVT_1", "I_1"),
    );
    expect(primary).toBeInstanceOf(GitHubGraphQLError);
    expect((primary as GitHubGraphQLError).retryAfterMs).toBeGreaterThan(
      58_000,
    );

    // Past resets need no wait; missing or invalid headers leave it unset.
    const past = await caught(() =>
      new GitHubProjectsClient({
        token: "ghp_ok",
        fetch: failWith({
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": "1",
        }),
      }).addProjectItem("PVT_1", "I_1"),
    );
    expect((past as GitHubGraphQLError).retryAfterMs).toBe(0);

    // Quota left means the reset header is not a wait, even on a failed call.
    for (const { status, body } of [
      { status: 502, body: { message: "Bad gateway" } },
      {
        status: 200,
        body: {
          errors: [{ type: "NOT_FOUND", message: "Could not resolve" }],
        },
      },
    ]) {
      const notLimited = await caught(() =>
        new GitHubProjectsClient({
          token: "ghp_ok",
          fetch: failWith(
            {
              "x-ratelimit-remaining": "4999",
              "x-ratelimit-reset": String(resetAt),
            },
            status,
            body,
          ),
        }).addProjectItem("PVT_1", "I_1"),
      );
      expect(notLimited).toBeInstanceOf(GitHubGraphQLError);
      expect("retryAfterMs" in (notLimited as GitHubGraphQLError)).toBe(false);
    }

    const unset = await caught(() =>
      new GitHubProjectsClient({
        token: "ghp_ok",
        fetch: failWith({
          "retry-after": "later",
          "x-ratelimit-reset": "nope",
        }),
      }).addProjectItem("PVT_1", "I_1"),
    );
    expect("retryAfterMs" in (unset as GitHubGraphQLError)).toBe(false);
  });

  test("sends the token only in the authorization header and gives up when the timeout fires", async () => {
    const token = "ghp_header_only_123";
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    const client = new GitHubProjectsClient({
      token: `  ${token}  `,
      fetch: async (input, init) => {
        seenUrl = String(input);
        seenInit = init;
        return new Response(
          JSON.stringify({
            data: { addProjectV2ItemById: { item: { id: "PVTI_9" } } },
          }),
        );
      },
    });
    expect(await client.addProjectItem("PVT_1", "I_1")).toEqual({
      itemId: "PVTI_9",
    });
    expect(seenUrl).toBe("https://api.github.com/graphql");
    expect(seenInit?.method).toBe("POST");
    expect(new Headers(seenInit?.headers).get("authorization")).toBe(
      `Bearer ${token}`,
    );
    const sent = JSON.parse(String(seenInit?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    expect(sent.variables).toEqual({ projectId: "PVT_1", contentId: "I_1" });
    expect(String(seenInit?.body)).not.toContain(token);

    // A fetch that honors its signal ends with the timeout, not a hung request.
    const slow = new GitHubProjectsClient({
      token,
      timeoutMs: 20,
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          );
        }),
    });
    const timedOut = await caught(() => slow.addProjectItem("PVT_1", "I_1"));
    expect((timedOut as Error).name).toBe("TimeoutError");
    expect(String(timedOut)).not.toContain(token);

    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new GitHubProjectsClient({ token, timeoutMs })).toThrow(
        "timeoutMs",
      );
    }
  });
});

describe("syncTaskToGitHubProject retries", () => {
  test("a second run after the item id was kept does not add the item again, and an unmapped state moves nothing", async () => {
    const team = makeBoard();
    const { task: taskMsg } = await team.tasks.create("eng", {
      text: "Ship the adapter",
    });
    const queries: string[] = [];
    const client = new GitHubProjectsClient({
      token: "ghp_ok",
      fetch: async (_input, init) => {
        const { query } = JSON.parse(String(init?.body)) as { query: string };
        queries.push(query.split("(")[0]?.trim() ?? "");
        if (query.includes("addProjectV2ItemById")) {
          return new Response(
            JSON.stringify({
              data: { addProjectV2ItemById: { item: { id: "PVTI_1" } } },
            }),
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              updateProjectV2ItemFieldValue: {
                projectV2Item: { id: "PVTI_1" },
              },
            },
          }),
        );
      },
    });
    const statusField = {
      projectId: "PVT_1",
      fieldId: "F_1",
      fieldName: "Status",
      options: [{ id: "opt_todo", name: "todo" }],
    };

    const first = await syncTaskToGitHubProject({
      client,
      projectId: "PVT_1",
      task: taskMsg.task!,
      contentId: "I_1",
      statusField,
      board: team,
      messageId: taskMsg.id,
    });
    expect(first).toMatchObject({
      itemId: "PVTI_1",
      added: true,
      updated: true,
    });

    const labels = (await team.thread(taskMsg.id)).message.labels;
    expect(labels["github.project_item_id"]).toBe("PVTI_1");
    const second = await syncTaskToGitHubProject({
      client,
      projectId: "PVT_1",
      task: taskMsg.task!,
      contentId: "I_1",
      labels,
      statusField,
    });
    expect(second).toMatchObject({ itemId: "PVTI_1", added: false });
    expect(queries).toEqual([
      "mutation AddProjectV2Item",
      "mutation UpdateProjectV2ItemStatus",
      "mutation UpdateProjectV2ItemStatus",
    ]);

    // `failed` has no project status unless the mapping names one.
    queries.length = 0;
    const unmapped = await syncTaskToGitHubProject({
      client,
      projectId: "PVT_1",
      task: { ...taskMsg.task!, state: "failed" },
      itemId: "PVTI_1",
      statusField,
    });
    expect(unmapped).toMatchObject({ updated: false, statusName: null });
    expect(queries).toEqual([]);
  });
});

describe("createGitHubProjectsWebhookHandler edge cases", () => {
  const secret = "ghp-secret";

  test("ignores its own sender whatever the login's casing, and answers what it can't use without touching the task", async () => {
    const team = makeBoard();
    const { task: taskMsg } = await team.tasks.create("eng", {
      text: "Echo guard",
      labels: { gh_project_item: "PVTI_echo" },
    });
    const handler = createGitHubProjectsWebhookHandler({
      secret,
      board: team,
      botLogin: " Boardwalk-Sync[bot] ",
      ignoreSenders: ["Release-Bot"],
    });
    const edited = (login: string, to: unknown) => ({
      action: "edited",
      projects_v2_item: {
        node_id: "PVTI_echo",
        project_node_id: "PVT_1",
        updated_at: "2026-03-01T10:00:00Z",
      },
      changes: {
        field_value: {
          field_node_id: "F_1",
          field_type: "single_select",
          field_name: "Status",
          from: { id: "a", name: "Todo" },
          to,
        },
      },
      sender: { login },
    });

    // The write this board made itself comes back signed by its own login.
    for (const login of [
      "boardwalk-sync[bot]",
      "BOARDWALK-SYNC[BOT]",
      "release-bot",
    ]) {
      const res = await handler(
        await signedRequest(
          secret,
          "projects_v2_item",
          edited(login, { id: "b", name: "Blocked" }),
        ),
      );
      expect(await res.json()).toMatchObject({
        ok: true,
        ignored: true,
        reason: "ignored_sender",
      });
    }
    const cleared = await handler(
      await signedRequest(secret, "projects_v2_item", edited("alice", null)),
    );
    expect(await cleared.json()).toMatchObject({
      ok: true,
      ignored: true,
      reason: "missing_target_status",
    });
    const unknownAction = await handler(
      await signedRequest(secret, "projects_v2_item", {
        ...edited("alice", { id: "b", name: "Blocked" }),
        action: "teleported",
      }),
    );
    expect(unknownAction.status).toBe(400);
    expect(await unknownAction.json()).toEqual({
      ok: false,
      error: "invalid_payload",
    });
    const otherEvent = await handler(
      await signedRequest(
        secret,
        "issues",
        edited("alice", { id: "b", name: "Blocked" }),
      ),
    );
    expect(await otherEvent.json()).toMatchObject({
      ok: true,
      ignored: true,
      reason: "unsupported_event",
    });

    const untouched = (await team.thread(taskMsg.id)).message;
    expect(untouched.task?.state).toBe("ready");
    expect(untouched.labels["github.project_status"]).toBeUndefined();
    expect(untouched.labels["github.project_item_updated_at"]).toBeUndefined();

    // The same change from a person does move the task.
    const applied = await handler(
      await signedRequest(
        secret,
        "projects_v2_item",
        edited("alice", { id: "b", name: "Blocked" }),
      ),
    );
    expect(await applied.json()).toMatchObject({
      ok: true,
      transition: "blockTask",
    });
    expect((await team.thread(taskMsg.id)).message.task?.state).toBe("blocked");
  });
});
