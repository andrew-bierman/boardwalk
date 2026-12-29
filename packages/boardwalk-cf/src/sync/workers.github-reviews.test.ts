import { describe, expect, test } from "bun:test";
import { board, type Board } from "@vercel/board";
import { createBackend } from "../backend.ts";
import { computeHmacSha256Hex } from "./crypto.ts";
import {
  createGitHubWebhookHandler,
  type GitHubWebhookHandlerOptions,
} from "./workers.ts";

const SECRET = "gh-secret";
const REPO_ID = 5001;
const HEAD = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const NEXT_HEAD = "b2c3d4e5f60718293a4b5c6d7e8f9012345678a1";

const makeBoard = () =>
  board({
    backend: createBackend(),
    url: "https://board.test",
  });

async function signedGitHubRequest(
  event: string,
  payload: unknown,
): Promise<Request> {
  const rawBody = JSON.stringify(payload);
  return new Request("https://worker.test/webhooks/github", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${await computeHmacSha256Hex(SECRET, rawBody)}`,
    },
    body: rawBody,
  });
}

interface Landed {
  number: number;
  eventId: string;
  messageId: string | null;
}

interface Answer {
  ok: boolean;
  ignored?: boolean;
  reason?: string;
  error?: string;
  eventId?: string;
  messageId?: string | null;
  deliveries?: Landed[];
}

/** A handler for `acme/app`, and what it answers each signed delivery. */
function receiver(
  team: Board,
  options: Partial<GitHubWebhookHandlerOptions> = {},
) {
  const handler = createGitHubWebhookHandler({
    secret: SECRET,
    board: team,
    syncKey: "gh",
    channelForRepo: { "acme/app": "prs" },
    mode: "import",
    ...options,
  });
  return async (
    event: string,
    payload: unknown,
    status = 200,
  ): Promise<Answer> => {
    const response = await handler(await signedGitHubRequest(event, payload));
    expect(response.status).toBe(status);
    return (await response.json()) as Answer;
  };
}

const messageIdOf = (answer: Answer): string => {
  if (typeof answer.messageId !== "string") {
    throw new Error(`nothing landed: ${JSON.stringify(answer)}`);
  }
  return answer.messageId;
};

/** A provider time, `minute` minutes into one fixed hour. */
const at = (minute: number): string =>
  `2026-03-01T10:${String(minute).padStart(2, "0")}:00Z`;

const repository = {
  id: REPO_ID,
  full_name: "acme/app",
  html_url: "https://github.com/acme/app",
};
const alice = { id: 101, login: "alice" };
const bob = { id: 202, login: "bob" };
const carol = { id: 303, login: "carol" };
const reviewBot = { id: 404, login: "review-app[bot]", type: "Bot" };

const pull = (minute: number, number = 12) => ({
  number,
  title: "Ship the widget",
  body: "Ready for review",
  html_url: `https://github.com/acme/app/pull/${number}`,
  state: "open",
  updated_at: at(minute),
  user: alice,
});

const pullEvent = (action: string, minute: number, number = 12) => ({
  action,
  repository,
  pull_request: pull(minute, number),
  sender: alice,
});

const reviewEvent = (
  state: string,
  minute: number,
  fields: {
    action?: string;
    id?: number;
    body?: string | null;
    user?: { id: number; login: string; type?: string };
    sender?: { id: number; login: string; type?: string };
  } = {},
) => {
  const id = fields.id ?? 9001;
  const user = fields.user ?? bob;
  return {
    action: fields.action ?? "submitted",
    repository,
    pull_request: pull(minute),
    review: {
      id,
      state,
      body: fields.body ?? null,
      html_url: `https://github.com/acme/app/pull/12#pullrequestreview-${id}`,
      submitted_at: at(minute),
      user,
    },
    sender: fields.sender ?? user,
  };
};

