import { describe, expect, test } from "bun:test";
import {
  createBoardWorker,
  handleAdminRequest,
  type BoardWorkerEnv,
  type CfBinding,
  type CfTransport,
} from "boardwalk-cf";
import { computeHmacSha256Hex, verifyHmacSha256Hex } from "boardwalk-cf/sync";
import { createBackend } from "../../../packages/boardwalk-cf/src/backend.ts";
import {
  handleBackendRequest,
  serializeCaller,
  type BackendAnswer,
  type BackendRequest,
} from "../../../packages/boardwalk-cf/src/do/core.ts";
import { ShimStorage } from "../../../packages/boardwalk-cf/src/storage/shim.ts";
import {
  createFactoryWorker,
  type FactoryEnv,
  type SandboxNamespaceLike,
} from "./worker.ts";

function createInProcessCluster() {
  const boards = new Map<
    string,
    {
      storage: ShimStorage;
      backend: ReturnType<typeof createBackend>;
    }
  >();
  const getBoard = (name: string) => {
    let instance = boards.get(name);
    if (!instance) {
      const storage = new ShimStorage(":memory:");
      const backend = createBackend({ storage });
      instance = { storage, backend };
      boards.set(name, instance);
    }
    return instance;
  };
  const binding: CfBinding = {
    idFromName(name: string) {
      return name;
    },
    get() {
      throw new Error("transportFor handles calls in-process");
    },
  };
  const transportFor = (name: string): CfTransport => {
    const target = getBoard(name).backend;
    return async (method, caller, input, signal) => {
      const request = JSON.parse(
        JSON.stringify({ method, caller: serializeCaller(caller), input }),
      ) as BackendRequest;
      const answer = await handleBackendRequest(target, request, signal);
      return JSON.parse(JSON.stringify(answer)) as BackendAnswer;
    };
  };
  const adminFor = (name: string) => {
    const { storage } = getBoard(name);
    return (request: Request) =>
      handleAdminRequest(storage, request, { board: name });
  };
  const closeAll = () => {
    for (const instance of boards.values()) {
      instance.storage.close();
    }
  };
  return { binding, getBoard, transportFor, adminFor, closeAll };
}

