/**
 * Cloudflare Workers-native webhook handlers for GitHub Issues/PRs, Slack, and
 * Linear, plus a composable sub-router (`createSyncWebhookRouter`).
 *
 * Uses Web Crypto verification from `./crypto.ts` and delivers normalized
 * events into Boardwalk via `board.inboxPush(...)` (default) or directly via
 * `board.syncImport(...)` (`mode: "import"`). Zero Node-only dependencies.
 */

import type { Board, LeasedSourceEvent } from "@vercel/board";
import {
  verifyGitHubSignature,
  verifyLinearSignature,
  verifySlackSignature,
} from "./crypto.ts";
import {
  createGitHubProjectsWebhookHandler,
  type GitHubProjectsWebhookOptions,
} from "./github-projects.ts";

export type SyncDeliveryMode = "inbox" | "import";
export type WebhookFetchHandler = (request: Request) => Promise<Response>;

type NormalizedEvent = LeasedSourceEvent["event"];
type NormalizedAuthor = {
  id: string;
  handle: string;
  name: string;
  avatar: string | null;
  isBot: boolean;
};

const INBOX_EVENT_ID_MAX = 300;
const DEFAULT_ROUTER_BASE_PATH = "/webhooks";

function jsonResponse(
  body: Record<string, unknown>,
  status = 200,
  headers?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...headers,
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function truncateEventId(id: string): string {
  return id.length <= INBOX_EVENT_ID_MAX ? id : id.slice(0, INBOX_EVENT_ID_MAX);
}

function resolveChannelMap<TPayload>(
  resolver:
    | Record<string, string>
    | ((key: string, payload: TPayload) => string | null | undefined)
    | undefined,
  key: string,
  payload: TPayload,
): { configured: boolean; channel: string | null } {
  if (resolver === undefined) {
    return { configured: false, channel: null };
  }
  const value =
    typeof resolver === "function" ? resolver(key, payload) : resolver[key];
  const trimmed = value?.trim() ?? "";
  return {
    configured: true,
    channel: trimmed.length > 0 ? trimmed : null,
  };
}

async function ensureSyncRegistered(
  board: Board,
  syncKey: string,
  platform: string,
): Promise<void> {
  const me = await board.me();
  const registrations = await board.watchers();
  const mine = registrations.find((reg) => reg.owner === me.principal);
  if (mine?.sync.some((entry) => entry.key === syncKey)) {
    return;
  }
  await board.register({
    watch: mine?.watch ?? {},
    sync: [...(mine?.sync ?? []), { key: syncKey, platform }],
  });
}

interface DeliveryInput {
  board: Board;
  syncKey: string;
  platform: "github" | "slack" | "linear";
  mode: SyncDeliveryMode;
  autoRegister: boolean;
  boardChannel: string | null;
  eventId: string;
  event: NormalizedEvent;
  raw: Record<string, unknown>;
  importLabels?: Record<string, string>;
}

interface DeliveryResult {
  mode: SyncDeliveryMode;
  eventId: string;
  messageId?: string | null;
  channel: string;
}

async function deliverSyncEvent(input: DeliveryInput): Promise<DeliveryResult> {
  const eventId = truncateEventId(input.eventId);

  if (input.mode === "inbox") {
    await input.board.inboxPush(input.syncKey, [
      {
        id: eventId,
        event: input.event,
        raw: input.raw,
      },
    ]);
    return {
      mode: "inbox",
      eventId,
      channel: input.boardChannel ?? input.event.channel,
    };
  }

  if (input.autoRegister) {
    await ensureSyncRegistered(input.board, input.syncKey, input.platform);
  }

  const ev = input.event;
  switch (ev.kind) {
    case "message": {
      const existing = await input.board.syncFind({ thread: ev.thread });
      const origin = {
        channel: ev.channel,
        thread: ev.thread,
        subthread: ev.subthread,
        message: ev.message,
        context: ev.context,
      };
      if (existing.thread !== null) {
        const imported = await input.board.syncImport({
          op: "post",
          from: input.syncKey,
          author: ev.author,
          re: existing.thread,
          text: ev.text,
          labels: input.importLabels,
          origin,
          id: eventId,
        });
        return {
          mode: "import",
          eventId,
          messageId: imported.message,
          channel: input.boardChannel ?? ev.channel,
        };
      }
      if (!input.boardChannel) {
        return {
          mode: "import",
          eventId,
          messageId: null,
          channel: ev.channel,
        };
      }
      const imported = await input.board.syncImport({
        op: "post",
        from: input.syncKey,
        author: ev.author,
        channel: input.boardChannel,
        text: ev.text,
        labels: input.importLabels,
        origin,
        id: eventId,
      });
      return {
        mode: "import",
        eventId,
        messageId: imported.message,
        channel: input.boardChannel,
      };
    }

    case "edited": {
      const imported = await input.board.syncImport({
        op: "edit",
        from: input.syncKey,
        author: ev.author,
        origin: {
          thread: ev.thread,
          message: ev.message,
        },
        text: ev.text,
      });
      return {
        mode: "import",
        eventId,
        messageId: imported.message,
        channel: input.boardChannel ?? ev.channel,
      };
    }

    case "deleted": {
      const systemAuthor: NormalizedAuthor = {
        id: `${input.syncKey}:system`,
        handle: "system",
        name: "System",
        avatar: null,
        isBot: true,
      };
      const imported = await input.board.syncImport({
        op: "delete",
        from: input.syncKey,
        author: systemAuthor,
        origin: {
          thread: ev.thread,
          message: ev.message,
        },
      });
      return {
        mode: "import",
        eventId,
        messageId: imported.message,
        channel: input.boardChannel ?? ev.channel,
      };
    }

    case "reaction": {
      const imported = await input.board.syncImport({
        op: "react",
        from: input.syncKey,
        author: ev.author,
        origin: {
          thread: ev.thread,
          message: ev.message,
        },
        emoji: ev.emoji,
        remove: !ev.added,
      });
      return {
        mode: "import",
        eventId,
        messageId: imported.message,
        channel: input.boardChannel ?? ev.channel,
      };
    }

    case "lifecycle": {
      const existing = await input.board.syncFind({ thread: ev.thread });
      const labels: Record<string, string> = {
        ...input.importLabels,
        ...ev.labels,
      };
      const rootText = [
        ev.url ? `[${ev.title}](${ev.url})` : ev.title,
        ev.body ? `\n\n${ev.body}` : "",
      ]
        .join("")
        .trim();

      if (existing.thread !== null) {
        if (ev.reply !== null) {
          const imported = await input.board.syncImport({
            op: "post",
            from: input.syncKey,
            author: ev.author,
            re: existing.thread,
            text: ev.reply,
            labels,
            origin: {
              channel: ev.channel,
              thread: ev.thread,
              subthread: null,
              message: `lifecycle:${eventId}`,
              context: null,
            },
            id: eventId,
          });
          return {
            mode: "import",
            eventId,
            messageId: imported.message,
            channel: input.boardChannel ?? ev.channel,
          };
        }
        const imported = await input.board.syncImport({
          op: "edit",
          from: input.syncKey,
          author: ev.author,
          message: existing.thread,
          text: rootText,
        });
        return {
          mode: "import",
          eventId,
          messageId: imported.message,
          channel: input.boardChannel ?? ev.channel,
        };
      }

      if (!input.boardChannel) {
        return {
          mode: "import",
          eventId,
          messageId: null,
          channel: ev.channel,
        };
      }

      const imported = await input.board.syncImport({
        op: "post",
        from: input.syncKey,
        author: ev.author,
        channel: input.boardChannel,
        text:
          ev.reply && !ev.createRoot ? `${rootText}\n\n${ev.reply}` : rootText,
        labels,
        origin: {
          channel: ev.channel,
          thread: ev.thread,
          subthread: null,
          message: `root:${ev.thread}`,
          context: null,
        },
        id: eventId,
      });
      return {
        mode: "import",
        eventId,
        messageId: imported.message,
        channel: input.boardChannel,
      };
    }
  }
}

// ---------------------------------------------------------------------------
// GitHub Issues & Pull Requests Webhook Handler
// ---------------------------------------------------------------------------

export interface GitHubWebhookHandlerOptions {
  secret: string;
  board: Board;
  syncKey: string;
  /**
   * Maps `"owner/repo"` to a Boardwalk channel name (or `null`/`undefined` to ignore).
   * Required when `mode: "import"`; optional filter in `"inbox"` mode.
   */
  channelForRepo?:
    | Record<string, string>
    | ((
        repo: string,
        payload: Record<string, unknown>,
      ) => string | null | undefined);
  /** `"inbox"` (default) calls `board.inboxPush`; `"import"` calls `board.syncImport`. */
  mode?: SyncDeliveryMode;
  /** Ignore webhook events authored by GitHub bot accounts (default `false`). */
  ignoreBots?: boolean;
  /** Ignore webhook events authored by this GitHub numeric user ID. */
  botUserId?: number;
  /** Auto-register `{ key: syncKey, platform: "github" }` in `"import"` mode (default `true`). */
  autoRegister?: boolean;
}

function parseGitHubAuthor(
  syncKey: string,
  rawUser: unknown,
): { author: NormalizedAuthor; userId: number | null } {
  const user = isRecord(rawUser) ? rawUser : {};
  const userId = asNumber(user.id);
  const login = asNonEmptyString(user.login) ?? "unknown";
  const name = asNonEmptyString(user.name) ?? login;
  const avatar = asNonEmptyString(user.avatar_url);
  const userType = asNonEmptyString(user.type);
  const isBot = userType === "Bot" || login.endsWith("[bot]");

  return {
    userId,
    author: {
      id: `${syncKey}:user:${userId !== null ? String(userId) : login}`,
      handle: login,
      name,
      avatar,
      isBot,
    },
  };
}

function extractGitHubRepo(payload: Record<string, unknown>): string | null {
  const repo = isRecord(payload.repository) ? payload.repository : null;
  if (!repo) return null;
  const fullName = asNonEmptyString(repo.full_name);
  if (fullName) return fullName;
  const name = asNonEmptyString(repo.name);
  const owner = isRecord(repo.owner)
    ? asNonEmptyString(repo.owner.login)
    : null;
  if (owner && name) return `${owner}/${name}`;
  return null;
}

/**
 * Creates a Cloudflare Worker `fetch` handler for GitHub Issues & PRs webhooks
 * (`ping`, `issues`, `issue_comment`, `pull_request`, `pull_request_review_comment`).
 */
export function createGitHubWebhookHandler(
  options: GitHubWebhookHandlerOptions,
): WebhookFetchHandler {
  const mode = options.mode ?? "inbox";
  const ignoreBots = options.ignoreBots ?? false;
  const autoRegister = options.autoRegister ?? true;

  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return jsonResponse({ ok: false, error: "method_not_allowed" }, 405, {
        allow: "POST",
      });
    }

    const rawBody = await request.text();
    const valid = await verifyGitHubSignature(
      options.secret,
      rawBody,
      request.headers.get("x-hub-signature-256"),
    );
    if (!valid) {
      return jsonResponse({ ok: false, error: "invalid_signature" }, 401);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return jsonResponse({ ok: false, error: "invalid_json" }, 400);
    }
    if (!isRecord(parsed)) {
      return jsonResponse({ ok: false, error: "invalid_json" }, 400);
    }

    const eventName = request.headers.get("x-github-event")?.trim() ?? "";
    if (eventName === "ping") {
      return jsonResponse({ ok: true, pong: true });
    }

    if (
      eventName !== "issues" &&
      eventName !== "issue_comment" &&
      eventName !== "pull_request" &&
      eventName !== "pull_request_review_comment"
    ) {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "unsupported_event",
        event: eventName || null,
      });
    }

    const repo = extractGitHubRepo(parsed);
    if (repo === null) {
      return jsonResponse({ ok: false, error: "missing_repository" }, 400);
    }

    const mapped = resolveChannelMap(options.channelForRepo, repo, parsed);
    if ((mapped.configured || mode === "import") && mapped.channel === null) {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "unmapped_channel",
        repo,
      });
    }

    const action = asNonEmptyString(parsed.action) ?? "updated";
    const deliveryId = request.headers.get("x-github-delivery")?.trim() || null;
    const externalChannel = `${options.syncKey}:${repo}`;

    let event: NormalizedEvent;
    let eventId: string;
    let actorMeta: { author: NormalizedAuthor; userId: number | null };
    let importLabels: Record<string, string>;

    if (eventName === "issues" || eventName === "pull_request") {
      const subjectKey = eventName === "issues" ? "issue" : "pull_request";
      const subject = isRecord(parsed[subjectKey])
        ? (parsed[subjectKey] as Record<string, unknown>)
        : null;
      const number = subject ? asNumber(subject.number) : null;
      if (!subject || number === null) {
        return jsonResponse({ ok: false, error: `missing_${subjectKey}` }, 400);
      }

      actorMeta = parseGitHubAuthor(
        options.syncKey,
        parsed.sender ?? subject.user,
      );
      if (
        (options.botUserId !== undefined &&
          actorMeta.userId === options.botUserId) ||
        (ignoreBots && actorMeta.author.isBot)
      ) {
        return jsonResponse({ ok: true, ignored: true, reason: "bot_event" });
      }

      const title = asNonEmptyString(subject.title) ?? `#${number}`;
      const body = asString(subject.body);
      const url = asNonEmptyString(subject.html_url);
      const state = asNonEmptyString(subject.state) ?? "open";
      const kindTag = eventName === "issues" ? "issue" : "pr";
      const externalThread = `${options.syncKey}:${repo}#${number}`;

      const lifecycleLabels: Record<string, string> = {
        "github.repo": repo,
        "github.kind": kindTag,
        "github.number": String(number),
        "github.state": state,
        "github.action": action,
      };
      if (eventName === "pull_request" && subject.merged === true) {
        lifecycleLabels["github.merged"] = "true";
      }

      const replyText =
        action === "opened" || action === "edited"
          ? null
          : `${kindTag === "pr" ? "Pull request" : "Issue"} #${number} ${action} by @${actorMeta.author.handle}`;

      event = {
        channel: externalChannel,
        thread: externalThread,
        kind: "lifecycle",
        type: `${kindTag}.${action}`,
        title: `#${number}: ${title}`,
        url,
        body,
        labels: lifecycleLabels,
        unset: [],
        reply: replyText,
        createRoot: action === "opened",
        ...(action === "edited" ? { retitled: true } : {}),
        author: actorMeta.author,
      };
      eventId = deliveryId
        ? `${options.syncKey}:github:${deliveryId}:${action}`
        : `${options.syncKey}:github:${kindTag}:${repo}:${number}:${action}`;
      importLabels = lifecycleLabels;
    } else {
      // issue_comment or pull_request_review_comment
      const isReview = eventName === "pull_request_review_comment";
      const comment = isRecord(parsed.comment) ? parsed.comment : null;
      const parent = isRecord(isReview ? parsed.pull_request : parsed.issue)
        ? ((isReview ? parsed.pull_request : parsed.issue) as Record<
            string,
            unknown
          >)
        : null;
      const commentId = comment ? asNumber(comment.id) : null;
      const parentNumber = parent ? asNumber(parent.number) : null;
      if (!comment || commentId === null || !parent || parentNumber === null) {
        return jsonResponse({ ok: false, error: "missing_comment" }, 400);
      }

      actorMeta = parseGitHubAuthor(
        options.syncKey,
        comment.user ?? parsed.sender,
      );
      if (
        (options.botUserId !== undefined &&
          actorMeta.userId === options.botUserId) ||
        (ignoreBots && actorMeta.author.isBot)
      ) {
        return jsonResponse({ ok: true, ignored: true, reason: "bot_event" });
      }

      const externalThread = `${options.syncKey}:${repo}#${parentNumber}`;
      const replyToId = isReview ? asNumber(comment.in_reply_to_id) : null;
      const subthread =
        replyToId !== null ? `${externalThread}:review:${replyToId}` : null;
      const externalMessage = isReview
        ? `review_comment:${commentId}`
        : `comment:${commentId}`;
      const commentBody = asString(comment.body) ?? "";

      const filePath = isReview ? asNonEmptyString(comment.path) : null;
      const line = isReview ? asNumber(comment.line) : null;
      const context = filePath
        ? line !== null
          ? `${filePath}:${line}`
          : filePath
        : null;

      if (action === "deleted") {
        event = {
          channel: externalChannel,
          thread: externalThread,
          subthread,
          kind: "deleted",
          message: externalMessage,
        };
      } else if (action === "edited") {
        event = {
          channel: externalChannel,
          thread: externalThread,
          subthread,
          kind: "edited",
          message: externalMessage,
          text: commentBody,
          author: actorMeta.author,
        };
      } else {
        event = {
          channel: externalChannel,
          thread: externalThread,
          subthread,
          kind: "message",
          message: externalMessage,
          isRoot: false,
          text: commentBody,
          context,
          author: actorMeta.author,
        };
      }

      eventId = deliveryId
        ? `${options.syncKey}:github:${deliveryId}:${action}`
        : `${options.syncKey}:github:${eventName}:${repo}:${parentNumber}:${commentId}:${action}`;
      importLabels = {
        "github.repo": repo,
        "github.kind": isReview ? "review_comment" : "issue_comment",
        "github.number": String(parentNumber),
        "github.comment_id": String(commentId),
      };
    }

    const delivered = await deliverSyncEvent({
      board: options.board,
      syncKey: options.syncKey,
      platform: "github",
      mode,
      autoRegister,
      boardChannel: mapped.channel,
      eventId,
      event,
      raw: parsed,
      importLabels,
    });

    return jsonResponse({
      ok: true,
      event: eventName,
      action,
      repo,
      ...delivered,
    });
  };
}

