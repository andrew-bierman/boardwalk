/**
 * GitHub Projects v2 bidirectional sync adapter for Cloudflare Workers (`workerd`).
 *
 * Uses Web `fetch` for GitHub's GraphQL API and Web Crypto (`verifyGitHubSignature`)
 * for inbound `projects_v2_item` webhooks — zero Node-only dependencies.
 */

import {
  BoardError,
  HttpError,
  type Board,
  type MessageView,
  type TaskView,
} from "@vercel/board";
import {
  hasValidGitHubSignatureFormat,
  sha256Hex,
  verifyGitHubSignature,
} from "./crypto.ts";
import {
  DEFAULT_WEBHOOK_BODY_MAX_BYTES,
  decodeUtf8JsonObject,
  isRecord,
  jsonResponse,
  readBoundedBody,
} from "./http.ts";

const DEFAULT_GITHUB_GRAPHQL_ENDPOINT = "https://api.github.com/graphql";
const DEFAULT_STATUS_FIELD_NAME = "Status";
const DEFAULT_USER_AGENT = "boardwalk-cf";
const DEFAULT_TIMEOUT_MS = 10_000;
const TASK_WORD_MAX = 1_000;
/** How often a webhook reads its task again after a newer one got in first. */
const MARK_RUNS_MAX = 4;
const HEADER_CONTROL_CHARS = /[\r\n]/;

export const DEFAULT_OUTBOUND_ITEM_ID_LABEL = "github.project_item_id";
export const DEFAULT_INBOUND_ITEM_ID_LABEL = "gh_project_item";
export const DEFAULT_PROJECT_STATUS_LABEL = "github.project_status";
/**
 * Where a task keeps the `updated_at` of the last project item webhook applied
 * to it, so an older or repeated delivery can't undo what came after.
 */
export const PROJECT_ITEM_UPDATED_LABEL = "github.project_item_updated_at";

/** Boardwalk task states mapped to GitHub Projects v2 Status options. */
export type BoardwalkTaskState =
  "ready" | "waiting" | "claimed" | "blocked" | "completed" | "canceled";

/** Bidirectional mapping between Boardwalk task states and GitHub Project Status names. */
export type ProjectStatusMapping = Record<BoardwalkTaskState, string> & {
  /** Optional outbound mapping for `failed` tasks. */
  failed?: string;
};

export const DEFAULT_PROJECT_STATUS_MAPPING: Readonly<
  Record<BoardwalkTaskState, string>
> = {
  ready: "Todo",
  waiting: "Backlog",
  claimed: "In Progress",
  blocked: "Blocked",
  completed: "Done",
  canceled: "Canceled",
};

const MAPPED_STATES: readonly BoardwalkTaskState[] = [
  "ready",
  "waiting",
  "claimed",
  "blocked",
  "completed",
  "canceled",
];

/**
 * Merges defined caller overrides onto `DEFAULT_PROJECT_STATUS_MAPPING`.
 * Explicit `undefined` values in `overrides` are ignored so defaults stay intact.
 */
export function resolveProjectStatusMapping(
  overrides?: Partial<ProjectStatusMapping>,
): ProjectStatusMapping {
  const merged: ProjectStatusMapping = {
    ...DEFAULT_PROJECT_STATUS_MAPPING,
  };
  if (!overrides) return merged;

  for (const state of MAPPED_STATES) {
    const value = overrides[state];
    if (value !== undefined) {
      merged[state] = value;
    }
  }
  if (overrides.failed !== undefined) {
    merged.failed = overrides.failed;
  }
  return merged;
}

/** Maps a Boardwalk `TaskView["state"]` to its GitHub Projects v2 Status option name. */
export function taskStateToProjectStatus(
  state: TaskView["state"],
  mapping?: Partial<ProjectStatusMapping>,
): string | null {
  const resolved = resolveProjectStatusMapping(mapping);
  if (state === "failed") {
    const mapped = resolved.failed?.trim();
    return mapped && mapped.length > 0 ? mapped : null;
  }
  const value = resolved[state]?.trim();
  return value && value.length > 0 ? value : null;
}

/**
 * Maps a GitHub Projects v2 Status single-select option name back to a
 * Boardwalk task state using case-insensitive comparison.
 */
