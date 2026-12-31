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
  resolveProjectStatusMapping,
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
    headers?: Record<string, string>;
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
      ...options?.headers,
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

  test("supports custom overrides and ignores explicit undefined entries", () => {
    const custom = { ready: "Up Next", completed: "Shipped" };
    expect(taskStateToProjectStatus("ready", custom)).toBe("Up Next");
    expect(taskStateToProjectStatus("completed", custom)).toBe("Shipped");
    expect(projectStatusToTaskState("up next", custom)).toBe("ready");
    expect(projectStatusToTaskState("shipped", custom)).toBe("completed");
    expect(projectStatusToTaskState("todo", custom)).toBeNull();

    const withUndefined = resolveProjectStatusMapping({
      ready: undefined,
      blocked: "On Hold",
    });
    expect(withUndefined.ready).toBe("Todo");
    expect(withUndefined.blocked).toBe("On Hold");
  });
});

describe("GitHubProjectsClient and outbound syncTaskToGitHubProject", () => {
  test("validates HTTPS endpoint, credentials, CR/LF headers, and passes redirect:error + timeout signal", async () => {
    expect(
      () =>
        new GitHubProjectsClient({
          token: "ghp_secret",
          endpoint: "http://api.github.com/graphql",
        }),
    ).toThrow("https:");
    expect(
      () =>
        new GitHubProjectsClient({
          token: "ghp_secret",
          endpoint: "https://user:pass@api.github.com/graphql",
        }),
    ).toThrow("embedded credentials");

    const secretWithCrlf = "ghp_very_secret_value\r\nX-Injected: 1";
    let tokenErr: unknown;
    try {
      new GitHubProjectsClient({ token: secretWithCrlf });
    } catch (error) {
      tokenErr = error;
    }
    expect(tokenErr).toBeInstanceOf(Error);
    expect((tokenErr as Error).message).not.toContain("ghp_very_secret_value");

    expect(
      () =>
        new GitHubProjectsClient({
          token: "ghp_ok",
          userAgent: "bad\nagent",
        }),
    ).toThrow("CR or LF");

    let seenInit: RequestInit | undefined;
    const client = new GitHubProjectsClient({
      token: "ghp_ok",
      timeoutMs: 2500,
      fetch: async (_input, init) => {
        seenInit = init;
        return new Response(
          JSON.stringify({
            data: { addProjectV2ItemById: { item: { id: "PVTI_1" } } },
          }),
          { status: 200 },
        );
      },
    });
    await client.addProjectItem("PVT_1", "I_1");
    expect(seenInit?.redirect).toBe("manual");
    expect(seenInit?.signal).toBeInstanceOf(AbortSignal);
  });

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

    const thread = await team.thread(taskMsg.id);
    expect(thread.message.labels["github.project_item_id"]).toBe("PVTI_item_1");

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

  test("surfaces partial HTTP 200 GraphQL errors, 422 missing status option, and redacts auth token", async () => {
    const secretToken = "ghp_do_not_leak_12345";

    // HTTP 403 error with token redaction
    const forbiddenClient = new GitHubProjectsClient({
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
      await forbiddenClient.fetchProjectStatusField("PVT_1");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GitHubGraphQLError);
    const err = caught as GitHubGraphQLError;
    expect(err.status).toBe(403);
    expect(err.message).toContain("[REDACTED]");
    expect(err.message).not.toContain(secretToken);
    expect(err.errors[0]?.type).toBe("FORBIDDEN");

    // Partial HTTP 200 response with both data and errors still throws GitHubGraphQLError
    const partialClient = new GitHubProjectsClient({
      token: "ghp_ok",
      fetch: async () =>
        new Response(
          JSON.stringify({
            data: { node: null },
            errors: [
              { message: "Partial failure on field", type: "NOT_FOUND" },
            ],
          }),
          { status: 200 },
        ),
    });
    await expect(
      partialClient.fetchProjectStatusField("PVT_missing"),
    ).rejects.toThrow("Partial failure on field");

    // Missing target status option throws GitHubGraphQLError(422)
    const team = makeBoard();
    const { task: taskMsg } = await team.tasks.create("eng", {
      text: "Missing option test",
    });
    let missingOptErr: unknown;
    try {
      await syncTaskToGitHubProject({
        client: partialClient,
        projectId: "PVT_1",
        itemId: "PVTI_1",
        task: taskMsg.task!,
        statusField: {
          projectId: "PVT_1",
          fieldId: "PVTSSF_1",
          fieldName: "Status",
          options: [{ id: "opt_done", name: "Done" }],
        },
      });
    } catch (error) {
      missingOptErr = error;
    }
    expect(missingOptErr).toBeInstanceOf(GitHubGraphQLError);
    expect((missingOptErr as GitHubGraphQLError).status).toBe(422);
  });
});

describe("createGitHubProjectsWebhookHandler", () => {
  const secret = "projects-v2-secret";

  test("rejects non-POST (405), bad signature before reading body (401), oversized body (413), invalid JSON (400), and answers ping", async () => {
    const team = makeBoard();
    const handler = createGitHubProjectsWebhookHandler({
      secret,
      board: team,
      maxBodyBytes: 128,
    });

    const getRes = await handler(
      await signedGitHubRequest(secret, "ping", {}, { method: "GET" }),
    );
    expect(getRes.status).toBe(405);

    // Pre-body 401 cancels body stream without reading
    let streamRead = false;
    const hugeBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        streamRead = true;
        controller.enqueue(new Uint8Array(1024));
        controller.close();
      },
    });
    const badSig = await handler(
      new Request("https://worker.test/webhooks/github-projects", {
        method: "POST",
        headers: {
          "x-github-event": "ping",
          "x-hub-signature-256": "sha256=deadbeef",
        },
        body: hugeBody,
      }),
    );
    expect(badSig.status).toBe(401);
    expect(streamRead).toBe(false);

    // Oversized body with valid format signature returns 413
    const oversizedPayload = JSON.stringify({ pad: "x".repeat(200) });
    const tooLarge = await handler(
      await signedGitHubRequest(secret, "projects_v2_item", null, {
        rawBody: oversizedPayload,
      }),
    );
    expect(tooLarge.status).toBe(413);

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

  test("applies blockTask, unblockTask, reopenTask, completeTask, failed->Canceled, and blocked/failed->Done transitions", async () => {
    const team = makeBoard();
    const handler = createGitHubProjectsWebhookHandler({
      secret,
      board: team,
      projectId: "PVT_main",
      statusFieldId: "PVTSSF_status",
      botLogin: "boardwalk-sync[bot]",
    });

    // Ignored sender echo guard
    const echoRes = await handler(
      await signedGitHubRequest(secret, "projects_v2_item", {
        action: "edited",
        projects_v2_item: {
          node_id: "PVTI_1",
          project_node_id: "PVT_main",
        },
        changes: {
          field_value: { field_name: "Status", to: "Done" },
        },
        sender: { login: "Boardwalk-Sync[bot]" },
      }),
    );
    expect(await echoRes.json()).toMatchObject({
      ok: true,
      ignored: true,
      reason: "ignored_sender",
    });

    // Non-single_select field or missing field_name without matching field_node_id ignored
    const textFieldRes = await handler(
      await signedGitHubRequest(secret, "projects_v2_item", {
        action: "edited",
        projects_v2_item: { node_id: "PVTI_1", project_node_id: "PVT_main" },
        changes: {
          field_value: {
            field_name: "Status",
            field_type: "text",
            to: "Done",
          },
        },
      }),
    );
    expect(await textFieldRes.json()).toMatchObject({
      ok: true,
      ignored: true,
      reason: "different_field",
    });

    const missingFieldNameRes = await handler(
      await signedGitHubRequest(secret, "projects_v2_item", {
        action: "edited",
        projects_v2_item: { node_id: "PVTI_1", project_node_id: "PVT_main" },
        changes: {
          field_value: {
            field_node_id: "PVTSSF_other",
            field_type: "single_select",
            to: "Done",
          },
        },
      }),
    );
    expect(await missingFieldNameRes.json()).toMatchObject({
      ok: true,
      ignored: true,
      reason: "different_field",
    });

    // Task 1: ready -> Blocked -> no-op echo deduplicated -> Todo -> Done
    const { task: task1 } = await team.tasks.create("eng", {
      text: "Implement GitHub Projects v2 webhook",
      labels: { gh_project_item: "PVTI_1" },
    });

    const blockRes = await handler(
      await signedGitHubRequest(secret, "projects_v2_item", {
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
            field_type: "single_select",
            from: { id: "o1", name: "Todo" },
            to: { id: "o2", name: "Blocked" },
          },
        },
        sender: { login: "alice" },
      }),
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

    // Duplicate echo while already blocked with same label is a no-op (no extra reply)
    const dupBlock = await handler(
      await signedGitHubRequest(secret, "projects_v2_item", {
        action: "edited",
        projects_v2_item: { node_id: "PVTI_1", project_node_id: "PVT_main" },
        changes: {
          field_value: {
            field_node_id: "PVTSSF_status",
            field_type: "single_select",
            to: "Blocked",
          },
        },
      }),
    );
    expect(await dupBlock.json()).toMatchObject({
      ok: true,
      transition: "none",
      deduplicated: true,
    });
    expect((await team.thread(task1.id)).replies).toHaveLength(1);

    // Blocked -> Done directly (claimable, no incomplete needs)
    const blockedToDone = await handler(
      await signedGitHubRequest(secret, "projects_v2_item", {
        action: "edited",
        projects_v2_item: { node_id: "PVTI_1", project_node_id: "PVT_main" },
        changes: {
          field_value: {
            field_name: "Status",
            from: { name: "Blocked" },
            to: { name: "Done" },
          },
        },
        sender: { login: "bob" },
      }),
    );
    expect(blockedToDone.status).toBe(200);
    expect(await blockedToDone.json()).toMatchObject({
      ok: true,
      targetState: "completed",
      transition: "completeTask",
    });
    expect((await team.thread(task1.id)).message.task?.state).toBe("completed");

    // Task 2: failed -> Canceled directly (reopens then cancels cleanly)
    const { task: task2 } = await team.tasks.create("eng", {
      text: "Failed task directly canceled",
      labels: { "github.project_item_id": "PVTI_2" },
    });
    const held2 = await team.tasks.claim(task2.id);
    await held2.fail("initial failure");
    expect((await team.thread(task2.id)).message.task?.state).toBe("failed");

    const failedCancelRes = await handler(
      await signedGitHubRequest(secret, "projects_v2_item", {
        action: "edited",
        projects_v2_item: { node_id: "PVTI_2", project_node_id: "PVT_main" },
        changes: {
          field_value: { field_name: "Status", to: "Canceled" },
        },
      }),
    );
    expect(failedCancelRes.status).toBe(200);
    expect(await failedCancelRes.json()).toMatchObject({
      ok: true,
      taskId: task2.id,
      transition: "cancelTask",
    });
    expect((await team.thread(task2.id)).message.task?.state).toBe("canceled");

    // Task 3: failed -> Done directly (reopens, claims, completes)
    const { task: task3 } = await team.tasks.create("eng", {
      text: "Failed task completed manually",
      labels: { gh_project_item: "PVTI_3" },
    });
    const held3 = await team.tasks.claim(task3.id);
    await held3.fail("transient failure");

    const failedDoneRes = await handler(
      await signedGitHubRequest(secret, "projects_v2_item", {
        action: "edited",
        projects_v2_item: { node_id: "PVTI_3", project_node_id: "PVT_main" },
        changes: {
          field_value: { field_name: "Status", to: "Done" },
        },
      }),
    );
    expect(failedDoneRes.status).toBe(200);
    expect(await failedDoneRes.json()).toMatchObject({
      ok: true,
      taskId: task3.id,
      transition: "completeTask",
    });
    expect((await team.thread(task3.id)).message.task?.state).toBe("completed");

    // Task 4: blocked with incomplete prerequisite stays blocked (not unblocked!) on Done
    const { task: prereq } = await team.tasks.create("eng", {
      text: "Incomplete prerequisite",
    });
    const { task: dependent } = await team.tasks.create("eng", {
      text: "Blocked dependent task",
      needs: [prereq.id],
      labels: { gh_project_item: "PVTI_4" },
    });
    await team.tasks.block(dependent.id, "awaiting review");
    expect((await team.thread(dependent.id)).message.task?.state).toBe(
      "blocked",
    );

    const blockedPrereqDone = await handler(
      await signedGitHubRequest(secret, "projects_v2_item", {
        action: "edited",
        projects_v2_item: { node_id: "PVTI_4", project_node_id: "PVT_main" },
        changes: {
          field_value: { field_name: "Status", to: "Done" },
        },
      }),
    );
    expect(blockedPrereqDone.status).toBe(200);
    expect(await blockedPrereqDone.json()).toMatchObject({
      ok: true,
      taskId: dependent.id,
      transition: "labelOnly",
    });
    expect((await team.thread(dependent.id)).message.task?.state).toBe(
      "blocked",
    );
  });

  test("drops a redelivered older status webhook, and a repeat of the last one, before it moves the task", async () => {
    const team = makeBoard();
    const handler = createGitHubProjectsWebhookHandler({
      secret,
      board: team,
      projectId: "PVT_main",
    });
    const { task } = await team.tasks.create("eng", {
      text: "Ordered by updated_at",
      labels: { gh_project_item: "PVTI_ord" },
    });
    const move = (from: string, to: string, updated_at: string) => ({
      action: "edited",
      projects_v2_item: {
        node_id: "PVTI_ord",
        project_node_id: "PVT_main",
        updated_at,
      },
      changes: {
        field_value: {
          field_name: "Status",
          field_type: "single_select",
          from: { name: from },
          to: { name: to },
        },
      },
      sender: { login: "alice" },
    });
    const send = async (payload: unknown): Promise<Record<string, unknown>> =>
      (await (
        await handler(
          await signedGitHubRequest(secret, "projects_v2_item", payload),
        )
      ).json()) as Record<string, unknown>;
    const state = async (): Promise<string | undefined> =>
      (await team.thread(task.id)).message.task?.state;

    const toBlocked = move("Todo", "Blocked", "2026-03-01T10:00:00Z");
    expect(await send(toBlocked)).toMatchObject({ transition: "blockTask" });
    expect(await state()).toBe("blocked");
    const toTodo = move("Blocked", "Todo", "2026-03-01T10:05:00Z");
    expect(await send(toTodo)).toMatchObject({ transition: "unblockTask" });
    expect(await state()).not.toBe("blocked");
    const repliesBefore = (await team.thread(task.id)).replies.length;

    // The older signed body, redelivered, no longer blocks the task again.
    expect(await send(toBlocked)).toMatchObject({
      ok: true,
      ignored: true,
      reason: "stale_event",
      taskId: task.id,
    });
    expect(await state()).not.toBe("blocked");

    // The board blocks the task on its own; a repeat of the last webhook must not undo that.
    await team.tasks.block(task.id, "waiting on review");
    expect(await send(toTodo)).toMatchObject({
      ignored: true,
      reason: "stale_event",
    });
    expect(await state()).toBe("blocked");

    const after = await team.thread(task.id);
    expect(after.replies).toHaveLength(repliesBefore);
    expect(after.message.labels["github.project_status"]).toBe("Todo");
    expect(after.message.labels["github.project_item_updated_at"]).toBe(
      "2026-03-01T10:05:00Z",
    );

    // A newer webhook still applies.
    expect(
      await send(move("Todo", "Blocked", "2026-03-01T10:06:00Z")),
    ).toMatchObject({ transition: "none" });
    expect(
      (await team.thread(task.id)).message.labels[
        "github.project_item_updated_at"
      ],
    ).toBe("2026-03-01T10:06:00Z");
  });

  test("applies two status changes from the same second when no status label is kept, and a transition on a task at its label cap", async () => {
    const team = makeBoard();
    const move = (
      item: string,
      from: string,
      to: string,
      updated_at: string,
    ) => ({
      action: "edited",
      projects_v2_item: {
        node_id: item,
        project_node_id: "PVT_main",
        updated_at,
      },
      changes: {
        field_value: {
          field_name: "Status",
          field_type: "single_select",
          from: { name: from },
          to: { name: to },
        },
      },
      sender: { login: "alice" },
    });
    const state = async (id: string): Promise<string | undefined> =>
      (await team.thread(id)).message.task?.state;

    // Without a status label nothing tells a repeat from a second change in
    // the same second, so both apply.
    const unlabeled = createGitHubProjectsWebhookHandler({
      secret,
      board: team,
      projectId: "PVT_main",
      statusLabel: null,
    });
    const { task: quick } = await team.tasks.create("eng", {
      text: "Moved twice in one second",
      labels: { gh_project_item: "PVTI_quick" },
    });
    const sameSecond = "2026-03-01T10:00:00Z";
    for (const [from, to, transition] of [
      ["Todo", "Blocked", "blockTask"],
      ["Blocked", "Done", "completeTask"],
    ] as const) {
      const res = await unlabeled(
        await signedGitHubRequest(
          secret,
          "projects_v2_item",
          move("PVTI_quick", from, to, sameSecond),
        ),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ transition });
    }
    expect(await state(quick.id)).toBe("completed");
    // A strictly older one is still dropped.
    const older = await unlabeled(
      await signedGitHubRequest(
        secret,
        "projects_v2_item",
        move("PVTI_quick", "Done", "Blocked", "2026-03-01T09:59:59Z"),
      ),
    );
    expect(await older.json()).toMatchObject({
      ignored: true,
      reason: "stale_event",
    });
    expect(await state(quick.id)).toBe("completed");

    // A task whose labels are full has no room for the applied-webhook mark:
    // the transition and its status label still land, and the answer is 2xx.
    const labeled = createGitHubProjectsWebhookHandler({
      secret,
      board: team,
      projectId: "PVT_main",
    });
    const full: Record<string, string> = {
      gh_project_item: "PVTI_full",
      "github.project_status": "Todo",
    };
    for (let i = 0; Object.keys(full).length < 64; i++) full[`fill${i}`] = "x";
    const { task: capped } = await team.tasks.create("eng", {
      text: "At the label cap",
      labels: full,
    });
    await expect(
      team.label(capped.id, { set: { "one.more": "x" } }),
    ).rejects.toMatchObject({ status: 400, code: "too_many_labels" });
    const res = await labeled(
      await signedGitHubRequest(
        secret,
        "projects_v2_item",
        move("PVTI_full", "Todo", "Blocked", "2026-03-01T10:00:00Z"),
      ),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ transition: "blockTask" });
    const after = await team.thread(capped.id);
    expect(after.message.task?.state).toBe("blocked");
    expect(after.message.labels["github.project_status"]).toBe("Blocked");
    expect(
      after.message.labels["github.project_item_updated_at"],
    ).toBeUndefined();
    expect(
      after.replies.some((r) => r.text.includes("GitHub Project status moved")),
    ).toBe(true);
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
      await signedGitHubRequest(secret, "projects_v2_item", {
        action: "created",
        projects_v2_item: {
          node_id: "PVTI_new",
          project_node_id: "PVT_hq",
          content_node_id: "I_99",
          content_type: "Issue",
        },
        sender: { login: "andrew" },
      }),
    );
    expect(createdRes.status).toBe(200);
    expect(await createdRes.json()).toMatchObject({
      ok: true,
      action: "created",
      logged: true,
    });

    const archivedRes = await handler(
      await signedGitHubRequest(secret, "projects_v2_item", {
        action: "archived",
        projects_v2_item: {
          node_id: "PVTI_new",
          project_node_id: "PVT_hq",
        },
        sender: { login: "andrew" },
      }),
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