// ---------------------------------------------------------------------------
// Slack Events API Webhook Handler
// ---------------------------------------------------------------------------

export interface SlackWebhookHandlerOptions {
  signingSecret: string;
  board: Board;
  syncKey: string;
  /**
   * Maps a Slack channel ID (e.g. `"C012345"`) to a Boardwalk channel name
   * (or `null`/`undefined` to ignore).
   */
  channelForSlackChannel?:
    | Record<string, string>
    | ((
        slackChannelId: string,
        payload: Record<string, unknown>,
      ) => string | null | undefined);
  /** `"inbox"` (default) calls `board.inboxPush`; `"import"` calls `board.syncImport`. */
  mode?: SyncDeliveryMode;
  /** Ignore events authored by this Slack user ID (prevents echo loops). */
  botUserId?: string;
  /** Ignore events matching this Slack bot_id (prevents echo loops). */
  botId?: string;
  /** Replay window tolerance in seconds (default 300). */
  toleranceSeconds?: number;
  /** Optional clock override in ms for deterministic tests. */
  now?: () => number;
  /** Auto-register `{ key: syncKey, platform: "slack" }` in `"import"` mode (default `true`). */
  autoRegister?: boolean;
}

const ALLOWED_SLACK_MESSAGE_SUBTYPES = new Set([
  "file_share",
  "thread_broadcast",
]);

