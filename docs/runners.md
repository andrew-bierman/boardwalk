# Pluggable runners: architecture and lifecycle

Boardwalk keeps durable state in the Board Durable Object and lets interchangeable runners supply compute. Tasks, leases, run records, labels, and replies stay in Board; a runner only claims or receives work, executes it, and reports a terminal outcome.

The flagship implementation lives in `apps/boardwalk/src/runners/` with dispatch orchestration in `apps/boardwalk/src/swarm.ts`, configuration in `apps/boardwalk/src/worker.ts`, and host-side execution in `local-daemon.ts` + `local-cli.ts`.

## Runner contract

A runner implements three core methods and advertises `kind`, `mode`, and optional `capabilities`/`heartbeat`:

```ts
interface Runner {
  readonly kind: "local" | "sandbox";
  readonly mode: "pull" | "push";
  readonly capabilities?: RunnerCapabilities; // heartbeat, retries, cancellation, structuredLogs
  dispatch(job: RunnerJob, signal?: AbortSignal): Promise<RunnerDispatchResult>;
  status(runId: string, signal?: AbortSignal): Promise<RunnerStatusResult>;
  stop(runId: string, signal?: AbortSignal): Promise<RunnerStopResult>;
  heartbeat?(
    runId: string,
    signal?: AbortSignal,
  ): Promise<RunnerHeartbeatResult>;
}
```

`RunnerJob` carries `id`, `board`, `channel`, `taskId`, `claimEpoch`, `claimToken`, `repo`, `prompt`, `role`, and `createdAt`. `isRunnerJob` validates shape and non-empty identifiers; `claimEpoch` is a non-negative integer or `null`, and `claimToken` is a non-empty string or `null`. Run status is one of `queued`, `running`, `completed`, `failed`, `stopped`, or `unknown`.

| Implementation            | Kind / mode                | Dispatch                                                  | Status                                                                                                      | Stop                            |
| ------------------------- | -------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `PullQueueRunner`         | `local` / `pull` (default) | Leaves the task `ready` for an outbound daemon to claim   | `queued` (task state is the source of truth)                                                                | Cancels via the Board task      |
| `PushRunner`              | `local` / `push`           | Signed HTTPS `POST /dispatch` (retries explicit 429 only) | Signed `GET /runs/:runId`; signed `POST /runs/:runId/heartbeat` (not implemented by the shipped daemon yet) | Signed `POST /runs/:runId/stop` |
| `CloudflareSandboxRunner` | `sandbox` / `push`         | Executes inside a `SANDBOX` Durable Object                | In-memory plus `status.json`/heartbeat probe                                                                | Destroys the sandbox            |

Selection is environment-driven:

- `RUNNER_KIND=sandbox|local` (default `local`).
- `RUNNER_MODE=pull|push` (default `pull`). Sandbox runners are always `push`.
- `RUNNER_PUSH_URL` + `RUNNER_PUSH_SECRET`, plus optional `RUNNER_CF_ACCESS_CLIENT_ID` / `RUNNER_CF_ACCESS_CLIENT_SECRET`, configure push mode. `SANDBOX` binding, optional `SANDBOX_BOARD_TOKEN`, and optional `SANDBOX_AGENT_COMMAND` configure sandbox mode.
- Missing or invalid configuration resolves to an unconfigured runner whose `dispatch`/`stop` fail closed with a reason and whose `status` is `unknown`; it does not silently fall back to another transport.

Pull tasks are not actively dispatched. Push and sandbox tasks are fenced before dispatch: the Worker conditionally stamps `swarm.dispatched` + `swarm.dispatched_at` (or `factory.dispatched` + `factory.dispatched_at`) before calling `dispatch`, clears the stamp if dispatch throws or returns `ok: false`, and records a changed `runId`. In push/sandbox mode up to a run's `agents` limit are in flight; claimed tasks count as in flight too. The `reconcileSwarm` cron runs every five minutes, enforces run time limits, cancels and stops expired tasks, and recovers ready tasks whose dispatch stamp is older than five minutes or whose runner status is `failed`, `stopped`, or `unknown` (or whose status probe throws).