export function projectStatusToTaskState(
  statusName: string,
  mapping?: Partial<ProjectStatusMapping>,
): BoardwalkTaskState | null {
  const needle = statusName.trim().toLowerCase();
  if (needle.length === 0) return null;
  const resolved = resolveProjectStatusMapping(mapping);
  for (const state of MAPPED_STATES) {
    if (resolved[state].trim().toLowerCase() === needle) {
      return state;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// GraphQL Client
// ---------------------------------------------------------------------------

export interface GitHubGraphQLErrorEntry {
  message: string;
  type?: string;
  path?: readonly (string | number)[];
}

/**
 * Typed error raised when GitHub's GraphQL API returns a non-2xx HTTP response
 * or an `errors` payload. Auth tokens are redacted defensively from messages.
 */
export class GitHubGraphQLError extends Error {
  readonly status: number;
  readonly errors: readonly GitHubGraphQLErrorEntry[];
  /** How long to wait before retrying, when GitHub's headers ask for one. */
  declare readonly retryAfterMs?: number;

  constructor(
    message: string,
    status: number,
    errors: readonly GitHubGraphQLErrorEntry[] = [],
    retryAfterMs?: number,
  ) {
    super(message);
    this.name = "GitHubGraphQLError";
    this.status = status;
    this.errors = errors;
    if (retryAfterMs !== undefined) {
      this.retryAfterMs = retryAfterMs;
    }
  }
}

export interface ProjectStatusOption {
  id: string;
  name: string;
}

export interface ProjectStatusField {
  projectId: string;
  fieldId: string;
  fieldName: string;
  options: ProjectStatusOption[];
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface GitHubProjectsClientOptions {
  /** GitHub token (PAT or GitHub App installation token with `project` scope). */
  token: string;
  /** Override GraphQL HTTPS endpoint (default `https://api.github.com/graphql`). */
  endpoint?: string;
  /** Override Web `fetch` implementation (useful for tests or custom proxies). */
  fetch?: FetchLike;
  /** Custom `User-Agent` header (default `"boardwalk-cf"`). */
  userAgent?: string;
  /** Request timeout in milliseconds (default `10_000`). */
  timeoutMs?: number;
}

interface RawGraphQLError {
  message?: unknown;
  type?: unknown;
  path?: unknown;
}

interface RawGraphQLResponse<T> {
  data?: T;
  errors?: RawGraphQLError[];
  message?: unknown;
}

const FETCH_PROJECT_STATUS_FIELD_QUERY = `
query FetchProjectStatusField($projectId: ID!) {
  node(id: $projectId) {
    ... on ProjectV2 {
      id
      fields(first: 100) {
        nodes {
          __typename
          ... on ProjectV2SingleSelectField {
            id
            name
            options {
              id
              name
            }
          }
        }
      }
    }
  }
}
`.trim();

const ADD_PROJECT_ITEM_MUTATION = `
mutation AddProjectV2Item($projectId: ID!, $contentId: ID!) {
  addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) {
    item {
      id
    }
  }
}
`.trim();

const UPDATE_PROJECT_ITEM_STATUS_MUTATION = `
mutation UpdateProjectV2ItemStatus(
  $projectId: ID!
  $itemId: ID!
  $fieldId: ID!
  $singleSelectOptionId: String!
) {
  updateProjectV2ItemFieldValue(
    input: {
      projectId: $projectId
      itemId: $itemId
      fieldId: $fieldId
      value: { singleSelectOptionId: $singleSelectOptionId }
    }
  ) {
    projectV2Item {
      id
    }
  }
}
`.trim();

function redactSecret(text: string, secret: string): string {
  if (secret.length === 0) return text;
  return text.split(secret).join("[REDACTED]");
}

function validateEndpoint(endpoint: string): string {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error("GitHubProjectsClient endpoint must be a valid HTTPS URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("GitHubProjectsClient endpoint must use https:");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(
      "GitHubProjectsClient endpoint must not contain embedded credentials",
    );
  }
  return parsed.toString();
}

function parseRetryAfterHeader(
  value: string | null,
  nowMs: number,
): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.round(seconds * 1000);
    }
    return undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isFinite(dateMs)) return undefined;
  return Math.max(0, dateMs - nowMs);
}

function parseRateLimitResetHeader(
  value: string | null,
  nowMs: number,
): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.max(0, Math.round(seconds * 1000 - nowMs));
}

function parseRetryAfterMs(
  headers: Headers,
  nowMs = Date.now(),
): number | undefined {
  const retryAfter = parseRetryAfterHeader(headers.get("retry-after"), nowMs);
  if (retryAfter !== undefined) return retryAfter;
  // GitHub sends x-ratelimit-reset on ordinary responses too, so it only
  // names a wait when the remaining quota is exhausted.
  if (headers.get("x-ratelimit-remaining")?.trim() !== "0") {
    return undefined;
  }
  return parseRateLimitResetHeader(headers.get("x-ratelimit-reset"), nowMs);
}

function normalizeGraphQLErrors(
  raw: readonly RawGraphQLError[] | undefined,
  token: string,
): GitHubGraphQLErrorEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: GitHubGraphQLErrorEntry[] = [];
  for (const item of raw) {
    const message =
      typeof item.message === "string"
        ? redactSecret(item.message, token)
        : "Unknown GraphQL error";
    const entry: GitHubGraphQLErrorEntry = { message };
    if (typeof item.type === "string") {
      entry.type = item.type;
    }
    if (
      Array.isArray(item.path) &&
      item.path.every(
        (segment: unknown) =>
          typeof segment === "string" || typeof segment === "number",
      )
    ) {
      entry.path = item.path as (string | number)[];
    }
    entries.push(entry);
  }
  return entries;
}

/**
 * Lightweight Cloudflare Workers-native GitHub Projects v2 GraphQL client.
 */
export class GitHubProjectsClient {
  readonly #token: string;
  readonly #endpoint: string;
  readonly #fetch: FetchLike;
  readonly #userAgent: string;
  readonly #timeoutMs: number;

