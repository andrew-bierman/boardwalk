/**
 * CLI entrypoint for the `$0` Boardwalk local runner daemon.
 * Supports `--mode pull` (default, zero inbound ports) and `--mode push`
 * (loopback `127.0.0.1` receiver behind `cloudflared` + CF Access).
 *
 * Usage:
 *   BOARD_URL=https://boardwalk.example.com BOARD_TOKEN=... \
 *     bun run src/runners/local-cli.ts --channel swarm/ --worktrees-dir ~/.cache/boardwalk/worktrees -- bun -e 'console.log(process.env.BOARD_TASK_ID)'
 */
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createLocalPushServer,
  runLocalPullLoop,
  type LocalPullConfig,
  type LocalPushConfig,
} from "./local-daemon.ts";
import type { RunnerMode } from "./types.ts";

function parsePort(source: string, value: string | undefined): number {
  if (!value || !/^\d+$/.test(value) || Number(value) > 65_535) {
    throw new Error(`Invalid ${source} value: ${String(value)}`);
  }
  return Number(value);
}

function parseJobTimeoutMs(source: string, value: string | undefined): number {
  if (
    !value ||
    !/^\d+$/.test(value) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) <= 0
  ) {
    throw new Error(`Invalid ${source} value: ${String(value)}`);
  }
  return Number(value);
}

function parseCliArgs(argv: readonly string[]): {
  mode: RunnerMode;
  boardUrl: string;
  boardToken: string;
  channel: string;
  worktreesDir: string;
  repoDir?: string;
  profile?: string;
  port: number;
  jobTimeoutMs?: number;
  signingSecret?: string;
  command: string[];
} {
  const envMode = process.env.RUNNER_MODE || "pull";
  if (envMode !== "pull" && envMode !== "push") {
    throw new Error(`Invalid RUNNER_MODE value: ${envMode}`);
  }
  let mode: RunnerMode = envMode;
  let boardUrl = process.env.BOARD_URL ?? "";
  const boardToken = process.env.BOARD_TOKEN ?? "";
  let channel = process.env.RUNNER_CHANNEL ?? "swarm/";
  let worktreesDir =
    process.env.RUNNER_WORKTREES_DIR ??
    join(homedir(), ".cache", "boardwalk", "worktrees");
  let repoDir = process.env.RUNNER_REPO_DIR || undefined;
  let profile = process.env.RUNNER_PROFILE || undefined;
  let port = parsePort(
    "RUNNER_PUSH_PORT",
    process.env.RUNNER_PUSH_PORT ?? "8788",
  );
  const signingSecret = process.env.RUNNER_PUSH_SECRET || undefined;
  let jobTimeoutMs: number | undefined;
  const command: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      command.push(...argv.slice(i + 1));
      break;
    }
    const next = argv[i + 1];
    switch (arg) {
      case "--mode":
        if (next !== "pull" && next !== "push") {
          throw new Error(`Invalid --mode value: ${String(next)}`);
        }
        mode = next;
        i += 1;
        break;
      case "--board-url":
        if (!next) throw new Error("Missing value after --board-url");
        boardUrl = next;
        i += 1;
        break;
      case "--channel":
        if (!next) throw new Error("Missing value after --channel");
        channel = next;
        i += 1;
        break;
      case "--worktrees-dir":
        if (!next) throw new Error("Missing value after --worktrees-dir");
        worktreesDir = next;
        i += 1;
        break;
      case "--repo-dir":
        if (!next) throw new Error("Missing value after --repo-dir");
        repoDir = next;
        i += 1;
        break;
      case "--profile":
        if (!next) throw new Error("Missing value after --profile");
        profile = next;
        i += 1;
        break;
      case "--port":
        port = parsePort("--port", next);
        i += 1;
        break;
      case "--job-timeout-ms":
        jobTimeoutMs = parseJobTimeoutMs("--job-timeout-ms", next);
        i += 1;
        break;
      case "--help":
      case "-h":
        console.log(`🏖️ Boardwalk Local Runner 🌊

Usage:
  bun run src/runners/local-cli.ts [options] -- <command> [args...]

Options:
  --mode pull|push          Runner mode (default: pull)
  --board-url <url>         Boardwalk URL (or BOARD_URL env)
  --channel <prefix>        Board channel/subtree to claim in pull mode (default: swarm/)
  --worktrees-dir <dir>     Isolated worktrees root on SSD (never /tmp)
  --repo-dir <dir>          Optional local git checkout for detached worktrees
  --profile <name>          Optional x-board-profile name
  --port <port>             Loopback port for push mode (default: 8788)
  --job-timeout-ms <ms>     Wall-clock timeout per agent job (default: 1800000)`);
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (boardUrl.trim().length === 0) {
    throw new Error("BOARD_URL (or --board-url) is required");
  }
  if (boardToken.trim().length === 0) {
    throw new Error("BOARD_TOKEN environment variable is required");
  }
  if (command.length === 0) {
    throw new Error(
      "Agent command is required after `--` (e.g. `-- claude --print`)",
    );
  }

  return {
    mode,
    boardUrl,
    boardToken,
    channel,
    worktreesDir,
    repoDir,
    profile,
    port,
    jobTimeoutMs,
    signingSecret,
    command,
  };
}