function isSlackBotEvent(
  event: Record<string, unknown>,
  options: SlackWebhookHandlerOptions,
): boolean {
  const subtype = asNonEmptyString(event.subtype);
  if (subtype === "bot_message") return true;

  const eventBotId = asNonEmptyString(event.bot_id);
  if (eventBotId !== null) return true;

  const nestedMsg = isRecord(event.message) ? event.message : null;
  if (nestedMsg) {
    if (
      asNonEmptyString(nestedMsg.subtype) === "bot_message" ||
      asNonEmptyString(nestedMsg.bot_id) !== null
    ) {
      return true;
    }
    if (
      options.botUserId &&
      asNonEmptyString(nestedMsg.user) === options.botUserId
    ) {
      return true;
    }
    if (options.botId && asNonEmptyString(nestedMsg.bot_id) === options.botId) {
      return true;
    }
  }

  const user = asNonEmptyString(event.user);
  if (options.botUserId && user === options.botUserId) return true;
  if (options.botId && eventBotId === options.botId) return true;

  return false;
}

function makeSlackAuthor(syncKey: string, userId: string): NormalizedAuthor {
  return {
    id: `${syncKey}:user:${userId}`,
    handle: userId.toLowerCase(),
    name: userId,
    avatar: null,
    isBot: false,
  };
}