  constructor(options: GitHubProjectsClientOptions) {
    if (HEADER_CONTROL_CHARS.test(options.token)) {
      throw new Error(
        "GitHubProjectsClient token must not contain CR or LF characters",
      );
    }
    const token = options.token.trim();
    if (token.length === 0) {
      throw new Error("GitHubProjectsClient requires a non-empty token");
    }

    const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    if (HEADER_CONTROL_CHARS.test(userAgent)) {
      throw new Error(
        "GitHubProjectsClient userAgent must not contain CR or LF characters",
      );
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error(
        "GitHubProjectsClient timeoutMs must be a positive finite number",
      );
    }

    this.#token = token;
    this.#endpoint = validateEndpoint(
      options.endpoint ?? DEFAULT_GITHUB_GRAPHQL_ENDPOINT,
    );
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#userAgent = userAgent;
    this.#timeoutMs = timeoutMs;
  }

  async #execute<T>(
    query: string,
    variables: Record<string, unknown>,
  ): Promise<T> {
    const response = await this.#fetch(this.#endpoint, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(this.#timeoutMs),
      headers: {
        authorization: `Bearer ${this.#token}`,
        "content-type": "application/json",
        accept: "application/vnd.github+json",
        "user-agent": this.#userAgent,
      },
      body: JSON.stringify({ query, variables }),
    });

    const rawText = await response.text();
    let parsed: RawGraphQLResponse<T> | null = null;
    if (rawText.length > 0) {
      try {
        const candidate = JSON.parse(rawText) as unknown;
        if (isRecord(candidate)) {
          parsed = candidate as RawGraphQLResponse<T>;
        }
      } catch {
        parsed = null;
      }
    }

    const errors = normalizeGraphQLErrors(parsed?.errors, this.#token);
    const retryAfterMs = parseRetryAfterMs(response.headers);

    if (!response.ok) {
      const topMessage =
        errors.length > 0
          ? errors.map((entry) => entry.message).join("; ")
          : typeof parsed?.message === "string"
            ? redactSecret(parsed.message, this.#token)
            : `GitHub GraphQL request failed with HTTP ${response.status}`;
      throw new GitHubGraphQLError(
        topMessage,
        response.status,
        errors,
        retryAfterMs,
      );
    }

    if (errors.length > 0) {
      throw new GitHubGraphQLError(
        errors.map((entry) => entry.message).join("; "),
        response.status,
        errors,
        retryAfterMs,
      );
    }

    // A `data` of null with no error beside it is no answer either: handing it
    // on would fail later as a bare TypeError instead of this typed error.
    if (parsed === null || !isRecord(parsed.data)) {
      throw new GitHubGraphQLError(
        "GitHub GraphQL response did not include a data object",
        response.status,
        [],
        retryAfterMs,
      );
    }

    return parsed.data;
  }

  /**
   * Queries `node(id: $projectId)` for a `ProjectV2`'s `Status`
   * (`ProjectV2SingleSelectField`) field ID and `{ id, name }` options.
   */
  async fetchProjectStatusField(
    projectId: string,
    options?: { statusFieldName?: string },
  ): Promise<ProjectStatusField> {
    const targetName = (
      options?.statusFieldName ?? DEFAULT_STATUS_FIELD_NAME
    ).trim();

    interface FieldNode {
      __typename?: string;
      id?: string;
      name?: string;
      options?: Array<{ id?: string; name?: string }>;
    }
    interface QueryData {
      node?: {
        id?: string;
        fields?: {
          nodes?: Array<FieldNode | null>;
        };
      } | null;
    }

    const data = await this.#execute<QueryData>(
      FETCH_PROJECT_STATUS_FIELD_QUERY,
      { projectId },
    );

    const nodes = data.node?.fields?.nodes;
    if (!data.node || !Array.isArray(nodes)) {
      throw new GitHubGraphQLError(
        `GitHub ProjectV2 node not found: ${projectId}`,
        404,
      );
    }

    const singleSelectFields = nodes.filter(
      (node): node is FieldNode =>
        node !== null &&
        typeof node === "object" &&
        typeof node.id === "string" &&
        typeof node.name === "string" &&
        Array.isArray(node.options) &&
        (node.__typename === undefined ||
          node.__typename === "ProjectV2SingleSelectField"),
    );

    const match =
      singleSelectFields.find((field) => field.name === targetName) ??
      singleSelectFields.find(
        (field) =>
          field.name?.trim().toLowerCase() === targetName.toLowerCase(),
      );

    if (!match || !match.id || !match.name || !match.options) {
      throw new GitHubGraphQLError(
        `Single-select field "${targetName}" not found on GitHub Project ${projectId}`,
        404,
      );
    }

    const fieldOptions: ProjectStatusOption[] = [];
    for (const opt of match.options) {
      if (typeof opt.id === "string" && typeof opt.name === "string") {
        fieldOptions.push({ id: opt.id, name: opt.name });
      }
    }

    return {
      projectId: data.node.id ?? projectId,
      fieldId: match.id,
      fieldName: match.name,
      options: fieldOptions,
    };
  }

  /**
   * Executes `addProjectV2ItemById` to attach an Issue or PullRequest node to a
   * GitHub Project v2, returning `{ itemId }`.
   */
  async addProjectItem(
    projectId: string,
    contentId: string,
  ): Promise<{ itemId: string }> {
    interface MutationData {
      addProjectV2ItemById?: {
        item?: { id?: string } | null;
      } | null;
    }
    const data = await this.#execute<MutationData>(ADD_PROJECT_ITEM_MUTATION, {
      projectId,
      contentId,
    });
    const itemId = data.addProjectV2ItemById?.item?.id;
    if (typeof itemId !== "string" || itemId.length === 0) {
      throw new GitHubGraphQLError(
        "addProjectV2ItemById did not return an item id",
        502,
      );
    }
    return { itemId };
  }

  /**
   * Executes `updateProjectV2ItemFieldValue` to move a project item to the
   * specified single-select Status option.
   */
  async updateProjectItemStatus(
    projectId: string,
    itemId: string,
    fieldId: string,
    singleSelectOptionId: string,
  ): Promise<{ itemId: string }> {
    interface MutationData {
      updateProjectV2ItemFieldValue?: {
        projectV2Item?: { id?: string } | null;
      } | null;
    }
    const data = await this.#execute<MutationData>(
      UPDATE_PROJECT_ITEM_STATUS_MUTATION,
      {
        projectId,
        itemId,
        fieldId,
        singleSelectOptionId,
      },
    );
    const updatedId = data.updateProjectV2ItemFieldValue?.projectV2Item?.id;
    if (typeof updatedId !== "string" || updatedId.length === 0) {
      throw new GitHubGraphQLError(
        "updateProjectV2ItemFieldValue did not return a projectV2Item id",
        502,
      );
    }
    return { itemId: updatedId };
  }
}