const runEvent = (
  conclusion: string,
  minute: number,
  fields: {
    action?: string;
    id?: number;
    name?: string;
    file?: string;
    sha?: string;
    pulls?: readonly unknown[];
  } = {},
) => {
  const id = fields.id ?? 7001;
  const sha = fields.sha ?? HEAD;
  return {
    action: fields.action ?? "completed",
    repository,
    workflow_run: {
      id,
      name: fields.name ?? "CI",
      path: `.github/workflows/${fields.file ?? "ci.yml"}`,
      workflow_id: 88,
      head_sha: sha,
      status: "completed",
      conclusion,
      html_url: `https://github.com/acme/app/actions/runs/${id}`,
      created_at: at(minute),
      run_started_at: at(minute),
      updated_at: at(minute),
      pull_requests: fields.pulls ?? [onPull(12, sha)],
    },
    sender: alice,
  };
};

/** A pull request as a workflow run lists it. */
const onPull = (number: number, sha = HEAD, baseRepoId = REPO_ID) => ({
  id: number * 10,
  number,
  head: { ref: "widget", sha },
  base: { ref: "main", sha: "0".repeat(40), repo: { id: baseRepoId } },
});

describe("GitHub pull request reviews", () => {
  test("replies with each verdict in the pull request's thread and labels it with the newest", async () => {
    const team = makeBoard();
    const send = receiver(team);
    const rootId = messageIdOf(
      await send("pull_request", pullEvent("opened", 0)),
    );

    const requested = reviewEvent("changes_requested", 1, {
      body: "The empty state needs a test.",
    });
    const first = messageIdOf(await send("pull_request_review", requested));
    let thread = await team.thread(rootId);
    expect(thread.message.labels).toMatchObject({
      "github.kind": "pr",
      "github.review": "changes_requested",
    });
    expect(thread.replies.map((reply) => reply.id)).toEqual([first]);
    expect(thread.replies[0]?.text).toBe(
      [
        "Changes requested on pull request #12 by @bob",
        "https://github.com/acme/app/pull/12#pullrequestreview-9001",
        "",
        "The empty state needs a test.",
      ].join("\n"),
    );
    expect(thread.replies[0]?.labels).toMatchObject({
      "github.kind": "review",
      "github.number": "12",
      "github.review": "changes_requested",
      "github.review_id": "9001",
    });

    // GitHub sends the same delivery again: nothing new lands.
    expect(messageIdOf(await send("pull_request_review", requested))).toBe(
      first,
    );
    expect((await team.thread(rootId)).replies).toHaveLength(1);

    // A comment is no verdict, so the last one stands.
    await send(
      "pull_request_review",
      reviewEvent("commented", 2, { id: 9002, body: "Looking closer." }),
    );
    thread = await team.thread(rootId);
    expect(thread.message.labels["github.review"]).toBe("changes_requested");
    expect(thread.replies[1]?.text).toContain("Looking closer.");
    expect(thread.replies[1]?.labels["github.review"]).toBe("commented");

    // An approval needs no body, and GitHub's own case doesn't matter.
    await send(
      "pull_request_review",
      reviewEvent("APPROVED", 3, { id: 9003, user: carol }),
    );
    thread = await team.thread(rootId);
    expect(thread.message.labels["github.review"]).toBe("approved");
    expect(thread.replies).toHaveLength(3);
    expect(thread.replies[2]?.text).toContain(
      "Pull request #12 approved by @carol",
    );
    // The pull request's own title and body are untouched.
    expect(thread.message.text).toContain("Ship the widget");
    expect(thread.message.text).not.toContain("approved");
  });

  test("a dismissal replaces the verdict it dismisses, by whoever dismissed it", async () => {
    const team = makeBoard();
    const send = receiver(team);
    const rootId = messageIdOf(
      await send("pull_request", pullEvent("opened", 0)),
    );
    await send("pull_request_review", reviewEvent("changes_requested", 1));
    await send(
      "pull_request_review",
      reviewEvent("dismissed", 1, { action: "dismissed", sender: carol }),
    );

    const thread = await team.thread(rootId);
    expect(thread.message.labels["github.review"]).toBe("dismissed");
    expect(thread.replies[1]?.text).toContain(
      "Review of pull request #12 by @bob dismissed by @carol",
    );
  });

  test("an older review, or one already dismissed, delivered late replies but doesn't bring its label back", async () => {
    const team = makeBoard();
    const send = receiver(team);
    const rootId = messageIdOf(
      await send("pull_request", pullEvent("opened", 0)),
    );
    const label = async (): Promise<string | undefined> =>
      (await team.thread(rootId)).message.labels["github.review"];

    await send(
      "pull_request_review",
      reviewEvent("approved", 5, { id: 9005, user: carol }),
    );
    await send("pull_request_review", reviewEvent("changes_requested", 3));
    expect(await label()).toBe("approved");
    // Dismissing that older review leaves the newer approval standing too.
    await send(
      "pull_request_review",
      reviewEvent("dismissed", 3, { action: "dismissed", sender: alice }),
    );
    expect(await label()).toBe("approved");

    // A dismissal that overtakes its own review, which has the same time.
    await send(
      "pull_request_review",
      reviewEvent("dismissed", 7, {
        id: 9007,
        action: "dismissed",
        sender: alice,
      }),
    );
    await send(
      "pull_request_review",
      reviewEvent("changes_requested", 7, { id: 9007 }),
    );
    expect(await label()).toBe("dismissed");
    expect((await team.thread(rootId)).replies).toHaveLength(5);
  });

  test("ignores a comment review with no body, an edited review, and a payload with no review", async () => {
    const team = makeBoard();
    const send = receiver(team);
    for (const body of [null, "", "  \n"]) {
      expect(
        await send(
          "pull_request_review",
          reviewEvent("commented", 1, { body }),
        ),
      ).toMatchObject({ ignored: true, reason: "empty_review" });
    }
    expect(
      await send(
        "pull_request_review",
        reviewEvent("approved", 1, { action: "edited", body: "Reworded" }),
      ),
    ).toMatchObject({ ignored: true, reason: "unsupported_action" });
    expect(
      await send(
        "pull_request_review",
        { action: "submitted", repository, pull_request: pull(1) },
        400,
      ),
    ).toMatchObject({ error: "missing_review" });
    // The event header isn't signed, so a review sent as a pull request event is caught.
    expect(
      await send("pull_request", reviewEvent("approved", 1)),
    ).toMatchObject({ ignored: true, reason: "mismatched_payload" });
    expect((await team.channel("prs").messages()).messages).toEqual([]);
  });

  test("a review of a pull request the board doesn't have opens its thread, and a late `opened` adds nothing", async () => {
    const team = makeBoard();
    const send = receiver(team);
    const replyId = messageIdOf(
      await send(
        "pull_request_review",
        reviewEvent("approved", 4, { body: "Good to go." }),
      ),
    );
    const thread = await team.thread(replyId);
    const rootId = thread.message.id;
    expect(rootId).not.toBe(replyId);
    expect(thread.message.text).toBe(
      "[#12: Ship the widget](https://github.com/acme/app/pull/12)\n\nReady for review",
    );
    expect(thread.message.labels).toMatchObject({
      "github.repo": "acme/app",
      "github.kind": "pr",
      "github.state": "open",
      "github.review": "approved",
    });
    expect(thread.replies.map((reply) => reply.id)).toEqual([replyId]);

    expect(
      messageIdOf(await send("pull_request", pullEvent("opened", 0))),
    ).toBe(rootId);
    const after = await team.thread(rootId);
    expect(after.replies).toHaveLength(1);
    expect(after.message.text).toBe(thread.message.text);
  });

  test("bot filters go by the reviewer, and never drop a CI result", async () => {
    const team = makeBoard();
    const quiet = receiver(team, { ignoreBots: true, botUserId: alice.id });
    const rootId = messageIdOf(
      await receiver(team)("pull_request", pullEvent("opened", 0)),
    );

    expect(
      await quiet(
        "pull_request_review",
        reviewEvent("changes_requested", 1, { user: reviewBot }),
      ),
    ).toMatchObject({ ignored: true, reason: "bot_event" });
    expect(
      await quiet(
        "pull_request_review",
        reviewEvent("commented", 1, { user: alice, body: "My own note" }),
      ),
    ).toMatchObject({ ignored: true, reason: "bot_event" });

    // Pushed by the very account the filter names, and still told.
    await quiet("workflow_run", runEvent("failure", 2));
    await quiet("workflow_run", {
      ...runEvent("timed_out", 3, { id: 7002, file: "lint.yml" }),
      sender: reviewBot,
    });
    const thread = await team.thread(rootId);
    expect(thread.replies).toHaveLength(2);
    expect(thread.message.labels).toMatchObject({
      "github.checks.ci": "failure",
      "github.checks.lint": "timed_out",
    });
  });
});

