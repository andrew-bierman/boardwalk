/**
 * Syncs the board runs itself: a connector or Slack channel named on a board
 * channel, stored here, and filled by the webhook whose sync key is that
 * connector or Slack app. A connector this board has no adapter for is
 * refused, and so is a Slack app whose signing secret is not configured.
 * Nothing is stored that the webhooks cannot deliver.
 */
import {
  HttpError,
  type ManagedSyncView,
  type Protocol,
  type ProtocolMethods,
} from "@vercel/board";
import type { BoardStore } from "../store/store.ts";
import {
  ManagedSyncStore,
  type ManagedSyncRefusal,
  type ManagedSyncRow,
} from "../store/managed-sync-store.ts";
import { badRequest, forbidden, identityOf, notFound } from "./watchers.ts";

/** Services whose events already land as threads through a webhook adapter. */
const DEFAULT_LANDING: ReadonlySet<string> = new Set(["github", "linear"]);

/** A connector this board's webhook can actually deliver. */
export interface ManagedConnector {
  connector: string;
  /** Defaults to the text before the first slash in `connector`. */
  service?: string;
}

/** What `createBackend({ managed })` and the Durable Object env turn on. */
export interface ManagedCatalog {
  connectors?: readonly ManagedConnector[];
  slackApps?: readonly string[];
}

export type ManagedSyncRoutes = Pick<
  ProtocolMethods,
  "createSync" | "syncs" | "removeSync"
>;

interface ResolvedConnector {
  connector: string;
  service: string;
}

function serviceOf(entry: ManagedConnector): string {
  const named = entry.service?.trim();
  if (named !== undefined && named.length > 0) return named;
  const slash = entry.connector.indexOf("/");
  return slash === -1 ? entry.connector : entry.connector.slice(0, slash);
}

function viewOf(row: ManagedSyncRow): ManagedSyncView {
  const view: ManagedSyncView = {
    id: row.id,
    channel: row.channel,
    source: row.source,
    state: row.state,
    by: row.by,
    createdAt: row.createdAt,
  };
  if (row.reason !== null) view.reason = row.reason;
  if (
    row.source === "slack" &&
    row.slackApp !== null &&
    row.slackWorkspace !== null &&
    row.slackChannel !== null
  ) {
    view.slack = {
      app: row.slackApp,
      workspace: row.slackWorkspace,
      channel: row.slackChannel,
      ...(row.slackName !== null ? { name: row.slackName } : {}),
    };
  }
  if (
    row.source === "connect" &&
    row.connector !== null &&
    row.service !== null
  ) {
    view.connect = {
      connector: row.connector,
      service: row.service,
      ...(row.raw ? { raw: true as const } : {}),
    };
  }
  return view;
}

function refusalOf(refusal: ManagedSyncRefusal): HttpError {
  switch (refusal.code) {
    case "sync_exists":
      return new HttpError(409, "sync_exists", refusal.detail);
    case "too_many_syncs":
      return new HttpError(409, "too_many_syncs", refusal.detail);
    case "sync_not_found":
      return notFound("sync_not_found", "no sync with that id");
  }
}

/**
 * Connectors and Slack apps implied by webhook secrets already on the Worker.
 * The names are the flagship webhook sync keys, which is what `createSync`
 * must pass so those handlers can find the row.
 */
export function managedCatalogFromEnv(env: {
  GITHUB_WEBHOOK_SECRET?: string;
  LINEAR_WEBHOOK_SECRET?: string;
  SLACK_SIGNING_SECRET?: string;
}): ManagedCatalog | undefined {
  const connectors: ManagedConnector[] = [];
  if (env.GITHUB_WEBHOOK_SECRET?.trim()) {
    connectors.push({ connector: "github/boardwalk", service: "github" });
  }
  if (env.LINEAR_WEBHOOK_SECRET?.trim()) {
    connectors.push({ connector: "linear/boardwalk", service: "linear" });
  }
  const slackApps = env.SLACK_SIGNING_SECRET?.trim() ? ["slack/boardwalk"] : [];
  if (connectors.length === 0 && slackApps.length === 0) return undefined;
  return { connectors, slackApps };
}