// ---------------------------------------------------------------------------
// Outbound Sync: Boardwalk Task -> GitHub Projects v2
// ---------------------------------------------------------------------------

export interface SyncTaskToGitHubProjectOptions {
  client: GitHubProjectsClient;
  projectId: string;
  task: TaskView;
  /** Optional root message labels checked for an existing project item ID. */
  labels?: Readonly<Record<string, string>>;
  /** Existing GitHub ProjectV2Item node ID (overrides label lookup). */
  itemId?: string;
  /** GitHub Issue or PullRequest GraphQL node ID (used when item must be added). */
  contentId?: string;
  /** Label key storing the project item ID (default `"github.project_item_id"`). */
  itemIdLabel?: string;
  /** Status field name on the project (default `"Status"`). */
  statusFieldName?: string;
  /** Pre-fetched status field metadata to skip the `fetchProjectStatusField` query. */
  statusField?: ProjectStatusField;
  /** Custom Boardwalk state -> GitHub Status option mapping. */
  statusMapping?: Partial<ProjectStatusMapping>;
  /** Optional board + task root message ID to store newly created `itemId` as a label. */
  board?: Board;
  messageId?: string;
}

export interface SyncTaskToGitHubProjectResult {
  itemId: string;
  added: boolean;
  statusName: string | null;
  optionId: string | null;
  updated: boolean;
}

/**
 * Syncs a Boardwalk task's state to a GitHub Projects v2 item:
 * adds the item via `addProjectV2ItemById` if not yet present, resolves the
 * target single-select Status option, and updates the Status field.
 */
export async function syncTaskToGitHubProject(
  options: SyncTaskToGitHubProjectOptions,
): Promise<SyncTaskToGitHubProjectResult> {
  const itemIdLabel = options.itemIdLabel ?? DEFAULT_OUTBOUND_ITEM_ID_LABEL;
  const labelItemId =
    options.labels?.[itemIdLabel] ??
    (options.itemIdLabel === undefined
      ? options.labels?.[DEFAULT_INBOUND_ITEM_ID_LABEL]
      : undefined);

  let itemId = options.itemId?.trim() || labelItemId?.trim() || "";
  let added = false;

  if (itemId.length === 0) {
    const contentId = options.contentId?.trim() ?? "";
    if (contentId.length === 0) {
      throw new Error(
        `syncTaskToGitHubProject requires either itemId, a "${itemIdLabel}" label, or contentId`,
      );
    }
    const created = await options.client.addProjectItem(
      options.projectId,
      contentId,
    );
    itemId = created.itemId;
    added = true;

    if (options.board && options.messageId) {
      await options.board.label(options.messageId, {
        set: { [itemIdLabel]: itemId },
      });
    }
  }

  const targetStatusName = taskStateToProjectStatus(
    options.task.state,
    options.statusMapping,
  );
  if (targetStatusName === null) {
    return {
      itemId,
      added,
      statusName: null,
      optionId: null,
      updated: false,
    };
  }

  const statusField =
    options.statusField ??
    (await options.client.fetchProjectStatusField(options.projectId, {
      statusFieldName: options.statusFieldName,
    }));

  const normalizedTarget = targetStatusName.trim().toLowerCase();
  const matchedOption = statusField.options.find(
    (option) => option.name.trim().toLowerCase() === normalizedTarget,
  );

  if (!matchedOption) {
    const available = statusField.options.map((opt) => opt.name).join(", ");
    throw new GitHubGraphQLError(
      `Status option "${targetStatusName}" not found on field "${statusField.fieldName}" (available: ${available || "none"})`,
      422,
    );
  }

  await options.client.updateProjectItemStatus(
    options.projectId,
    itemId,
    statusField.fieldId,
    matchedOption.id,
  );

  return {
    itemId,
    added,
    statusName: matchedOption.name,
    optionId: matchedOption.id,
    updated: true,
  };
}

// ---------------------------------------------------------------------------
// Inbound Webhook Handler: GitHub Projects v2 -> Boardwalk
// ---------------------------------------------------------------------------

export type ProjectsV2ItemAction =
  | "created"
  | "edited"
  | "deleted"
  | "archived"
  | "restored"
  | "converted"
  | "reordered";

const SUPPORTED_ITEM_ACTIONS: ReadonlySet<string> =
  new Set<ProjectsV2ItemAction>([
    "created",
    "edited",
    "deleted",
    "archived",
    "restored",
    "converted",
    "reordered",
  ]);

