import { afterEach, describe, expect, test } from "bun:test";
import type { Board } from "@vercel/board";
import {
  GitHubProjectsClient,
  createSyncWebhookRouter,
  syncTaskToGitHubProject,
} from "../../src/sync/index.ts";
import {
  createStage,
  deliverGitHub,
  deliverLinear,
  deliverSlack,
  within,
  type BoardHarness,
  type Delivery,
} from "./harness.ts";

const stage = createStage();
afterEach(() => stage.cleanup());

const GITHUB_SECRET = "github-webhook-secret";
const SLACK_SECRET = "slack-signing-secret";
const LINEAR_SECRET = "linear-webhook-secret";

/**
 * Parks chosen calls a webhook makes to the board, so a test decides what
 * lands between a delivery's reads and its write. The board behind it is the
 * real one, and every call still reaches it.
 */
class Gate {
  private readonly traps: Array<{
    method: string;
    matches: (input: string) => boolean;
    arrived: () => void;
    released: Promise<void>;
  }> = [];

  /** Parks the next call of `method` whose arguments hold every one of `words`. */
  trap(
    method: "label" | "syncImport",
    ...words: string[]
  ): { arrived: Promise<void>; release: () => void } {
    const arrived = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    this.traps.push({
      method,
      matches: (input) => words.every((word) => input.includes(word)),
      arrived: arrived.resolve,
      released: released.promise,
    });
    stage.defer(released.resolve);
    return {
      arrived: within(arrived.promise, 10_000, `a parked ${method} call`),
      release: released.resolve,
    };
  }

  wrap(team: Board): Board {
    return new Proxy(team, {
      get: (target, property) => {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        return async (...args: unknown[]): Promise<unknown> => {
          const input = JSON.stringify(args);
          const at = this.traps.findIndex(
            (trap) => trap.method === property && trap.matches(input),
          );
          const trap = at === -1 ? undefined : this.traps.splice(at, 1)[0];
          if (trap !== undefined) {
            trap.arrived();
            await trap.released;
          }
          return Reflect.apply(value, target, args) as unknown;
        };
      },
    });
  }
}

/** Every platform importing straight onto the board, each into its own channel. */
const importing = (gate = new Gate()) => ({
  webhooks: (team: Board) => {
    const gated = gate.wrap(team);
    return createSyncWebhookRouter({
      github: {
        secret: GITHUB_SECRET,
        board: gated,
        syncKey: "gh",
        mode: "import",
        channelForRepo: { "acme/app": "eng/github" },
      },
      slack: {
        signingSecret: SLACK_SECRET,
        board: gated,
        syncKey: "sl",
        mode: "import",
        channelForSlackChannel: { C01OPS: "ops/slack" },
      },
      linear: {
        secret: LINEAR_SECRET,
        board: gated,
        syncKey: "ln",
        mode: "import",
        channelForTeam: { ENG: "eng/linear" },
      },
    });
  },
});

/** A provider update time, `second` seconds into one fixed minute. */
const at = (second: number): string =>
  `2026-01-05T10:00:${String(second).padStart(2, "0")}Z`;

const github = (
  h: BoardHarness,
  event: string,
  payload: unknown,
): Promise<Delivery> =>
  deliverGitHub(`${h.url}/webhooks/github`, GITHUB_SECRET, event, payload);

const slack = (h: BoardHarness, event: unknown, id: string) =>
  deliverSlack(`${h.url}/webhooks/slack`, SLACK_SECRET, {
    type: "event_callback",
    event_id: id,
    event,
  });

const linear = (h: BoardHarness, payload: Record<string, unknown>) =>
  deliverLinear(`${h.url}/webhooks/linear`, LINEAR_SECRET, {
    webhookTimestamp: Date.now(),
    ...payload,
  });

const issue = (
  action: string,
  second: number,
  fields: { title?: string; state?: string } = {},
): Record<string, unknown> => ({
  action,
  repository: { full_name: "acme/app" },
  issue: {
    number: 7,
    title: fields.title ?? "Crash on start",
    body: "Steps to reproduce",
    html_url: "https://github.com/acme/app/issues/7",
    state: fields.state ?? "open",
    updated_at: at(second),
    user: { id: 101, login: "alice" },
  },
  sender: { id: 101, login: "alice" },
});