describe("GitHub workflow runs", () => {
  test("by default only a failure replies, and a pass quietly clears its own workflow's label", async () => {
    const team = makeBoard();
    const send = receiver(team);
    const rootId = messageIdOf(
      await send("pull_request", pullEvent("opened", 0)),
    );

    const failed = runEvent("failure", 1);
    const answer = await send("workflow_run", failed);
    expect(answer.deliveries).toHaveLength(1);
    let thread = await team.thread(rootId);
    expect(thread.replies.map((reply) => reply.id)).toEqual([
      answer.deliveries?.[0]?.messageId ?? "",
    ]);
    expect(thread.replies[0]?.text).toBe(
      "CI concluded failure on pull request #12 at a1b2c3d\nhttps://github.com/acme/app/actions/runs/7001",
    );
    expect(thread.replies[0]?.labels).toMatchObject({
      "github.kind": "workflow_run",
      "github.checks": "failure",
      "github.run_id": "7001",
      "github.head_sha": HEAD,
    });
    expect(thread.message.labels["github.checks.ci"]).toBe("failure");

    // The same delivery again lands once.
    expect((await send("workflow_run", failed)).deliveries).toEqual(
      answer.deliveries,
    );
    expect((await team.thread(rootId)).replies).toHaveLength(1);

    // Another workflow passing says nothing about this one.
    await send(
      "workflow_run",
      runEvent("success", 2, { id: 7002, name: "Docs", file: "docs.yaml" }),
    );
    thread = await team.thread(rootId);
    expect(thread.message.labels["github.checks.ci"]).toBe("failure");
    expect(thread.message.labels["github.checks.docs"]).toBeUndefined();

    // A re-run of the same run that passes does.
    await send("workflow_run", runEvent("success", 3));
    thread = await team.thread(rootId);
    expect(thread.message.labels["github.checks.ci"]).toBeUndefined();
    expect(thread.replies).toHaveLength(1);
    expect(thread.message.text).toContain("Ship the widget");

    for (const conclusion of ["cancelled", "skipped", "neutral"]) {
      expect(
        await send("workflow_run", runEvent(conclusion, 4)),
      ).toMatchObject({ ignored: true, reason: "inconclusive_run" });
    }
    for (const action of ["requested", "in_progress"]) {
      expect(
        await send("workflow_run", runEvent("failure", 4, { action })),
      ).toMatchObject({ ignored: true, reason: "unsupported_action" });
    }
  });

  test('`ciReplies: "all"` replies to every conclusion, and only a failure labels the thread', async () => {
    const team = makeBoard();
    const send = receiver(team, { ciReplies: "all" });
    const rootId = messageIdOf(
      await send("pull_request", pullEvent("opened", 0)),
    );
    await send("workflow_run", runEvent("success", 1));
    await send("workflow_run", runEvent("cancelled", 2, { id: 7002 }));

    const thread = await team.thread(rootId);
    expect(
      thread.replies.map((reply) => reply.labels["github.checks"]),
    ).toEqual(["success", "cancelled"]);
    expect(thread.message.labels["github.checks.ci"]).toBeUndefined();
  });

  test("an older run delivered late replies but doesn't undo a newer one's result", async () => {
    const team = makeBoard();
    const send = receiver(team);
    const rootId = messageIdOf(
      await send("pull_request", pullEvent("opened", 0)),
    );
    const label = async (): Promise<string | undefined> =>
      (await team.thread(rootId)).message.labels["github.checks.ci"];

    // The pass overtakes the failure it followed.
    await send("workflow_run", runEvent("success", 5, { id: 7005 }));
    await send("workflow_run", runEvent("failure", 3, { id: 7003 }));
    expect(await label()).toBeUndefined();
    expect((await team.thread(rootId)).replies).toHaveLength(1);

    // And the other way round: an old pass doesn't clear a new failure.
    await send("workflow_run", runEvent("failure", 9, { id: 7009 }));
    await send("workflow_run", runEvent("success", 7, { id: 7007 }));
    expect(await label()).toBe("failure");
  });

  test("a verdict never makes an older pull request event look stale, nor the other way round", async () => {
    const team = makeBoard();
    const send = receiver(team);
    const rootId = messageIdOf(
      await send("pull_request", pullEvent("opened", 0)),
    );
    // Both verdicts are newer than the close that arrives after them.
    await send("workflow_run", runEvent("failure", 8));
    await send("pull_request_review", reviewEvent("approved", 9));
    const closed = pullEvent("closed", 5);
    await send("pull_request", {
      ...closed,
      pull_request: { ...closed.pull_request, state: "closed" },
    });
    // And this one is older than the close.
    await send(
      "workflow_run",
      runEvent("failure", 2, { id: 7002, file: "lint.yml" }),
    );

    expect((await team.thread(rootId)).message.labels).toMatchObject({
      "github.state": "closed",
      "github.review": "approved",
      "github.checks.ci": "failure",
      "github.checks.lint": "failure",
      "github.lifecycle_updated_at": at(5),
    });
  });

  test("a push clears the failures of the commit before it, not one its own run already reported", async () => {
    const team = makeBoard();
    const send = receiver(team);
    const rootId = messageIdOf(
      await send("pull_request", pullEvent("opened", 0)),
    );
    await send("workflow_run", runEvent("failure", 1));
    await send(
      "workflow_run",
      runEvent("failure", 6, { id: 7006, file: "lint.yml", sha: NEXT_HEAD }),
    );
    // The push's own event arrives last.
    await send("pull_request", pullEvent("synchronize", 5));

    const { labels } = (await team.thread(rootId)).message;
    expect(labels["github.checks.ci"]).toBeUndefined();
    expect(labels["github.checks.lint"]).toBe("failure");
  });

  test("a run of several pull requests lands in each one's thread, once", async () => {
    const team = makeBoard();
    const send = receiver(team);
    const roots = [
      messageIdOf(await send("pull_request", pullEvent("opened", 0, 12))),
      messageIdOf(await send("pull_request", pullEvent("opened", 0, 13))),
    ];
    const run = runEvent("failure", 1, { pulls: [onPull(12), onPull(13)] });
    const answer = await send("workflow_run", run);
    expect(answer.deliveries?.map((one) => one.number)).toEqual([12, 13]);
    expect(new Set(answer.deliveries?.map((one) => one.eventId)).size).toBe(2);
    expect((await send("workflow_run", run)).deliveries).toEqual(
      answer.deliveries,
    );

    for (const [index, rootId] of roots.entries()) {
      const thread = await team.thread(rootId);
      expect(thread.message.labels["github.checks.ci"]).toBe("failure");
      expect(thread.replies).toHaveLength(1);
      expect(thread.replies[0]?.text).toContain(`pull request #${12 + index} `);
    }
  });

  test("ignores a run with no pull request here at its commit", async () => {
    const team = makeBoard();
    const send = receiver(team);
    const elsewhere: Record<string, readonly unknown[]> = {
      "a fork's run, which names none": [],
      "a commit the pull request has moved past": [onPull(12, NEXT_HEAD)],
      "a pull request open in the upstream repository": [
        onPull(12, HEAD, REPO_ID + 1),
      ],
    };
    for (const pulls of Object.values(elsewhere)) {
      expect(
        await send("workflow_run", runEvent("failure", 1, { pulls })),
      ).toMatchObject({ ignored: true, reason: "no_pull_request" });
    }
    expect((await team.channel("prs").messages()).messages).toEqual([]);
    expect(
      await send("workflow_run", { action: "completed", repository }, 400),
    ).toMatchObject({ error: "missing_workflow_run" });
  });

  test("a failure on a pull request the board doesn't have opens the thread, and its details land as a reply", async () => {
    const team = makeBoard();
    const send = receiver(team);
    // A pass has nothing to say, so it opens nothing.
    expect(
      (await send("workflow_run", runEvent("success", 1))).deliveries,
    ).toMatchObject([{ number: 12, messageId: null }]);

    const answer = await send(
      "workflow_run",
      runEvent("failure", 2, { id: 7002 }),
    );
    const rootId = answer.deliveries?.[0]?.messageId ?? "";
    let thread = await team.thread(rootId);
    expect(thread.message.id).toBe(rootId);
    expect(thread.message.text).toContain("CI concluded failure");
    expect(thread.message.labels["github.checks.ci"]).toBe("failure");

    await send("pull_request", pullEvent("opened", 0));
    thread = await team.thread(rootId);
    expect(thread.message.text).toContain("CI concluded failure");
    expect(thread.message.labels["github.kind"]).toBe("pr");
    expect(thread.replies).toHaveLength(1);
    expect(thread.replies[0]?.text).toContain("Ship the widget");

    // The next pass clears the label where the failure set it.
    await send("workflow_run", runEvent("success", 3, { id: 7003 }));
    expect(
      (await team.thread(rootId)).message.labels["github.checks.ci"],
    ).toBeUndefined();
  });

  test("a thread with no room for another label still gets the reply", async () => {
    const team = makeBoard();
    const send = receiver(team);
    const rootId = messageIdOf(
      await send("pull_request", pullEvent("opened", 0)),
    );
    const held = Object.keys(
      (await team.thread(rootId)).message.labels,
    ).length;
    await team.label(rootId, {
      set: Object.fromEntries(
        Array.from({ length: 64 - held }, (_, i) => [`fill${i}`, "x"]),
      ),
    });

    await send("workflow_run", runEvent("failure", 1));
    await send("pull_request_review", reviewEvent("approved", 2));
    const thread = await team.thread(rootId);
    expect(thread.replies).toHaveLength(2);
    expect(thread.message.labels["github.checks.ci"]).toBeUndefined();
  });
});