export interface GitHubProjectsV2ItemPayload {
  node_id: string;
  project_node_id: string;
  content_node_id?: string | null;
  content_type?: string | null;
  archived_at?: string | null;
  /** When GitHub says the item last changed, as the webhook carried it. */
  updated_at?: string | null;
}

export interface GitHubProjectsFieldValueChange {
  field_node_id?: string;
  field_type?: string;
  field_name?: string;
  from?: { id?: string; name?: string } | string | null;
  to?: { id?: string; name?: string } | string | null;
}

export interface GitHubProjectsV2ItemWebhookPayload {
  action: ProjectsV2ItemAction;
  projects_v2_item: GitHubProjectsV2ItemPayload;
  changes?: {
    field_value?: GitHubProjectsFieldValueChange;
  };
  sender?: {
    login?: string;
  };
}

export type BoardwalkTaskTransition =
  | "blockTask"
  | "unblockTask"
  | "reopenTask"
  | "cancelTask"
  | "completeTask"
  | "labelOnly"
  | "none";

export interface GitHubProjectsWebhookOptions {
  secret: string;
  board: Board;
  /** Optional expected GitHub ProjectV2 `node_id`; events from other projects are ignored. */
  projectId?: string;
  /** Status field name to watch on `edited` events (default `"Status"`, case-insensitive). */
  statusFieldName?: string;
  /** Optional GitHub ProjectV2SingleSelectField `node_id` matching `changes.field_value.field_node_id`. */
  statusFieldId?: string;
  /** Custom Boardwalk task state <-> GitHub Status option mapping. */
  statusMapping?: Partial<ProjectStatusMapping>;
  /**
   * Label key used to locate Boardwalk tasks by project item `node_id`
   * (default `"gh_project_item"`; also checks `"github.project_item_id"` if unset).
   */
  itemIdLabel?: string;
  /** Optional Boardwalk channel filter for label-based task lookups. */
  taskChannel?: string;
  /**
   * Custom resolver mapping a `projects_v2_item` payload to a Boardwalk task
   * root `MessageView` or message ID.
   */
  resolveTask?: (
    item: GitHubProjectsV2ItemPayload,
    payload: GitHubProjectsV2ItemWebhookPayload,
  ) => Promise<MessageView | string | null> | MessageView | string | null;
  /** Optional channel where item creation/archival/lifecycle events are posted. */
  logChannel?: string;
  /** Label key updated on the task with the latest GitHub status name (default `"github.project_status"`, `null` to disable). */
  statusLabel?: string | null;
  /** Whether to post a thread reply comment on status transitions (default `true`). */
  postTransitionComment?: boolean;
  /** Optional GitHub login (e.g. automation bot) whose webhook events are ignored to prevent sync echo loops. */
  botLogin?: string;
  /** Additional GitHub sender logins ignored to prevent sync echo loops. */
  ignoreSenders?: readonly string[];
  /** Maximum accepted webhook body size in bytes (default `1_048_576` = 1 MiB). */
  maxBodyBytes?: number;
}

function truncateTaskWord(text: string): string {
  return text.length <= TASK_WORD_MAX ? text : text.slice(0, TASK_WORD_MAX);
}

function isConflictError(error: unknown): boolean {
  if (error instanceof HttpError || error instanceof BoardError) {
    return error.status === 409;
  }
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    (error as { status?: unknown }).status === 409
  );
}

/** Whether a label write lost to another one since the labels were read. */
function isLabelConflict(error: unknown): boolean {
  return (
    isConflictError(error) &&
    (error as { code?: unknown }).code === "label_conflict"
  );
}

/** Whether the board refused a request (a 4xx) rather than failing at it. */
function isRefusal(error: unknown): boolean {
  const status =
    typeof error === "object" && error !== null && "status" in error
      ? error.status
      : null;
  return typeof status === "number" && status >= 400 && status < 500;
}

