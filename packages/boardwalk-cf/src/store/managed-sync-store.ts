import { commit, fenceless } from "./commit.ts";
import type { SqlRow, Storage } from "../storage/interface.ts";

/** How many syncs one board keeps. Past this, creating another is refused. */
export const MANAGED_SYNC_CAP = 100;

export type ManagedSyncSource = "slack" | "connect";
export type ManagedSyncState = "pending" | "active" | "paused";

/** One stored sync, in the shape its route returns. */
export interface ManagedSyncRow {
  id: string;
  channel: string;
  source: ManagedSyncSource;
  state: ManagedSyncState;
  reason: string | null;
  by: string;
  createdAt: string;
  slackApp: string | null;
  slackWorkspace: string | null;
  slackChannel: string | null;
  slackName: string | null;
  connector: string | null;
  service: string | null;
  raw: boolean;
}

export interface NewManagedSync {
  channel: string;
  source: ManagedSyncSource;
  state: ManagedSyncState;
  reason?: string;
  by: string;
  slackApp?: string;
  slackWorkspace?: string;
  slackChannel?: string;
  slackName?: string;
  connector?: string;
  service?: string;
  raw?: boolean;
}

export type ManagedSyncRefusal =
  | { code: "sync_exists"; detail: string }
  | { code: "too_many_syncs"; detail: string }
  | { code: "sync_not_found" };

const SELECT_COLUMNS = `id, channel, source, state, reason, by_actor, created_at,
  slack_app, slack_workspace, slack_channel, slack_name, connector, service, raw`;

function text(row: SqlRow, key: string): string {
  const value = row[key];
  return typeof value === "string" ? value : "";
}

function textOrNull(row: SqlRow, key: string): string | null {
  const value = row[key];
  return typeof value === "string" ? value : null;
}

function sourceOf(value: string): ManagedSyncSource {
  return value === "slack" ? "slack" : "connect";
}

function stateOf(value: string): ManagedSyncState {
  if (value === "pending" || value === "paused") return value;
  return "active";
}

function rowOf(row: SqlRow): ManagedSyncRow {
  return {
    id: text(row, "id"),
    channel: text(row, "channel"),
    source: sourceOf(text(row, "source")),
    state: stateOf(text(row, "state")),
    reason: textOrNull(row, "reason"),
    by: text(row, "by_actor"),
    createdAt: text(row, "created_at"),
    slackApp: textOrNull(row, "slack_app"),
    slackWorkspace: textOrNull(row, "slack_workspace"),
    slackChannel: textOrNull(row, "slack_channel"),
    slackName: textOrNull(row, "slack_name"),
    connector: textOrNull(row, "connector"),
    service: textOrNull(row, "service"),
    raw: Number(row.raw) === 1,
  };
}

function newSyncId(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return `syn_${hex}`;
}

/**
 * The syncs this board runs itself. Rows are deleted on remove; imported
 * messages are not. Writes stay inside one synchronous transaction.
 */
