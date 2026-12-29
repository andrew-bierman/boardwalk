/**
 * Cloudflare Workers-native webhook handlers for GitHub Issues/PRs, Slack, and
 * Linear, plus a composable sub-router (`createSyncWebhookRouter`).
 *
 * Uses Web Crypto verification from `./crypto.ts` and bounded body streaming
 * from `./http.ts`, delivering normalized events into Boardwalk via
 * `board.inboxPush(...)` (default) or directly via `board.syncImport(...)`
 * (`mode: "import"`). Zero Node-only dependencies.
 */

import {
  HttpError,
  type Board,
  type LeasedSourceEvent,
  type ManagedSyncView,
  type MessageView,
} from "@vercel/board";
import {
  hasValidGitHubSignatureFormat,
  hasValidLinearSignatureFormat,
  hasValidSlackHeaders,
  sha256Hex,
  verifyGitHubSignature,
  verifyLinearSignature,
  verifySlackSignature,
} from "./crypto.ts";
import {
  createGitHubProjectsWebhookHandler,
  type GitHubProjectsWebhookOptions,
} from "./github-projects.ts";
import {
  DEFAULT_WEBHOOK_BODY_MAX_BYTES,
  decodeUtf8JsonObject,
  isRecord,
  jsonResponse,
  readBoundedBody,
} from "./http.ts";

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
/** How many hex characters of an over-long event id's digest its bounded form keeps. */
const EVENT_ID_DIGEST_HEX = 32;
/** How many replies one page of a thread scan reads, and how many pages past the newest it goes. */
const THREAD_SCAN_PAGE = 200;
const THREAD_SCAN_PAGES_MAX = 10;
/** How many times one delivery runs when others keep landing ahead of its writes. */
const DELIVERY_RUNS_MAX = 5;
/** How long a sender is asked to wait when its inbox is full. */
const INBOX_FULL_RETRY_AFTER_SECONDS = 60;
/** The longest text a board message holds, per the protocol. */
const MESSAGE_TEXT_MAX = 10_000;
/** The longest context an imported message's origin carries, per the protocol. */
const ORIGIN_CONTEXT_MAX = 300;
/** What an edit that leaves a message no text is imported as. */
const NO_TEXT = "(no text)";
/** A reaction name the board holds: Slack's short names fit it, less their modifiers. */
const BOARD_EMOJI_PATTERN = /^[a-z0-9_+-]{1,64}$/;
const SLACK_SKIN_TONE_PATTERN = /::skin-tone-\d+$/;
const DEFAULT_ROUTER_BASE_PATH = "/webhooks";
const DEFAULT_LINEAR_TOLERANCE_SECONDS = 300;

/** The newest review verdict on a pull request's thread, and when it was submitted. */
const REVIEW_LABEL = "github.review";
const REVIEW_MARK = "github.review_submitted_at";
/** A failing workflow's conclusion on a pull request's thread: one label per workflow. */
const CHECKS_PREFIX = "github.checks.";
/** When the run behind a workflow's label started, under the same workflow name. */
const CHECKS_MARK_PREFIX = "github.checks_at.";
/** The longest key a board label has, per the protocol. */
const LABEL_KEY_MAX = 64;
/** Conclusions that mean a workflow failed. A cancelled run was usually superseded. */
const FAILED_CONCLUSIONS: ReadonlySet<string> = new Set([
  "failure",
  "timed_out",
  "startup_failure",
]);
/** Who CI results are posted as, so they don't read as the person who pushed. */
const GITHUB_ACTIONS_USER = {
  id: 41898282,
  login: "github-actions[bot]",
  name: "GitHub Actions",
  type: "Bot",
};

/** Per-Board serialization chain for `ensureSyncEntriesRegistered`. */
const registrationChains = new WeakMap<Board, Promise<void>>();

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

/**
 * A platform's text as a board message holds it: without NUL, a lone surrogate
 * as U+FFFD, and cut to the board's limit with an ellipsis where the rest was.
 * Platforms hold far longer bodies than the board does, and an import the
 * board refuses for its text would lose the whole event.
 */
function fitText(raw: string): string {
  const text = raw.replaceAll("\0", "").toWellFormed();
  return text.length > MESSAGE_TEXT_MAX
    ? `${text.slice(0, MESSAGE_TEXT_MAX - 1).toWellFormed()}…`
    : text;
}

/**
 * An edit's text as the board takes it. A board message never goes blank, so
 * an edit that leaves a platform message none (only its files, say) says so.
 */
function fitEditText(raw: string): string {
  const text = fitText(raw);
  return text.trim().length > 0 ? text : NO_TEXT;
}

/**
 * A Slack reaction as a board emoji: its short name without the skin-tone
 * modifier Slack appends (`+1::skin-tone-4`), or null for a name the board
 * has no emoji for, as a workspace's custom emoji can have.
 */
function slackReactionEmoji(reaction: string): string | null {
  const name = reaction.replace(SLACK_SKIN_TONE_PATTERN, "");
  return BOARD_EMOJI_PATTERN.test(name) && !(name in Object.prototype)
    ? name
    : null;
}

/**
 * Fits an event id to the board's limit. An id within it passes through
 * unchanged; a longer one keeps a prefix and ends in a digest of the whole id,
 * so two long ids that differ only past the limit stay two ids.
 */
async function boundEventId(id: string): Promise<string> {
  if (id.length <= INBOX_EVENT_ID_MAX) return id;
  const digest = (await sha256Hex(id)).slice(0, EVENT_ID_DIGEST_HEX);
  const prefix = id.slice(0, INBOX_EVENT_ID_MAX - EVENT_ID_DIGEST_HEX - 1);
  return `${prefix}~${digest}`;
}