function extractFieldOptionName(
  value: { id?: string; name?: string } | string | null | undefined,
): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (isRecord(value) && typeof value.name === "string") {
    const trimmed = value.name.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function parseProjectsV2ItemPayload(
  raw: Record<string, unknown>,
): GitHubProjectsV2ItemWebhookPayload | null {
  const action = raw.action;
  if (typeof action !== "string" || !SUPPORTED_ITEM_ACTIONS.has(action)) {
    return null;
  }
  const itemRaw = raw.projects_v2_item;
  if (
    !isRecord(itemRaw) ||
    typeof itemRaw.node_id !== "string" ||
    itemRaw.node_id.length === 0 ||
    typeof itemRaw.project_node_id !== "string" ||
    itemRaw.project_node_id.length === 0
  ) {
    return null;
  }

  const item: GitHubProjectsV2ItemPayload = {
    node_id: itemRaw.node_id,
    project_node_id: itemRaw.project_node_id,
    content_node_id:
      typeof itemRaw.content_node_id === "string"
        ? itemRaw.content_node_id
        : null,
    content_type:
      typeof itemRaw.content_type === "string" ? itemRaw.content_type : null,
    archived_at:
      typeof itemRaw.archived_at === "string" ? itemRaw.archived_at : null,
    updated_at:
      typeof itemRaw.updated_at === "string" ? itemRaw.updated_at : null,
  };

  let changes: GitHubProjectsV2ItemWebhookPayload["changes"];
  if (isRecord(raw.changes) && isRecord(raw.changes.field_value)) {
    const fv = raw.changes.field_value;
    changes = {
      field_value: {
        field_node_id:
          typeof fv.field_node_id === "string" ? fv.field_node_id : undefined,
        field_type:
          typeof fv.field_type === "string" ? fv.field_type : undefined,
        field_name:
          typeof fv.field_name === "string" ? fv.field_name : undefined,
        from:
          typeof fv.from === "string" || isRecord(fv.from) || fv.from === null
            ? (fv.from as GitHubProjectsFieldValueChange["from"])
            : undefined,
        to:
          typeof fv.to === "string" || isRecord(fv.to) || fv.to === null
            ? (fv.to as GitHubProjectsFieldValueChange["to"])
            : undefined,
      },
    };
  }

  const sender =
    isRecord(raw.sender) && typeof raw.sender.login === "string"
      ? { login: raw.sender.login }
      : undefined;

  return {
    action: action as ProjectsV2ItemAction,
    projects_v2_item: item,
    changes,
    sender,
  };
}

async function lookupBoardwalkTask(
  options: GitHubProjectsWebhookOptions,
  payload: GitHubProjectsV2ItemWebhookPayload,
): Promise<MessageView | null> {
  const item = payload.projects_v2_item;
  if (options.resolveTask) {
    const resolved = await options.resolveTask(item, payload);
    if (resolved === null) return null;
    if (typeof resolved === "string") {
      const thread = await options.board.thread(resolved);
      return thread.message;
    }
    return resolved;
  }

  const primaryLabel = options.itemIdLabel ?? DEFAULT_INBOUND_ITEM_ID_LABEL;
  const candidateLabels =
    options.itemIdLabel === undefined
      ? [primaryLabel, DEFAULT_OUTBOUND_ITEM_ID_LABEL]
      : [primaryLabel];

  for (const labelKey of candidateLabels) {
    const page = await options.board.tasks.list({
      state: "all",
      ...(options.taskChannel ? { channel: options.taskChannel } : {}),
      label: { [labelKey]: item.node_id },
      limit: 1,
    });
    const first = page.tasks[0]?.message;
    if (first) return first;
  }

  return null;
}

async function hasIncompleteNeeds(
  board: Board,
  needs: readonly string[],
): Promise<boolean> {
  for (const needId of needs) {
    const dep = await board.thread(needId);
    if (dep.message.task?.state !== "completed") {
      return true;
    }
  }
  return false;
}

async function applyTaskStateTransition(
  board: Board,
  taskRoot: MessageView,
  targetState: BoardwalkTaskState,
  toStatusName: string,
  senderLogin: string | undefined,
): Promise<{ transition: BoardwalkTaskTransition; note?: string }> {
  const task = taskRoot.task;
  const currentState = task?.state;
  if (!task || !currentState) {
    return { transition: "labelOnly" };
  }

  const actorSuffix = senderLogin ? ` by @${senderLogin}` : "";
  const reason = truncateTaskWord(
    `GitHub Project status changed to "${toStatusName}"${actorSuffix}`,
  );

  switch (targetState) {
    case "blocked": {
      if (currentState === "blocked") {
        return { transition: "none" };
      }
      if (currentState === "completed" || currentState === "canceled") {
        return {
          transition: "labelOnly",
          note: `Task is already ${currentState}; skipped blocking.`,
        };
      }
      if (currentState === "claimed") {
        return {
          transition: "labelOnly",
          note: "Task is currently claimed; updated status label without breaking active lease.",
        };
      }
      if (currentState === "failed") {
        await board.tasks.reopen(taskRoot.id);
      }
      await board.tasks.block(taskRoot.id, reason, { kind: "github_project" });
      return { transition: "blockTask" };
    }

    case "ready":
    case "waiting": {
      if (currentState === "blocked") {
        await board.tasks.unblock(taskRoot.id);
        return { transition: "unblockTask" };
      }
      if (currentState === "failed") {
        await board.tasks.reopen(taskRoot.id);
        return { transition: "reopenTask" };
      }
      if (currentState === targetState) {
        return { transition: "none" };
      }
      return { transition: "labelOnly" };
    }

    case "claimed": {
      if (currentState === "blocked") {
        await board.tasks.unblock(taskRoot.id);
        return { transition: "unblockTask" };
      }
      if (currentState === "failed") {
        await board.tasks.reopen(taskRoot.id);
        return { transition: "reopenTask" };
      }
      if (currentState === "claimed") {
        return { transition: "none" };
      }
      return { transition: "labelOnly" };
    }

    case "canceled": {
      if (currentState === "canceled") {
        return { transition: "none" };
      }
      if (currentState === "completed") {
        return {
          transition: "labelOnly",
          note: "Task is already completed; skipped cancellation.",
        };
      }
      if (currentState === "failed") {
        await board.tasks.reopen(taskRoot.id);
      }
      await board.tasks.cancel(taskRoot.id, reason);
      return { transition: "cancelTask" };
    }

    case "completed": {
      if (currentState === "completed") {
        return { transition: "none" };
      }
      if (currentState === "canceled") {
        return {
          transition: "labelOnly",
          note: "Task is already canceled; skipped completion.",
        };
      }
      if (currentState === "claimed" || currentState === "waiting") {
        return {
          transition: "labelOnly",
          note: `Task is ${currentState}; updated status label without overriding claim/prerequisites.`,
        };
      }

      // Verify claimability BEFORE mutating blocked/failed state so a non-claimable
      // task is never silently unblocked or reopened.
      if (
        task.needs.length > 0 &&
        (await hasIncompleteNeeds(board, task.needs))
      ) {
        return {
          transition: "labelOnly",
          note: "Task has incomplete prerequisites; updated status label without unblocking.",
        };
      }
      if (task.for !== null) {
        const me = await board.me();
        if (task.for !== me.actor) {
          return {
            transition: "labelOnly",
            note: `Task is assigned to ${task.for}; updated status label without overriding assignee.`,
          };
        }
      }

      const previousBlocked = task.blocked;
      let mutatedFromBlocked = false;
      if (currentState === "blocked") {
        await board.tasks.unblock(taskRoot.id);
        mutatedFromBlocked = true;
      } else if (currentState === "failed") {
        await board.tasks.reopen(taskRoot.id);
      }

      let held;
      try {
        held = await board.tasks.claim(taskRoot.id);
      } catch (error) {
        if (!isConflictError(error)) {
          throw error;
        }
        if (mutatedFromBlocked && previousBlocked) {
          await board.tasks
            .block(taskRoot.id, truncateTaskWord(previousBlocked.reason), {
              ...(previousBlocked.kind && previousBlocked.kind !== "edited"
                ? { kind: previousBlocked.kind }
                : {}),
            })
            .catch(() => undefined);
        }
        return {
          transition: "labelOnly",
          note: "Could not acquire claim to complete task; updated status label.",
        };
      }

      try {
        await held.complete(reason);
      } catch (error) {
        await held.release().catch(() => undefined);
        throw error;
      }
      return { transition: "completeTask" };
    }
  }
}

/**
 * Creates a Cloudflare Worker `fetch` handler for GitHub Projects v2
 * `projects_v2_item` webhooks.
 */
export function createGitHubProjectsWebhookHandler(
  options: GitHubProjectsWebhookOptions,
): (request: Request) => Promise<Response> {
  const statusFieldName = (options.statusFieldName ?? DEFAULT_STATUS_FIELD_NAME)
    .trim()
    .toLowerCase();
  const statusFieldId = options.statusFieldId?.trim() || undefined;
  const statusLabel =
    options.statusLabel === undefined
      ? DEFAULT_PROJECT_STATUS_LABEL
      : options.statusLabel;
  const postTransitionComment = options.postTransitionComment ?? true;
  const itemIdLabel = options.itemIdLabel ?? DEFAULT_INBOUND_ITEM_ID_LABEL;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_WEBHOOK_BODY_MAX_BYTES;

  const ignoredSenderSet = new Set<string>();
  if (options.botLogin) {
    const normalized = options.botLogin.trim().toLowerCase();
    if (normalized.length > 0) ignoredSenderSet.add(normalized);
  }
  if (options.ignoreSenders) {
    for (const login of options.ignoreSenders) {
      const normalized = login.trim().toLowerCase();
      if (normalized.length > 0) ignoredSenderSet.add(normalized);
    }
  }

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
      return jsonResponse({ ok: true, pong: true }, 200);
    }
    if (eventName !== "projects_v2_item") {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "unsupported_event",
        event: eventName || null,
      });
    }

    const payload = parseProjectsV2ItemPayload(parsed);
    if (payload === null) {
      return jsonResponse({ ok: false, error: "invalid_payload" }, 400);
    }

    const senderLogin = payload.sender?.login;
    if (
      senderLogin !== undefined &&
      ignoredSenderSet.has(senderLogin.trim().toLowerCase())
    ) {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "ignored_sender",
        sender: senderLogin,
      });
    }

    const item = payload.projects_v2_item;
    if (options.projectId && item.project_node_id !== options.projectId) {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "project_mismatch",
        projectId: item.project_node_id,
      });
    }

    const bodyHash = (await sha256Hex(bodyRead.bytes)).slice(0, 32);

    if (payload.action !== "edited") {
      let loggedMessageId: string | null = null;
      if (options.logChannel) {
        const actor = senderLogin ? ` by @${senderLogin}` : "";
        const contentPart = item.content_node_id
          ? ` (content: ${item.content_node_id}${item.content_type ? ` [${item.content_type}]` : ""})`
          : "";
        const text = `GitHub Project item \`${item.node_id}\` ${payload.action}${actor}${contentPart}`;
        const posted = await options.board.post(options.logChannel, {
          text,
          id: `gh-proj:${bodyHash}:${payload.action}`,
          labels: {
            "github.project_event": payload.action,
            "github.project_id": item.project_node_id,
            [itemIdLabel]: item.node_id,
            ...(item.content_node_id
              ? { "github.content_id": item.content_node_id }
              : {}),
          },
        });
        loggedMessageId = posted.id;
      }
      return jsonResponse({
        ok: true,
        action: payload.action,
        itemId: item.node_id,
        projectId: item.project_node_id,
        logged: loggedMessageId !== null,
        ...(loggedMessageId ? { messageId: loggedMessageId } : {}),
      });
    }

    // Handle `edited` status column transitions
    const fieldValue = payload.changes?.field_value;
    if (!fieldValue) {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "not_status_change",
      });
    }

    if (
      fieldValue.field_type !== undefined &&
      fieldValue.field_type !== "single_select"
    ) {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "different_field",
        field: fieldValue.field_name ?? fieldValue.field_type,
      });
    }

    const fieldNameMatches =
      fieldValue.field_name !== undefined &&
      fieldValue.field_name.trim().toLowerCase() === statusFieldName;
    const fieldIdMatches =
      statusFieldId !== undefined && fieldValue.field_node_id === statusFieldId;

    if (!fieldNameMatches && !fieldIdMatches) {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "different_field",
        field: fieldValue.field_name ?? fieldValue.field_node_id ?? null,
      });
    }

    const fromStatus = extractFieldOptionName(fieldValue.from);
    const toStatus = extractFieldOptionName(fieldValue.to);
    if (toStatus === null) {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "missing_target_status",
      });
    }

    const targetState = projectStatusToTaskState(
      toStatus,
      options.statusMapping,
    );
    if (targetState === null) {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "unmapped_status",
        status: toStatus,
      });
    }

    const found = await lookupBoardwalkTask(options, payload);
    if (found === null) {
      return jsonResponse({
        ok: true,
        ignored: true,
        reason: "task_not_found",
        itemId: item.node_id,
      });
    }

    // A webhook is ordered by its item's `updated_at`: one older than the last
    // applied is dropped before it can move the task. The time has one-second
    // precision, so one from the same second is a repeat only when the status
    // label already shows its target; any other is applied again, which
    // changes nothing when the task is already there. A payload without a
    // usable time applies as it arrives.
    const updatedAt =
      typeof item.updated_at === "string" &&
      Number.isFinite(Date.parse(item.updated_at))
        ? item.updated_at
        : null;
    // The mark is claimed before the task moves, and only while it is still the
    // one read here: a newer webhook that gets in between wins, and this one
    // reads the task again and finds itself stale.
    let taskRoot = found;
    let marked = false;
    for (let run = 1; updatedAt !== null && !marked; run++) {
      const held = taskRoot.labels[PROJECT_ITEM_UPDATED_LABEL];
      const applied = Date.parse(held ?? "");
      const incoming = Date.parse(updatedAt);
      const repeat =
        incoming === applied &&
        statusLabel !== null &&
        taskRoot.labels[statusLabel] === toStatus;
      if (Number.isFinite(applied) && (incoming < applied || repeat)) {
        return jsonResponse({
          ok: true,
          ignored: true,
          reason: "stale_event",
          itemId: item.node_id,
          taskId: taskRoot.id,
        });
      }
      try {
        await options.board.label(taskRoot.id, {
          set: { [PROJECT_ITEM_UPDATED_LABEL]: updatedAt },
          if: { [PROJECT_ITEM_UPDATED_LABEL]: held ?? null },
        });
        marked = true;
      } catch (error) {
        if (isLabelConflict(error) && run < MARK_RUNS_MAX) {
          taskRoot = (await options.board.thread(taskRoot.id)).message;
          continue;
        }
        // A mark the board refuses (a task already at its label cap, say) must
        // not cost the task its move; webhooks for it then apply unordered.
        if (isLabelConflict(error) || !isRefusal(error)) throw error;
        break;
      }
    }

    const { transition, note } = await applyTaskStateTransition(
      options.board,
      taskRoot,
      targetState,
      toStatus,
      senderLogin,
    );

    const statusAlreadySynced =
      statusLabel === null || taskRoot.labels[statusLabel] === toStatus;
    let overtaken = false;
    const isNoOpEcho = transition === "none" && statusAlreadySynced;

    if (
      !isNoOpEcho &&
      statusLabel !== null &&
      taskRoot.labels[statusLabel] !== toStatus
    ) {
      try {
        await options.board.label(taskRoot.id, {
          set: { [statusLabel]: toStatus },
          ...(marked && updatedAt !== null
            ? { if: { [PROJECT_ITEM_UPDATED_LABEL]: updatedAt } }
            : {}),
        });
      } catch (error) {
        if (!marked || !isLabelConflict(error)) throw error;
        overtaken = true;
      }
    }
    // A newer webhook landed while this one was moving the task. Its status is
    // the one that stands, so the task is moved on to it. A cancellation that
    // was already on its way can't be taken back.
    if (overtaken && statusLabel !== null) {
      const current = (await options.board.thread(taskRoot.id)).message;
      const status = current.labels[statusLabel];
      const state =
        status === undefined
          ? null
          : projectStatusToTaskState(status, options.statusMapping);
      if (status !== undefined && state !== null) {
        await applyTaskStateTransition(
          options.board,
          current,
          state,
          status,
          undefined,
        );
      }
    }

    if (!isNoOpEcho) {
      if (postTransitionComment) {
        const actor = senderLogin ? ` by @${senderLogin}` : "";
        const fromPart = fromStatus ? `"${fromStatus}" -> ` : "";
        const suffix = note ? ` (${note})` : "";
        await options.board.reply(taskRoot.id, {
          text: `GitHub Project status moved ${fromPart}"${toStatus}"${actor} -> Boardwalk \`${targetState}\` (${transition})${suffix}`,
          id: `gh-proj:${bodyHash}:edited`,
        });
      }
    }

    return jsonResponse({
      ok: true,
      action: "edited",
      itemId: item.node_id,
      projectId: item.project_node_id,
      taskId: taskRoot.id,
      fromStatus,
      toStatus,
      targetState,
      transition,
      ...(isNoOpEcho ? { deduplicated: true } : {}),
    });
  };
}
