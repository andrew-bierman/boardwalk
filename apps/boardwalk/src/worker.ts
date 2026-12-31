/**
 * Flagship all-in-one Boardwalk Cloudflare Worker handler (`worker.ts`).
 *
 * Kept separate from `index.ts` (which re-exports `BoardBackendDO` from
 * `cloudflare:workers`) so Bun tests can exercise the exact same Worker handler
 * in-process against real `createBackend()` / `board()` / `createBoardWorker()`.
 *
 * 100% `workerd`-compatible — NEVER imports `runners/local-daemon.ts` or `local-cli.ts`.
 */
import { board, type Board } from "@vercel/board";
import {
  blobPrefixForId,
  boardUrlRequired,
  cf,
  createBoardWorker,
  createLayeredAuthenticator,
  R2BlobStore,
  type BoardWorkerEnv,
  type ExecutionContextLike,
  type MultiBoardHandlerOptions,
  type ScheduledControllerLike,
} from "boardwalk-cf";
import {
  createSyncWebhookRouter,
  type SyncDeliveryMode,
  type SyncWebhookRouter,
  type SyncWebhookRouterOptions,
} from "boardwalk-cf/sync";
import { handleFactoryRequest, type FactoryBindingsStatus } from "./factory.ts";
import {
  CloudflareSandboxRunner,
  PullQueueRunner,
  PushRunner,
  type CloudflareSandboxNamespace,
  type Runner,
  type RunnerKind,
  type RunnerMode,
} from "./runners/index.ts";
import { appJsonError } from "./security.ts";
import { handleSwarmRequest, reconcileSwarm } from "./swarm.ts";

/** Full environment bindings for the flagship Boardwalk Cloudflare Worker app. */
export interface BoardwalkAppEnv extends BoardWorkerEnv {
  /** Optional `@cloudflare/sandbox` / Containers Durable Object namespace binding. */
  SANDBOX?: CloudflareSandboxNamespace;
  /** Default runner kind (`"local"` or `"sandbox"`, defaults to `"local"`). */
  RUNNER_KIND?: string;
  /** Default runner mode for local runner (`"pull"` or `"push"`, defaults to `"pull"`). */
  RUNNER_MODE?: string;
  /** HTTPS endpoint for `local` + `push` mode (e.g. via `cloudflared` tunnel). */
  RUNNER_PUSH_URL?: string;
  /** Shared HMAC-SHA256 signing secret for `local` + `push` dispatch. */
  RUNNER_PUSH_SECRET?: string;
  /** Optional Cloudflare Access Service Token Client ID for push runner requests. */
  RUNNER_CF_ACCESS_CLIENT_ID?: string;
  /** Optional Cloudflare Access Service Token Client Secret for push runner requests. */
  RUNNER_CF_ACCESS_CLIENT_SECRET?: string;
  /** Optional scoped board token passed exclusively to `@cloudflare/sandbox` containers (falls back to `BOARD_TOKEN` if unset). */
  SANDBOX_BOARD_TOKEN?: string;
  /** Optional command executed inside `@cloudflare/sandbox` containers. */
  SANDBOX_AGENT_COMMAND?: string;
  /** Channel prefix for Swarm runs & task queues (defaults to `"swarm"`). */
  SWARM_CHANNEL?: string;
  /** Default channel for Factory dispatches (defaults to `"factory"`). */
  FACTORY_CHANNEL?: string;
  /** Optional GitHub Issues & PRs webhook secret enabling `/webhooks/github`. */
  GITHUB_WEBHOOK_SECRET?: string;
  /**
   * Board channel for every GitHub repo. When unset, an active managed sync
   * whose connector is `github/boardwalk` chooses the channel.
   */
  GITHUB_WEBHOOK_CHANNEL?: string;
  /** Delivery mode for GitHub webhooks (`"inbox"` or `"import"`, defaults to `"inbox"`). */
  GITHUB_WEBHOOK_MODE?: string;
  /** Optional GitHub Projects v2 webhook secret enabling `/webhooks/github-projects`. */
  GITHUB_PROJECTS_WEBHOOK_SECRET?: string;
  /** Optional GitHub token (PAT or App installation token with `project` scope) for outbound Projects v2 sync. */
  GITHUB_TOKEN?: string;
  /** Optional GitHub ProjectV2 node ID filter / default outbound project ID. */
  GITHUB_PROJECTS_ID?: string;
  /** Optional GitHub Projects v2 single-select Status field name (defaults to `"Status"`). */
  GITHUB_PROJECTS_STATUS_FIELD?: string;
  /** Optional board channel for GitHub Projects v2 lifecycle logs (defaults to `"projects"`). */
  GITHUB_PROJECTS_CHANNEL?: string;
  /** Optional Slack Events API signing secret enabling `/webhooks/slack`. */
  SLACK_SIGNING_SECRET?: string;
  /**
   * Board channel for every Slack channel. When unset, an active managed sync
   * for app `slack/boardwalk` chooses the channel by Slack channel id.
   */
  SLACK_WEBHOOK_CHANNEL?: string;
  /** Delivery mode for Slack webhooks (`"inbox"` or `"import"`, defaults to `"inbox"`). */
  SLACK_WEBHOOK_MODE?: string;
  /** Optional Linear webhook secret enabling `/webhooks/linear`. */
  LINEAR_WEBHOOK_SECRET?: string;
  /**
   * Board channel for every Linear team. When unset, an active managed sync
   * whose connector is `linear/boardwalk` chooses the channel.
   */
  LINEAR_WEBHOOK_CHANNEL?: string;
  /** Delivery mode for Linear webhooks (`"inbox"` or `"import"`, defaults to `"inbox"`). */
  LINEAR_WEBHOOK_MODE?: string;
}