/**
 * Creates a Cloudflare Worker `fetch` handler for Slack Events API webhooks
 * (`url_verification`, `message`, `app_mention`, `reaction_added`, `reaction_removed`).
 */
export function createSlackWebhookHandler(
  options: SlackWebhookHandlerOptions,
): WebhookFetchHandler {
  const mode = options.mode ?? "inbox";
  const autoRegister = options.autoRegister ?? true;

  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return jsonResponse({ ok: false, error: "method_not_allowed" }, 405, {
        allow: "POST",
      });
    }

    const rawBody = await request.text();
    const valid = await verifySlackSignature(
      options.signingSecret,
      rawBody,
      request.headers.get("x-slack-request-timestamp"),
      request.headers.get("x-slack-signature"),
      {
        nowMs: options.now?.(),
        toleranceSeconds: options.toleranceSeconds,
      },
    );
    if (!valid) {
      return jsonResponse({ ok: false, error: "invalid_signature" }, 401);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return jsonResponse({ ok: false, error: "invalid_json" }, 400);
    }
    if (!isRecord(parsed)) {
      return jsonResponse({ ok: false, error: "invalid_json" }, 400);
    }

    const payloadType = asNonEmptyString(parsed.type);
    if (payloadType === "url_verification") {
      const challenge = asNonEmptyString(parsed.challenge);
      if (challenge === null) {
        return jsonResponse({ ok: false, error: "missing_challenge" }, 400);
      }
      return jsonResponse({ challenge }, 200);
    }

    if (payloadType !== "event_callback") {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "unsupported_type",
        type: payloadType,
      });
    }

    const rawEvent = isRecord(parsed.event) ? parsed.event : null;
    if (rawEvent === null) {
      return jsonResponse({ ok: false, error: "missing_event" }, 400);
    }

    if (isSlackBotEvent(rawEvent, options)) {
      return jsonResponse({ ok: true, ignored: true, reason: "bot_event" });
    }

    const eventType = asNonEmptyString(rawEvent.type);
    const slackEventId = asNonEmptyString(parsed.event_id);

    let slackChannelId: string | null;
    let normalized: NormalizedEvent;
    let eventId: string;
    let importLabels: Record<string, string>;

    if (eventType === "message" || eventType === "app_mention") {
      slackChannelId = asNonEmptyString(rawEvent.channel);
      if (slackChannelId === null) {
        return jsonResponse({ ok: false, error: "missing_channel" }, 400);
      }

      const externalChannel = `${options.syncKey}:${slackChannelId}`;
      const subtype = asNonEmptyString(rawEvent.subtype);

      if (subtype === "message_changed") {
        const edited = isRecord(rawEvent.message) ? rawEvent.message : null;
        const msgTs = edited ? asNonEmptyString(edited.ts) : null;
        if (!edited || msgTs === null) {
          return jsonResponse({ ok: false, error: "missing_message" }, 400);
        }
        const threadTs = asNonEmptyString(edited.thread_ts) ?? msgTs;
        const userId = asNonEmptyString(edited.user) ?? "unknown";
        normalized = {
          channel: externalChannel,
          thread: `${options.syncKey}:${slackChannelId}:${threadTs}`,
          subthread: null,
          kind: "edited",
          message: msgTs,
          text: asString(edited.text) ?? "",
          author: makeSlackAuthor(options.syncKey, userId),
        };
        eventId = slackEventId
          ? `${options.syncKey}:slack:${slackEventId}`
          : `${options.syncKey}:slack:${slackChannelId}:${msgTs}:edited`;
      } else if (subtype === "message_deleted") {
        const deletedTs = asNonEmptyString(rawEvent.deleted_ts);
        if (deletedTs === null) {
          return jsonResponse({ ok: false, error: "missing_deleted_ts" }, 400);
        }
        const prev = isRecord(rawEvent.previous_message)
          ? rawEvent.previous_message
          : null;
        const threadTs =
          (prev ? asNonEmptyString(prev.thread_ts) : null) ?? deletedTs;
        normalized = {
          channel: externalChannel,
          thread: `${options.syncKey}:${slackChannelId}:${threadTs}`,
          subthread: null,
          kind: "deleted",
          message: deletedTs,
        };
        eventId = slackEventId
          ? `${options.syncKey}:slack:${slackEventId}`
          : `${options.syncKey}:slack:${slackChannelId}:${deletedTs}:deleted`;
      } else {
        if (subtype !== null && !ALLOWED_SLACK_MESSAGE_SUBTYPES.has(subtype)) {
          return jsonResponse({
            ok: true,
            ignored: true,
            reason: "unsupported_subtype",
            subtype,
          });
        }
        const ts = asNonEmptyString(rawEvent.ts);
        if (ts === null) {
          return jsonResponse({ ok: false, error: "missing_ts" }, 400);
        }
        const threadTs = asNonEmptyString(rawEvent.thread_ts) ?? ts;
        const userId = asNonEmptyString(rawEvent.user) ?? "unknown";
        normalized = {
          channel: externalChannel,
          thread: `${options.syncKey}:${slackChannelId}:${threadTs}`,
          subthread: null,
          kind: "message",
          message: ts,
          isRoot: threadTs === ts,
          text: asString(rawEvent.text) ?? "",
          context: null,
          author: makeSlackAuthor(options.syncKey, userId),
        };
        eventId = slackEventId
          ? `${options.syncKey}:slack:${slackEventId}`
          : `${options.syncKey}:slack:${slackChannelId}:${ts}`;
      }

      importLabels = {
        "slack.channel": slackChannelId,
        "slack.event": eventType,
      };
    } else if (
      eventType === "reaction_added" ||
      eventType === "reaction_removed"
    ) {
      const item = isRecord(rawEvent.item) ? rawEvent.item : null;
      const itemType = item ? asNonEmptyString(item.type) : null;
      if (!item || itemType !== "message") {
        return jsonResponse({
          ok: true,
          ignored: true,
          reason: "unsupported_reaction_item",
        });
      }
      slackChannelId = asNonEmptyString(item.channel);
      const itemTs = asNonEmptyString(item.ts);
      const emoji = asNonEmptyString(rawEvent.reaction);
      if (slackChannelId === null || itemTs === null || emoji === null) {
        return jsonResponse({ ok: false, error: "invalid_reaction" }, 400);
      }
      const userId = asNonEmptyString(rawEvent.user) ?? "unknown";
      const externalChannel = `${options.syncKey}:${slackChannelId}`;

      normalized = {
        channel: externalChannel,
        thread: `${options.syncKey}:${slackChannelId}:${itemTs}`,
        subthread: null,
        kind: "reaction",
        message: itemTs,
        emoji,
        added: eventType === "reaction_added",
        author: makeSlackAuthor(options.syncKey, userId),
      };
      eventId = slackEventId
        ? `${options.syncKey}:slack:${slackEventId}`
        : `${options.syncKey}:slack:${slackChannelId}:${itemTs}:${eventType}:${emoji}:${userId}`;
      importLabels = {
        "slack.channel": slackChannelId,
        "slack.event": eventType,
      };
    } else {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "unsupported_event",
        event: eventType,
      });
    }

    const mapped = resolveChannelMap(
      options.channelForSlackChannel,
      slackChannelId,
      parsed,
    );
    if ((mapped.configured || mode === "import") && mapped.channel === null) {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "unmapped_channel",
        slackChannel: slackChannelId,
      });
    }

    const delivered = await deliverSyncEvent({
      board: options.board,
      syncKey: options.syncKey,
      platform: "slack",
      mode,
      autoRegister,
      boardChannel: mapped.channel,
      eventId,
      event: normalized,
      raw: parsed,
      importLabels,
    });

    return jsonResponse({
      ok: true,
      event: eventType,
      slackChannel: slackChannelId,
      ...delivered,
    });
  };
}