export function createManagedSyncRoutes(
  store: BoardStore,
  syncs: ManagedSyncStore,
  catalog: ManagedCatalog = {},
): ManagedSyncRoutes {
  const connectors = new Map<string, ResolvedConnector>();
  for (const entry of catalog.connectors ?? []) {
    const connector = entry.connector.trim();
    if (connector.length === 0) continue;
    connectors.set(connector, { connector, service: serviceOf(entry) });
  }
  const slackApps = new Set(
    (catalog.slackApps ?? [])
      .map((app) => app.trim())
      .filter((app) => app.length > 0),
  );

  return {
    async createSync(caller, body): Promise<Protocol["createSync"]["output"]> {
      const identity = identityOf(caller);
      // A caller who can neither sync in the channel nor read it gets the same
      // not-found whether or not it exists: out of sight is not-found.
      const maySync = identity.access.can("sync", body.channel);
      const inSight = maySync || identity.access.readable(body.channel);
      if (!inSight || store.channelView(body.channel) === null) {
        throw notFound("channel_not_found", `no channel ${body.channel}`);
      }
      if (!maySync) {
        throw forbidden(`this token can't sync in ${body.channel}`);
      }

      if (body.source === "connect") {
        const connect = body.connect;
        if (connect === undefined) {
          throw badRequest("a connect sync names its connector");
        }
        const known = connectors.get(connect.connector);
        if (known === undefined) {
          throw notFound(
            "connector_not_found",
            `no connector ${connect.connector}`,
          );
        }
        if (!DEFAULT_LANDING.has(known.service) || connect.raw === true) {
          const rawNote =
            connect.raw === true
              ? ", and it does not attach raw event files"
              : "";
          throw new HttpError(
            400,
            "connect_no_default",
            `this board has no default landing for ${known.service}${rawNote}`,
          );
        }
        const inserted = syncs.insert({
          channel: body.channel,
          source: "connect",
          state: "active",
          by: identity.actorId,
          connector: known.connector,
          service: known.service,
        });
        if (!inserted.ok) throw refusalOf(inserted.refusal);
        return { sync: viewOf(inserted.row) };
      }

      const slack = body.slack;
      if (slack === undefined) {
        throw badRequest("a slack sync names its app and channel");
      }
      if (!slackApps.has(slack.app)) {
        throw new HttpError(
          400,
          "slack_app_not_configured",
          `this board does not run Slack app ${slack.app}`,
        );
      }
      const workspace = slack.workspace?.trim() || "default";
      const inserted = syncs.insert({
        channel: body.channel,
        source: "slack",
        state: "active",
        by: identity.actorId,
        slackApp: slack.app,
        slackWorkspace: workspace,
        slackChannel: slack.channel,
      });
      if (!inserted.ok) throw refusalOf(inserted.refusal);
      return { sync: viewOf(inserted.row) };
    },

    async syncs(caller, query): Promise<Protocol["syncs"]["output"]> {
      const identity = identityOf(caller);
      const rows = syncs.list(query.channel);
      return {
        syncs: rows
          .filter(
            (row) =>
              identity.access.can("sync", row.channel) ||
              identity.access.readable(row.channel),
          )
          .map(viewOf),
      };
    },

    async removeSync(caller, body): Promise<Protocol["removeSync"]["output"]> {
      const identity = identityOf(caller);
      const existing = syncs.get(body.id);
      if (existing === null) {
        throw notFound("sync_not_found", `no sync ${body.id}`);
      }
      const maySync = identity.access.can("sync", existing.channel);
      // Out of sight is not-found, as it is for createSync and syncs: a caller
      // who can neither sync in the channel nor read it learns nothing of the
      // sync, not even its channel.
      if (!maySync && !identity.access.readable(existing.channel)) {
        throw notFound("sync_not_found", `no sync ${body.id}`);
      }
      if (!maySync) {
        throw forbidden(`this token can't sync in ${existing.channel}`);
      }
      const removed = syncs.remove(body.id);
      if (!removed.ok) throw refusalOf(removed.refusal);
      return { sync: viewOf(removed.row) };
    },
  };
}