const comment = (
  action: string,
  id: number,
  body: string,
  second: number,
): Record<string, unknown> => ({
  action,
  repository: { full_name: "acme/app" },
  issue: { number: 7, title: "Crash on start" },
  comment: {
    id,
    body,
    updated_at: at(second),
    user: { id: 202, login: "bob" },
  },
});

const linearIssue = (
  action: string,
  second: number,
  state: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  type: "Issue",
  action,
  actor: { id: "usr_1", name: "Ada" },
  data: {
    id: "iss_1",
    identifier: "ENG-1",
    title: "Ship it",
    team: { key: "ENG" },
    state: { name: state },
    updatedAt: at(second),
  },
  ...extra,
});

/** The board message a delivery answers it landed as. */
const landed = (delivery: Delivery): string => {
  expect(delivery).toMatchObject({ status: 200 });
  const id = delivery.body.messageId;
  if (typeof id !== "string") {
    throw new Error(`nothing landed: ${JSON.stringify(delivery.body)}`);
  }
  return id;
};

describe("deliveries that overtake each other", () => {
  test("a comment edited before its create arrives keeps the edited text, once", async () => {
    const h = stage.board(importing());
    const ada = h.client("token-ada");
    const root = landed(await github(h, "issues", issue("opened", 1)));

    const edited = landed(
      await github(h, "issue_comment", comment("edited", 1, "second", 5)),
    );
    const created = landed(
      await github(h, "issue_comment", comment("created", 1, "first", 2)),
    );
    expect(created).toBe(edited);
    // An edit older than the one that landed it is still stale.
    await github(h, "issue_comment", comment("edited", 1, "between", 3));

    const thread = await ada.thread(root);
    expect(thread.replies.map((reply) => reply.text)).toEqual(["second"]);

    // The one after it still applies.
    await github(h, "issue_comment", comment("edited", 1, "third", 6));
    expect((await ada.thread(root)).replies.map((r) => r.text)).toEqual([
      "third",
    ]);
  });

  test("an edit that arrives after its comment's delete neither fails nor brings it back", async () => {
    const h = stage.board(importing());
    const ada = h.client("token-ada");
    const root = landed(await github(h, "issues", issue("opened", 1)));
    const reply = landed(
      await github(h, "issue_comment", comment("created", 1, "hello", 2)),
    );
    await github(h, "issue_comment", comment("deleted", 1, "hello", 2));
    // Deleted before the board ever had it: an edit can't bring that in either.
    await github(h, "issue_comment", comment("deleted", 2, "gone", 3));

    for (const id of [1, 2]) {
      const late = await github(
        h,
        "issue_comment",
        comment("edited", id, "back from the dead", 4),
      );
      expect(late.status).toBe(200);
    }
    const thread = await ada.thread(root);
    expect(thread.replies.map((one) => [one.id, one.deleted])).toEqual([
      [reply, true],
    ]);
  });

  test("a Slack reply's edit that beats the reply's retried create is not undone by it", async () => {
    const h = stage.board(importing());
    const ada = h.client("token-ada");
    const message = (ts: string, text: string) => ({
      type: "message",
      channel: "C01OPS",
      ts,
      thread_ts: "1700000100.000100",
      user: "U_ALICE",
      text,
    });
    const root = landed(
      await slack(h, message("1700000100.000100", "deploying"), "EvRoot"),
    );
    await slack(
      h,
      {
        type: "message",
        subtype: "message_changed",
        channel: "C01OPS",
        message: {
          ...message("1700000101.000100", "done, all green"),
          edited: { user: "U_ALICE", ts: "1700000110.000000" },
        },
      },
      "EvEdit",
    );
    await slack(h, message("1700000101.000100", "done"), "EvReply");
    expect((await ada.thread(root)).replies.map((r) => r.text)).toEqual([
      "done, all green",
    ]);
  });

  test("a Linear issue's update that arrives after its removal is acknowledged and changes nothing", async () => {
    const h = stage.board(importing());
    const ada = h.client("token-ada");
    const root = landed(await linear(h, linearIssue("create", 1, "Todo")));
    await linear(h, linearIssue("remove", 3, "Todo"));
    const before = await ada.head();
    const late = await linear(
      h,
      linearIssue("update", 2, "Done", { updatedFrom: { stateId: "todo" } }),
    );
    expect(late.status).toBe(200);
    const retitled = await linear(
      h,
      linearIssue("update", 4, "Done", { updatedFrom: { title: "Old" } }),
    );
    expect(retitled.status).toBe(200);
    expect((await ada.drain(before)).events).toEqual([]);
    expect((await ada.thread(root)).message.deleted).toBe(true);
  });
});