// ---------------------------------------------------------------------------
// Linear Webhook Handler
// ---------------------------------------------------------------------------

export interface LinearWebhookHandlerOptions {
  secret: string;
  board: Board;
  syncKey: string;
  /**
   * Maps a Linear team key (e.g. `"ENG"`) or team ID to a Boardwalk channel name
   * (or `null`/`undefined` to ignore).
   */
  channelForTeam?:
    | Record<string, string>
    | ((
        teamKey: string,
        payload: Record<string, unknown>,
      ) => string | null | undefined);
  /** `"inbox"` (default) calls `board.inboxPush`; `"import"` calls `board.syncImport`. */
  mode?: SyncDeliveryMode;
  /** Auto-register `{ key: syncKey, platform: "linear" }` in `"import"` mode (default `true`). */
  autoRegister?: boolean;
}

function parseLinearAuthor(
  syncKey: string,
  payload: Record<string, unknown>,
  fallbackUser?: unknown,
): NormalizedAuthor {
  const actor = isRecord(payload.actor)
    ? payload.actor
    : isRecord(fallbackUser)
      ? fallbackUser
      : {};
  const id = asNonEmptyString(actor.id) ?? "unknown";
  const name =
    asNonEmptyString(actor.name) ?? asNonEmptyString(actor.email) ?? id;
  const email = asNonEmptyString(actor.email);
  const handle =
    asNonEmptyString(actor.displayName) ??
    (email ? (email.split("@")[0] ?? name) : name);
  const avatar = asNonEmptyString(actor.avatarUrl);
  const actorType = asNonEmptyString(actor.type);
  const isBot = actorType === "application" || actorType === "integration";

  return {
    id: `${syncKey}:user:${id}`,
    handle,
    name,
    avatar,
    isBot,
  };
}