describe("reviews and workflow runs in inbox mode", () => {
  test("queues each as a lifecycle event on the pull request's thread, once per pull request", async () => {
    const team = makeBoard();
    const send = receiver(team, { mode: "inbox" });
    const review = reviewEvent("changes_requested", 1, { body: "Not yet." });
    const failed = runEvent("failure", 2, { pulls: [onPull(12), onPull(13)] });
    const reviewed = await send("pull_request_review", review);
    expect(reviewed.eventId).toMatch(
      /^gh:github:pull_request_review:submitted:[0-9a-f]{32}$/,
    );
    expect((await send("pull_request_review", review)).eventId).toBe(
      reviewed.eventId,
    );
    const ran = await send("workflow_run", failed);
    expect(ran.deliveries?.[0]?.eventId).toMatch(
      /^gh:github:workflow_run:completed:12:[0-9a-f]{32}$/,
    );
    await send("workflow_run", failed);
    // A pass is queued too: it is what clears the failure's label.
    await send("workflow_run", runEvent("success", 3));
    // What says nothing never reaches the inbox.
    await send("pull_request_review", reviewEvent("commented", 4));
    await send("workflow_run", runEvent("skipped", 4));
    await send("workflow_run", runEvent("failure", 4, { pulls: [] }));

    const queued = (await team.sourceEvents("gh")).map((one) => one.event);
    expect(queued.map((event) => event.kind)).toEqual(
      Array.from({ length: 4 }, () => "lifecycle"),
    );
    expect(
      queued.find((event) => event.type === "review.submitted"),
    ).toMatchObject({
      channel: "gh:acme/app",
      thread: "gh:acme/app#12",
      title: "#12: Ship the widget",
      labels: { "github.review": "changes_requested" },
      createRoot: false,
      author: { id: "gh:user:202", handle: "bob", isBot: false },
    });
    const failures = queued.filter((event) => event.type === "ci.failed");
    expect(failures.map((event) => event.thread).toSorted()).toEqual([
      "gh:acme/app#12",
      "gh:acme/app#13",
    ]);
    expect(failures[0]).toMatchObject({
      labels: { "github.checks.ci": "failure" },
      unset: [],
      author: { handle: "github-actions[bot]", isBot: true },
    });
    expect(queued.find((event) => event.type === "ci.passed")).toMatchObject({
      labels: {},
      unset: ["github.checks.ci"],
      reply: null,
    });
  });
});