## Worker-safe vs host-only boundary

| Module                    | Runtime     | Rule                                                         |
| ------------------------- | ----------- | ------------------------------------------------------------ |
| `runners/types.ts`        | Worker-safe | Pure types, validation, and the pull queue runner            |
| `runners/push.ts`         | Worker-safe | Web Crypto HMAC signing, URL validation, `PushRunner`        |
| `runners/sandbox.ts`      | Worker-safe | Structural `@cloudflare/sandbox` adapter                     |
| `runners/index.ts`        | Worker-safe | Barrel exporting only Worker-safe modules                    |
| `runners/local-daemon.ts` | Host-only   | Bun/Node `fs`, `path`, `Bun.spawn`, `Bun.serve`, `Bun.sleep` |
| `runners/local-cli.ts`    | Host-only   | CLI parsing and process entrypoint                           |

`src/index.ts` and `src/worker.ts` must never import `local-daemon.ts` or `local-cli.ts`, and the Worker-safe barrel deliberately excludes them so bundling for `workerd` cannot pull in host APIs. The Worker passes its execution context's `waitUntil` into `CloudflareSandboxRunner`; the local daemon receives work only through a local CLI process or an HTTPS endpoint.

## Local daemon: pull and push

Both modes share `executeLocalJob`: validate the job/worktree path, prepare an isolated directory, spawn the agent argv (never through a shell), renew the task lease, capture bounded output, post a reply, settle the task, and clean up.

### Pull mode (default)

1. The daemon long-polls `POST /tasks/claim` with `channel`, `lease`, `wait`, `from`, and optional `label`. Default owner principals are `board:client`, `board:client:swarm`, and `board:client:factory`. Defaults are a 180 s lease and a 25 s wait.
2. On a claimed task it derives repo from `swarm.repo`, then `factory.repo`, then `defaultRepo`, then `local/workspace`; role from `swarm.role` / `factory.role` / `work`; and a deterministic job id `pull-<taskId>-<epoch>`.
3. The worktree path is `<worktreesDir>/<owner>__<repo>/<jobId>`. `/tmp` and `/private/tmp`, including symlinked ancestors, are rejected, as are traversal, NUL, and backslash inputs. If `repoDir` is set, the daemon runs `git worktree add --force --detach <path> HEAD`; otherwise it creates an empty directory. A stale directory with the same job id is removed first unless `cleanupWorktree: false`.
4. The child runs with `cwd` set to the worktree and receives `BOARD_URL`, `BOARD_NAME`, `BOARD_CHANNEL`, `BOARD_TASK_ID`, `BOARD_JOB_ID`, `BOARD_REPO`, `BOARD_ROLE`, `BOARD_PROMPT`, and `BOARD_WORKTREE`. Output is capped per stream (65,536 bytes by default), sanitized for NUL/lone surrogates, and truncated for the Board reply (9,000 chars) and task settlement summary (900 chars).
5. On exit 0 the daemon completes the task with retry; on a non-zero exit or error it fails the task with the summary/reason. It always replies with captured output when available. Worktrees are removed in `finally` unless cleanup was disabled.
6. The loop claims one task at a time, sleeps 1,500 ms after an empty poll, sleeps 3,000 ms and invokes the error callback after a transient failure, and exits on abort (`SIGINT`, `SIGTERM`, `SIGHUP` in the CLI).

If the lease is lost or the task is canceled (`400`, `404`, `409`, `410` from renew), the daemon aborts the child, marks the result `claimLost`, skips reply/complete/fail settlement, and cleans up. The Board task state remains authoritative.

### Push mode

`createLocalPushServer` binds Bun's HTTP server to loopback (`127.0.0.1`, default port `8788`), intended to sit behind a `cloudflared` tunnel and Cloudflare Access Service Token. Routes (trailing slashes normalized away):