function resolveLinearTeamKey(data: Record<string, unknown>): string {
  const team = isRecord(data.team) ? data.team : null;
  const teamKey = team ? asNonEmptyString(team.key) : null;
  if (teamKey) return teamKey;

  const identifier = asNonEmptyString(data.identifier);
  if (identifier && identifier.includes("-")) {
    const prefix = identifier.split("-")[0]?.trim();
    if (prefix) return prefix;
  }

  const nestedIssue = isRecord(data.issue) ? data.issue : null;
  if (nestedIssue) {
    const nestedTeam = isRecord(nestedIssue.team) ? nestedIssue.team : null;
    const nestedTeamKey = nestedTeam ? asNonEmptyString(nestedTeam.key) : null;
    if (nestedTeamKey) return nestedTeamKey;
    const nestedIdentifier = asNonEmptyString(nestedIssue.identifier);
    if (nestedIdentifier && nestedIdentifier.includes("-")) {
      const prefix = nestedIdentifier.split("-")[0]?.trim();
      if (prefix) return prefix;
    }
    const nestedTeamId = asNonEmptyString(nestedIssue.teamId);
    if (nestedTeamId) return nestedTeamId;
  }

  return asNonEmptyString(data.teamId) ?? "linear";
}

/**
 * Creates a Cloudflare Worker `fetch` handler for Linear webhooks
 * (`Issue` and `Comment` for `create`/`update`/`remove`).
 */
