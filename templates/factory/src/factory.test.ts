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

/** Mints real RS256 Cloudflare Access JWTs (Web Crypto) plus the matching JWKS fetch. */
async function createAccessFixture(aud: string) {
  const keyPair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const b64url = (data: Uint8Array | string) => {
    const bytes =
      typeof data === "string" ? new TextEncoder().encode(data) : data;
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  const signJwt = async (
    claims: { sub: string; email: string } | { common_name: string },
  ) => {
    const header = b64url(
      JSON.stringify({ alg: "RS256", kid: "authz-k1", typ: "JWT" }),
    );
    const payload = b64url(
      JSON.stringify({
        iss: "https://team.cloudflareaccess.com",
        aud: [aud],
        ...claims,
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    );
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        keyPair.privateKey,
        new TextEncoder().encode(`${header}.${payload}`),
      ),
    );
    return `${header}.${payload}.${b64url(sig)}`;
  };
  const jwksFetch = (async () =>
    Response.json({
      keys: [{ ...publicJwk, kid: "authz-k1", use: "sig", alg: "RS256" }],
    })) as unknown as typeof globalThis.fetch;
  return { signJwt, jwksFetch };
}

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
  test("in production, refuses requests without BOARD_URL, naming the var", async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    const cluster = createInProcessCluster();
    try {
      const worker = createFactoryWorker({
        transportFor: cluster.transportFor,
      });
      const env: FactoryEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "factory-secret",
      };
      const res = await worker.fetch(
        new Request("https://factory.example/", {
          headers: { authorization: "Bearer factory-secret" },
        }),
        env,
      );
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("board_url_required");
    } finally {
      cluster.closeAll();
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
  });

  test("in production, scheduled() without BOARD_URL skips GC and dispatch", async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    const cluster = createInProcessCluster();
    const errors: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      const factory = createFactoryWorker({
        transportFor: cluster.transportFor,
        adminFor: cluster.adminFor,
      });
      const summary = await factory.scheduled(
        { cron: "*/15 * * * *", scheduledTime: 1_750_000_000_000 },
        { BOARD: cluster.binding, BOARD_TOKEN: "factory-secret" },
      );
      expect(summary).toEqual({
        gcRan: false,
        gcStatus: null,
        readyTasks: 0,
        dispatchedTaskIds: [],
      });
      expect(String(errors[0]?.[0])).toContain("BOARD_URL");
    } finally {
      console.error = originalError;
      cluster.closeAll();
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
  });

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

      // Second cron tick within 5 min skips already-dispatched task
      const secondCron = await factory.scheduled(
        { cron: "*/15 * * * *", scheduledTime: 1_750_000_060_000 },
        pushEnv,
      );
      expect(secondCron.dispatchedTaskIds).toEqual([]);

      // Root-channel ready tasks are also included in launcher count
      const rootTaskRes = await factory.fetch(
        new Request("https://factory.example/api/dispatch", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            channel: "factory",
            text: "Root channel factory task",
          }),
        }),
        env,
      );
      expect(rootTaskRes.status).toBe(201);
      const launcherMd = await (
        await factory.fetch(
          new Request("https://factory.example/index.md", {
            headers: { authorization: "Bearer factory-secret" },
          }),
          env,
        )
      ).text();
      expect(launcherMd).toContain("Ready tasks waiting: **2**");

      // Invalid push URL pre-validates (503) BEFORE creating any task
      const badPush = await factory.fetch(
        new Request("https://factory.example/api/dispatch", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            channel: "factory/api",
            text: "Should not be persisted",
          }),
        }),
        {
          ...pushEnv,
          RUNNER_PUSH_URL: "https://169.254.169.254/latest/meta-data",
        },
      );
      expect(badPush.status).toBe(503);

      // Missing threadId returns structured 404 from Board HttpError
      const missingThread = await factory.fetch(
        new Request("https://factory.example/api/dispatch", {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ threadId: "999999" }),
        }),
        env,
      );
      expect(missingThread.status).toBe(404);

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

  test("operates against a remote BOARD_URL including /webhooks/github and /webhooks/github-projects (Status -> Done via tasks.claim)", async () => {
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
        GITHUB_WEBHOOK_SECRET: "remote-gh-secret",
        GITHUB_PROJECT_ID: "PVT_remote_1",
        RUNNER_KIND: "local",
        RUNNER_MODE: "pull",
      };

      // 1. Signed /webhooks/github over remote BOARD_URL (exercises watchers(), register(), syncFind(), syncImport())
      const issuePayload = JSON.stringify({
        action: "opened",
        repository: { full_name: "acme/remote" },
        issue: {
          number: 7,
          title: "Remote board webhook import",
          body: "Verify watchers unwrap & syncImport over HTTP.",
          html_url: "https://github.com/acme/remote/issues/7",
          state: "open",
          user: { id: 77, login: "octocat" },
        },
        sender: { id: 77, login: "octocat" },
      });
      const issueSig = await computeHmacSha256Hex(
        "remote-gh-secret",
        issuePayload,
      );
      const ghRes = await factory.fetch(
        new Request("https://factory.example/webhooks/github", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-github-event": "issues",
            "x-github-delivery": "remote-deliv-7",
            "x-hub-signature-256": `sha256=${issueSig}`,
          },
          body: issuePayload,
        }),
        remoteEnv,
      );
      expect(ghRes.status).toBe(200);
      const ghJson = (await ghRes.json()) as {
        ok: boolean;
        channel: string;
        messageId: string;
      };
      expect(ghJson.ok).toBe(true);
      expect(ghJson.channel).toBe("factory/remote");

      // 2. Create a linked task on the remote board
      const res = await factory.fetch(
        new Request("https://factory.example/api/dispatch", {
          method: "POST",
          headers: {
            authorization: "Bearer remote-board-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            channel: "factory/remote",
            text: "Complete via remote Projects v2 webhook",
            labels: { gh_project_item: "PVTI_remote_done_7" },
          }),
        }),
        remoteEnv,
      );
      expect(res.status).toBe(201);
      const body = (await res.json()) as { ok: boolean; taskId: string };
      expect(body.ok).toBe(true);

      // 3. Signed /webhooks/github-projects moves Status -> Done (exercises remote tasks.claim() + claim.complete())
      const donePayload = JSON.stringify({
        action: "edited",
        projects_v2_item: {
          node_id: "PVTI_remote_done_7",
          project_node_id: "PVT_remote_1",
          content_node_id: "I_remote_7",
          content_type: "Issue",
        },
        changes: {
          field_value: {
            field_name: "Status",
            field_type: "single_select",
            from: { id: "opt-todo", name: "Todo" },
            to: { id: "opt-done", name: "Done" },
          },
        },
        sender: { login: "octocat" },
      });
      const doneSig = await computeHmacSha256Hex(
        "remote-gh-secret",
        donePayload,
      );
      const projRes = await factory.fetch(
        new Request("https://factory.example/webhooks/github-projects", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-github-event": "projects_v2_item",
            "x-github-delivery": "remote-proj-7",
            "x-hub-signature-256": `sha256=${doneSig}`,
          },
          body: donePayload,
        }),
        remoteEnv,
      );
      expect(projRes.status).toBe(200);
      const projJson = (await projRes.json()) as {
        ok: boolean;
        transition: string;
        targetState: string;
      };
      expect(projJson.ok).toBe(true);
      expect(projJson.transition).toBe("completeTask");
      expect(projJson.targetState).toBe("completed");

      // Verify task is completed on the real upstream Boardwalk server
      const checkRes = await upstream.fetch(
        new Request(`https://remote-board.example/messages/${body.taskId}`, {
          headers: { authorization: "Bearer remote-board-token" },
        }),
        upstreamEnv,
      );
      expect(checkRes.status).toBe(200);
      const threadJson = (await checkRes.json()) as {
        message: { task?: { state: string } };
      };
      expect(threadJson.message.task?.state).toBe("completed");
    } finally {
      cluster.closeAll();
    }
  });

  test("enforces verified-principal CSRF on /board/*, blocks unsigned webhook DO hits, recovers stale dispatches, and caps mutation body size", async () => {
    const cluster = createInProcessCluster();
    try {
      let transportCalls = 0;
      const countingTransportFor = (name: string): CfTransport => {
        const inner = cluster.transportFor(name);
        return async (method, caller, input, signal) => {
          transportCalls += 1;
          return inner(method, caller, input, signal);
        };
      };

      let nowMs = Date.now();
      const keyPair = (await crypto.subtle.generateKey(
        {
          name: "RSASSA-PKCS1-v1_5",
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        },
        true,
        ["sign", "verify"],
      )) as CryptoKeyPair;
      const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
      const b64url = (data: Uint8Array | string) => {
        const bytes =
          typeof data === "string" ? new TextEncoder().encode(data) : data;
        let bin = "";
        for (const b of bytes) bin += String.fromCharCode(b);
        return btoa(bin)
          .replace(/\+/g, "-")
          .replace(/\//g, "_")
          .replace(/=+$/, "");
      };
      const nowSec = Math.floor(nowMs / 1000);
      const header = b64url(
        JSON.stringify({ alg: "RS256", kid: "factory-k1", typ: "JWT" }),
      );
      const payload = b64url(
        JSON.stringify({
          iss: "https://team.cloudflareaccess.com",
          aud: ["factory-aud"],
          sub: "user-456",
          email: "grace@example.com",
          exp: nowSec + 3600,
        }),
      );
      const sig = new Uint8Array(
        await crypto.subtle.sign(
          "RSASSA-PKCS1-v1_5",
          keyPair.privateKey,
          new TextEncoder().encode(`${header}.${payload}`),
        ),
      );
      const jwt = `${header}.${payload}.${b64url(sig)}`;

      const pushHits: string[] = [];
      const factory = createFactoryWorker({
        transportFor: countingTransportFor,
        adminFor: cluster.adminFor,
        now: () => nowMs,
        fetch: async (_input, init) => {
          pushHits.push(String(init?.body ?? ""));
          return Response.json({ ok: true }, { status: 202 });
        },
        jwksFetch: (async () =>
          Response.json({
            keys: [
              { ...publicJwk, kid: "factory-k1", use: "sig", alg: "RS256" },
            ],
          })) as unknown as typeof globalThis.fetch,
      });

      const env: FactoryEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "real-factory-bearer",
        GITHUB_WEBHOOK_SECRET: "gh-secret",
        CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
        CF_ACCESS_AUD: "factory-aud",
        RUNNER_KIND: "local",
        RUNNER_MODE: "push",
        RUNNER_PUSH_URL: "https://runner.example.com/hook",
        RUNNER_PUSH_SECRET: "push-secret",
      };

      // 1. Non-POST and unsigned webhook probes are rejected BEFORE touching the DO (0 transport calls)
      expect(
        (
          await factory.fetch(
            new Request("https://factory.example/webhooks/github", {
              method: "GET",
            }),
            env,
          )
        ).status,
      ).toBe(405);
      expect(
        (
          await factory.fetch(
            new Request("https://factory.example/webhooks/github", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: "{}",
            }),
            env,
          )
        ).status,
      ).toBe(401);
      expect(transportCalls).toBe(0);

      // 2. Cross-origin cookie POST to /board/messages with bogus Bearer header MUST be rejected (403)
      const spoofedBoardPost = await factory.fetch(
        new Request("https://factory.example/board/messages", {
          method: "POST",
          headers: {
            cookie: `CF_Authorization=${jwt}`,
            authorization: "Bearer bogus-spoofed-header",
            origin: "https://evil.example",
            "sec-fetch-site": "cross-site",
            "content-type": "application/json",
          },
          body: JSON.stringify({ channel: "factory/web", text: "csrf" }),
        }),
        env,
      );
      expect(spoofedBoardPost.status).toBe(403);

      // Same-origin cookie POST to /board/messages succeeds
      const okBoardPost = await factory.fetch(
        new Request("https://factory.example/board/messages", {
          method: "POST",
          headers: {
            cookie: `CF_Authorization=${jwt}`,
            origin: "https://factory.example",
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: JSON.stringify({ channel: "factory/web", text: "legit" }),
        }),
        env,
      );
      expect(okBoardPost.status).toBe(201);

      // 3. Oversized body on /api/dispatch returns 413
      const oversized = await factory.fetch(
        new Request("https://factory.example/api/dispatch", {
          method: "POST",
          headers: {
            authorization: "Bearer real-factory-bearer",
            "content-type": "application/json",
          },
          body: JSON.stringify({ text: "z".repeat(70_000) }),
        }),
        env,
      );
      expect(oversized.status).toBe(413);

      // 4. Stale dispatch recovery: task dispatched at t=0 is re-dispatched after >5 min TTL
      const dispatchRes = await factory.fetch(
        new Request("https://factory.example/api/dispatch", {
          method: "POST",
          headers: {
            authorization: "Bearer real-factory-bearer",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            channel: "factory/web",
            text: "Recover me if agent drops",
          }),
        }),
        env,
      );
      expect(dispatchRes.status).toBe(201);
      const { taskId } = (await dispatchRes.json()) as { taskId: string };
      expect(pushHits.length).toBe(1);

      // 2 minutes later -> still fresh, cron skips
      nowMs += 2 * 60_000;
      const freshCron = await factory.scheduled(
        { cron: "*/15 * * * *", scheduledTime: nowMs },
        env,
      );
      expect(freshCron.dispatchedTaskIds).toEqual([]);

      // 6 minutes later -> stale, cron re-dispatches
      nowMs += 6 * 60_000;
      const staleCron = await factory.scheduled(
        { cron: "*/15 * * * *", scheduledTime: nowMs },
        env,
      );
      expect(staleCron.dispatchedTaskIds).toEqual([taskId]);
      expect(pushHits.length).toBe(2);
    } finally {
      cluster.closeAll();
    }
  });

  test("requires manage on * for every control route: restricted cookie principals and x-board-can bearers get 403, the operator bearer still works", async () => {
    const cluster = createInProcessCluster();
    try {
      const access = await createAccessFixture("factory-aud");
      const managerJwt = await access.signJwt({
        sub: "user-grace",
        email: "grace@example.com",
      });
      const viewerJwt = await access.signJwt({
        sub: "user-viewer",
        email: "viewer@example.com",
      });
      let githubCalls = 0;
      const factory = createFactoryWorker({
        transportFor: cluster.transportFor,
        adminFor: cluster.adminFor,
        jwksFetch: access.jwksFetch,
        githubFetch: async () => {
          githubCalls += 1;
          return Response.json({ data: {} });
        },
      });
      const env: FactoryEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "factory-operator-token",
        GITHUB_TOKEN: "ghp_server_token",
        CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
        CF_ACCESS_AUD: "factory-aud",
        RUNNER_KIND: "local",
        RUNNER_MODE: "pull",
      };
      const origin = "https://factory.example";
      const cookiePost = (jwt: string, path: string, body: unknown) =>
        factory.fetch(
          new Request(`${origin}${path}`, {
            method: "POST",
            headers: {
              cookie: `CF_Authorization=${jwt}`,
              origin,
              "sec-fetch-site": "same-origin",
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          }),
          env,
        );

      // A cookie principal holding manage on * dispatches a task.
      const dispatched = await cookiePost(managerJwt, "/api/dispatch", {
        text: "manager task",
      });
      expect(dispatched.status).toBe(201);
      const taskId = ((await dispatched.json()) as { taskId: string }).taskId;

      // Narrow the board's grant to read+post: no manage on * any more.
      const storage = cluster.getBoard("factory").storage;
      const originalCan = String(
        storage.sql.exec("SELECT can FROM grants WHERE id = 1").toArray()[0]
          ?.can,
      );
      storage.sql.exec(
        "UPDATE grants SET can = ? WHERE id = 1",
        JSON.stringify({ "*": ["read", "post"] }),
      );
      const messageCount = () =>
        Number(
          storage.sql.exec("SELECT COUNT(*) AS n FROM messages").toArray()[0]
            ?.n,
        );
      const messagesBefore = messageCount();

      // Restricted cookie principal: launcher reads and both mutations are refused.
      for (const path of ["/", "/index.md"]) {
        const res = await factory.fetch(
          new Request(`${origin}${path}`, {
            headers: { cookie: `CF_Authorization=${viewerJwt}` },
          }),
          env,
        );
        expect(res.status).toBe(403);
      }
      const restrictedDispatch = await cookiePost(viewerJwt, "/api/dispatch", {
        text: "escalate",
      });
      expect(restrictedDispatch.status).toBe(403);
      expect(
        ((await restrictedDispatch.json()) as { error: { code: string } }).error
          .code,
      ).toBe("forbidden");
      const restrictedSync = await cookiePost(viewerJwt, "/api/sync-project", {
        taskId,
        projectId: "PVT_attacker_chosen",
        itemId: "PVTI_attacker_chosen",
      });
      expect(restrictedSync.status).toBe(403);

      // The board passthrough still serves the restricted principal under its own grants.
      const restrictedMe = await factory.fetch(
        new Request(`${origin}/board/me`, {
          headers: { cookie: `CF_Authorization=${viewerJwt}` },
        }),
        env,
      );
      expect(restrictedMe.status).toBe(200);

      // A bearer narrowed with x-board-can / x-board-scope is refused on reads and writes.
      for (const [method, path, header, body] of [
        ["GET", "/index.md", "x-board-can", null],
        ["HEAD", "/", "x-board-scope", null],
        ["POST", "/api/dispatch", "x-board-can", { text: "narrowed" }],
        [
          "POST",
          "/api/sync-project",
          "x-board-can",
          { taskId, projectId: "PVT_x", itemId: "PVTI_x" },
        ],
      ] as const) {
        const res = await factory.fetch(
          new Request(`${origin}${path}`, {
            method,
            headers: {
              authorization: "Bearer factory-operator-token",
              "content-type": "application/json",
              [header]: "factory/=read",
            },
            ...(body !== null ? { body: JSON.stringify(body) } : {}),
          }),
          env,
        );
        expect(res.status).toBe(403);
      }

      // No task was created and the server's GitHub token was never used.
      expect(messageCount()).toBe(messagesBefore);
      expect(githubCalls).toBe(0);

      // Grants bind the operator bearer too; restore manage on * before
      // checking that it still reaches control routes.
      storage.sql.exec("UPDATE grants SET can = ? WHERE id = 1", originalCan);

      // The operator bearer still dispatches.
      const operatorDispatch = await factory.fetch(
        new Request(`${origin}/api/dispatch`, {
          method: "POST",
          headers: {
            authorization: "Bearer factory-operator-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({ text: "operator task" }),
        }),
        env,
      );
      expect(operatorDispatch.status).toBe(201);
      expect(messageCount()).toBe(messagesBefore + 1);

      // Against a remote board the Worker cannot see the caller's grants, so
      // only the operator bearer reaches control routes.
      let upstreamCalls = 0;
      const remoteFactory = createFactoryWorker({
        jwksFetch: access.jwksFetch,
        fetch: async () => {
          upstreamCalls += 1;
          return Response.json({});
        },
      });
      const remoteCookie = await remoteFactory.fetch(
        new Request("https://remote-board.example/api/dispatch", {
          method: "POST",
          headers: {
            cookie: `CF_Authorization=${managerJwt}`,
            origin: "https://remote-board.example",
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: JSON.stringify({ text: "remote escalate" }),
        }),
        {
          BOARD_URL: "https://remote-board.example",
          BOARD_TOKEN: "factory-operator-token",
          CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
          CF_ACCESS_AUD: "factory-aud",
        },
      );
      expect(remoteCookie.status).toBe(403);
      expect(upstreamCalls).toBe(0);
    } finally {
      cluster.closeAll();
    }
  });

  test("never echoes unknown error messages: upstream failures map to a fixed internal error and sync failures to a fixed message", async () => {
    const cluster = createInProcessCluster();
    try {
      // Remote board whose transport fails with an internal-detail message.
      const remoteFactory = createFactoryWorker({
        fetch: async () => {
          throw new Error("connect ECONNREFUSED 10.0.0.5:8787 (secret-host)");
        },
      });
      const leaked = await remoteFactory.fetch(
        new Request("https://remote-board.example/api/dispatch", {
          method: "POST",
          headers: {
            authorization: "Bearer factory-operator-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({ threadId: "msg_1" }),
        }),
        {
          BOARD_URL: "https://remote-board.example",
          BOARD_TOKEN: "factory-operator-token",
          RUNNER_KIND: "local",
          RUNNER_MODE: "pull",
        },
      );
      expect(leaked.status).toBe(500);
      const leakedText = await leaked.text();
      expect(JSON.parse(leakedText)).toEqual({
        error: { code: "internal", message: "internal error" },
      });
      expect(leakedText).not.toContain("10.0.0.5");

      // Typed board errors keep their own status, code, and message.
      const factory = createFactoryWorker({
        transportFor: cluster.transportFor,
        adminFor: cluster.adminFor,
        githubFetch: async () => Response.json({ data: {} }),
      });
      const env: FactoryEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "factory-operator-token",
        GITHUB_TOKEN: "ghp_server_token",
        RUNNER_KIND: "local",
        RUNNER_MODE: "pull",
      };
      const post = (path: string, body: unknown) =>
        factory.fetch(
          new Request(`https://factory.example${path}`, {
            method: "POST",
            headers: {
              authorization: "Bearer factory-operator-token",
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          }),
          env,
        );
      const missing = await post("/api/dispatch", { threadId: "no-such-id" });
      expect(missing.status).toBe(404);
      expect(
        ((await missing.json()) as { error: { code: string } }).error.code,
      ).not.toBe("internal");

      // A sync that fails with an untyped error returns a fixed message.
      const created = await post("/api/dispatch", { text: "sync me" });
      expect(created.status).toBe(201);
      const taskId = ((await created.json()) as { taskId: string }).taskId;
      const syncFailed = await post("/api/sync-project", {
        taskId,
        projectId: "PVT_1",
      });
      expect(syncFailed.status).toBe(400);
      const syncBody = (await syncFailed.json()) as {
        error: { code: string; message: string };
      };
      expect(syncBody.error.code).toBe("sync_failed");
      expect(syncBody.error.message).not.toContain("syncTaskToGitHubProject");
    } finally {
      cluster.closeAll();
    }
  });

  test("an Access service token launches work without an Origin, while a person's session still needs one", async () => {
    const cluster = createInProcessCluster();
    try {
      const access = await createAccessFixture("factory-aud");
      const worker = createFactoryWorker({
        transportFor: cluster.transportFor,
        jwksFetch: access.jwksFetch,
      });
      const env: FactoryEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "factory-operator-token",
        CF_ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
        CF_ACCESS_AUD: "factory-aud",
      };
      const post = async (jwt: string) =>
        (
          await worker.fetch(
            new Request("https://factory.example/api/dispatch", {
              method: "POST",
              headers: {
                "cf-access-jwt-assertion": jwt,
                "content-type": "application/json",
              },
              body: JSON.stringify({ text: "fix the build" }),
            }),
            env,
          )
        ).status;
      expect(
        await post(await access.signJwt({ common_name: "ci.access" })),
      ).toBe(201);
      expect(
        await post(
          await access.signJwt({ sub: "user-ada", email: "ada@example.com" }),
        ),
      ).toBe(403);
    } finally {
      cluster.closeAll();
    }
  });

  test("imports from a repository with a dot in its name into a channel the board accepts", async () => {
    const cluster = createInProcessCluster();
    try {
      const factory = createFactoryWorker({
        transportFor: cluster.transportFor,
      });
      const payload = JSON.stringify({
        action: "opened",
        repository: { full_name: "acme/Next.js" },
        issue: {
          number: 7,
          title: "Dotted repository",
          body: "It happens a lot.",
          html_url: "https://github.com/acme/Next.js/issues/7",
          state: "open",
          user: { id: 101, login: "octocat" },
        },
        sender: { id: 101, login: "octocat" },
      });
      const res = await factory.fetch(
        new Request("https://factory.example/webhooks/github", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-github-event": "issues",
            "x-github-delivery": "dotted-7",
            "x-hub-signature-256": `sha256=${await computeHmacSha256Hex("gh-hook-secret", payload)}`,
          },
          body: payload,
        }),
        {
          BOARD: cluster.binding,
          BOARD_TOKEN: "factory-secret",
          GITHUB_WEBHOOK_SECRET: "gh-hook-secret",
        },
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        ok: true,
        channel: "factory/next-js",
      });
    } finally {
      cluster.closeAll();
    }
  });

  test("dispatches a task once: not again from a cron that runs meanwhile, not when it is over, and again after a failure", async () => {
    const cluster = createInProcessCluster();
    try {
      const pushed: string[] = [];
      let duringPush: (() => Promise<unknown>) | null = null;
      let answer = 200;
      const factory = createFactoryWorker({
        transportFor: cluster.transportFor,
        adminFor: cluster.adminFor,
        fetch: async (_input, init) => {
          pushed.push(
            (JSON.parse(String(init?.body)) as { taskId: string }).taskId,
          );
          const hook = duringPush;
          duringPush = null;
          await hook?.();
          return new Response(null, { status: answer });
        },
      });
      const env: FactoryEnv = {
        BOARD: cluster.binding,
        BOARD_TOKEN: "factory-secret",
        RUNNER_MODE: "push",
        RUNNER_PUSH_URL: "https://runner.example.com/hook",
        RUNNER_PUSH_SECRET: "push-secret",
      };
      const cron = () =>
        factory.scheduled({ cron: "*/15 * * * *", scheduledTime: 0 }, env);
      const post = (path: string, body: unknown) =>
        factory.fetch(
          new Request(`https://factory.example${path}`, {
            method: "POST",
            headers: {
              authorization: "Bearer factory-secret",
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          }),
          env,
        );

      duringPush = cron;
      const first = await post("/api/dispatch", { text: "one push only" });
      expect(first.status).toBe(201);
      const { taskId } = (await first.json()) as { taskId: string };
      expect(pushed).toEqual([taskId]);

      const canceled = await post(`/board/tasks/${taskId}/cancel`, {
        reason: "called off",
      });
      expect(canceled.status).toBe(200);
      const over = await post("/api/dispatch", { taskId });
      expect(over.status).toBe(409);
      expect(pushed).toEqual([taskId]);

      pushed.length = 0;
      answer = 503;
      const failed = await post("/api/dispatch", { text: "runner is down" });
      const failedId = ((await failed.json()) as { taskId: string }).taskId;
      answer = 200;
      expect((await cron()).dispatchedTaskIds).toEqual([failedId]);
      expect(pushed).toEqual([failedId, failedId]);
      expect((await cron()).dispatchedTaskIds).toEqual([]);
    } finally {
      cluster.closeAll();
    }
  });
});