| Route                        | Behavior                                                                                                                                                                                                                                                        |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /dispatch` or `POST /` | Verify signature, validate `RunnerJob` and worktree path, reject duplicate active `jobId` with `409`, start the run, return `202` with `{ ok: true, runId, status: "running" }` by default, or `200` with the terminal status when `awaitCompletion` is enabled |
| `GET /runs/:runId`           | Return tracked status (`404` with `status: "unknown"` if not tracked)                                                                                                                                                                                           |
| `POST /runs/:runId/stop`     | Require body `{ runId }` to match the path, abort the run, mark it `stopped`; an unknown run returns `{ ok: true, stopped: false }`                                                                                                                             |

The shipped local daemon does not implement `POST /runs/:runId/heartbeat` yet. `PushRunner.heartbeat()` calls that signed route and currently receives `404 { ok: false, error: "not_found" }` (`ok: false`, `renewed: false`) against the daemon.

`runPipeline` uses the job's `claimEpoch`/`claimToken` when both are present; otherwise it claims the task through `POST /tasks/:id/claim` with the configured lease. Active ids remain reserved until execution, settlement, and worktree cleanup finish, so a duplicate dispatch cannot overwrite an abort controller or race cleanup. `abortAll()` aborts running jobs and marks them `stopped`; `stop()` aborts everything, closes the server, and awaits `idle()` so runs settle and worktrees are removed. The CLI handles `SIGINT`, `SIGTERM`, and `SIGHUP`.

## `@cloudflare/sandbox` exec lifecycle

`CloudflareSandboxRunner` is a structural adapter over a namespace shaped like `@cloudflare/sandbox` (`idFromName`, `get`) and an instance with `exec(command, { cwd, env, timeout })`, `writeFile`, optional `readFile` (resolving to an object with a string `content`, as in the 0.x SDK), and `destroy`. No dependency, container class, or `run.mjs` ships in this repository; wiring those in is required before sandbox execution works.

1. `dispatch` derives a deterministic sandbox name from `sandboxPrefix` (default `bw-job`) plus a sanitized `job.id` (lowercase, non-alphanumeric to `-`, capped at 64 chars). An already-aborted signal fails before creation.
2. It writes `/workspace/.boardwalk/job.json` (configurable `cwd`) with the non-secret job descriptor (`id`, `board`, `channel`, `taskId`, `claimEpoch`, `repo`, `prompt`, `role`, `createdAt`). The claim token and board token are never written to disk. It then persists initial `running` status to `/workspace/.boardwalk/status.json` and in memory.
3. Credentials and context go only through `exec({ env })`: `BOARD_URL`, `BOARD_NAME`, `BOARD_CHANNEL`, `BOARD_TASK_ID`, `BOARD_JOB_ID`, `BOARD_REPO`, `BOARD_ROLE`, optional `BOARD_TOKEN` (from `boardToken`, falling back to the Worker's `BOARD_TOKEN`), `BOARD_CLAIM_EPOCH`/`BOARD_CLAIM_TOKEN` when present, plus configured extra env. The default command is `node /workspace/.boardwalk/run.mjs /workspace/.boardwalk/job.json`, with a 300,000 ms exec timeout by default. Because `exec` is Durable Object RPC, its options are structured-cloneable (`cwd`, `env`, `timeout`) and never include an `AbortSignal`; local abort and timeout handling settles dispatch early and destroys the sandbox.
4. A result is `completed` when `exitCode === 0` and `success !== false`; otherwise it is `failed`. `status.json` persists the status and up to 500 chars of combined output. When `waitUntil` is supplied (the Worker passes `ctx.waitUntil`), dispatch returns promptly with `detail: "sandbox execution started"` while execution runs in the background; otherwise it awaits execution.
5. `status` checks in-memory state first, then optionally reads `status.json`. Reading recovers terminal states (`completed`, `failed`, `stopped`) across Worker isolates while the sandbox still exists, but does not cache `queued`/`running` file reads. Failed/stopped terminal state is also kept in a per-namespace in-memory cache so a fresh runner instance in the same isolate can still read it after a failed sandbox is destroyed; it holds the 500 most recent runs and drops the oldest first. Missing or unreadable status returns `unknown`. Status writes are best-effort.
6. `stop` calls `destroy()`. On success the in-memory state becomes `stopped`/`destroyed`; a late exec completion or error checks for this stop state and cannot overwrite it. Destroy failure returns `{ ok: false, stopped: false }` with the detail.
7. On setup or execution failure, `destroyOnFailure` (default `true`) destroys the sandbox automatically so failed attempts do not leak containers. Because `destroy()` removes the container filesystem including `status.json`, cross-isolate recovery of a failed run requires `destroyOnFailure: false` (keeping the sandbox and its status file); with the default cleanup, the failed status and detail remain readable by new runner instances in the same Worker isolate through the per-namespace cache. Each output stream is capped at `maxOutputBytes` (default `65,536`), and secrets from `boardToken`, claim tokens, and sensitive `env` values are scrubbed before updating status, details, or logs. Re-dispatching the same job id clears the earlier status, secret set, and destroyed-run latch before starting a fresh sandbox lifecycle.
8. `heartbeat` is a status probe, not a lease renewal: it reads in-memory state, then recovers durable `status.json` (or the destroyed-failure cache) and reports the run's status. Live `running`/`queued` runs report `{ ok: true, status, renewed: true }` as a liveness signal without extending or renewing anything; terminal, failed, or missing runs report `{ ok: false, renewed: false }` with their last known status.

Note: `waitUntil` only keeps the background promise alive for its short post-response window; do not treat it as durable execution transport for long work. The persisted status file is what makes status recoverable after the isolate changes.

## Security and secret scrubbing

- **Push transport signing:** Every push, status, and stop request carries `X-Boardwalk-Timestamp` (Unix seconds) and `X-Boardwalk-Signature-256` (`sha256=<hex>`), an HMAC-SHA256 over `${timestamp}.${METHOD}.${normalizedPathname}.${rawBody}` using Web Crypto. Verification is constant-time and checks the 5-minute timestamp window (default tolerance 300 s). The daemon caches mutating request signatures to reject replays (pruned by the window and capped at 10,000 entries).
- **SSRF and proxy guards:** `validatePushUrl` requires public DNS, `https://`, no credentials, no query or fragment, and rejects IPv4/IPv6 literals and `localhost`/`.local`/`.internal`/`.home`/`.lan`/`.corp`/`.intranet` hosts. All Worker push HTTP calls use `redirect: "manual"`, and a dispatch succeeds only when the daemon itself returns JSON `{ ok: true }`; a proxy or Access sign-in page returning 200 is not accepted. Optional Cloudflare Access Service Token headers are attached when configured.
- **Host secret scrubbing:** Before spawning an agent, the local daemon copies the host environment and removes `RUNNER_PUSH_SECRET`, `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`, `RUNNER_CF_ACCESS_CLIENT_ID`, `RUNNER_CF_ACCESS_CLIENT_SECRET`, and `BOARD_TOKEN`. Only explicit `config.env` and the documented `BOARD_*` job variables are merged back, so host daemon credentials do not leak into agent processes by default. `config.env` is an explicit grant and can re-add keys.
- **Sandbox secret separation:** `job.json` contains no credentials; tokens and extra secrets go only through `exec({ env })`, and `SANDBOX_BOARD_TOKEN` can scope the sandbox token separately from the Worker's `BOARD_TOKEN`.
- **Process and filesystem hardening:** Commands are argv arrays, never shell strings. Agents run detached in their own process group; cancellation or exceeding the job wall-clock timeout sends `SIGTERM` to the group, escalates to `SIGKILL` after the grace period (2,000 ms default), and the group is killed again on exit so background children cannot hold output pipes or survive the run. Worktree paths reject `/tmp`, symlinked tmpfs, traversal, NUL, and backslash. Push bodies are capped at 262,144 bytes by default and invalid/malformed payloads are rejected before a job starts.
- **Control-plane guards:** `/swarm/*` and `/factory/*` use layered fail-closed auth, reject narrowed `x-board-can`/`x-board-scope` headers, and require same-origin checks for browser-session mutations.