/** A provider's update time in milliseconds: ISO-8601, or Slack's epoch seconds. */
function providerTimeMs(value: string): number | null {
  if (/^\d+(\.\d+)?$/.test(value)) return Number(value) * 1000;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** An update time the ordering guard can use, or null when the event carries none. */
function usableStamp(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return providerTimeMs(value) === null ? null : value;
}

/** Where an incoming update stands against the last one applied. */
function orderAgainst(
  stamp: string,
  applied: string | undefined,
): "newer" | "same" | "older" {
  const incoming = providerTimeMs(stamp);
  const last = applied === undefined ? null : providerTimeMs(applied);
  if (incoming === null || last === null || incoming > last) return "newer";
  return incoming === last ? "same" : "older";
}

/**
 * The failing-workflow labels a push at `pushedAt` leaves behind: those whose
 * run started before it. A run the push itself started keeps its label, however
 * late the push's own event arrives.
 */
function outdatedChecks(
  held: Record<string, string>,
  pushedAt: string | null,
): string[] {
  return Object.keys(held).filter((name) => {
    if (!name.startsWith(CHECKS_PREFIX)) return false;
    const startedAt = usableStamp(
      held[`${CHECKS_MARK_PREFIX}${name.slice(CHECKS_PREFIX.length)}`],
    );
    return (
      startedAt === null ||
      pushedAt === null ||
      orderAgainst(startedAt, pushedAt) === "older"
    );
  });
}

/**
 * One message of a thread, by its id: the root, or a reply found by reading
 * the thread a bounded number of pages. Null when it isn't within reach, and
 * the caller then goes on without an ordering guard.
 */
async function readThreadMessage(
  board: Board,
  id: string,
): Promise<MessageView | null> {
  const newest = await board.thread(id, { limit: THREAD_SCAN_PAGE });
  if (newest.message.id === id) return newest.message;
  const recent = newest.replies.find((reply) => reply.id === id);
  if (recent !== undefined) return recent;
  if (newest.replies.length < THREAD_SCAN_PAGE) return null;
  let after = newest.message.id;
  for (let page = 0; page < THREAD_SCAN_PAGES_MAX; page++) {
    const next = await board.thread(id, { after, limit: THREAD_SCAN_PAGE });
    const found = next.replies.find((reply) => reply.id === id);
    if (found !== undefined) return found;
    if (next.replies.length < THREAD_SCAN_PAGE) return null;
    after = next.cursor;
  }
  return null;
}

/** How long after a Slack message is posted its create may still be redelivered. */
const SLACK_CREATE_RETRY_SECONDS = 600;

function errorStatus(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : null;
}

/** What the board answers a write another delivery got in ahead of. */
const LOST_RACE_CODES: ReadonlySet<unknown> = new Set([
  "already_synced",
  "label_conflict",
  "revision_conflict",
]);

/**
 * Whether another delivery landed between this one's reads and its write. The
 * same delivery run again reads what landed, and finds its place after it.
 */
function isLostRace(error: unknown): boolean {
  return (
    errorStatus(error) === 409 &&
    LOST_RACE_CODES.has((error as { code?: unknown }).code)
  );
}

/**
 * Whether the board refused a request (a 4xx) rather than failing at it. A
 * refusal is the same on every retry; anything else is worth retrying.
 */
function isRefusal(error: unknown): boolean {
  const status = errorStatus(error);
  return status !== null && status >= 400 && status < 500 && !isLostRace(error);
}

/** Whether a change was refused because its message is deleted. */
function isMessageGone(error: unknown): boolean {
  const status = errorStatus(error);
  const code = (error as { code?: unknown } | null)?.code;
  return (
    (status === 400 && code === "message_deleted") ||
    (status === 404 && code === "message_not_found")
  );
}

function isInboxFullError(error: unknown): boolean {
  return (
    errorStatus(error) === 429 &&
    (error as { code?: unknown }).code === "inbox_full"
  );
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
  const value: unknown =
    typeof resolver === "function"
      ? resolver(key, payload)
      : Object.hasOwn(resolver, key)
        ? resolver[key]
        : undefined;
  const trimmed = typeof value === "string" ? value.trim() : "";
  return {
    configured: true,
    channel: trimmed.length > 0 ? trimmed : null,
  };
}

/**
 * An active managed sync whose connector or Slack app is this handler's sync
 * key. A configured channel map stays authoritative and skips this lookup.
 * When the lookup hits, delivery imports into that board channel.
 */
async function resolveDeliveryChannel(
  board: Board,
  mapped: { configured: boolean; channel: string | null },
  mode: SyncDeliveryMode,
  match: (sync: ManagedSyncView) => boolean,
): Promise<{ channel: string | null; mode: SyncDeliveryMode }> {
  if (mapped.configured) return { channel: mapped.channel, mode };
  try {
    const syncs = await board.syncs();
    const found = syncs.find((sync) => sync.state === "active" && match(sync));
    if (found === undefined) return { channel: null, mode };
    return { channel: found.channel, mode: "import" };
  } catch (error) {
    if (error instanceof HttpError && error.status === 501) {
      return { channel: null, mode };
    }
    throw error;
  }
}

interface SyncEntrySpec {
  key: string;
  platform: "github" | "slack" | "linear";
}

/**
 * Serializes sync registration per `Board`, checks whether every requested key
 * is already registered before calling `board.register(...)`, and preserves
 * existing watchers, sync entries, and wake `url`.
 */
async function ensureSyncEntriesRegistered(
  board: Board,
  entries: readonly SyncEntrySpec[],
): Promise<void> {
  if (entries.length === 0) return;

  const previous = registrationChains.get(board) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => next);
  registrationChains.set(board, tail);

  await previous;
  try {
    const me = await board.me();
    const registrations = await board.watchers();
    const mine = registrations.find((reg) => reg.owner === me.principal);
    const existingSync = mine?.sync ?? [];
    const existingKeys = new Set(existingSync.map((entry) => entry.key));

    const missing: SyncEntrySpec[] = [];
    for (const spec of entries) {
      if (!existingKeys.has(spec.key)) {
        existingKeys.add(spec.key);
        missing.push(spec);
      }
    }

    if (missing.length === 0) {
      return;
    }

    await board.register({
      watch: mine?.watch ?? {},
      sync: [...existingSync, ...missing],
      ...(mine?.url ? { url: mine.url } : {}),
    });
  } finally {
    release();
    if (registrationChains.get(board) === tail) {
      registrationChains.delete(board);
    }
  }
}

/**
 * What makes a lifecycle event a verdict on its subject (a review, a CI run)
 * rather than a change to it: it never touches the subject's title or body, and
 * is ordered only against verdicts of its own kind.
 */
interface VerdictDelivery {
  /**
   * The label holding when the last verdict of this kind was given. It stands in
   * for the subject's lifecycle mark, so neither can make the other look stale.
   */
  markLabel: string;
  /** The labels of the reply itself; the event's own labels go on the thread. */
  replyLabels: Record<string, string>;
  /**
   * The labels of the thread's root when this event has to open the thread, or
   * null for an event that knows its subject only by number. Such an event opens
   * the thread with its own text, as an early comment does, and the subject's
   * details land as a reply once they arrive.
   */
  rootLabels: Record<string, string> | null;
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
  /** Optional `syncFind({ post })` key to locate a reaction target even on threaded replies. */
  reactionTargetPostId?: string;
  /**
   * When the provider says the edited subject last changed. With it, an edit
   * older than the last one applied is skipped; without it, edits apply as
   * they arrive.
   */
  updatedAt?: string | null;
  /**
   * The id the subject message's own create posts under. An edit that lands the
   * message first posts it under this id, so what names the message by it (a
   * reaction, the late create) still finds it.
   */
  createEventId?: string;
  /**
   * An edit whose create may still be on its way: when the board holds neither
   * the message nor its thread, the edit lands as the thread's root.
   */
  editOpensThread?: boolean;
  /**
   * Whether a lifecycle payload carries the subject's whole title and body, so
   * even an event about something else (a label, a state) can bring the root's
   * text up to date.
   */
  carriesText?: boolean;
  /** Set when the event is a verdict on the thread's subject. */
  verdict?: VerdictDelivery;
}

interface DeliveryResult {
  mode: SyncDeliveryMode;
  eventId: string;
  messageId?: string | null;
  channel: string;
}

/**
 * Delivers one event, answering a full inbox with a retryable refusal instead
 * of a delivery: the sender keeps the event and sends it again later.
 */
async function deliverOrRefuse(
  input: DeliveryInput,
): Promise<DeliveryResult | Response> {
  try {
    for (let run = 1; ; run++) {
      try {
        return await deliverSyncEvent(input);
      } catch (error) {
        if (!isLostRace(error) || run >= DELIVERY_RUNS_MAX) throw error;
      }
    }
  } catch (error) {
    if (!isInboxFullError(error)) throw error;
    return jsonResponse({ ok: false, error: "inbox_full" }, 503, {
      "retry-after": String(INBOX_FULL_RETRY_AFTER_SECONDS),
    });
  }
}

