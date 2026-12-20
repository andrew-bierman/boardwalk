import { describe, expect, test } from "bun:test";
import { board } from "@vercel/board";
import { createBackend } from "../backend.ts";
import { computeHmacSha256Hex } from "./crypto.ts";
import {
  createGitHubProjectsWebhookHandler,
  DEFAULT_PROJECT_STATUS_MAPPING,
  GitHubGraphQLError,
  GitHubProjectsClient,
  projectStatusToTaskState,
  syncTaskToGitHubProject,
  taskStateToProjectStatus,
} from "./github-projects.ts";

const makeBoard = () =>
  board({
    backend: createBackend(),
    url: "https://board.test",
  });

async function signedGitHubRequest(
  secret: string,
  event: string,
  payload: unknown,
  options?: {
    method?: string;
    delivery?: string;
    rawBody?: string;
    signature?: string;
  },
): Promise<Request> {
  const rawBody = options?.rawBody ?? JSON.stringify(payload);
  const sig =
    options?.signature ??
    `sha256=${await computeHmacSha256Hex(secret, rawBody)}`;
  return new Request("https://worker.test/webhooks/github-projects", {
    method: options?.method ?? "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-hub-signature-256": sig,
      ...(options?.delivery ? { "x-github-delivery": options.delivery } : {}),
    },
    body: (options?.method ?? "POST") === "GET" ? undefined : rawBody,
  });
}

describe("GitHub Projects v2 state mapping", () => {
  test("maps all default Boardwalk states bidirectionally and case-insensitively", () => {
    expect(DEFAULT_PROJECT_STATUS_MAPPING).toEqual({
      ready: "Todo",
      waiting: "Backlog",
      claimed: "In Progress",
      blocked: "Blocked",
      completed: "Done",
      canceled: "Canceled",
    });

    expect(taskStateToProjectStatus("ready")).toBe("Todo");
    expect(taskStateToProjectStatus("waiting")).toBe("Backlog");
    expect(taskStateToProjectStatus("claimed")).toBe("In Progress");
    expect(taskStateToProjectStatus("blocked")).toBe("Blocked");
    expect(taskStateToProjectStatus("completed")).toBe("Done");
    expect(taskStateToProjectStatus("canceled")).toBe("Canceled");
    expect(taskStateToProjectStatus("failed")).toBeNull();
    expect(taskStateToProjectStatus("failed", { failed: "Needs Triage" })).toBe(
      "Needs Triage",
    );

    expect(projectStatusToTaskState("todo")).toBe("ready");
    expect(projectStatusToTaskState("  IN PROGRESS ")).toBe("claimed");
    expect(projectStatusToTaskState("DONE")).toBe("completed");
    expect(projectStatusToTaskState("Unknown Column")).toBeNull();
  });

  test("supports custom ProjectStatusMapping overrides", () => {
    const custom = { ready: "Up Next", completed: "Shipped" };
    expect(taskStateToProjectStatus("ready", custom)).toBe("Up Next");
    expect(taskStateToProjectStatus("completed", custom)).toBe("Shipped");
    expect(projectStatusToTaskState("up next", custom)).toBe("ready");
    expect(projectStatusToTaskState("shipped", custom)).toBe("completed");
    expect(projectStatusToTaskState("todo", custom)).toBeNull();
  });
});