## Heartbeat and lease renewal

A pull daemon claims with a lease (default 180 s) and renews via `POST /tasks/:id/renew` with `{ epoch, token, lease }`. The renewal interval defaults to half the lease (`max(1,000 ms, leaseSeconds * 500)`) and can be overridden with `renewIntervalMs`. Renewal starts after worktree preparation and is cleared when execution returns or an error is caught. An in-flight renewal guard prevents overlapping requests, and renewal is skipped once the job is aborting.

Renewal successes increment the `renewals` count. Errors are retried on the next interval except `400`, `404`, `409`, or `410`, which mean the claim is gone or the task was canceled: the daemon sets `claimLost`, aborts the child, skips settlement, and cleans up. Push jobs claim through the same task lease path when dispatch did not include one, so renewal and cancellation behavior are identical. Because every renewal adds a journal row, busy boards should budget lease length and journal growth accordingly.

On the Worker side, dispatch fencing labels prevent two reconcilers from dispatching the same task concurrently. A dispatch whose label remains on a still-`ready` task is considered recoverable after the 5-minute dispatch TTL or when `runner.status()` reports `failed`, `stopped`, or `unknown`; claimed tasks count as in flight. Run time-limit expiry cancels open tasks and invokes `runner.stop()` for stamped runs.

## Timeouts, backoff, and retry