async function deliverSyncEvent(input: DeliveryInput): Promise<DeliveryResult> {
  const eventId = await boundEventId(input.eventId);
  const stamp = usableStamp(input.updatedAt);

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
    await ensureSyncEntriesRegistered(input.board, [
      { key: input.syncKey, platform: input.platform },
    ]);
  }

  const ev = input.event;
  switch (ev.kind) {
    case "message": {
      const alreadyByPost = await input.board.syncFind({ post: eventId });
      if (alreadyByPost.message !== null) {
        return {
          mode: "import",
          eventId,
          messageId: alreadyByPost.message,
          channel: input.boardChannel ?? ev.channel,
        };
      }

      const existing = await input.board.syncFind({
        thread: ev.thread,
        message: ev.message,
      });
      if (existing.message !== null) {
        return {
          mode: "import",
          eventId,
          messageId: existing.message,
          channel: input.boardChannel ?? ev.channel,
        };
      }

      const text = fitText(ev.text);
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
          text,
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
        text,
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
      const text = fitEditText(ev.text);
      const markLabel = `${input.platform}.updated_at`;
      const target = await input.board.syncFind({
        thread: ev.thread,
        message: ev.message,
      });
      // An edit that outran its message's create lands as the message, in a
      // thread the board already has: the create then finds it here, and its
      // older text never shows. One deleted before it arrived stays off. A root
      // message has no thread to be in yet, and opens its own.
      const opensThread =
        input.editOpensThread === true && target.thread === null;
      if (target.message === null && (target.thread !== null || opensThread)) {
        return deliverSyncEvent({
          ...input,
          eventId: input.createEventId ?? input.eventId,
          event: {
            channel: ev.channel,
            thread: ev.thread,
            subthread: ev.subthread,
            kind: "message",
            message: ev.message,
            isRoot: opensThread,
            text,
            context: null,
            author: ev.author,
          },
          importLabels: {
            ...input.importLabels,
            ...(stamp === null ? {} : { [markLabel]: stamp }),
          },
        });
      }
      let revision: number | undefined;
      if (stamp !== null && target.message !== null) {
        // The guard is best-effort. Only a finding that this event is stale
        // skips the edit; a guard the board refuses (no read or label
        // permission, a message already at its label cap) leaves the edit to
        // apply unguarded, as it would without an update time.
        let staleId: string | null = null;
        try {
          const current = await readThreadMessage(input.board, target.message);
          if (current !== null && !current.deleted) {
            const applied = current.labels[markLabel];
            const order = orderAgainst(stamp, applied);
            // A redelivered older edit must not undo a newer one; one from the
            // same instant applies unless it would change nothing.
            if (
              order === "older" ||
              (order === "same" && current.text === text)
            ) {
              staleId = current.id;
            } else {
              // The mark lands before the text: a retry of this same event
              // after a failed edit is from the same instant and still applies.
              // Both hold only while no other edit has landed since the read.
              await input.board.label(current.id, {
                set: { [markLabel]: stamp },
                if: { [markLabel]: applied ?? null },
              });
              revision = current.revision;
            }
          }
        } catch (error) {
          if (!isRefusal(error)) throw error;
        }
        if (staleId !== null) {
          return {
            mode: "import",
            eventId,
            messageId: staleId,
            channel: input.boardChannel ?? ev.channel,
          };
        }
      }
      let messageId: string | null;
      try {
        const imported = await input.board.syncImport({
          op: "edit",
          from: input.syncKey,
          author: ev.author,
          origin: {
            thread: ev.thread,
            message: ev.message,
          },
          text,
          ...(revision !== undefined ? { revision } : {}),
        });
        messageId = imported.message;
      } catch (error) {
        // An edit delivered after its message's delete has nothing to change,
        // and no retry would give it anything.
        if (!isMessageGone(error)) throw error;
        messageId = target.message;
      }
      return {
        mode: "import",
        eventId,
        messageId,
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
      let targetMessageId: string | null = null;
      if (input.reactionTargetPostId) {
        const byPost = await input.board.syncFind({
          post: await boundEventId(input.reactionTargetPostId),
        });
        targetMessageId = byPost.message;
      }

      const imported =
        targetMessageId !== null
          ? await input.board.syncImport({
              op: "react",
              from: input.syncKey,
              author: ev.author,
              message: targetMessageId,
              emoji: ev.emoji,
              remove: !ev.added,
            })
          : await input.board.syncImport({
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
      const alreadyByPost = await input.board.syncFind({ post: eventId });
      if (alreadyByPost.message !== null) {
        return {
          mode: "import",
          eventId,
          messageId: alreadyByPost.message,
          channel: input.boardChannel ?? ev.channel,
        };
      }

      const existing = await input.board.syncFind({ thread: ev.thread });
      const labels: Record<string, string> = {
        ...input.importLabels,
        ...ev.labels,
      };
      const rootText = fitText(
        [
          ev.url ? `[${ev.title}](${ev.url})` : ev.title,
          ev.body ? `\n\n${ev.body}` : "",
        ]
          .join("")
          .trim(),
      );
      const rootOriginMessage = `root:${ev.thread}`;

      const verdict = input.verdict;
      const markLabel =
        verdict?.markLabel ?? `${input.platform}.lifecycle_updated_at`;
      const marked: Record<string, string> =
        stamp === null ? labels : { ...labels, [markLabel]: stamp };

      if (existing.thread !== null) {
        // A lifecycle event older than the last one applied keeps its place
        // in the thread's history but no longer sets labels or retitles.
        let stale = false;
        let unchanged = false;
        let sameStamp = false;
        let root: MessageView | null = null;
        // A read the board refuses leaves the event to apply unguarded.
        try {
          root = (await input.board.thread(existing.thread, { limit: 1 }))
            .message;
        } catch (error) {
          if (!isRefusal(error)) throw error;
        }
        const applied = root?.labels[markLabel];
        const held: Record<string, string> = root?.labels ?? {};
        const unset = [
          ...ev.unset.filter(
            (name) => root === null || Object.hasOwn(held, name),
          ),
          ...(ev.owns?.includes(CHECKS_PREFIX) === true
            ? outdatedChecks(held, stamp)
            : []),
        ];
        const unsetting = unset.length > 0 ? { unset } : {};
        if (stamp !== null && root !== null) {
          const order = orderAgainst(stamp, applied);
          // A review and its dismissal carry the same time, and the dismissal is
          // always the later of the two.
          const dismissed =
            order === "same" &&
            held[REVIEW_LABEL] === "dismissed" &&
            labels[REVIEW_LABEL] !== undefined &&
            labels[REVIEW_LABEL] !== "dismissed";
          stale = order === "older" || dismissed;
          sameStamp = order === "same";
          unchanged =
            order === "same" &&
            unset.length === 0 &&
            Object.entries(labels).every(
              ([name, value]) => held[name] === value,
            );
        }

        const rootCheck = await input.board.syncFind({
          thread: ev.thread,
          message: rootOriginMessage,
        });
        const lifecycleRoot = rootCheck.message;
        const hasLifecycleRoot = lifecycleRoot !== null;
        // The message holding the title and body: the thread's root, or a reply
        // when a comment opened the thread. It is read before the mark lands, so
        // its revision guards the edit below against any newer one after it.
        let titled: MessageView | null = null;
        if (lifecycleRoot === existing.thread) {
          titled = root;
        } else if (
          lifecycleRoot !== null &&
          stamp !== null &&
          !stale &&
          // A verdict never retitles, so it has no use for the read.
          verdict === undefined
        ) {
          // A read the board refuses leaves the retitle to apply unguarded.
          try {
            titled = await readThreadMessage(input.board, lifecycleRoot);
          } catch (error) {
            if (!isRefusal(error)) throw error;
          }
        }

        // A deleted root takes no labels.
        if (!stale && !unchanged && root?.deleted !== true) {
          // A mark the board refuses (a root at its label cap, say) must not
          // cost the event its labels: they are then written on their own.
          let markRefused = false;
          if (stamp !== null) {
            try {
              await input.board.label(existing.thread, {
                set: marked,
                ...unsetting,
                ...(root !== null
                  ? { if: { [markLabel]: applied ?? null } }
                  : {}),
              });
            } catch (error) {
              if (!isRefusal(error)) throw error;
              markRefused = true;
            }
          }
          if (
            (stamp === null || markRefused) &&
            (Object.keys(labels).length > 0 || unset.length > 0)
          ) {
            try {
              await input.board.label(existing.thread, {
                set: labels,
                ...unsetting,
              });
            } catch (error) {
              // A verdict's reply says all its label does, so a thread that
              // takes no more labels must not cost it the reply.
              if (verdict === undefined || !isRefusal(error)) throw error;
            }
          }
        }

        // The issue itself was removed: what arrives for it later has nothing
        // to change and no thread to say it in.
        if (root?.deleted === true && lifecycleRoot === existing.thread) {
          return {
            mode: "import",
            eventId,
            messageId: existing.thread,
            channel: input.boardChannel ?? ev.channel,
          };
        }

        if (ev.createRoot) {
          // Pure retry of an already-imported lifecycle root -> idempotent no-op.
          if (hasLifecycleRoot) {
            return {
              mode: "import",
              eventId,
              messageId: existing.thread,
              channel: input.boardChannel ?? ev.channel,
            };
          }
          // An out-of-order comment created the thread before `opened` arrived;
          // post the lifecycle details as a reply rather than overwriting the comment.
          const imported = await input.board.syncImport({
            op: "post",
            from: input.syncKey,
            author: ev.author,
            re: existing.thread,
            text: rootText,
            labels,
            origin: {
              channel: ev.channel,
              thread: ev.thread,
              subthread: null,
              message: rootOriginMessage,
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

        let lastMessageId: string | null = existing.thread;

        // An event about something else still carries the title and body as they
        // are now. Its mark turns an older retitle away, so it applies the text
        // that retitle would have. Text that only adds to it (the first event's
        // own note, on a thread it opened) is already up to date.
        const outdated =
          input.carriesText === true &&
          stamp !== null &&
          titled !== null &&
          titled.text !== rootText &&
          !titled.text.startsWith(`${rootText}\n\n`);
        // A verdict with nothing to say has only labels to bring up to date.
        const restates = ev.reply === null && verdict === undefined;
        if (ev.retitled === true || restates || outdated) {
          if (hasLifecycleRoot) {
            // The lifecycle root is named by its own origin message: when a
            // comment arrived first it is a reply, and the thread's root is
            // that comment, which a retitle must never overwrite.
            // A redelivery from the same instant whose text the board already
            // holds would be an edit that changes nothing.
            const sameText = sameStamp && titled?.text === rootText;
            if (!stale && !sameText && titled?.deleted !== true) {
              const edited = await input.board.syncImport({
                op: "edit",
                from: input.syncKey,
                author: ev.author,
                origin: { thread: ev.thread, message: rootOriginMessage },
                text: rootText,
                // Only while no newer retitle has landed since the read.
                ...(stamp !== null && titled !== null
                  ? { revision: titled.revision }
                  : {}),
              });
              lastMessageId = edited.message ?? lastMessageId;
            }
          } else if (ev.reply === null) {
            const posted = await input.board.syncImport({
              op: "post",
              from: input.syncKey,
              author: ev.author,
              re: existing.thread,
              text: rootText,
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
            lastMessageId = posted.message;
          }
        }

        if (ev.reply !== null) {
          const imported = await input.board.syncImport({
            op: "post",
            from: input.syncKey,
            author: ev.author,
            re: existing.thread,
            text: ev.reply,
            labels: verdict?.replyLabels ?? labels,
            origin: {
              channel: ev.channel,
              thread: ev.thread,
              subthread: null,
              message: `lifecycle:${eventId}`,
              context: null,
            },
            id: eventId,
          });
          lastMessageId = imported.message;
        }

        return {
          mode: "import",
          eventId,
          messageId: lastMessageId,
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

      if (verdict !== undefined) {
        // A verdict with nothing to say doesn't open a thread.
        if (ev.reply === null) {
          return {
            mode: "import",
            eventId,
            messageId: null,
            channel: input.boardChannel,
          };
        }
        const opened = await input.board.syncImport({
          op: "post",
          from: input.syncKey,
          author: ev.author,
          channel: input.boardChannel,
          text: verdict.rootLabels === null ? ev.reply : rootText,
          labels: verdict.rootLabels ?? { ...verdict.replyLabels, ...marked },
          origin: {
            channel: ev.channel,
            thread: ev.thread,
            subthread: null,
            message:
              verdict.rootLabels === null
                ? `lifecycle:${eventId}`
                : rootOriginMessage,
            context: null,
          },
          id:
            verdict.rootLabels === null
              ? eventId
              : await boundEventId(`${input.eventId}:root`),
        });
        // With the subject's own root in place, the verdict lands as a reply.
        // The second run carries no root to open, so it can't come back here:
        // a board that doesn't find the thread yet takes the verdict's own text.
        if (verdict.rootLabels !== null && opened.message !== null) {
          return deliverSyncEvent({
            ...input,
            verdict: { ...verdict, rootLabels: null },
          });
        }
        return {
          mode: "import",
          eventId,
          messageId: opened.message,
          channel: input.boardChannel,
        };
      }

      const initialText =
        ev.reply && !ev.createRoot
          ? fitText(`${rootText}\n\n${ev.reply}`)
          : rootText;
      const imported = await input.board.syncImport({
        op: "post",
        from: input.syncKey,
        author: ev.author,
        channel: input.boardChannel,
        text: initialText,
        labels: marked,
        origin: {
          channel: ev.channel,
          thread: ev.thread,
          subthread: null,
          message: rootOriginMessage,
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
  /**
   * Ignore webhook events authored by GitHub bot accounts (default `false`).
   * Reviews count by their reviewer. CI results are never ignored: a run is
   * GitHub's verdict on the commit, whichever account pushed it, and a pull
   * request a bot opened needs its failures most.
   */
  ignoreBots?: boolean;
  /**
   * Ignore webhook events authored by this GitHub numeric user ID. CI results
   * are exempt, as they are from `ignoreBots`.
   */
  botUserId?: number;
  /**
   * Which completed workflow runs post a reply: `"failures"` (default) only
   * those that failed, `"all"` every one. A passing run still clears its
   * workflow's `github.checks.*` label either way.
   */
  ciReplies?: "failures" | "all";
  /** Auto-register `{ key: syncKey, platform: "github" }` in `"import"` mode (default `true`). */
  autoRegister?: boolean;
  /** Maximum accepted webhook body size in bytes (default `1_048_576` = 1 MiB). */
  maxBodyBytes?: number;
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

/** The event-specific half of a `DeliveryInput`. */
type EventDelivery = Pick<
  DeliveryInput,
  "eventId" | "event" | "updatedAt" | "verdict"
>;

/** What a review's reply opens with, by its state. */
function reviewHeadline(
  state: string,
  number: number,
  reviewer: string,
  actor: string,
): string {
  switch (state) {
    case "approved":
      return `Pull request #${number} approved by @${reviewer}`;
    case "changes_requested":
      return `Changes requested on pull request #${number} by @${reviewer}`;
    case "dismissed":
      return `Review of pull request #${number} by @${reviewer} dismissed by @${actor}`;
    default:
      return `Pull request #${number} reviewed by @${reviewer}`;
  }
}

/** A submitted or dismissed review as a reply in its pull request's thread. */
function reviewDelivery(input: {
  syncKey: string;
  repo: string;
  number: number;
  pull: Record<string, unknown>;
  review: Record<string, unknown>;
  state: string;
  actor: NormalizedAuthor;
  eventId: string;
}): EventDelivery {
  const { syncKey, repo, number, pull, review, state, actor } = input;
  const reviewer = parseGitHubAuthor(syncKey, review.user).author.handle;
  const reviewUrl = asNonEmptyString(review.html_url);
  const body = asNonEmptyString(review.body);
  // A comment is no verdict, so it leaves the last one standing.
  const decides =
    state === "approved" ||
    state === "changes_requested" ||
    state === "dismissed";
  const reviewId = asNumber(review.id);
  const pullUpdatedAt = usableStamp(asNonEmptyString(pull.updated_at));
  const merged =
    pull.merged === true || asNonEmptyString(pull.merged_at) !== null;

  return {
    eventId: input.eventId,
    event: {
      channel: `${syncKey}:${repo}`,
      thread: `${syncKey}:${repo}#${number}`,
      kind: "lifecycle",
      type: state === "dismissed" ? "review.dismissed" : "review.submitted",
      title: `#${number}: ${asNonEmptyString(pull.title) ?? `#${number}`}`,
      url: asNonEmptyString(pull.html_url),
      body: asString(pull.body),
      labels: decides ? { [REVIEW_LABEL]: state } : {},
      unset: [],
      reply: fitText(
        [
          reviewHeadline(state, number, reviewer, actor.handle),
          ...(reviewUrl === null ? [] : [`\n${reviewUrl}`]),
          ...(body === null ? [] : [`\n\n${body}`]),
        ].join(""),
      ),
      createRoot: false,
      author: actor,
    },
    updatedAt: decides ? asNonEmptyString(review.submitted_at) : null,
    verdict: {
      markLabel: REVIEW_MARK,
      replyLabels: {
        "github.repo": repo,
        "github.kind": "review",
        "github.number": String(number),
        ...(reviewId === null ? {} : { "github.review_id": String(reviewId) }),
        [REVIEW_LABEL]: state,
      },
      rootLabels: {
        "github.repo": repo,
        "github.kind": "pr",
        "github.number": String(number),
        "github.state": asNonEmptyString(pull.state) ?? "open",
        ...(merged ? { "github.merged": "true" } : {}),
        ...(pullUpdatedAt === null
          ? {}
          : { "github.lifecycle_updated_at": pullUpdatedAt }),
      },
    },
  };
}

/** A workflow as a label key names it: its file's name, which a rename of its title keeps. */
function workflowSlug(run: Record<string, unknown>): string {
  const path = asNonEmptyString(run.path)?.replace(/@.*$/, "");
  const file = path?.slice(path.lastIndexOf("/") + 1).replace(/\.ya?ml$/i, "");
  const slug = (file ?? asNonEmptyString(run.name) ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, LABEL_KEY_MAX - CHECKS_MARK_PREFIX.length);
  return slug.length > 0
    ? slug
    : `workflow-${String(asNumber(run.workflow_id) ?? "unknown")}`;
}

/**
 * The pull requests of this repository a run is still a verdict on, by number.
 * A run of a commit its pull request has moved past says nothing about it now.
 */
function currentPullNumbers(
  run: Record<string, unknown>,
  repository: Record<string, unknown>,
): number[] {
  const pulls: unknown[] = Array.isArray(run.pull_requests)
    ? run.pull_requests
    : [];
  const repoId = asNumber(repository.id);
  const numbers = new Set<number>();
  for (const pull of pulls) {
    if (!isRecord(pull)) continue;
    const number = asNumber(pull.number);
    const head = isRecord(pull.head) ? asNonEmptyString(pull.head.sha) : null;
    const base = isRecord(pull.base) ? pull.base : {};
    const baseRepoId = isRecord(base.repo) ? asNumber(base.repo.id) : null;
    if (number === null) continue;
    if (head !== null && head !== run.head_sha) continue;
    // A fork's run lists the pull request it has open upstream.
    if (repoId !== null && baseRepoId !== null && baseRepoId !== repoId) {
      continue;
    }
    numbers.add(number);
  }
  return [...numbers];
}

/** A completed workflow run as a verdict in one of its pull requests' threads. */
function workflowRunDelivery(input: {
  syncKey: string;
  repo: string;
  repoUrl: string;
  number: number;
  run: Record<string, unknown>;
  conclusion: string;
  replies: boolean;
  eventId: string;
}): EventDelivery {
  const { syncKey, repo, number, run, conclusion } = input;
  const slug = workflowSlug(run);
  const checkLabel = `${CHECKS_PREFIX}${slug}`;
  const failed = FAILED_CONCLUSIONS.has(conclusion);
  const passed = conclusion === "success";
  const name = asNonEmptyString(run.name) ?? slug;
  const sha = asNonEmptyString(run.head_sha);
  const runUrl = asNonEmptyString(run.html_url);
  const runId = asNumber(run.id);

  return {
    eventId: input.eventId,
    event: {
      channel: `${syncKey}:${repo}`,
      thread: `${syncKey}:${repo}#${number}`,
      kind: "lifecycle",
      type: failed ? "ci.failed" : passed ? "ci.passed" : "ci.completed",
      title: `#${number}`,
      url: `${input.repoUrl}/pull/${number}`,
      labels: failed ? { [checkLabel]: conclusion } : {},
      unset: passed ? [checkLabel] : [],
      reply: input.replies
        ? fitText(
            [
              `${name} concluded ${conclusion} on pull request #${number}`,
              ...(sha === null ? [] : [` at ${sha.slice(0, 7)}`]),
              ...(runUrl === null ? [] : [`\n${runUrl}`]),
            ].join(""),
          )
        : null,
      createRoot: false,
      author: parseGitHubAuthor(syncKey, GITHUB_ACTIONS_USER).author,
    },
    // A re-run keeps its run's id and creation time, but starts again.
    updatedAt:
      failed || passed
        ? (asNonEmptyString(run.run_started_at) ??
          asNonEmptyString(run.updated_at))
        : null,
    verdict: {
      markLabel: `${CHECKS_MARK_PREFIX}${slug}`,
      replyLabels: {
        "github.repo": repo,
        "github.kind": "workflow_run",
        "github.number": String(number),
        "github.checks": conclusion,
        ...(runId === null ? {} : { "github.run_id": String(runId) }),
        ...(sha === null ? {} : { "github.head_sha": sha }),
      },
      rootLabels: null,
    },
  };
}

/**
 * Creates a Cloudflare Worker `fetch` handler for GitHub Issues & PRs webhooks
 * (`ping`, `issues`, `issue_comment`, `pull_request`,
 * `pull_request_review_comment`, `pull_request_review`, `workflow_run`).
 *
 * Reviews and CI results are verdicts: replies in the pull request's own
 * thread, by the reviewer and by GitHub Actions.
 *
 * - A `submitted` or `dismissed` review replies with its verdict and body. The
 *   thread's `github.review` label is the newest verdict (`approved`,
 *   `changes_requested`, `dismissed`), not GitHub's merge decision over every
 *   reviewer. A `commented` review leaves it as it was, and one with no body is
 *   ignored: it only holds inline comments, which arrive on their own.
 * - A `completed` workflow run replies when it failed (see `ciReplies`), labeled
 *   `github.checks=<conclusion>`. The thread carries
 *   `github.checks.<workflow file>=<conclusion>` for each workflow whose latest
 *   run failed, until that workflow passes or a new commit is pushed; one
 *   workflow's pass never hides another's failure. A run for several pull
 *   requests lands in each one's thread. A run with no pull request at its
 *   commit is ignored, which includes those of forks: GitHub names none on them.
 *
 * In `"import"` mode each kind of verdict is ordered by its own mark
 * (`github.review_submitted_at`, `github.checks_at.<workflow file>`), never by
 * `github.lifecycle_updated_at`. So a late verdict can't make a newer pull
 * request event look stale, and an older review or run delivered late still
 * replies but doesn't change the label. In `"inbox"` mode events are queued as
 * they arrive, and ordering is up to whoever reads the inbox.
 *
 * When the board has no thread for the pull request yet, a review opens it with
 * the title and body it carries, then replies. A failed run knows only the
 * number, so its result opens the thread, as an early comment does, and the
 * pull request's details land as a reply when they arrive. A run that posts no
 * reply opens nothing.
 */
export function createGitHubWebhookHandler(
  options: GitHubWebhookHandlerOptions,
): WebhookFetchHandler {
  const mode = options.mode ?? "inbox";
  const ignoreBots = options.ignoreBots ?? false;
  const autoRegister = options.autoRegister ?? true;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_WEBHOOK_BODY_MAX_BYTES;
  const ciReplies = options.ciReplies ?? "failures";

  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return jsonResponse({ ok: false, error: "method_not_allowed" }, 405, {
        allow: "POST",
      });
    }

    const signature = request.headers.get("x-hub-signature-256");
    if (!hasValidGitHubSignatureFormat(signature)) {
      await request.body?.cancel().catch(() => undefined);
      return jsonResponse({ ok: false, error: "invalid_signature" }, 401);
    }

    const bodyRead = await readBoundedBody(request, maxBodyBytes);
    if (!bodyRead.ok) {
      return bodyRead.response;
    }

    const valid = await verifyGitHubSignature(
      options.secret,
      bodyRead.bytes,
      signature,
    );
    if (!valid) {
      return jsonResponse({ ok: false, error: "invalid_signature" }, 401);
    }

    const decoded = decodeUtf8JsonObject(bodyRead.bytes);
    if (!decoded.ok) {
      return decoded.response;
    }
    const parsed = decoded.value;

    const eventName = request.headers.get("x-github-event")?.trim() ?? "";
    if (eventName === "ping") {
      return jsonResponse({ ok: true, pong: true });
    }

    if (
      eventName !== "issues" &&
      eventName !== "issue_comment" &&
      eventName !== "pull_request" &&
      eventName !== "pull_request_review_comment" &&
      eventName !== "pull_request_review" &&
      eventName !== "workflow_run"
    ) {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "unsupported_event",
        event: eventName || null,
      });
    }

    // Guard against swapped X-GitHub-Event header delivering a comment or review payload under issues/pull_request
    if (
      (eventName === "issues" || eventName === "pull_request") &&
      (isRecord(parsed.comment) || isRecord(parsed.review))
    ) {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "mismatched_payload",
        event: eventName,
      });
    }

    const repo = extractGitHubRepo(parsed);
    if (repo === null) {
      return jsonResponse({ ok: false, error: "missing_repository" }, 400);
    }

    const mapped = resolveChannelMap(options.channelForRepo, repo, parsed);
    const delivery = await resolveDeliveryChannel(
      options.board,
      mapped,
      mode,
      (sync) => sync.connect?.connector === options.syncKey,
    );
    if (
      (mapped.configured || delivery.mode === "import") &&
      delivery.channel === null
    ) {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "unmapped_channel",
        repo,
      });
    }

    const action = asNonEmptyString(parsed.action) ?? "updated";
    const bodyHash = (await sha256Hex(bodyRead.bytes)).slice(0, 32);
    const externalChannel = `${options.syncKey}:${repo}`;

    if (eventName === "workflow_run") {
      const ignored = (reason: string): Response =>
        jsonResponse({
          ok: true,
          ignored: true,
          reason,
          event: eventName,
          action,
          repo,
        });
      if (action !== "completed") return ignored("unsupported_action");
      const run = isRecord(parsed.workflow_run) ? parsed.workflow_run : null;
      const conclusion = run ? asNonEmptyString(run.conclusion) : null;
      if (run === null || conclusion === null) {
        return jsonResponse({ ok: false, error: "missing_workflow_run" }, 400);
      }
      const replies = ciReplies === "all" || FAILED_CONCLUSIONS.has(conclusion);
      if (!replies && conclusion !== "success") {
        return ignored("inconclusive_run");
      }
      const repository = isRecord(parsed.repository) ? parsed.repository : {};
      const numbers = currentPullNumbers(run, repository);
      if (numbers.length === 0) return ignored("no_pull_request");

      const deliveries: (DeliveryResult & { number: number })[] = [];
      for (const number of numbers) {
        const delivered = await deliverOrRefuse({
          board: options.board,
          syncKey: options.syncKey,
          platform: "github",
          mode: delivery.mode,
          autoRegister,
          boardChannel: delivery.channel,
          raw: parsed,
          ...workflowRunDelivery({
            syncKey: options.syncKey,
            repo,
            repoUrl:
              asNonEmptyString(repository.html_url) ??
              `https://github.com/${repo}`,
            number,
            run,
            conclusion,
            replies,
            // One run is one event in each of its pull requests' threads.
            eventId: `${options.syncKey}:github:${eventName}:${action}:${number}:${bodyHash}`,
          }),
        });
        // GitHub redelivers the whole run, and what already landed dedupes.
        if (delivered instanceof Response) return delivered;
        deliveries.push({ number, ...delivered });
      }
      return jsonResponse({
        ok: true,
        event: eventName,
        action,
        repo,
        conclusion,
        deliveries,
      });
    }

    let event: NormalizedEvent;
    let eventId: string;
    let actorMeta: { author: NormalizedAuthor; userId: number | null };
    let importLabels: Record<string, string> | undefined;
    let updatedAt: string | null | undefined;
    let carriesText = false;
    let verdict: VerdictDelivery | undefined;

    if (eventName === "pull_request_review") {
      const review = isRecord(parsed.review) ? parsed.review : null;
      const pull = isRecord(parsed.pull_request) ? parsed.pull_request : null;
      const number = pull ? asNumber(pull.number) : null;
      if (review === null || pull === null || number === null) {
        return jsonResponse({ ok: false, error: "missing_review" }, 400);
      }
      if (action !== "submitted" && action !== "dismissed") {
        return jsonResponse({
          ok: true,
          ignored: true,
          reason: "unsupported_action",
          event: eventName,
          action,
          repo,
        });
      }

      // A dismissal is by whoever dismissed the review, not by its reviewer.
      actorMeta = parseGitHubAuthor(
        options.syncKey,
        action === "dismissed"
          ? (parsed.sender ?? review.user)
          : (review.user ?? parsed.sender),
      );
      if (
        (options.botUserId !== undefined &&
          actorMeta.userId === options.botUserId) ||
        (ignoreBots && actorMeta.author.isBot)
      ) {
        return jsonResponse({ ok: true, ignored: true, reason: "bot_event" });
      }

      const state =
        action === "dismissed"
          ? "dismissed"
          : (asNonEmptyString(review.state)?.toLowerCase() ?? "commented");
      if (state === "commented" && asNonEmptyString(review.body) === null) {
        return jsonResponse({
          ok: true,
          ignored: true,
          reason: "empty_review",
          event: eventName,
          action,
          repo,
        });
      }

      ({ event, eventId, updatedAt, verdict } = reviewDelivery({
        syncKey: options.syncKey,
        repo,
        number,
        pull,
        review,
        state,
        actor: actorMeta.author,
        eventId: `${options.syncKey}:github:${eventName}:${action}:${bodyHash}`,
      }));
    } else if (eventName === "issues" || eventName === "pull_request") {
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
        // The checks of the commits before a push say nothing about it.
        ...(action === "synchronize" ? { owns: [CHECKS_PREFIX] } : {}),
        author: actorMeta.author,
      };
      eventId = `${options.syncKey}:github:${eventName}:${action}:${bodyHash}`;
      importLabels = lifecycleLabels;
      updatedAt = asNonEmptyString(subject.updated_at);
      carriesText =
        asNonEmptyString(subject.title) !== null &&
        Object.hasOwn(subject, "body");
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
      // A path too long for a message's context keeps its end: the file's
      // name and line, which say more than the directories above them.
      const location = filePath
        ? line !== null
          ? `${filePath}:${line}`
          : filePath
        : null;
      const context =
        location !== null && location.length > ORIGIN_CONTEXT_MAX
          ? `…${location.slice(1 - ORIGIN_CONTEXT_MAX).toWellFormed()}`
          : location;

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

      eventId = `${options.syncKey}:github:${eventName}:${action}:${bodyHash}`;
      importLabels = {
        "github.repo": repo,
        "github.kind": isReview ? "review_comment" : "issue_comment",
        "github.number": String(parentNumber),
        "github.comment_id": String(commentId),
      };
      updatedAt = asNonEmptyString(comment.updated_at);
    }

    const delivered = await deliverOrRefuse({
      board: options.board,
      syncKey: options.syncKey,
      platform: "github",
      mode: delivery.mode,
      autoRegister,
      boardChannel: delivery.channel,
      eventId,
      event,
      raw: parsed,
      importLabels,
      updatedAt,
      carriesText,
      verdict,
    });
    if (delivered instanceof Response) return delivered;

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
  /**
   * Ignore all bot messages (`subtype === "bot_message"` or any `bot_id`).
   * Defaults to `true` when neither `botId` nor `botUserId` is specified;
   * defaults to `false` when `botId` or `botUserId` is specified so only
   * matching self-echoes are filtered unless `ignoreBots: true` is also set.
   */
  ignoreBots?: boolean;
  /** Ignore events authored by this Slack user ID (prevents echo loops). */
  botUserId?: string;
  /** Ignore events matching this Slack `bot_id` (prevents echo loops). */
  botId?: string;
  /** Replay window tolerance in seconds (default 300). */
  toleranceSeconds?: number;
  /** Optional clock override in ms for deterministic tests. */
  now?: () => number;
  /** Auto-register `{ key: syncKey, platform: "slack" }` in `"import"` mode (default `true`). */
  autoRegister?: boolean;
  /** Maximum accepted webhook body size in bytes (default `1_048_576` = 1 MiB). */
  maxBodyBytes?: number;
}

const ALLOWED_SLACK_MESSAGE_SUBTYPES = new Set([
  "file_share",
  "thread_broadcast",
]);

function recordMatchesBotFilter(
  candidate: Record<string, unknown>,
  options: SlackWebhookHandlerOptions,
  ignoreAllBots: boolean,
): boolean {
  const subtype = asNonEmptyString(candidate.subtype);
  const botId = asNonEmptyString(candidate.bot_id);
  const user = asNonEmptyString(candidate.user);

  if (options.botUserId && user === options.botUserId) return true;
  if (options.botId && botId === options.botId) return true;
  if (ignoreAllBots && (subtype === "bot_message" || botId !== null)) {
    return true;
  }
  return false;
}

function isSlackBotEvent(
  event: Record<string, unknown>,
  options: SlackWebhookHandlerOptions,
): boolean {
  const ignoreAllBots =
    options.ignoreBots ??
    (options.botId === undefined && options.botUserId === undefined);

  if (recordMatchesBotFilter(event, options, ignoreAllBots)) {
    return true;
  }
  if (
    isRecord(event.message) &&
    recordMatchesBotFilter(event.message, options, ignoreAllBots)
  ) {
    return true;
  }
  if (
    isRecord(event.previous_message) &&
    recordMatchesBotFilter(event.previous_message, options, ignoreAllBots)
  ) {
    return true;
  }
  return false;
}

function makeSlackAuthor(
  syncKey: string,
  userId: string,
  isBot = false,
): NormalizedAuthor {
  return {
    id: `${syncKey}:user:${userId}`,
    handle: userId.toLowerCase(),
    name: userId,
    avatar: null,
    isBot,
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
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_WEBHOOK_BODY_MAX_BYTES;

  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return jsonResponse({ ok: false, error: "method_not_allowed" }, 405, {
        allow: "POST",
      });
    }

    const timestamp = request.headers.get("x-slack-request-timestamp");
    const signature = request.headers.get("x-slack-signature");
    const verifyOpts = {
      nowMs: options.now?.(),
      toleranceSeconds: options.toleranceSeconds,
    };

    if (!hasValidSlackHeaders(timestamp, signature, verifyOpts)) {
      await request.body?.cancel().catch(() => undefined);
      return jsonResponse({ ok: false, error: "invalid_signature" }, 401);
    }

    const bodyRead = await readBoundedBody(request, maxBodyBytes);
    if (!bodyRead.ok) {
      return bodyRead.response;
    }

    const valid = await verifySlackSignature(
      options.signingSecret,
      bodyRead.bytes,
      timestamp,
      signature,
      verifyOpts,
    );
    if (!valid) {
      return jsonResponse({ ok: false, error: "invalid_signature" }, 401);
    }

    const decoded = decodeUtf8JsonObject(bodyRead.bytes);
    if (!decoded.ok) {
      return decoded.response;
    }
    const parsed = decoded.value;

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
    let reactionTargetPostId: string | undefined;
    let createEventId: string | undefined;
    let editOpensThread = false;
    let updatedAt: string | null = null;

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
        const userId =
          asNonEmptyString(edited.user) ??
          asNonEmptyString(edited.bot_id) ??
          "unknown";
        const isBot = asNonEmptyString(edited.bot_id) !== null;
        // Slack stamps an edit with `edited.ts`; a change without one (an
        // unfurl, say) carries no ordering and applies as it arrives.
        updatedAt = isRecord(edited.edited)
          ? asNonEmptyString(edited.edited.ts)
          : null;
        createEventId = `${options.syncKey}:slack:${slackChannelId}:${msgTs}`;
        // Slack gives up on a failed delivery within minutes. A message first
        // edited later than that has no create on its way, so its edit is about
        // one the board never took in, and doesn't bring it in now.
        editOpensThread =
          threadTs === msgTs &&
          updatedAt !== null &&
          Number(updatedAt) - Number(msgTs) <= SLACK_CREATE_RETRY_SECONDS;
        normalized = {
          channel: externalChannel,
          thread: `${options.syncKey}:${slackChannelId}:${threadTs}`,
          subthread: null,
          kind: "edited",
          message: msgTs,
          text: asString(edited.text) ?? "",
          author: makeSlackAuthor(options.syncKey, userId, isBot),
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
        if (
          subtype !== null &&
          subtype !== "bot_message" &&
          !ALLOWED_SLACK_MESSAGE_SUBTYPES.has(subtype)
        ) {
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
        const userId =
          asNonEmptyString(rawEvent.user) ??
          asNonEmptyString(rawEvent.bot_id) ??
          "unknown";
        const isBot =
          subtype === "bot_message" ||
          asNonEmptyString(rawEvent.bot_id) !== null;
        normalized = {
          channel: externalChannel,
          thread: `${options.syncKey}:${slackChannelId}:${threadTs}`,
          subthread: null,
          kind: "message",
          message: ts,
          isRoot: threadTs === ts,
          text: asString(rawEvent.text) ?? "",
          context: null,
          author: makeSlackAuthor(options.syncKey, userId, isBot),
        };
        // Key on channel + ts (not Slack's per-event event_id) so dual `message`
        // + `app_mention` deliveries for the same Slack post deduplicate cleanly.
        eventId = `${options.syncKey}:slack:${slackChannelId}:${ts}`;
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
      const reaction = asNonEmptyString(rawEvent.reaction);
      if (slackChannelId === null || itemTs === null || reaction === null) {
        return jsonResponse({ ok: false, error: "invalid_reaction" }, 400);
      }
      const emoji = slackReactionEmoji(reaction);
      if (emoji === null) {
        return jsonResponse({
          ok: true,
          ignored: true,
          reason: "unsupported_reaction",
        });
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
      reactionTargetPostId = `${options.syncKey}:slack:${slackChannelId}:${itemTs}`;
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
    const delivery = await resolveDeliveryChannel(
      options.board,
      mapped,
      mode,
      (sync) => {
        const slack = sync.slack;
        return (
          slack !== undefined &&
          slack.app === options.syncKey &&
          (slack.channel === slackChannelId || slack.name === slackChannelId)
        );
      },
    );
    if (
      (mapped.configured || delivery.mode === "import") &&
      delivery.channel === null
    ) {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "unmapped_channel",
        slackChannel: slackChannelId,
      });
    }

    const delivered = await deliverOrRefuse({
      board: options.board,
      syncKey: options.syncKey,
      platform: "slack",
      mode: delivery.mode,
      autoRegister,
      boardChannel: delivery.channel,
      eventId,
      event: normalized,
      raw: parsed,
      importLabels,
      reactionTargetPostId,
      updatedAt,
      createEventId,
      editOpensThread,
    });
    if (delivered instanceof Response) return delivered;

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
  /** Ignore events authored by Linear application/integration bot actors (default `false`). */
  ignoreBots?: boolean;
  /** Ignore events authored by this Linear actor/user ID (prevents echo loops). */
  botUserId?: string;
  /** Replay window tolerance in seconds for `webhookTimestamp` (default `300`). */
  toleranceSeconds?: number;
  /** Optional clock override in ms for deterministic tests. */
  now?: () => number;
  /** Auto-register `{ key: syncKey, platform: "linear" }` in `"import"` mode (default `true`). */
  autoRegister?: boolean;
  /** Maximum accepted webhook body size in bytes (default `1_048_576` = 1 MiB). */
  maxBodyBytes?: number;
}

function parseLinearAuthor(
  syncKey: string,
  payload: Record<string, unknown>,
  fallbackUser?: unknown,
): { author: NormalizedAuthor; actorId: string | null } {
  const actor = isRecord(payload.actor)
    ? payload.actor
    : isRecord(fallbackUser)
      ? fallbackUser
      : {};
  const rawId = asNonEmptyString(actor.id);
  const id = rawId ?? "unknown";
  const name =
    asNonEmptyString(actor.name) ?? asNonEmptyString(actor.email) ?? id;
  const email = asNonEmptyString(actor.email);
  const handle =
    asNonEmptyString(actor.displayName) ??
    (email ? (email.split("@")[0] ?? name) : name);
  const avatar = asNonEmptyString(actor.avatarUrl);
  // Linear names an actor's kind in `type` without fixing its casing: a
  // person is a user, and an integration or an OAuth client is not.
  const actorType = asNonEmptyString(actor.type)?.toLowerCase() ?? null;
  const isBot =
    actorType === "application" ||
    actorType === "integration" ||
    actorType === "oauthclient";

  return {
    actorId: rawId,
    author: {
      id: `${syncKey}:user:${id}`,
      handle,
      name,
      avatar,
      isBot,
    },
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
 * The key a team is mapped under. A record may name a team by its key or by its
 * id, and the key wins when both are there. A function is asked by the resolved
 * key alone: it has the payload to read an id from.
 */
function linearTeamMapKey(
  resolver: LinearWebhookHandlerOptions["channelForTeam"],
  teamKey: string,
  data: Record<string, unknown>,
): string {
  if (typeof resolver !== "object" || Object.hasOwn(resolver, teamKey)) {
    return teamKey;
  }
  const issue = isRecord(data.issue) ? data.issue : {};
  const ids = [data, issue].flatMap((subject) => [
    isRecord(subject.team) ? asNonEmptyString(subject.team.id) : null,
    asNonEmptyString(subject.teamId),
  ]);
  return (
    ids.find((id) => id !== null && Object.hasOwn(resolver, id)) ?? teamKey
  );
}

function isLinearTimestampFresh(
  webhookTimestamp: number | null,
  nowMs: number,
  toleranceSeconds: number,
): boolean {
  if (
    webhookTimestamp === null ||
    !Number.isFinite(nowMs) ||
    !Number.isFinite(toleranceSeconds) ||
    toleranceSeconds < 0
  ) {
    return false;
  }
  return Math.abs(nowMs - webhookTimestamp) <= toleranceSeconds * 1000;
}

/**
 * Creates a Cloudflare Worker `fetch` handler for Linear webhooks
 * (`Issue` and `Comment` for `create`/`update`/`remove`).
 */
export function createLinearWebhookHandler(
  options: LinearWebhookHandlerOptions,
): WebhookFetchHandler {
  const mode = options.mode ?? "inbox";
  const ignoreBots = options.ignoreBots ?? false;
  const autoRegister = options.autoRegister ?? true;
  const toleranceSeconds =
    options.toleranceSeconds ?? DEFAULT_LINEAR_TOLERANCE_SECONDS;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_WEBHOOK_BODY_MAX_BYTES;

  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return jsonResponse({ ok: false, error: "method_not_allowed" }, 405, {
        allow: "POST",
      });
    }

    const signature = request.headers.get("linear-signature");
    if (!hasValidLinearSignatureFormat(signature)) {
      await request.body?.cancel().catch(() => undefined);
      return jsonResponse({ ok: false, error: "invalid_signature" }, 401);
    }

    const bodyRead = await readBoundedBody(request, maxBodyBytes);
    if (!bodyRead.ok) {
      return bodyRead.response;
    }

    const valid = await verifyLinearSignature(
      options.secret,
      bodyRead.bytes,
      signature,
    );
    if (!valid) {
      return jsonResponse({ ok: false, error: "invalid_signature" }, 401);
    }

    const decoded = decodeUtf8JsonObject(bodyRead.bytes);
    if (!decoded.ok) {
      return decoded.response;
    }
    const parsed = decoded.value;

    const webhookTs = asNumber(parsed.webhookTimestamp);
    const nowMs = options.now?.() ?? Date.now();
    if (!isLinearTimestampFresh(webhookTs, nowMs, toleranceSeconds)) {
      return jsonResponse({ ok: false, error: "invalid_timestamp" }, 401);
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
    // `webhookTimestamp` says when this request was sent, not what happened:
    // the same event sent again under a new one keeps its id.
    const bodyHash = (
      await sha256Hex(JSON.stringify({ ...parsed, webhookTimestamp: null }))
    ).slice(0, 32);
    const externalChannel = `${options.syncKey}:${teamKey}`;

    let issueId: string | null;
    let normalized: NormalizedEvent;
    let eventId: string;
    let importLabels: Record<string, string>;
    let carriesText = false;

    if (entityType === "Issue") {
      issueId = asNonEmptyString(data.id);
      if (issueId === null) {
        return jsonResponse({ ok: false, error: "missing_issue_id" }, 400);
      }

      const actorMeta = parseLinearAuthor(
        options.syncKey,
        parsed,
        data.creator,
      );
      if (
        (options.botUserId !== undefined &&
          actorMeta.actorId === options.botUserId) ||
        (ignoreBots && actorMeta.author.isBot)
      ) {
        return jsonResponse({ ok: true, ignored: true, reason: "bot_event" });
      }

      const identifier = asNonEmptyString(data.identifier);
      const title = asNonEmptyString(data.title) ?? identifier ?? issueId;
      const url = asNonEmptyString(data.url) ?? asNonEmptyString(parsed.url);
      const description = asString(data.description);
      carriesText = asNonEmptyString(data.title) !== null;
      const stateObj = isRecord(data.state) ? data.state : null;
      const stateName = stateObj ? asNonEmptyString(stateObj.name) : null;

      // Key thread globally on issueId (without teamKey) so moving an issue
      // between Linear teams preserves thread continuity.
      const externalThread = `${options.syncKey}:issue:${issueId}`;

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
          // Match the root origin.message created on Issue `create`.
          message: `root:${externalThread}`,
        };
      } else {
        const updatedFrom = isRecord(parsed.updatedFrom)
          ? parsed.updatedFrom
          : null;
        const stateChanged =
          action === "update" &&
          updatedFrom !== null &&
          (Object.hasOwn(updatedFrom, "stateId") ||
            Object.hasOwn(updatedFrom, "state"));
        const textChanged =
          action === "update" &&
          (updatedFrom === null ||
            Object.hasOwn(updatedFrom, "title") ||
            Object.hasOwn(updatedFrom, "description"));

        const replyText =
          action === "update" && stateChanged && stateName
            ? `Linear issue ${identifier ?? issueId} updated (state: ${stateName})`
            : null;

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
          reply: replyText,
          createRoot: action === "create",
          ...(textChanged ? { retitled: true } : {}),
          author: actorMeta.author,
        };
      }

      eventId = `${options.syncKey}:linear:issue:${action}:${bodyHash}`;
      importLabels = issueLabels;
    } else {
      // Comment
      const commentId = asNonEmptyString(data.id);
      const nestedIssue = isRecord(data.issue) ? data.issue : null;
      issueId =
        asNonEmptyString(data.issueId) ??
        (nestedIssue ? asNonEmptyString(nestedIssue.id) : null);
      if (commentId === null) {
        return jsonResponse({ ok: false, error: "missing_comment_ids" }, 400);
      }
      // Linear also comments on project updates, documents and initiative
      // updates. Such a comment has no issue thread to land in, and it is
      // acknowledged: anything but a 200 has Linear send it again.
      if (issueId === null) {
        return jsonResponse({
          ok: true,
          ignored: true,
          reason: "unsupported_comment_parent",
        });
      }

      const actorMeta = parseLinearAuthor(options.syncKey, parsed, data.user);
      if (
        (options.botUserId !== undefined &&
          actorMeta.actorId === options.botUserId) ||
        (ignoreBots && actorMeta.author.isBot)
      ) {
        return jsonResponse({ ok: true, ignored: true, reason: "bot_event" });
      }

      const body = asString(data.body) ?? "";
      const externalThread = `${options.syncKey}:issue:${issueId}`;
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
          author: actorMeta.author,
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
          author: actorMeta.author,
        };
      }

      eventId = `${options.syncKey}:linear:comment:${action}:${bodyHash}`;
      importLabels = {
        "linear.team": teamKey,
        "linear.issue_id": issueId,
        "linear.comment_id": commentId,
      };
    }

    const mapped = resolveChannelMap(
      options.channelForTeam,
      linearTeamMapKey(options.channelForTeam, teamKey, data),
      parsed,
    );
    const delivery = await resolveDeliveryChannel(
      options.board,
      mapped,
      mode,
      (sync) => sync.connect?.connector === options.syncKey,
    );
    if (
      (mapped.configured || delivery.mode === "import") &&
      delivery.channel === null
    ) {
      let allowExistingSyncedThread = false;
      if (delivery.mode === "import") {
        const existing = await options.board.syncFind({
          thread: normalized.thread,
        });
        allowExistingSyncedThread = existing.thread !== null;
      }
      if (!allowExistingSyncedThread) {
        return jsonResponse({
          ok: true,
          ignored: true,
          reason: "unmapped_channel",
          team: teamKey,
        });
      }
    }

    const delivered = await deliverOrRefuse({
      board: options.board,
      syncKey: options.syncKey,
      platform: "linear",
      mode: delivery.mode,
      autoRegister,
      boardChannel: delivery.channel,
      eventId,
      event: normalized,
      raw: parsed,
      importLabels,
      updatedAt: asNonEmptyString(data.updatedAt),
      carriesText,
    });
    if (delivered instanceof Response) return delivered;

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
 * Batch-registers configured import-mode sync keys per `Board` before routing,
 * and returns `null` for non-matching paths or unconfigured routes so it
 * composes directly inside any Worker `fetch()` handler.
 */
export function createSyncWebhookRouter(
  options: SyncWebhookRouterOptions,
): SyncWebhookRouter {
  const basePath = normalizeBasePath(options.basePath);
  const routes = new Map<string, WebhookFetchHandler>();
  const batchRegistrations = new Map<Board, SyncEntrySpec[]>();

  const collectRegistration = (
    board: Board,
    spec: SyncEntrySpec,
    mode: SyncDeliveryMode | undefined,
    autoRegister: boolean | undefined,
  ): void => {
    if (mode !== "import" || autoRegister === false) return;
    const list = batchRegistrations.get(board) ?? [];
    list.push(spec);
    batchRegistrations.set(board, list);
  };

  if (options.github) {
    if (typeof options.github !== "function") {
      collectRegistration(
        options.github.board,
        { key: options.github.syncKey, platform: "github" },
        options.github.mode,
        options.github.autoRegister,
      );
    }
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
    if (typeof options.slack !== "function") {
      collectRegistration(
        options.slack.board,
        { key: options.slack.syncKey, platform: "slack" },
        options.slack.mode,
        options.slack.autoRegister,
      );
    }
    routes.set(
      `${basePath}/slack`,
      typeof options.slack === "function"
        ? options.slack
        : createSlackWebhookHandler(options.slack),
    );
  }
  if (options.linear) {
    if (typeof options.linear !== "function") {
      collectRegistration(
        options.linear.board,
        { key: options.linear.syncKey, platform: "linear" },
        options.linear.mode,
        options.linear.autoRegister,
      );
    }
    routes.set(
      `${basePath}/linear`,
      typeof options.linear === "function"
        ? options.linear
        : createLinearWebhookHandler(options.linear),
    );
  }

  let registeredBatch = false;

  return async (request: Request): Promise<Response | null> => {
    const pathname = normalizePathname(new URL(request.url).pathname);
    const handler = routes.get(pathname);
    if (!handler) {
      return null;
    }
    if (!registeredBatch && batchRegistrations.size > 0) {
      for (const [targetBoard, specs] of batchRegistrations) {
        await ensureSyncEntriesRegistered(targetBoard, specs);
      }
      registeredBatch = true;
    }
    return handler(request);
  };
}