describe("GitHubProjectsClient and outbound syncTaskToGitHubProject", () => {
  test("fetches status field, adds project item, updates status, and persists item label on board", async () => {
    const team = makeBoard();
    const { task: taskMsg } = await team.tasks.create("eng", {
      text: "Ship Cloudflare sync adapters",
    });
    expect(taskMsg.task).toBeDefined();

    const calls: Array<{ query: string; variables: Record<string, unknown> }> =
      [];

    const fakeFetch = async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const auth = new Headers(init?.headers).get("authorization");
      expect(auth).toBe("Bearer ghp_super_secret_token");

      const body = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      calls.push(body);

      if (body.query.includes("addProjectV2ItemById")) {
        return new Response(
          JSON.stringify({
            data: { addProjectV2ItemById: { item: { id: "PVTI_item_1" } } },
          }),
          { status: 200 },
        );
      }
      if (body.query.includes("FetchProjectStatusField")) {
        return new Response(
          JSON.stringify({
            data: {
              node: {
                id: "PVT_proj_1",
                fields: {
                  nodes: [
                    {
                      __typename: "ProjectV2Field",
                      id: "PVTF_title",
                      name: "Title",
                    },
                    {
                      __typename: "ProjectV2SingleSelectField",
                      id: "PVTSSF_status",
                      name: "Status",
                      options: [
                        { id: "opt_backlog", name: "Backlog" },
                        { id: "opt_todo", name: "Todo" },
                        { id: "opt_progress", name: "In Progress" },
                        { id: "opt_done", name: "Done" },
                      ],
                    },
                  ],
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (body.query.includes("updateProjectV2ItemFieldValue")) {
        return new Response(
          JSON.stringify({
            data: {
              updateProjectV2ItemFieldValue: {
                projectV2Item: { id: "PVTI_item_1" },
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response("unexpected query", { status: 500 });
    };

    const client = new GitHubProjectsClient({
      token: "ghp_super_secret_token",
      fetch: fakeFetch,
    });

    const result = await syncTaskToGitHubProject({
      client,
      projectId: "PVT_proj_1",
      task: taskMsg.task!,
      contentId: "I_issue_42",
      board: team,
      messageId: taskMsg.id,
    });

    expect(result).toEqual({
      itemId: "PVTI_item_1",
      added: true,
      statusName: "Todo",
      optionId: "opt_todo",
      updated: true,
    });
    expect(calls).toHaveLength(3);
    expect(calls[0]?.variables).toEqual({
      projectId: "PVT_proj_1",
      contentId: "I_issue_42",
    });
    expect(calls[2]?.variables).toEqual({
      projectId: "PVT_proj_1",
      itemId: "PVTI_item_1",
      fieldId: "PVTSSF_status",
      singleSelectOptionId: "opt_todo",
    });

    // Verify item ID was persisted on the real Boardwalk task label
    const thread = await team.thread(taskMsg.id);
    expect(thread.message.labels["github.project_item_id"]).toBe("PVTI_item_1");

    // Second sync reuses existing item ID from labels without calling addProjectV2ItemById
    const claimed = await team.tasks.claim(taskMsg.id);
    const second = await syncTaskToGitHubProject({
      client,
      projectId: "PVT_proj_1",
      task: claimed.task.task!,
      labels: thread.message.labels,
    });
    expect(second).toEqual({
      itemId: "PVTI_item_1",
      added: false,
      statusName: "In Progress",
      optionId: "opt_progress",
      updated: true,
    });
    expect(calls).toHaveLength(5);
  });

  test("surfaces GitHubGraphQLError with status and errors while redacting auth token", async () => {
    const secretToken = "ghp_do_not_leak_12345";
    const client = new GitHubProjectsClient({
      token: secretToken,
      fetch: async () =>
        new Response(
          JSON.stringify({
            errors: [
              {
                message: `Bad credentials for ${secretToken}`,
                type: "FORBIDDEN",
                path: ["node"],
              },
            ],
          }),
          { status: 403 },
        ),
    });

    let caught: unknown;
    try {
      await client.fetchProjectStatusField("PVT_1");
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(GitHubGraphQLError);
    const err = caught as GitHubGraphQLError;
    expect(err.status).toBe(403);
    expect(err.message).toContain("[REDACTED]");
    expect(err.message).not.toContain(secretToken);
    expect(err.errors[0]?.type).toBe("FORBIDDEN");
  });
});

describe("createGitHubProjectsWebhookHandler", () => {
  const secret = "projects-v2-secret";

  test("rejects non-POST (405), bad signature (401), invalid JSON (400), and answers ping", async () => {
    const team = makeBoard();
    const handler = createGitHubProjectsWebhookHandler({ secret, board: team });

    const getRes = await handler(
      await signedGitHubRequest(secret, "ping", {}, { method: "GET" }),
    );
    expect(getRes.status).toBe(405);

    const badSig = await handler(
      await signedGitHubRequest(
        secret,
        "ping",
        {},
        { signature: "sha256=deadbeef" },
      ),
    );
    expect(badSig.status).toBe(401);

    const badJson = await handler(
      await signedGitHubRequest(secret, "projects_v2_item", null, {
        rawBody: "{not-json",
      }),
    );
    expect(badJson.status).toBe(400);

    const ping = await handler(
      await signedGitHubRequest(secret, "ping", { zen: "ok" }),
    );
    expect(ping.status).toBe(200);
    expect(await ping.json()).toEqual({ ok: true, pong: true });
  });

  test("applies blockTask, unblockTask, reopenTask, completeTask, and cancelTask transitions", async () => {
    const team = makeBoard();
    const handler = createGitHubProjectsWebhookHandler({
      secret,
      board: team,
      projectId: "PVT_main",
    });

    // Task 1: ready -> Blocked (blockTask) -> Todo (unblockTask) -> Done (completeTask)
    const { task: task1 } = await team.tasks.create("eng", {
      text: "Implement GitHub Projects v2 webhook",
      labels: { gh_project_item: "PVTI_1" },
    });

    const blockRes = await handler(
      await signedGitHubRequest(
        secret,
        "projects_v2_item",
        {
          action: "edited",
          projects_v2_item: {
            node_id: "PVTI_1",
            project_node_id: "PVT_main",
            content_node_id: "I_1",
            content_type: "Issue",
          },
          changes: {
            field_value: {
              field_name: "Status",
              from: { id: "o1", name: "Todo" },
              to: { id: "o2", name: "Blocked" },
            },
          },
          sender: { login: "alice" },
        },
        { delivery: "del-1" },
      ),
    );
    expect(blockRes.status).toBe(200);
    expect(await blockRes.json()).toMatchObject({
      ok: true,
      taskId: task1.id,
      targetState: "blocked",
      transition: "blockTask",
    });
    expect((await team.thread(task1.id)).message.task?.state).toBe("blocked");
    expect(
      (await team.thread(task1.id)).message.labels["github.project_status"],
    ).toBe("Blocked");

    const unblockRes = await handler(
      await signedGitHubRequest(
        secret,
        "projects_v2_item",
        {
          action: "edited",
          projects_v2_item: {
            node_id: "PVTI_1",
            project_node_id: "PVT_main",
          },
          changes: {
            field_value: {
              field_name: "Status",
              from: { name: "Blocked" },
              to: { name: "Todo" },
            },
          },
          sender: { login: "alice" },
        },
        { delivery: "del-2" },
      ),
    );
    expect(unblockRes.status).toBe(200);
    expect(await unblockRes.json()).toMatchObject({
      ok: true,
      targetState: "ready",
      transition: "unblockTask",
    });
    expect((await team.thread(task1.id)).message.task?.state).toBe("ready");

    const doneRes = await handler(
      await signedGitHubRequest(
        secret,
        "projects_v2_item",
        {
          action: "edited",
          projects_v2_item: {
            node_id: "PVTI_1",
            project_node_id: "PVT_main",
          },
          changes: {
            field_value: {
              field_name: "Status",
              from: { name: "Todo" },
              to: { name: "Done" },
            },
          },
          sender: { login: "bob" },
        },
        { delivery: "del-3" },
      ),
    );
    expect(doneRes.status).toBe(200);
    expect(await doneRes.json()).toMatchObject({
      ok: true,
      targetState: "completed",
      transition: "completeTask",
    });
    const completedThread = await team.thread(task1.id);
    expect(completedThread.message.task?.state).toBe("completed");
    expect(completedThread.replies.length).toBe(3);

    // Task 2: failed -> Todo (reopenTask) -> Canceled (cancelTask)
    const { task: task2 } = await team.tasks.create("eng", {
      text: "Flaky migration task",
      labels: { "github.project_item_id": "PVTI_2" },
    });
    const held2 = await team.tasks.claim(task2.id);
    await held2.fail("initial failure");
    expect((await team.thread(task2.id)).message.task?.state).toBe("failed");

    const reopenRes = await handler(
      await signedGitHubRequest(
        secret,
        "projects_v2_item",
        {
          action: "edited",
          projects_v2_item: {
            node_id: "PVTI_2",
            project_node_id: "PVT_main",
          },
          changes: {
            field_value: {
              field_name: "Status",
              to: "Todo",
            },
          },
        },
        { delivery: "del-4" },
      ),
    );
    expect(reopenRes.status).toBe(200);
    expect(await reopenRes.json()).toMatchObject({
      ok: true,
      taskId: task2.id,
      transition: "reopenTask",
    });
    expect((await team.thread(task2.id)).message.task?.state).toBe("ready");

    const cancelRes = await handler(
      await signedGitHubRequest(
        secret,
        "projects_v2_item",
        {
          action: "edited",
          projects_v2_item: {
            node_id: "PVTI_2",
            project_node_id: "PVT_main",
          },
          changes: {
            field_value: {
              field_name: "Status",
              to: "Canceled",
            },
          },
        },
        { delivery: "del-5" },
      ),
    );
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toMatchObject({
      ok: true,
      taskId: task2.id,
      transition: "cancelTask",
    });
    expect((await team.thread(task2.id)).message.task?.state).toBe("canceled");
  });

  test("logs item created and archived lifecycle events into configured logChannel and filters other projects", async () => {
    const team = makeBoard();
    const handler = createGitHubProjectsWebhookHandler({
      secret,
      board: team,
      projectId: "PVT_hq",
      logChannel: "project-log",
    });

    const otherProject = await handler(
      await signedGitHubRequest(secret, "projects_v2_item", {
        action: "created",
        projects_v2_item: {
          node_id: "PVTI_other",
          project_node_id: "PVT_unrelated",
        },
      }),
    );
    expect(await otherProject.json()).toMatchObject({
      ok: true,
      ignored: true,
      reason: "project_mismatch",
    });

    const createdRes = await handler(
      await signedGitHubRequest(
        secret,
        "projects_v2_item",
        {
          action: "created",
          projects_v2_item: {
            node_id: "PVTI_new",
            project_node_id: "PVT_hq",
            content_node_id: "I_99",
            content_type: "Issue",
          },
          sender: { login: "andrew" },
        },
        { delivery: "del-create-1" },
      ),
    );
    expect(createdRes.status).toBe(200);
    expect(await createdRes.json()).toMatchObject({
      ok: true,
      action: "created",
      logged: true,
    });

    const archivedRes = await handler(
      await signedGitHubRequest(
        secret,
        "projects_v2_item",
        {
          action: "archived",
          projects_v2_item: {
            node_id: "PVTI_new",
            project_node_id: "PVT_hq",
          },
          sender: { login: "andrew" },
        },
        { delivery: "del-archive-1" },
      ),
    );
    expect(archivedRes.status).toBe(200);
    expect(await archivedRes.json()).toMatchObject({
      ok: true,
      action: "archived",
      logged: true,
    });

    const messages = await team.channel("project-log").messages();
    expect(messages.messages).toHaveLength(2);
    expect(messages.messages[0]?.labels["github.project_event"]).toBe(
      "created",
    );
    expect(messages.messages[1]?.labels["github.project_event"]).toBe(
      "archived",
    );
  });
});