export interface BoardwalkAppOptions extends MultiBoardHandlerOptions {
  /** Optional runner factory override (primarily for tests or custom runners). */
  runnerFor?: (
    env: BoardwalkAppEnv,
    kind: RunnerKind,
    mode: RunnerMode,
    baseUrl: string,
  ) => Runner;
  /** Injectable `fetch` for `PushRunner` requests. */
  pushFetch?: typeof globalThis.fetch;
}

const DEFAULT_BOARD_NAME = "general";

function resolveBoardName(raw: string | undefined): string {
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_BOARD_NAME;
}

function resolveBaseUrl(envUrl: string | undefined, requestUrl?: URL): string {
  const trimmed = envUrl?.trim();
  if (trimmed && trimmed.length > 0) return trimmed.replace(/\/+$/, "");
  return requestUrl ? requestUrl.origin : "https://boardwalk.local";
}

function resolveRunnerKind(raw: string | undefined): RunnerKind {
  return raw?.trim().toLowerCase() === "sandbox" ? "sandbox" : "local";
}

function resolveRunnerMode(
  raw: string | undefined,
  kind: RunnerKind,
): RunnerMode {
  if (kind === "sandbox") return "push";
  return raw?.trim().toLowerCase() === "push" ? "push" : "pull";
}

function resolveDeliveryMode(raw: string | undefined): SyncDeliveryMode {
  return raw?.trim().toLowerCase() === "import" ? "import" : "inbox";
}

function createUnconfiguredRunner(
  kind: RunnerKind,
  mode: RunnerMode,
  reason: string,
): Runner {
  return {
    kind,
    mode,
    async dispatch(job) {
      return {
        ok: false,
        runner: kind,
        mode,
        runId: job.id,
        detail: reason,
      };
    },
    async status(runId) {
      return { runId, status: "unknown", detail: reason };
    },
    async stop(runId) {
      return { ok: false, runId, stopped: false, detail: reason };
    },
  };
}

function buildBindingsStatus(
  env: BoardwalkAppEnv,
  options: BoardwalkAppOptions,
): FactoryBindingsStatus {
  const runnerKind = resolveRunnerKind(env.RUNNER_KIND);
  const runnerMode = resolveRunnerMode(env.RUNNER_MODE, runnerKind);
  return {
    durableObject: Boolean(env.BOARD),
    d1Directory: Boolean(env.BOARDS_DB),
    r2Blobs: Boolean(env.BOARD_BLOBS ?? options.blobsFor),
    staticAssets: Boolean(env.ASSETS),
    boardTokenAuth: Boolean(env.BOARD_TOKEN?.trim()),
    cfAccessAuth: Boolean(
      env.CF_ACCESS_TEAM_DOMAIN?.trim() && env.CF_ACCESS_AUD?.trim(),
    ),
    runnerKind,
    runnerMode,
    sandboxBinding: Boolean(env.SANDBOX),
    pushConfigured: Boolean(
      env.RUNNER_PUSH_URL?.trim() && env.RUNNER_PUSH_SECRET?.trim(),
    ),
    githubWebhook: Boolean(env.GITHUB_WEBHOOK_SECRET?.trim()),
    githubProjectsWebhook: Boolean(env.GITHUB_PROJECTS_WEBHOOK_SECRET?.trim()),
    slackWebhook: Boolean(env.SLACK_SIGNING_SECRET?.trim()),
    linearWebhook: Boolean(env.LINEAR_WEBHOOK_SECRET?.trim()),
  };
}