| Operation                                   | Default and behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local daemon Board HTTP calls               | Long-poll hold time + 30,000 ms request budget, enforced through response body read via `AbortSignal`; `redirect: "manual"`                                                                                                                                                                                                                                                                                                                                                |
| `PushRunner` dispatch/status/stop/heartbeat | 15,000 ms timeout combined with caller signal; bounded 1 MiB response read. `status`/`stop`/`heartbeat` retry 429/5xx/network errors up to 3 attempts with exponential backoff + jitter and `Retry-After` (capped at 30,000 ms). `dispatch` retries only an explicit 429; ambiguous transport/timeout/response-read and 5xx failures are not retried because the daemon may already have accepted (or finished) the job, and retrying after completion would run it twice. |
| Pull empty/error loop                       | 1,500 ms idle delay; 3,000 ms error delay after invoking `onError`                                                                                                                                                                                                                                                                                                                                                                                                         |
| Agent output and kill                       | 65,536 bytes captured per stream while continuing to drain; truncate marker appended; 2,000 ms `SIGTERM`→`SIGKILL` grace                                                                                                                                                                                                                                                                                                                                                   |
| Local daemon job wall-clock                 | 1,800,000 ms default (`jobTimeoutMs`, `--job-timeout-ms`), capped at 2,147,483,647 ms; non-positive or non-finite config values use the default. On expiry the process group gets `SIGTERM`, then `SIGKILL` after `killGraceMs`, and the job settles failed with a timeout reason                                                                                                                                                                                          |
| Sandbox exec                                | 300,000 ms passed to `exec`; configurable via `execTimeoutMs`                                                                                                                                                                                                                                                                                                                                                                                                              |
| Completion settlement                       | Up to 4 attempts total with exponential backoff 250 ms, 500 ms, 1,000 ms; retries network errors and HTTP 5xx only                                                                                                                                                                                                                                                                                                                                                         |
| Worker reconciliation                       | Cron every 5 minutes; dispatch stamp TTL 5 minutes; run time limit enforced per run                                                                                                                                                                                                                                                                                                                                                                                        |

Completion is special: a 4xx response is not retried, except a `409` after an earlier attempt was ambiguous (the earlier write may have landed), which is treated as recorded. Reply and fail calls are best-effort. If completion cannot be recorded after all attempts, the job is reported as failed locally with "the job finished, but the board could not be told" rather than failing the task over a transport error, and the task lease is allowed to expire so it becomes `ready` again. Non-zero exits and execution errors call `fail` once. Push mode's `stop()` aborts active runs and waits for their settlement and cleanup before returning.