export function createLinearWebhookHandler(
  options: LinearWebhookHandlerOptions,
): WebhookFetchHandler {
  const mode = options.mode ?? "inbox";
  const autoRegister = options.autoRegister ?? true;

  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return jsonResponse({ ok: false, error: "method_not_allowed" }, 405, {
        allow: "POST",
      });
    }

    const rawBody = await request.text();
    const valid = await verifyLinearSignature(
      options.secret,
      rawBody,
      request.headers.get("linear-signature"),
    );
    if (!valid) {
      return jsonResponse({ ok: false, error: "invalid_signature" }, 401);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return jsonResponse({ ok: false, error: "invalid_json" }, 400);
    }
    if (!isRecord(parsed)) {
      return jsonResponse({ ok: false, error: "invalid_json" }, 400);
    }

    const entityType = asNonEmptyString(parsed.type);
    const action = asNonEmptyString(parsed.action);
    if (
      (entityType !== "Issue" && entityType !== "Comment") ||
      (action !== "create" && action !== "update" && action !== "remove")
    ) {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "unsupported_event",
        type: entityType,
        action,
      });
    }

    const data = isRecord(parsed.data) ? parsed.data : null;
    if (data === null) {
      return jsonResponse({ ok: false, error: "missing_data" }, 400);
    }

    const teamKey = resolveLinearTeamKey(data);
    const mapped = resolveChannelMap(options.channelForTeam, teamKey, parsed);
    if ((mapped.configured || mode === "import") && mapped.channel === null) {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "unmapped_channel",
        team: teamKey,
      });
    }

    const deliveryId =
      request.headers.get("linear-delivery")?.trim() ||
      asNonEmptyString(parsed.webhookId);
    const webhookTs = asNumber(parsed.webhookTimestamp);
    const externalChannel = `${options.syncKey}:${teamKey}`;

    let normalized: NormalizedEvent;
    let eventId: string;
    let importLabels: Record<string, string>;

    if (entityType === "Issue") {
      const issueId = asNonEmptyString(data.id);
      if (issueId === null) {
        return jsonResponse({ ok: false, error: "missing_issue_id" }, 400);
      }
      const identifier = asNonEmptyString(data.identifier);
      const title = asNonEmptyString(data.title) ?? identifier ?? issueId;
      const url = asNonEmptyString(data.url) ?? asNonEmptyString(parsed.url);
      const description = asString(data.description);
      const stateObj = isRecord(data.state) ? data.state : null;
      const stateName = stateObj ? asNonEmptyString(stateObj.name) : null;
      const author = parseLinearAuthor(options.syncKey, parsed, data.creator);

      const externalThread = `${options.syncKey}:${teamKey}:${issueId}`;
      const externalMessage = `issue:${issueId}`;

      const issueLabels: Record<string, string> = {
        "linear.team": teamKey,
        "linear.issue_id": issueId,
        ...(identifier ? { "linear.identifier": identifier } : {}),
        ...(stateName ? { "linear.state": stateName } : {}),
      };

      if (action === "remove") {
        normalized = {
          channel: externalChannel,
          thread: externalThread,
          subthread: null,
          kind: "deleted",
          message: externalMessage,
        };
      } else {
        normalized = {
          channel: externalChannel,
          thread: externalThread,
          kind: "lifecycle",
          type: action === "create" ? "issue.created" : "issue.updated",
          title: identifier ? `${identifier}: ${title}` : title,
          url,
          body: description,
          labels: issueLabels,
          unset: [],
          reply:
            action === "update" && stateName
              ? `Linear issue ${identifier ?? issueId} updated (state: ${stateName})`
              : null,
          createRoot: action === "create",
          author,
        };
      }

      eventId = deliveryId
        ? `${options.syncKey}:linear:${deliveryId}:${action}`
        : `${options.syncKey}:linear:issue:${issueId}:${action}:${webhookTs ?? 0}`;
      importLabels = issueLabels;
    } else {
      // Comment
      const commentId = asNonEmptyString(data.id);
      const nestedIssue = isRecord(data.issue) ? data.issue : null;
      const issueId =
        asNonEmptyString(data.issueId) ??
        (nestedIssue ? asNonEmptyString(nestedIssue.id) : null);
      if (commentId === null || issueId === null) {
        return jsonResponse({ ok: false, error: "missing_comment_ids" }, 400);
      }

      const body = asString(data.body) ?? "";
      const author = parseLinearAuthor(options.syncKey, parsed, data.user);
      const externalThread = `${options.syncKey}:${teamKey}:${issueId}`;
      const externalMessage = `comment:${commentId}`;

      if (action === "remove") {
        normalized = {
          channel: externalChannel,
          thread: externalThread,
          subthread: null,
          kind: "deleted",
          message: externalMessage,
        };
      } else if (action === "update") {
        normalized = {
          channel: externalChannel,
          thread: externalThread,
          subthread: null,
          kind: "edited",
          message: externalMessage,
          text: body,
          author,
        };
      } else {
        normalized = {
          channel: externalChannel,
          thread: externalThread,
          subthread: null,
          kind: "message",
          message: externalMessage,
          isRoot: false,
          text: body,
          context: null,
          author,
        };
      }

      eventId = deliveryId
        ? `${options.syncKey}:linear:${deliveryId}:${action}`
        : `${options.syncKey}:linear:comment:${commentId}:${action}:${webhookTs ?? 0}`;
      importLabels = {
        "linear.team": teamKey,
        "linear.issue_id": issueId,
        "linear.comment_id": commentId,
      };
    }

    const delivered = await deliverSyncEvent({
      board: options.board,
      syncKey: options.syncKey,
      platform: "linear",
      mode,
      autoRegister,
      boardChannel: mapped.channel,
      eventId,
      event: normalized,
      raw: parsed,
      importLabels,
    });

    return jsonResponse({
      ok: true,
      type: entityType,
      action,
      team: teamKey,
      ...delivered,
    });
  };
}