if (import.meta.main) {
  const parsed = parseCliArgs(process.argv.slice(2));
  const cfAccessClientId = process.env.CF_ACCESS_CLIENT_ID || undefined;
  const cfAccessClientSecret = process.env.CF_ACCESS_CLIENT_SECRET || undefined;

  if (parsed.mode === "push") {
    if (!parsed.signingSecret) {
      throw new Error(
        "RUNNER_PUSH_SECRET environment variable is required in push mode",
      );
    }
    const pushConfig: LocalPushConfig = {
      mode: "push",
      boardUrl: parsed.boardUrl,
      boardToken: parsed.boardToken,
      cfAccessClientId,
      cfAccessClientSecret,
      profile: parsed.profile,
      worktreesDir: parsed.worktreesDir,
      repoDir: parsed.repoDir,
      jobTimeoutMs: parsed.jobTimeoutMs,
      command: parsed.command,
      signingSecret: parsed.signingSecret,
      hostname: "127.0.0.1",
      port: parsed.port,
    };
    const { url, stop } = createLocalPushServer(pushConfig);
    console.log(
      `🏖️ Boardwalk local runner (push mode) listening on ${url} — expose via cloudflared tunnel`,
    );
    const shutdown = () => {
      void stop().finally(() => process.exit(0));
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    // Agents run in process groups of their own, so a closed terminal reaches
    // only the daemon.
    process.on("SIGHUP", shutdown);
  } else {
    const controller = new AbortController();
    const shutdown = () => controller.abort();
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    // Agents run in process groups of their own, so a closed terminal reaches
    // only the daemon.
    process.on("SIGHUP", shutdown);

    const pullConfig: LocalPullConfig = {
      mode: "pull",
      boardUrl: parsed.boardUrl,
      boardToken: parsed.boardToken,
      cfAccessClientId,
      cfAccessClientSecret,
      profile: parsed.profile,
      worktreesDir: parsed.worktreesDir,
      repoDir: parsed.repoDir,
      channel: parsed.channel,
      jobTimeoutMs: parsed.jobTimeoutMs,
      command: parsed.command,
    };
    console.log(
      `🏖️ Boardwalk local runner (pull mode) polling ${parsed.boardUrl} channel=${parsed.channel}`,
    );
    await runLocalPullLoop(
      pullConfig,
      controller.signal,
      (result) => {
        if (result.claimed) {
          console.log(
            `[boardwalk-runner] task=${result.taskId} ok=${String(result.ok)} exit=${String(result.exitCode)}`,
          );
        }
      },
      (error) => {
        console.error(
          `[boardwalk-runner] poll error: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
  }
}
