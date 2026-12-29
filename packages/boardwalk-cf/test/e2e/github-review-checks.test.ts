import { afterEach, describe, expect, test } from "bun:test";
import type { Board } from "@vercel/board";
import { createSyncWebhookRouter } from "../../src/sync/index.ts";
import {
  createStage,
  deliverGitHub,
  hold,
  must,
  within,
  type BoardHarness,
  type Delivery,
} from "./harness.ts";

const stage = createStage();
afterEach(() => stage.cleanup());

const GITHUB_SECRET = "github-webhook-secret";
const HEAD = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

const importing = (team: Board) =>
  createSyncWebhookRouter({
    github: {
      secret: GITHUB_SECRET,
      board: team,
      syncKey: "gh",
      mode: "import",
      channelForRepo: { "acme/app": "eng/github" },
    },
  });

const github = (
  h: BoardHarness,
  event: string,
  payload: unknown,
): Promise<Delivery> =>
  deliverGitHub(`${h.url}/webhooks/github`, GITHUB_SECRET, event, payload);

const repository = {
  id: 5001,
  full_name: "acme/app",
  html_url: "https://github.com/acme/app",
};
const alice = { id: 101, login: "alice" };
const bob = { id: 202, login: "bob" };
const pullRequest = {
  number: 12,
  title: "Ship the widget",
  body: "Ready for review",
  html_url: "https://github.com/acme/app/pull/12",
  state: "open",
  updated_at: "2026-03-01T10:00:00Z",
  user: alice,
};

const opened = {
  action: "opened",
  repository,
  pull_request: pullRequest,
  sender: alice,
};

const changesRequested = {
  action: "submitted",
  repository,
  pull_request: pullRequest,
  review: {
    id: 9001,
    state: "changes_requested",
    body: "The empty state needs a test.",
    html_url: "https://github.com/acme/app/pull/12#pullrequestreview-9001",
    submitted_at: "2026-03-01T10:05:00Z",
    user: bob,
  },
  sender: bob,
};

const run = (conclusion: string, attempt: number, startedAt: string) => ({
  action: "completed",
  repository,
  workflow_run: {
    id: 7001,
    name: "CI",
    path: ".github/workflows/ci.yml",
    workflow_id: 88,
    run_attempt: attempt,
    head_sha: HEAD,
    status: "completed",
    conclusion,
    html_url: "https://github.com/acme/app/actions/runs/7001",
    created_at: "2026-03-01T10:01:00Z",
    run_started_at: startedAt,
    updated_at: startedAt,
    pull_requests: [
      {
        id: 120,
        number: 12,
        head: { ref: "widget", sha: HEAD },
        base: { ref: "main", sha: "0".repeat(40), repo: { id: 5001 } },
      },
    ],
  },
  sender: alice,
});

describe("a pull request's verdicts, from signed webhooks to the thread clients read", () => {
  test("a changes-requested review and a failed run wake a held poll and land as replies and labels", async () => {
    const h = stage.board({ webhooks: importing });
    const ada = h.client("token-ada");
    const bo = h.client("token-bo");

    const root = await github(h, "pull_request", opened);
    expect(root.status).toBe(200);
    const rootId = String(root.body.messageId);
    const start = await bo.head();

    const controller = stage.controller();
    const poll = hold(
      bo.events(
        { after: start, wait: 25, channel: "eng/github" },
        controller.signal,
      ),
    );
    await h.probe.held("events");
    const reviewed = await github(h, "pull_request_review", changesRequested);
    expect(reviewed.status).toBe(200);
    const woke = must(await within(poll, 10_000, "the held poll"), 200, "poll");
    expect(woke.events.length).toBeGreaterThan(0);

    const failed = run("failure", 1, "2026-03-01T10:01:00Z");
    const ran = await github(h, "workflow_run", failed);
    expect(ran.status).toBe(200);
    // GitHub redelivers both, and neither lands twice.
    expect((await github(h, "workflow_run", failed)).body).toEqual(ran.body);
    expect(
      (await github(h, "pull_request_review", changesRequested)).body,
    ).toEqual(reviewed.body);

    for (const client of [ada, bo]) {
      const thread = await client.thread(rootId);
      expect(thread.message.text).toContain("Ship the widget");
      expect(thread.message.labels).toMatchObject({
        "github.kind": "pr",
        "github.state": "open",
        "github.review": "changes_requested",
        "github.checks.ci": "failure",
      });
      expect(thread.replies).toHaveLength(2);
      const [review, checks] = thread.replies;
      expect(review?.id).toBe(String(reviewed.body.messageId));
      expect(review?.author?.handle).toContain("bob");
      expect(review?.text).toContain("Changes requested");
      expect(review?.text).toContain("The empty state needs a test.");
      expect(review?.labels["github.review"]).toBe("changes_requested");
      expect(checks?.author?.handle).toContain("github-actions");
      expect(checks?.text).toContain("CI concluded failure");
      expect(checks?.text).toContain("a1b2c3d");
      expect(checks?.text).toContain(
        "https://github.com/acme/app/actions/runs/7001",
      );
      expect(checks?.labels["github.checks"]).toBe("failure");
    }

    // The re-run passes: the label goes, and nobody is told again.
    const passed = run("success", 2, "2026-03-01T10:20:00Z");
    expect((await github(h, "workflow_run", passed)).status).toBe(200);
    const thread = await ada.thread(rootId);
    expect(thread.message.labels["github.checks.ci"]).toBeUndefined();
    expect(thread.message.labels["github.review"]).toBe("changes_requested");
    expect(thread.replies).toHaveLength(2);
  });
});
