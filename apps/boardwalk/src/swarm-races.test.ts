import { describe, expect, test } from "bun:test";
import { board, type Board } from "@vercel/board";
import { cf, createLayeredAuthenticator } from "boardwalk-cf";
import type {
  Runner,
  RunnerDispatchResult,
  RunnerJob,
} from "./runners/types.ts";
import { handleSwarmRequest, reconcileSwarm } from "./swarm.ts";
import { createInProcessCluster } from "./test-helpers.ts";

const BOARD_URL = "https://boardwalk.example";
const TOKEN = "race-secret";

function openBoard(cluster: ReturnType<typeof createInProcessCluster>) {
  const authenticate = createLayeredAuthenticator({ boardToken: TOKEN });
  return board({
    backend: cf(cluster.binding, {
      name: "general",
      transport: cluster.transportFor("general"),
      blobs: cluster.blobsFor("general"),
    }),
    authenticate,
    url: BOARD_URL,
  });
}

/** Posts a swarm run thread and one ready task the way `POST /swarm/api/runs` does. */
async function seedPushRun(team: Board, slug: string) {
  const thread = await team.post("swarm/runs", {
    text: JSON.stringify({
      slug,
      repo: "acme/core",
      goal: "ship it",
      scenario: "pipeline",
      agents: 4,
      runner: "local",
      runnerMode: "push",
      status: "running",
      createdAt: new Date().toISOString(),
      timeLimitMinutes: 60,
    }),
    labels: {
      "swarm.run": slug,
      "swarm.status": "running",
      "swarm.runner": "local",
      "swarm.runner_mode": "push",
      "swarm.repo": "acme/core",
    },
  });
  const { task } = await team.tasks.create(`swarm/${slug}`, {
    text: "Plan the run",
    labels: { "swarm.run": slug, "swarm.role": "plan" },
  });
  return { thread, task };
}

function countingRunner(dispatched: RunnerJob[]): Runner {
  return {
    kind: "local",
    mode: "push",
    async dispatch(job): Promise<RunnerDispatchResult> {
      dispatched.push(job);
      return { ok: true, runner: "local", mode: "push", runId: job.id };
    },
    async status(runId) {
      return { runId, status: "running" };
    },
    async stop(runId) {
      return { ok: true, runId, stopped: true };
    },
  };
}

describe("swarm races", () => {
  test("two reconcilers racing over one ready task dispatch it once", async () => {
    const cluster = createInProcessCluster();
    try {
      const team = openBoard(cluster);
      await seedPushRun(team, "rrace0001");
      const dispatched: RunnerJob[] = [];
      const runner = countingRunner(dispatched);

      const [first, second] = await Promise.all([
        reconcileSwarm(team, runner),
        reconcileSwarm(team, runner),
      ]);

      expect(dispatched).toHaveLength(1);
      expect(first.dispatched.length + second.dispatched.length).toBe(1);
      expect([...first.errors, ...second.errors]).toEqual([]);
    } finally {
      cluster.closeAll();
    }
  });

  test("a stop that loses the race to a finished run keeps the run's outcome", async () => {
    const cluster = createInProcessCluster();
    try {
      const team = openBoard(cluster);
      const { thread } = await seedPushRun(team, "rrace0002");

      // The run finishes (the reconciler's write) after stop has read it as
      // running but before stop writes its own status.
      let finished = false;
      const racing = new Proxy(team, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target) as unknown;
          if (prop !== "label") {
            return typeof value === "function"
              ? (value as (...args: unknown[]) => unknown).bind(target)
              : value;
          }
          return async (
            id: string,
            change: Parameters<Board["label"]>[1],
          ): Promise<{ ok: true }> => {
            if (!finished && change.set?.["swarm.status"] === "stopped") {
              finished = true;
              await target.label(id, { set: { "swarm.status": "completed" } });
            }
            return target.label(id, change);
          };
        },
      });

      const response = await handleSwarmRequest(
        new Request(`${BOARD_URL}/swarm/api/runs/rrace0002/stop`, {
          method: "POST",
          headers: { authorization: `Bearer ${TOKEN}` },
        }),
        {
          board: racing,
          boardName: "general",
          boardUrl: BOARD_URL,
          defaultRunnerKind: "local",
          defaultRunnerMode: "push",
          resolveRunner: () => countingRunner([]),
          authenticate: createLayeredAuthenticator({ boardToken: TOKEN }),
        },
      );

      expect(response.status).toBe(200);
      const body = (await response.json()) as { status: string };
      const after = await team.thread(thread.id, { limit: 1 });
      expect(after.message.labels["swarm.status"]).toBe("completed");
      expect(body.status).toBe("completed");
    } finally {
      cluster.closeAll();
    }
  });
  test("a launch whose runner throws still answers for the run it created", async () => {
    const cluster = createInProcessCluster();
    try {
      const team = openBoard(cluster);
      const throwing: Runner = {
        ...countingRunner([]),
        async dispatch() {
          throw new Error("push endpoint unreachable at https://10.0.0.5");
        },
      };
      const response = await handleSwarmRequest(
        new Request(`${BOARD_URL}/swarm/api/runs`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            repo: "acme/core",
            goal: "ship it",
            runner: "local",
            runnerMode: "push",
          }),
        }),
        {
          board: team,
          boardName: "general",
          boardUrl: BOARD_URL,
          defaultRunnerKind: "local",
          defaultRunnerMode: "push",
          resolveRunner: () => throwing,
          authenticate: createLayeredAuthenticator({ boardToken: TOKEN }),
        },
      );

      const text = await response.text();
      expect(response.status).toBe(201);
      expect(text).not.toContain("10.0.0.5");
      const body = JSON.parse(text) as {
        run: { slug: string };
        dispatches: Array<{ ok: boolean }>;
      };
      expect(body.dispatches).toHaveLength(1);
      expect(body.dispatches[0]?.ok).toBe(false);
      // The run exists exactly once, so a retried launch would not be a duplicate.
      const runs = await team.threads({ channel: "swarm/runs", limit: 10 });
      expect(runs.threads).toHaveLength(1);
    } finally {
      cluster.closeAll();
    }
  });
});