// ---------------------------------------------------------------------------
// Composable Cloudflare Worker Webhook Sub-Router
// ---------------------------------------------------------------------------

export interface SyncWebhookRouterOptions {
  /** Base path prefix for webhook endpoints (default `"/webhooks"`). */
  basePath?: string;
  github?: WebhookFetchHandler | GitHubWebhookHandlerOptions;
  githubProjects?: WebhookFetchHandler | GitHubProjectsWebhookOptions;
  slack?: WebhookFetchHandler | SlackWebhookHandlerOptions;
  linear?: WebhookFetchHandler | LinearWebhookHandlerOptions;
}

export type SyncWebhookRouter = (request: Request) => Promise<Response | null>;

function normalizeBasePath(basePath: string | undefined): string {
  const raw = (basePath ?? DEFAULT_ROUTER_BASE_PATH).trim();
  if (raw === "" || raw === "/") return "";
  const withLeading = raw.startsWith("/") ? raw : `/${raw}`;
  return withLeading.endsWith("/") ? withLeading.slice(0, -1) : withLeading;
}

function normalizePathname(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith("/")) {
    return pathname.slice(0, -1);
  }
  return pathname;
}

/**
 * Creates a composable Cloudflare Worker sub-router serving:
 * - `<basePath>/github`
 * - `<basePath>/github-projects`
 * - `<basePath>/slack`
 * - `<basePath>/linear`
 *
 * Returns `null` for non-matching paths or unconfigured routes so it composes
 * directly inside any Worker `fetch()` handler.
 */
export function createSyncWebhookRouter(
  options: SyncWebhookRouterOptions,
): SyncWebhookRouter {
  const basePath = normalizeBasePath(options.basePath);
  const routes = new Map<string, WebhookFetchHandler>();

  if (options.github) {
    routes.set(
      `${basePath}/github`,
      typeof options.github === "function"
        ? options.github
        : createGitHubWebhookHandler(options.github),
    );
  }
  if (options.githubProjects) {
    routes.set(
      `${basePath}/github-projects`,
      typeof options.githubProjects === "function"
        ? options.githubProjects
        : createGitHubProjectsWebhookHandler(options.githubProjects),
    );
  }
  if (options.slack) {
    routes.set(
      `${basePath}/slack`,
      typeof options.slack === "function"
        ? options.slack
        : createSlackWebhookHandler(options.slack),
    );
  }
  if (options.linear) {
    routes.set(
      `${basePath}/linear`,
      typeof options.linear === "function"
        ? options.linear
        : createLinearWebhookHandler(options.linear),
    );
  }

  return async (request: Request): Promise<Response | null> => {
    const pathname = normalizePathname(new URL(request.url).pathname);
    const handler = routes.get(pathname);
    if (!handler) {
      return null;
    }
    return handler(request);
  };
}