describe("@boardwalk/template-factory", () => {
  test("fails closed when unauthenticated and negotiates HTML vs Markdown on / and /index.md", async () => {
    const cluster = createInProcessCluster();
    try {
      const factory = createFactoryWorker({
        transportFor: cluster.transportFor,
      });
      const env: FactoryEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "factory-secret",
        FACTORY_NAME: "cove-factory",
        GITHUB_WEBHOOK_SECRET: "gh-secret",
      };

      for (const path of [
        "/",
        "/index.md",
        "/api/dispatch",
        "/api/sync-project",
      ]) {
        const res = await factory.fetch(
          new Request(`https://factory.example${path}`),
          env,
        );
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toBe("Bearer");
      }

      // Non-browser Accept -> Markdown on `/`
      const mdRes = await factory.fetch(
        new Request("https://factory.example/", {
          headers: {
            authorization: "Bearer factory-secret",
            accept: "*/*",
          },
        }),
        env,
      );
      expect(mdRes.status).toBe(200);
      expect(mdRes.headers.get("content-type")).toContain("text/markdown");
      const md = await mdRes.text();
      expect(md).toContain("Boardwalk Factory");
      expect(md).toContain("cove-factory");
      expect(md).not.toContain("gh-secret");

      // Browser Accept: text/html -> HTML page with strict CSP
      const htmlRes = await factory.fetch(
        new Request("https://factory.example/", {
          headers: {
            authorization: "Bearer factory-secret",
            accept: "text/html,application/xhtml+xml",
          },
        }),
        env,
      );
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("content-type")).toContain("text/html");
      expect(htmlRes.headers.get("content-security-policy")).toContain(
        "default-src 'none'",
      );
      expect(await htmlRes.text()).toContain("Boardwalk Factory");

      // `/index.md` always returns Markdown even with Accept: text/html
      const indexMdRes = await factory.fetch(
        new Request("https://factory.example/index.md", {
          headers: {
            authorization: "Bearer factory-secret",
            accept: "text/html",
          },
        }),
        env,
      );
      expect(indexMdRes.status).toBe(200);
      expect(indexMdRes.headers.get("content-type")).toContain("text/markdown");
    } finally {
      cluster.closeAll();
    }
  });

  test("ingests signed GitHub Issues webhook and GitHub Projects v2 status column transitions into real Boardwalk storage", async () => {
    const cluster = createInProcessCluster();
    try {
      const factory = createFactoryWorker({
        transportFor: cluster.transportFor,
      });
      const env: FactoryEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "factory-secret",
        GITHUB_WEBHOOK_SECRET: "gh-hook-secret",
        GITHUB_PROJECT_ID: "PVT_kwDO_test",
        FACTORY_CHANNEL: "factory",
      };

      // 1. Unsigned GitHub webhook is rejected (401)
      const unsigned = await factory.fetch(
        new Request("https://factory.example/webhooks/github", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-github-event": "issues",
          },
          body: JSON.stringify({ action: "opened" }),
        }),
        env,
      );
      expect(unsigned.status).toBe(401);

      // 2. Signed GitHub Issues webhook imports directly into `factory/web`
      const issuePayload = JSON.stringify({
        action: "opened",
        repository: { full_name: "acme/web" },
        issue: {
          number: 42,
          title: "Fix mobile header wrap",
          body: "Header wraps on 375px viewport.",
          html_url: "https://github.com/acme/web/issues/42",
          state: "open",
          user: { id: 101, login: "octocat" },
        },
        sender: { id: 101, login: "octocat" },
      });
      const issueSig = await computeHmacSha256Hex(
        "gh-hook-secret",
        issuePayload,
      );
      const issueRes = await factory.fetch(
        new Request("https://factory.example/webhooks/github", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-github-event": "issues",
            "x-github-delivery": "deliv-issue-42",
            "x-hub-signature-256": `sha256=${issueSig}`,
          },
          body: issuePayload,
        }),
        env,
      );
      expect(issueRes.status).toBe(200);
      const issueJson = (await issueRes.json()) as {
        ok: boolean;
        channel: string;
        messageId: string;
      };
      expect(issueJson.ok).toBe(true);
      expect(issueJson.channel).toBe("factory/web");
      expect(typeof issueJson.messageId).toBe("string");

      // 3. Create a Boardwalk task linked to a GitHub Projects v2 item ID
      const auth = {
        authorization: "Bearer factory-secret",
        "content-type": "application/json",
      };
      const dispatchRes = await factory.fetch(
        new Request("https://factory.example/api/dispatch", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            channel: "factory/web",
            text: "Implement mobile header fix",
            repo: "acme/web",
            labels: { gh_project_item: "PVTI_item_42" },
          }),
        }),
        env,
      );
      expect(dispatchRes.status).toBe(201);
      const dispatchBody = (await dispatchRes.json()) as {
        taskId: string;
        state: string;
      };
      expect(dispatchBody.state).toBe("ready");

      // 4. Signed GitHub Projects v2 webhook moves Status -> Blocked, transitioning the real Boardwalk task
      const projectPayload = JSON.stringify({
        action: "edited",
        projects_v2_item: {
          node_id: "PVTI_item_42",
          project_node_id: "PVT_kwDO_test",
          content_node_id: "I_kwDO_42",
          content_type: "Issue",
        },
        changes: {
          field_value: {
            field_name: "Status",
            field_type: "single_select",
            from: { id: "opt-todo", name: "Todo" },
            to: { id: "opt-blocked", name: "Blocked" },
          },
        },
        sender: { login: "octocat" },
      });
      const projectSig = await computeHmacSha256Hex(
        "gh-hook-secret",
        projectPayload,
      );
      const projectRes = await factory.fetch(
        new Request("https://factory.example/webhooks/github-projects", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-github-event": "projects_v2_item",
            "x-github-delivery": "deliv-proj-42",
            "x-hub-signature-256": `sha256=${projectSig}`,
          },
          body: projectPayload,
        }),
        env,
      );
      expect(projectRes.status).toBe(200);
      const projectBody = (await projectRes.json()) as {
        ok: boolean;
        transition: string;
        targetState: string;
      };
      expect(projectBody.ok).toBe(true);
      expect(projectBody.transition).toBe("blockTask");
      expect(projectBody.targetState).toBe("blocked");

      // Verify task state directly via the Worker's `/board/messages/:id` endpoint
      const taskCheck = await factory.fetch(
        new Request(
          `https://factory.example/board/messages/${dispatchBody.taskId}`,
          { headers: auth },
        ),
        env,
      );
      expect(taskCheck.status).toBe(200);
      const threadBody = (await taskCheck.json()) as {
        message: { task?: { state: string } };
      };
      expect(threadBody.message.task?.state).toBe("blocked");
    } finally {
      cluster.closeAll();
    }
  });

  test("pushes task state to GitHub Projects v2 via /api/sync-project, supports push/sandbox runners, and runs cron GC + watcher dispatch", async () => {
    const cluster = createInProcessCluster();
    try {
      const pushDeliveries: Array<{ headers: Headers; body: string }> = [];
      const graphqlQueries: string[] = [];

      const factory = createFactoryWorker({
        transportFor: cluster.transportFor,
        adminFor: cluster.adminFor,
        now: () => 1_750_000_000_000,
        fetch: async (_input, init) => {
          pushDeliveries.push({
            headers: new Headers(init?.headers),
            body: typeof init?.body === "string" ? init.body : "",
          });
          return Response.json({ queued: true }, { status: 202 });
        },
        githubFetch: async (_input, init) => {
          const reqBody = JSON.parse(String(init?.body ?? "{}")) as {
            query: string;
            variables: Record<string, unknown>;
          };
          graphqlQueries.push(reqBody.query);
          if (reqBody.query.includes("FetchProjectStatusField")) {
            return Response.json({
              data: {
                node: {
                  id: "PVT_kwDO_test",
                  fields: {
                    nodes: [
                      {
                        __typename: "ProjectV2SingleSelectField",
                        id: "PVTSSF_status",
                        name: "Status",
                        options: [
                          { id: "opt-todo", name: "Todo" },
                          { id: "opt-progress", name: "In Progress" },
                          { id: "opt-done", name: "Done" },
                        ],
                      },
                    ],
                  },
                },
              },
            });
          }
          if (reqBody.query.includes("UpdateProjectV2ItemStatus")) {
            return Response.json({
              data: {
                updateProjectV2ItemFieldValue: {
                  projectV2Item: { id: "PVTI_sync_99" },
                },
              },
            });
          }
          return Response.json(
            { errors: [{ message: "unexpected query" }] },
            { status: 400 },
          );
        },
      });

      const env: FactoryEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "factory-secret",
        GITHUB_TOKEN: "ghp_test_token",
        GITHUB_PROJECT_ID: "PVT_kwDO_test",
        RUNNER_KIND: "local",
        RUNNER_MODE: "pull",
      };
      const auth = {
        authorization: "Bearer factory-secret",
        "content-type": "application/json",
      };

      // Create a ready task in pull mode
      const createRes = await factory.fetch(
        new Request("https://factory.example/api/dispatch", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            channel: "factory/api",
            text: "Add rate limiting headers",
            labels: { "github.project_item_id": "PVTI_sync_99" },
          }),
        }),
        env,
      );
      expect(createRes.status).toBe(201);
      const { taskId } = (await createRes.json()) as { taskId: string };

      // Outbound sync via POST /api/sync-project -> updates Status to "Todo"
      const syncRes = await factory.fetch(
        new Request("https://factory.example/api/sync-project", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ taskId }),
        }),
        env,
      );
      expect(syncRes.status).toBe(200);
      const syncBody = (await syncRes.json()) as {
        ok: boolean;
        sync: { itemId: string; statusName: string; updated: boolean };
      };
      expect(syncBody.ok).toBe(true);
      expect(syncBody.sync).toMatchObject({
        itemId: "PVTI_sync_99",
        statusName: "Todo",
        updated: true,
      });
      expect(graphqlQueries.length).toBe(2);

      // Cron trigger runs DO retention GC + pushes ready task in local/push mode
      const pushEnv: FactoryEnv = {
        ...env,
        RUNNER_KIND: "local",
        RUNNER_MODE: "push",
        RUNNER_PUSH_URL: "https://runner.example.com/factory-hook",
        RUNNER_PUSH_SECRET: "factory-hmac-secret",
        RUNNER_CF_ACCESS_CLIENT_ID: "cf-id.access",
        RUNNER_CF_ACCESS_CLIENT_SECRET: "cf-secret",
      };
      const cronSummary = await factory.scheduled(
        { cron: "*/15 * * * *", scheduledTime: 1_750_000_000_000 },
        pushEnv,
      );
      expect(cronSummary.gcRan).toBe(true);
      expect(cronSummary.gcStatus).toBe(200);
      expect(cronSummary.readyTasks).toBe(1);
      expect(cronSummary.dispatchedTaskIds).toEqual([taskId]);
      expect(pushDeliveries.length).toBe(1);

      const delivered = pushDeliveries[0]!;
      expect(delivered.headers.get("cf-access-client-id")).toBe("cf-id.access");
      const sig = delivered.headers.get("x-boardwalk-signature-256") ?? "";
      const ts = delivered.headers.get("x-boardwalk-timestamp") ?? "";
      expect(
        await verifyHmacSha256Hex(
          "factory-hmac-secret",
          `${ts}.${delivered.body}`,
          sig.slice("sha256=".length),
        ),
      ).toBe(true);

      // Second cron tick skips already-dispatched task
      const secondCron = await factory.scheduled(
        { cron: "*/15 * * * *", scheduledTime: 1_750_000_900_000 },
        pushEnv,
      );
      expect(secondCron.dispatchedTaskIds).toEqual([]);

      // Sandbox binding adapter
      const sandboxCalls: string[] = [];
      const sandbox: SandboxNamespaceLike = {
        idFromName(name: string) {
          return name;
        },
        get(id: unknown) {
          return {
            async fetch(_input, init) {
              sandboxCalls.push(`${String(id)}:${String(init?.body ?? "")}`);
              return Response.json({ started: true });
            },
          };
        },
      };
      const sandboxDispatch = await factory.fetch(
        new Request("https://factory.example/api/dispatch", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            channel: "factory/cloud",
            text: "Run container build",
          }),
        }),
        {
          ...env,
          RUNNER_KIND: "sandbox",
          SANDBOX: sandbox,
        },
      );
      expect(sandboxDispatch.status).toBe(201);
      expect(sandboxCalls.length).toBe(1);
    } finally {
      cluster.closeAll();
    }
  });

  test("operates against a remote BOARD_URL via real in-process Boardwalk Worker", async () => {
    const cluster = createInProcessCluster();
    try {
      const upstream = createBoardWorker({
        transportFor: cluster.transportFor,
      });
      const upstreamEnv: BoardWorkerEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "remote-board-token",
        BOARD_URL: "https://remote-board.example",
      };

      const factory = createFactoryWorker({
        fetch: async (input, init) => {
          const req =
            input instanceof Request ? input : new Request(input, init);
          return upstream.fetch(req, upstreamEnv);
        },
      });
      const remoteEnv: FactoryEnv = {
        BOARD_URL: "https://remote-board.example",
        BOARD_TOKEN: "remote-board-token",
        RUNNER_KIND: "local",
        RUNNER_MODE: "pull",
      };

      const res = await factory.fetch(
        new Request("https://factory.example/api/dispatch", {
          method: "POST",
          headers: {
            authorization: "Bearer remote-board-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            channel: "factory/remote",
            text: "Dispatch onto remote Boardwalk server",
          }),
        }),
        remoteEnv,
      );
      expect(res.status).toBe(201);
      const body = (await res.json()) as { ok: boolean; taskId: string };
      expect(body.ok).toBe(true);
      expect(body.taskId.length).toBeGreaterThan(0);
    } finally {
      cluster.closeAll();
    }
  });
});