/**
 * Composes the flagship Boardwalk Worker:
 * - All `@vercel/board@0.89.0` protocol routes, `/boards` D1 directory,
 *   `/boards/:slug/*`, `/uploads/:ticket`, `/admin/*`, and `/inspect*`
 *   via `createBoardWorker()`
 * - `/swarm/*` live dashboard, SSE feed, run launcher/stopper, and `/swarm/join.md`
 * - `/factory/*` live setup checklist (HTML + markdown) and dispatch endpoint
 * - `/webhooks/{github,github-projects,slack,linear}` via `createSyncWebhookRouter`
 * - `scheduled()` running both retention GC and `reconcileSwarm`
 */
export function createBoardwalkApp(options: BoardwalkAppOptions = {}): {
  fetch: (
    request: Request,
    env: BoardwalkAppEnv,
    ctx?: ExecutionContextLike,
  ) => Promise<Response>;
  scheduled: (
    controller: ScheduledControllerLike,
    env: BoardwalkAppEnv,
    ctx?: ExecutionContextLike,
  ) => Promise<void>;
} {
  const baseWorker = createBoardWorker(options);

  const makeBoard = (env: BoardwalkAppEnv, baseUrl: string): Board => {
    const boardName = resolveBoardName(env.BOARD_NAME);
    const blobs = options.blobsFor
      ? options.blobsFor(boardName)
      : env.BOARD_BLOBS
        ? new R2BlobStore(
            env.BOARD_BLOBS,
            blobPrefixForId(env.BOARD.idFromName(boardName), boardName),
          )
        : undefined;
    const authenticate = createLayeredAuthenticator({
      boardToken: env.BOARD_TOKEN,
      cfAccessTeamDomain: env.CF_ACCESS_TEAM_DOMAIN,
      cfAccessAud: env.CF_ACCESS_AUD,
      fetch: options.jwksFetch,
      now: options.now,
    });
    const backend = cf(env.BOARD, {
      name: boardName,
      uploadBaseUrl: baseUrl,
      ...(blobs !== undefined ? { blobs } : {}),
      ...(options.transportFor
        ? { transport: options.transportFor(boardName) }
        : {}),
    });
    return board({
      backend,
      authenticate,
      url: baseUrl,
    });
  };

  const resolveRunner = (
    env: BoardwalkAppEnv,
    kind: RunnerKind,
    mode: RunnerMode,
    baseUrl: string,
    ctx?: ExecutionContextLike,
  ): Runner => {
    if (options.runnerFor) {
      return options.runnerFor(env, kind, mode, baseUrl);
    }
    if (kind === "sandbox") {
      if (!env.SANDBOX) {
        return createUnconfiguredRunner(
          "sandbox",
          "push",
          "Cloudflare Sandbox runner requires a SANDBOX binding in wrangler.jsonc",
        );
      }
      return new CloudflareSandboxRunner({
        namespace: env.SANDBOX,
        boardUrl: baseUrl,
        boardToken: env.SANDBOX_BOARD_TOKEN?.trim() || env.BOARD_TOKEN,
        agentCommand: env.SANDBOX_AGENT_COMMAND,
        ...(ctx ? { waitUntil: (promise) => ctx.waitUntil(promise) } : {}),
      });
    }
    if (mode === "push") {
      const pushUrl = env.RUNNER_PUSH_URL?.trim();
      const signingSecret = env.RUNNER_PUSH_SECRET?.trim();
      if (!pushUrl || !signingSecret) {
        return createUnconfiguredRunner(
          "local",
          "push",
          "Local push runner requires RUNNER_PUSH_URL and RUNNER_PUSH_SECRET",
        );
      }
      try {
        return new PushRunner({
          pushUrl,
          signingSecret,
          cfAccessClientId: env.RUNNER_CF_ACCESS_CLIENT_ID,
          cfAccessClientSecret: env.RUNNER_CF_ACCESS_CLIENT_SECRET,
          fetch: options.pushFetch,
          now: options.now,
        });
      } catch (error) {
        return createUnconfiguredRunner(
          "local",
          "push",
          error instanceof Error
            ? error.message
            : "invalid local push runner configuration",
        );
      }
    }
    return new PullQueueRunner();
  };

  const buildWebhookRouter = (
    env: BoardwalkAppEnv,
    baseUrl: string,
  ): SyncWebhookRouter => {
    const teamBoard = makeBoard(env, baseUrl);
    const routerOpts: SyncWebhookRouterOptions = { basePath: "/webhooks" };

    const ghSecret = env.GITHUB_WEBHOOK_SECRET?.trim();
    if (ghSecret) {
      const ghChannel = env.GITHUB_WEBHOOK_CHANNEL?.trim();
      routerOpts.github = {
        secret: ghSecret,
        board: teamBoard,
        syncKey: "github/boardwalk",
        mode: resolveDeliveryMode(env.GITHUB_WEBHOOK_MODE),
        ...(ghChannel !== undefined && ghChannel.length > 0
          ? { channelForRepo: () => ghChannel }
          : {}),
      };
    }

    const ghProjectsSecret = env.GITHUB_PROJECTS_WEBHOOK_SECRET?.trim();
    if (ghProjectsSecret) {
      routerOpts.githubProjects = {
        secret: ghProjectsSecret,
        board: teamBoard,
        ...(env.GITHUB_PROJECTS_ID?.trim()
          ? { projectId: env.GITHUB_PROJECTS_ID.trim() }
          : {}),
        logChannel: env.GITHUB_PROJECTS_CHANNEL?.trim() || "projects",
      };
    }

    const slackSecret = env.SLACK_SIGNING_SECRET?.trim();
    if (slackSecret) {
      const slackChannel = env.SLACK_WEBHOOK_CHANNEL?.trim();
      routerOpts.slack = {
        signingSecret: slackSecret,
        board: teamBoard,
        syncKey: "slack/boardwalk",
        mode: resolveDeliveryMode(env.SLACK_WEBHOOK_MODE),
        ...(slackChannel !== undefined && slackChannel.length > 0
          ? { channelForSlackChannel: () => slackChannel }
          : {}),
      };
    }

    const linearSecret = env.LINEAR_WEBHOOK_SECRET?.trim();
    if (linearSecret) {
      const linearChannel = env.LINEAR_WEBHOOK_CHANNEL?.trim();
      routerOpts.linear = {
        secret: linearSecret,
        board: teamBoard,
        syncKey: "linear/boardwalk",
        mode: resolveDeliveryMode(env.LINEAR_WEBHOOK_MODE),
        ...(linearChannel !== undefined && linearChannel.length > 0
          ? { channelForTeam: () => linearChannel }
          : {}),
      };
    }

    return createSyncWebhookRouter(routerOpts);
  };

  // The router registers its sync keys once and remembers that it did, so it
  // has to outlive the request. One is kept per Durable Object binding and per
  // everything the router and its board are built from: a changed secret, mode,
  // channel, board name or credential gets a router of its own.
  const webhookRouters = new WeakMap<
    object,
    Map<string, { blobs: unknown; router: SyncWebhookRouter }>
  >();
  const WEBHOOK_ROUTERS_MAX = 8;

  const webhookRouterFor = (
    env: BoardwalkAppEnv,
    baseUrl: string,
  ): SyncWebhookRouter => {
    const key = JSON.stringify([
      resolveBoardName(env.BOARD_NAME),
      baseUrl,
      env.BOARD_TOKEN ?? null,
      env.CF_ACCESS_TEAM_DOMAIN ?? null,
      env.CF_ACCESS_AUD ?? null,
      env.GITHUB_WEBHOOK_SECRET ?? null,
      env.GITHUB_WEBHOOK_CHANNEL ?? null,
      env.GITHUB_WEBHOOK_MODE ?? null,
      env.GITHUB_PROJECTS_WEBHOOK_SECRET ?? null,
      env.GITHUB_PROJECTS_ID ?? null,
      env.GITHUB_PROJECTS_CHANNEL ?? null,
      env.SLACK_SIGNING_SECRET ?? null,
      env.SLACK_WEBHOOK_CHANNEL ?? null,
      env.SLACK_WEBHOOK_MODE ?? null,
      env.LINEAR_WEBHOOK_SECRET ?? null,
      env.LINEAR_WEBHOOK_CHANNEL ?? null,
      env.LINEAR_WEBHOOK_MODE ?? null,
    ]);
    let routers = webhookRouters.get(env.BOARD);
    if (routers === undefined) {
      routers = new Map();
      webhookRouters.set(env.BOARD, routers);
    }
    const blobs = env.BOARD_BLOBS ?? null;
    const held = routers.get(key);
    if (held !== undefined && held.blobs === blobs) return held.router;
    if (routers.size >= WEBHOOK_ROUTERS_MAX) routers.clear();
    const router = buildWebhookRouter(env, baseUrl);
    routers.set(key, { blobs, router });
    return router;
  };

  return {
    async fetch(
      request: Request,
      env: BoardwalkAppEnv,
      ctx?: ExecutionContextLike,
    ): Promise<Response> {
      // The app's own routes build board() with this URL, so they refuse without it too.
      const refused = boardUrlRequired(env.BOARD_URL);
      if (refused) return refused;
      const parsed = new URL(request.url);
      const pathname = parsed.pathname;
      const baseUrl = resolveBaseUrl(env.BOARD_URL, parsed);
      const boardName = resolveBoardName(env.BOARD_NAME);

      // 1. Sync webhooks (`/webhooks/{github,github-projects,slack,linear}`)
      if (pathname === "/webhooks" || pathname.startsWith("/webhooks/")) {
        const webhookRouter = webhookRouterFor(env, baseUrl);
        const webhookResponse = await webhookRouter(request);
        if (webhookResponse !== null) {
          return webhookResponse;
        }
        return appJsonError(
          404,
          "webhook_not_configured",
          `webhook endpoint not configured for ${pathname}`,
        );
      }

      // 2. Swarm control plane (`/swarm/*`)
      if (pathname === "/swarm" || pathname.startsWith("/swarm/")) {
        const authenticate = createLayeredAuthenticator({
          boardToken: env.BOARD_TOKEN,
          cfAccessTeamDomain: env.CF_ACCESS_TEAM_DOMAIN,
          cfAccessAud: env.CF_ACCESS_AUD,
          fetch: options.jwksFetch,
          now: options.now,
        });
        const defaultRunnerKind = resolveRunnerKind(env.RUNNER_KIND);
        const defaultRunnerMode = resolveRunnerMode(
          env.RUNNER_MODE,
          defaultRunnerKind,
        );
        return handleSwarmRequest(request, {
          board: makeBoard(env, baseUrl),
          boardName,
          boardUrl: baseUrl,
          channelPrefix: env.SWARM_CHANNEL,
          defaultRunnerKind,
          defaultRunnerMode,
          resolveRunner: (kind, mode) =>
            resolveRunner(env, kind, mode, baseUrl, ctx),
          authenticate,
          now: options.now,
        });
      }

      // 3. Factory control plane (`/factory/*`)
      if (pathname === "/factory" || pathname.startsWith("/factory/")) {
        const authenticate = createLayeredAuthenticator({
          boardToken: env.BOARD_TOKEN,
          cfAccessTeamDomain: env.CF_ACCESS_TEAM_DOMAIN,
          cfAccessAud: env.CF_ACCESS_AUD,
          fetch: options.jwksFetch,
          now: options.now,
        });
        return handleFactoryRequest(request, {
          board: makeBoard(env, baseUrl),
          boardName,
          boardUrl: baseUrl,
          defaultChannel: env.FACTORY_CHANNEL,
          bindings: buildBindingsStatus(env, options),
          githubToken: env.GITHUB_TOKEN,
          githubProjectsId: env.GITHUB_PROJECTS_ID,
          githubProjectsStatusField: env.GITHUB_PROJECTS_STATUS_FIELD,
          githubFetch: options.pushFetch,
          resolveRunner: (kind, mode) =>
            resolveRunner(env, kind, mode, baseUrl, ctx),
          authenticate,
          now: options.now,
        });
      }

      // 4. All Board protocol, `/boards`, `/uploads`, `/admin/*`, and `/inspect*` routes
      return baseWorker.fetch(request, env);
    },

    async scheduled(
      controller: ScheduledControllerLike,
      env: BoardwalkAppEnv,
      ctx?: ExecutionContextLike,
    ): Promise<void> {
      await baseWorker.scheduled(controller, env, ctx);

      // Dispatching runners needs the URL they call back to; never point them at a placeholder.
      if (boardUrlRequired(env.BOARD_URL)) {
        console.error(
          "boardwalk: BOARD_URL is not set, so scheduled runner dispatch is skipped",
        );
        return;
      }
      const baseUrl = resolveBaseUrl(env.BOARD_URL);
      const boardName = resolveBoardName(env.BOARD_NAME);
      const defaultRunnerKind = resolveRunnerKind(env.RUNNER_KIND);
      const defaultRunnerMode = resolveRunnerMode(
        env.RUNNER_MODE,
        defaultRunnerKind,
      );
      const teamBoard = makeBoard(env, baseUrl);
      const defaultRunner = resolveRunner(
        env,
        defaultRunnerKind,
        defaultRunnerMode,
        baseUrl,
        ctx,
      );

      await reconcileSwarm(teamBoard, defaultRunner, {
        boardName,
        channelPrefix: env.SWARM_CHANNEL,
        now: options.now,
        resolveRunner: (kind, mode) =>
          resolveRunner(env, kind, mode, baseUrl, ctx),
      });
    },
  };
}