describe("deliveries in flight together", () => {
  test("an older edit still in flight when a newer one lands does not overwrite it", async () => {
    const gate = new Gate();
    const h = stage.board(importing(gate));
    const ada = h.client("token-ada");
    const root = landed(await github(h, "issues", issue("opened", 1)));
    await github(h, "issue_comment", comment("created", 1, "first", 2));

    const parked = gate.trap("syncImport", '"op":"edit"', "older text");
    const older = github(
      h,
      "issue_comment",
      comment("edited", 1, "older text", 3),
    );
    await parked.arrived;
    await github(h, "issue_comment", comment("edited", 1, "newer text", 4));
    parked.release();

    expect((await older).status).toBe(200);
    expect((await ada.thread(root)).replies.map((r) => r.text)).toEqual([
      "newer text",
    ]);
  });

  test("an older issue event still in flight when the issue closes does not reopen its state label", async () => {
    const gate = new Gate();
    const h = stage.board(importing(gate));
    const ada = h.client("token-ada");
    const root = landed(await github(h, "issues", issue("opened", 1)));

    const parked = gate.trap("label", '"github.action":"labeled"');
    const labeled = github(h, "issues", issue("labeled", 2));
    await parked.arrived;
    await github(h, "issues", issue("closed", 3, { state: "closed" }));
    parked.release();

    expect((await labeled).status).toBe(200);
    const thread = await ada.thread(root);
    expect(thread.message.labels["github.state"]).toBe("closed");
    // Both still say what happened in the thread.
    expect(thread.replies.map((r) => r.text).toSorted()).toEqual([
      "Issue #7 closed by @alice",
      "Issue #7 labeled by @alice",
    ]);
  });

  test("an older retitle still in flight when a newer one lands does not bring the old title back", async () => {
    const gate = new Gate();
    const h = stage.board(importing(gate));
    const ada = h.client("token-ada");
    const root = landed(await github(h, "issues", issue("opened", 1)));

    const parked = gate.trap("syncImport", '"op":"edit"', "Older title");
    const older = github(
      h,
      "issues",
      issue("edited", 2, { title: "Older title" }),
    );
    await parked.arrived;
    await github(h, "issues", issue("edited", 3, { title: "Newer title" }));
    parked.release();

    expect((await older).status).toBe(200);
    expect((await ada.thread(root)).message.text).toContain("Newer title");
  });

  test("an issue whose first comment wins the race for its thread still lands its title and body", async () => {
    const gate = new Gate();
    const h = stage.board(importing(gate));
    const ada = h.client("token-ada");

    const parked = gate.trap("syncImport", '"op":"post"', "Crash on start");
    const opening = github(h, "issues", issue("opened", 1));
    await parked.arrived;
    const root = landed(
      await github(h, "issue_comment", comment("created", 1, "me too", 2)),
    );
    parked.release();
    landed(await opening);

    const thread = await ada.thread(root);
    expect(thread.message.text).toBe("me too");
    expect(thread.message.labels["github.state"]).toBe("open");
    expect(thread.replies).toHaveLength(1);
    expect(thread.replies[0]?.text).toContain("Crash on start");
    expect(thread.replies[0]?.text).toContain("Steps to reproduce");
    expect((await ada.channel("eng/github")).messages).toHaveLength(2);
  });

  test("an edit racing its comment's create leaves one comment, edited", async () => {
    const gate = new Gate();
    const h = stage.board(importing(gate));
    const ada = h.client("token-ada");
    const root = landed(await github(h, "issues", issue("opened", 1)));

    const parked = gate.trap("syncImport", "edited text");
    const editing = github(
      h,
      "issue_comment",
      comment("edited", 1, "edited text", 3),
    );
    await parked.arrived;
    await github(h, "issue_comment", comment("created", 1, "first text", 2));
    parked.release();

    expect((await editing).status).toBe(200);
    expect((await ada.thread(root)).replies.map((r) => r.text)).toEqual([
      "edited text",
    ]);
  });
});