## Structured logging

- The Worker enables Workers Logs (`observability.enabled` in `apps/boardwalk/wrangler.jsonc`). Backend failures are logged server-side by method (`[boardwalk-cf] backend method failed`) while clients receive a fixed `internal` error. Watcher give-up logs `[boardwalk-cf] watch.failed` with `{ id, attempts, error }`, schedule retries log with schedule reference and message, and scheduled dispatch logs when `BOARD_URL` is missing.
- The local CLI writes line-oriented, grep-friendly events: a startup banner with mode and URL/channel or listening port; `[boardwalk-runner] task=<id> ok=<bool> exit=<code>` once per claimed pull job; and `[boardwalk-runner] poll error: <message>` to stderr. Idle polls and push-mode per-run transitions are intentionally quiet; push status is available from `GET /runs/:runId`.
- Logs and status details must never include bearer tokens, `RUNNER_PUSH_SECRET`, Cloudflare Access secrets, signature headers, raw request bodies, or job prompts. New runner implementations should emit one event per lifecycle transition (dispatch, running, terminal status, stop) with identifiers, outcome, and duration/reason, and keep credentials and prompt content out of log fields. `PushRunner` and `CloudflareSandboxRunner` accept an optional structured `logger` and scrub known secrets from every logged detail; sandbox output, persisted status, and error details are scrubbed and byte-capped before leaving the runner.

## CLI configuration

The host CLI entrypoint is `apps/boardwalk/src/runners/local-cli.ts` (also `bun run runner:local` from `apps/boardwalk`):

```bash
# Pull mode (default): outbound only, no inbound ports
BOARD_URL=https://boardwalk.example.com BOARD_TOKEN=... \
  bun run apps/boardwalk/src/runners/local-cli.ts \
  --channel swarm/ --worktrees-dir ~/.cache/boardwalk/worktrees \
  -- claude --print

# Push mode: loopback receiver behind cloudflared + Cloudflare Access
BOARD_URL=https://boardwalk.example.com BOARD_TOKEN=... \
RUNNER_PUSH_SECRET=... RUNNER_PUSH_PORT=8788 \
  bun run apps/boardwalk/src/runners/local-cli.ts --mode push \
  --worktrees-dir ~/.cache/boardwalk/worktrees -- claude --print
```

| Setting                 | CLI flag            | Environment                                      | Default                        |
| ----------------------- | ------------------- | ------------------------------------------------ | ------------------------------ |
| Mode                    | `--mode pull\|push` | `RUNNER_MODE`                                    | `pull`                         |
| Board URL               | `--board-url`       | `BOARD_URL`                                      | required                       |
| Board bearer token      | none                | `BOARD_TOKEN`                                    | required                       |
| Pull channel prefix     | `--channel`         | `RUNNER_CHANNEL`                                 | `swarm/`                       |
| Worktrees root          | `--worktrees-dir`   | `RUNNER_WORKTREES_DIR`                           | `~/.cache/boardwalk/worktrees` |
| Local git checkout      | `--repo-dir`        | `RUNNER_REPO_DIR`                                | none (empty directory)         |
| Board profile header    | `--profile`         | `RUNNER_PROFILE`                                 | none                           |
| Push loopback port      | `--port`            | `RUNNER_PUSH_PORT`                               | `8788`                         |
| Push signing secret     | none                | `RUNNER_PUSH_SECRET`                             | required in push mode          |
| CF Access Service Token | none                | `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | none                           |
| Job wall-clock timeout  | `--job-timeout-ms`  | none                                             | 1,800,000 ms                   |

The agent command is required after `--` and is passed as an argv array. `--help`/`-h` prints usage. Invalid mode values, non-numeric or out-of-range ports, missing required URLs/tokens/secrets, and missing commands fail at startup with a clear error.