export class ManagedSyncStore {
  constructor(
    private readonly storage: Storage,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  list(channel?: string): ManagedSyncRow[] {
    const rows =
      channel === undefined
        ? this.storage.sql
            .exec(
              `SELECT ${SELECT_COLUMNS} FROM managed_syncs ORDER BY created_at, id`,
            )
            .toArray()
        : this.storage.sql
            .exec(
              `SELECT ${SELECT_COLUMNS} FROM managed_syncs WHERE channel = ? ORDER BY created_at, id`,
              channel,
            )
            .toArray();
    return rows.map(rowOf);
  }

  get(id: string): ManagedSyncRow | null {
    const row = this.storage.sql
      .exec(`SELECT ${SELECT_COLUMNS} FROM managed_syncs WHERE id = ?`, id)
      .toArray()[0];
    return row === undefined ? null : rowOf(row);
  }

  /** Inserts one sync, replacing a slack mirror that is not running. */
  insert(
    input: NewManagedSync,
  ):
    | { ok: true; row: ManagedSyncRow }
    | { ok: false; refusal: ManagedSyncRefusal } {
    const outcome = commit<ManagedSyncRefusal, ManagedSyncRow>(
      this.storage,
      {
        claim: fenceless,
        conflict: () => ({ code: "sync_not_found" }),
        apply: (tx) => {
          const count = tx.rows("SELECT COUNT(*) AS n FROM managed_syncs")[0];
          const held = count === undefined ? 0 : Number(count.n);
          if (held >= MANAGED_SYNC_CAP) {
            return {
              ok: false,
              conflict: {
                code: "too_many_syncs",
                detail: `a board keeps at most ${MANAGED_SYNC_CAP} syncs`,
              },
            };
          }
          if (input.connector !== undefined) {
            const existing = tx.rows(
              "SELECT id FROM managed_syncs WHERE connector = ?",
              input.connector,
            )[0];
            if (existing !== undefined) {
              return {
                ok: false,
                conflict: {
                  code: "sync_exists",
                  detail: `this board already syncs ${input.connector}`,
                },
              };
            }
          }
          if (
            input.slackApp !== undefined &&
            input.slackWorkspace !== undefined &&
            input.slackChannel !== undefined
          ) {
            const existing = tx.rows(
              `SELECT id, state FROM managed_syncs
               WHERE slack_app = ? AND slack_workspace = ? AND slack_channel = ?`,
              input.slackApp,
              input.slackWorkspace,
              input.slackChannel,
            )[0];
            if (existing !== undefined) {
              if (text(existing, "state") === "active") {
                return {
                  ok: false,
                  conflict: {
                    code: "sync_exists",
                    detail: `this board already mirrors ${input.slackChannel} with ${input.slackApp}`,
                  },
                };
              }
              tx.run(
                "DELETE FROM managed_syncs WHERE id = ?",
                text(existing, "id"),
              );
            }
          }
          const createdAt = this.now();
          let id = newSyncId();
          for (let attempt = 0; attempt < 5; attempt++) {
            const clash = tx.rows(
              "SELECT 1 AS ok FROM managed_syncs WHERE id = ?",
              id,
            )[0];
            if (clash === undefined) break;
            id = newSyncId();
          }
          tx.run(
            `INSERT INTO managed_syncs (
              id, channel, source, state, reason, by_actor, created_at,
              slack_app, slack_workspace, slack_channel, slack_name,
              connector, service, raw
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            id,
            input.channel,
            input.source,
            input.state,
            input.reason ?? null,
            input.by,
            createdAt,
            input.slackApp ?? null,
            input.slackWorkspace ?? null,
            input.slackChannel ?? null,
            input.slackName ?? null,
            input.connector ?? null,
            input.service ?? null,
            input.raw === true ? 1 : 0,
          );
          const stored = tx.rows(
            `SELECT ${SELECT_COLUMNS} FROM managed_syncs WHERE id = ?`,
            id,
          )[0];
          if (stored === undefined) {
            return {
              ok: false,
              conflict: { code: "sync_not_found" },
            };
          }
          return { ok: true, value: rowOf(stored) };
        },
      },
      { now: this.now },
    );
    if (!outcome.ok) return { ok: false, refusal: outcome.conflict };
    return { ok: true, row: outcome.value };
  }

  /** Deletes one sync and returns it. A second remove finds nothing. */
  remove(
    id: string,
  ):
    | { ok: true; row: ManagedSyncRow }
    | { ok: false; refusal: ManagedSyncRefusal } {
    const outcome = commit<ManagedSyncRefusal, ManagedSyncRow>(this.storage, {
      claim: fenceless,
      conflict: () => ({ code: "sync_not_found" }),
      apply: (tx) => {
        const existing = tx.rows(
          `SELECT ${SELECT_COLUMNS} FROM managed_syncs WHERE id = ?`,
          id,
        )[0];
        if (existing === undefined) {
          return { ok: false, conflict: { code: "sync_not_found" } };
        }
        tx.run("DELETE FROM managed_syncs WHERE id = ?", id);
        return { ok: true, value: rowOf(existing) };
      },
    });
    if (!outcome.ok) return { ok: false, refusal: outcome.conflict };
    return { ok: true, row: outcome.value };
  }
}