describe("retried deliveries", () => {
  test("a Linear state change sent again under a new webhook time is told once", async () => {
    const h = stage.board(importing());
    const ada = h.client("token-ada");
    const root = landed(await linear(h, linearIssue("create", 1, "Todo")));
    const moved = linearIssue("update", 2, "Done", {
      updatedFrom: { stateId: "todo" },
    });
    const sentAt = Date.now();
    const first = await linear(h, { ...moved, webhookTimestamp: sentAt });
    const again = await linear(h, {
      ...moved,
      webhookTimestamp: sentAt + 60_000,
    });
    expect(landed(again)).toBe(landed(first));
    expect((await ada.thread(root)).replies.map((r) => r.text)).toEqual([
      "Linear issue ENG-1 updated (state: Done)",
    ]);
  });
});

describe("what the board sends out", () => {
  test("a board message delivered to Slack is not imported again when Slack echoes it", async () => {
    const h = stage.board(importing());
    const ada = h.client("token-ada");
    // The first delivery registers the webhook's sync key for the board itself.
    const root = landed(
      await slack(
        h,
        {
          type: "message",
          channel: "C01OPS",
          ts: "1700000200.000100",
          user: "U_ALICE",
          text: "is it up?",
        },
        "EvAsk",
      ),
    );
    const thread = "sl:C01OPS:1700000200.000100";
    const answer = await ada.reply(root, "it is up");
    const sent = "1700000201.000100";
    expect((await h.team.syncThread(root)).targets).toEqual([thread]);
    await h.team.syncReceipt({
      kind: "message",
      message: answer.id,
      target: thread,
      external: { thread, message: sent },
    });

    const echo = {
      type: "message",
      channel: "C01OPS",
      ts: sent,
      thread_ts: "1700000200.000100",
      user: "U_BRIDGE",
      text: "it is up",
    };
    expect(landed(await slack(h, echo, "EvEcho"))).toBe(answer.id);
    expect((await ada.thread(root)).replies.map((r) => r.id)).toEqual([
      answer.id,
    ]);

    // Someone else's delivery can't claim the same Slack message for another one.
    const other = await ada.reply(root, "something else");
    await expect(
      h.team.syncReceipt({
        kind: "message",
        message: other.id,
        target: thread,
        external: { thread, message: sent },
      }),
    ).rejects.toMatchObject({ status: 409, code: "already_synced" });
  });

  test("a rate-limited project update keeps the item it added, and the next run finishes without adding it again", async () => {
    const h = stage.board();
    const operations: string[] = [];
    let limited = true;
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const { query } = (await request.json()) as { query: string };
        const name = /^(?:query|mutation) (\w+)/.exec(query)?.[1] ?? "unknown";
        operations.push(name);
        if (name === "AddProjectV2Item") {
          return Response.json({
            data: { addProjectV2ItemById: { item: { id: "PVTI_1" } } },
          });
        }
        if (name === "FetchProjectStatusField") {
          return Response.json({
            data: {
              node: {
                id: "PVT_1",
                fields: {
                  nodes: [
                    {
                      __typename: "ProjectV2SingleSelectField",
                      id: "FIELD_1",
                      name: "Status",
                      options: [{ id: "OPT_TODO", name: "Todo" }],
                    },
                  ],
                },
              },
            },
          });
        }
        if (limited) {
          // GitHub answers a spent GraphQL quota with a 200.
          return Response.json({
            data: null,
            errors: [{ type: "RATE_LIMITED", message: "rate limit exceeded" }],
          });
        }
        return Response.json({
          data: {
            updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_1" } },
          },
        });
      },
    });
    stage.defer(() => upstream.stop(true));
    const client = new GitHubProjectsClient({
      token: "test-token",
      // The client only takes https endpoints; this carries them to loopback.
      fetch: (_url, init) => fetch(upstream.url, init),
    });

    const { task } = await h.team.tasks.create("eng", { text: "ship it" });
    const run = async () => {
      const { message } = await h.team.thread(task.id);
      if (!message.task) throw new Error("the task is gone");
      return syncTaskToGitHubProject({
        client,
        projectId: "PVT_1",
        contentId: "I_1",
        task: message.task,
        labels: message.labels,
        board: h.team,
        messageId: message.id,
      });
    };
    await expect(run()).rejects.toMatchObject({
      name: "GitHubGraphQLError",
      errors: [{ type: "RATE_LIMITED" }],
    });
    limited = false;
    expect(await run()).toMatchObject({
      itemId: "PVTI_1",
      added: false,
      statusName: "Todo",
      updated: true,
    });
    expect(operations.filter((name) => name === "AddProjectV2Item")).toEqual([
      "AddProjectV2Item",
    ]);
  });
});
