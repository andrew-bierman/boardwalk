import type { ActorView, ScheduleView } from "@vercel/board";
import type { Known } from "@vercel/board/access";
import type { BoardAuthor, BoardLabels } from "../model/types.ts";
import type { SqlRow, Storage } from "../storage/interface.ts";

const SCHEDULE_TABLES: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS counters (
    key TEXT PRIMARY KEY,
    value INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS schedules (
    id INTEGER PRIMARY KEY,
    nonce TEXT NOT NULL DEFAULT '',
    channel TEXT NOT NULL,
    re INTEGER,
    text TEXT NOT NULL,
    labels TEXT NOT NULL,
    no_sync INTEGER NOT NULL DEFAULT 0,
    attachments TEXT NOT NULL DEFAULT '[]',
    first_ms INTEGER NOT NULL,
    anchor_ms INTEGER,
    every_ms INTEGER,
    until_ms INTEGER,
    times INTEGER,
    sent INTEGER NOT NULL DEFAULT 0,
    next_ms INTEGER,
    last_msg_id INTEGER,
    canceled_json TEXT,
    as_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS schedules_next ON schedules (next_ms) WHERE next_ms IS NOT NULL`,
];

export type ScheduleCancelReason =
  "canceled" | "thread_deleted" | "dropped" | "revoked";

/** A creator's verified identity: its ID, claims, and scope, never its credential or its access. */
export type ScheduleCreatorPrincipal = Pick<
  Known,
  "id" | "kind" | "handle" | "facts" | "scope"
>;

export interface ScheduleCreator {
  by: BoardAuthor;
  author: ActorView;
  blind: boolean;
  /**
   * Who made the schedule, as verified then, so each send can work out what it
   * may do now. Absent for the board's own callers and on rows written before
   * the board kept it; those send as they always have.
   */
  principal?: ScheduleCreatorPrincipal;
}

export interface StoredSchedule {
  id: number;
  nonce: string;
  channel: string;
  re: number | null;
  text: string;
  labels: BoardLabels;
  noSync: boolean;
  attachments: ScheduleView["attachments"];
  firstMs: number;
  /** The grid the next-send calculation snaps to: the first send, re-anchored by an `every` update. */
  anchorMs: number;
  everyMs: number | null;
  untilMs: number | null;
  times: number | null;
  sent: number;
  nextMs: number | null;
  lastMsgId: number | null;
  canceled: { by: BoardAuthor; reason: ScheduleCancelReason } | null;
  as: ScheduleCreator;
  createdAt: string;
}

export interface CreateScheduleInput {
  channel: string;
  re: number | null;
  text: string;
  labels: BoardLabels;
  noSync: boolean;
  attachments?: ScheduleView["attachments"];
  firstMs: number;
  everyMs: number | null;
  untilMs: number | null;
  times: number | null;
  as: ScheduleCreator;
}

export interface ScheduleStoreOptions {
  now?: () => string;
}

/** A schedule's ref as clients see it (`s1`, `s2`, ...). */
export function scheduleRef(id: number): string {
  return `s${id}`;
}

/** Parses a caller-supplied schedule ref (`s12`, `12`, or `ss12`) to its numeric id. */
export function parseScheduleRef(raw: string): number | null {
  const bare = raw.replace(/^s{1,2}/, "");
  return /^[1-9][0-9]*$/.test(bare) ? Number(bare) : null;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToSchedule(row: SqlRow): StoredSchedule {
  const id = Number(row.id);
  const rawNonce = typeof row.nonce === "string" ? row.nonce : "";
  return {
    id,
    nonce: rawNonce.length > 0 ? rawNonce : `legacy-${id}`,
    channel: String(row.channel),
    re: row.re === null || row.re === undefined ? null : Number(row.re),
    text: String(row.text),
    labels: parseJson<BoardLabels>(row.labels, {}),
    noSync: Number(row.no_sync) === 1,
    attachments: parseJson<ScheduleView["attachments"]>(row.attachments, []),
    firstMs: Number(row.first_ms),
    anchorMs:
      row.anchor_ms === null || row.anchor_ms === undefined
        ? Number(row.first_ms)
        : Number(row.anchor_ms),
    everyMs:
      row.every_ms === null || row.every_ms === undefined
        ? null
        : Number(row.every_ms),
    untilMs:
      row.until_ms === null || row.until_ms === undefined
        ? null
        : Number(row.until_ms),
    times:
      row.times === null || row.times === undefined ? null : Number(row.times),
    sent: Number(row.sent),
    nextMs:
      row.next_ms === null || row.next_ms === undefined
        ? null
        : Number(row.next_ms),
    lastMsgId:
      row.last_msg_id === null || row.last_msg_id === undefined
        ? null
        : Number(row.last_msg_id),
    canceled:
      row.canceled_json === null || row.canceled_json === undefined
        ? null
        : parseJson<{ by: BoardAuthor; reason: ScheduleCancelReason } | null>(
            row.canceled_json,
            null,
          ),
    as: parseJson<ScheduleCreator>(row.as_json, {
      by: { actor: "board:client", principal: "board:client", profile: null },
      author: {
        kind: "deployment",
        handle: "client",
        name: "client",
        avatar: null,
      },
      blind: false,
    }),
    createdAt: String(row.created_at),
  };
}

/**
 * Persistent SQLite store for delayed and repeating schedules on the single Storage seam.
 */
export class ScheduleStore {
  private readonly storage: Storage;
  private readonly now: () => string;

  constructor(storage: Storage, options: ScheduleStoreOptions = {}) {
    this.storage = storage;
    this.now = options.now ?? (() => new Date().toISOString());
    this.storage.transactionSync(() => {
      for (const ddl of SCHEDULE_TABLES) {
        this.storage.sql.exec(ddl);
      }
      const columns = this.storage.sql
        .exec("PRAGMA table_info(schedules)")
        .toArray();
      if (columns.length > 0 && !columns.some((col) => col.name === "nonce")) {
        this.storage.sql.exec(
          "ALTER TABLE schedules ADD COLUMN nonce TEXT NOT NULL DEFAULT ''",
        );
      }
      if (
        columns.length > 0 &&
        !columns.some((col) => col.name === "anchor_ms")
      ) {
        this.storage.sql.exec(
          "ALTER TABLE schedules ADD COLUMN anchor_ms INTEGER",
        );
      }
    });
  }

  private nextId(): number {
    this.storage.sql.exec(
      "INSERT OR IGNORE INTO counters (key, value) VALUES ('schedule', 0)",
    );
    this.storage.sql.exec(
      "UPDATE counters SET value = value + 1 WHERE key = 'schedule'",
    );
    const row = this.storage.sql
      .exec("SELECT value FROM counters WHERE key = 'schedule'")
      .toArray()[0];
    return row ? Number(row.value) : 1;
  }

  create(input: CreateScheduleInput): StoredSchedule {
    const createdAt = this.now();
    const nonce = crypto.randomUUID();
    return this.storage.transactionSync(() => {
      const id = this.nextId();
      this.storage.sql.exec(
        `INSERT INTO schedules
          (id, nonce, channel, re, text, labels, no_sync, attachments, first_ms, anchor_ms, every_ms,
           until_ms, times, sent, next_ms, last_msg_id, canceled_json, as_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, NULL, ?, ?)`,
        id,
        nonce,
        input.channel,
        input.re,
        input.text,
        JSON.stringify(input.labels),
        input.noSync ? 1 : 0,
        JSON.stringify(input.attachments ?? []),
        input.firstMs,
        input.firstMs,
        input.everyMs,
        input.untilMs,
        input.times,
        input.firstMs,
        JSON.stringify(input.as),
        createdAt,
      );
      const row = this.storage.sql
        .exec("SELECT * FROM schedules WHERE id = ?", id)
        .toArray()[0];
      return rowToSchedule(row!);
    });
  }

  get(id: number): StoredSchedule | null {
    const row = this.storage.sql
      .exec("SELECT * FROM schedules WHERE id = ?", id)
      .toArray()[0];
    return row ? rowToSchedule(row) : null;
  }

  pendingCount(): number {
    const row = this.storage.sql
      .exec("SELECT COUNT(*) AS count FROM schedules WHERE next_ms IS NOT NULL")
      .toArray()[0];
    return row ? Number(row.count) : 0;
  }

  list(options: { all?: boolean; re?: number } = {}): StoredSchedule[] {
    const where: string[] = [];
    const args: (number | string)[] = [];
    if (options.all !== true) {
      where.push("next_ms IS NOT NULL");
    }
    if (options.re !== undefined) {
      where.push("re = ?");
      args.push(options.re);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.storage.sql
      .exec(`SELECT * FROM schedules ${clause} ORDER BY id ASC`, ...args)
      .toArray()
      .map(rowToSchedule);
  }

  due(nowMs: number, limit?: number): StoredSchedule[] {
    if (limit !== undefined) {
      return this.storage.sql
        .exec(
          `SELECT * FROM schedules
           WHERE next_ms IS NOT NULL AND next_ms <= ?
           ORDER BY next_ms ASC, id ASC
           LIMIT ?`,
          nowMs,
          limit,
        )
        .toArray()
        .map(rowToSchedule);
    }
    return this.storage.sql
      .exec(
        `SELECT * FROM schedules
         WHERE next_ms IS NOT NULL AND next_ms <= ?
         ORDER BY next_ms ASC, id ASC`,
        nowMs,
      )
      .toArray()
      .map(rowToSchedule);
  }

  nextAlarmMs(): number | null {
    const row = this.storage.sql
      .exec(
        "SELECT MIN(next_ms) AS next_ms FROM schedules WHERE next_ms IS NOT NULL",
      )
      .toArray()[0];
    if (!row || row.next_ms === null || row.next_ms === undefined) return null;
    return Number(row.next_ms);
  }

  /** The earliest pending send strictly after `afterMs`, or null when there is none. */
  nextAlarmMsAfter(afterMs: number): number | null {
    const row = this.storage.sql
      .exec(
        "SELECT MIN(next_ms) AS next_ms FROM schedules WHERE next_ms IS NOT NULL AND next_ms > ?",
        afterMs,
      )
      .toArray()[0];
    if (!row || row.next_ms === null || row.next_ms === undefined) return null;
    return Number(row.next_ms);
  }

  cancel(
    id: number,
    by: BoardAuthor,
    reason: ScheduleCancelReason,
  ): { schedule: StoredSchedule; canceled: boolean } | null {
    return this.storage.transactionSync(() => {
      const existing = this.get(id);
      if (existing === null) return null;
      if (existing.nextMs === null) {
        return { schedule: existing, canceled: false };
      }
      this.storage.sql.exec(
        "UPDATE schedules SET next_ms = NULL, canceled_json = ? WHERE id = ?",
        JSON.stringify({ by, reason }),
        id,
      );
      const updated = this.get(id)!;
      return { schedule: updated, canceled: true };
    });
  }

  /**
   * Moves a pending repeating schedule's interval in place: its next send
   * becomes `nextMs` (now + the new interval). Returns null when the schedule
   * is gone or no longer pending and repeating.
   */
  updateEvery(
    id: number,
    everyMs: number,
    nextMs: number,
  ): StoredSchedule | null {
    return this.storage.transactionSync(() => {
      const existing = this.get(id);
      if (
        existing === null ||
        existing.nextMs === null ||
        existing.everyMs === null
      ) {
        return null;
      }
      this.storage.sql.exec(
        `UPDATE schedules SET every_ms = ?, next_ms = ?, anchor_ms = ?
         WHERE id = ? AND next_ms IS NOT NULL AND every_ms IS NOT NULL`,
        everyMs,
        nextMs,
        nextMs,
        id,
      );
      return this.get(id);
    });
  }

  /**
   * Defers a schedule's next execution timestamp after a failed send to avoid
   * tight alarm loops. Fenced on `expectedSent`: a send that landed in the
   * meantime moved the count on, and its own next slot is left alone.
   */
  deferNext(
    id: number,
    expectedSent: number,
    nextMs: number,
  ): StoredSchedule | null {
    return this.storage.transactionSync(() => {
      const existing = this.get(id);
      if (
        existing === null ||
        existing.nextMs === null ||
        existing.sent !== expectedSent
      ) {
        return null;
      }
      this.storage.sql.exec(
        `UPDATE schedules
         SET next_ms = ?
         WHERE id = ? AND sent = ? AND next_ms IS NOT NULL`,
        nextMs,
        id,
        expectedSent,
      );
      return this.get(id);
    });
  }

  recordFired(
    id: number,
    expectedSent: number,
    messageId: number,
    nextMs: number | null,
  ): StoredSchedule | null {
    return this.storage.transactionSync(() => {
      const existing = this.get(id);
      if (
        existing === null ||
        existing.nextMs === null ||
        existing.sent !== expectedSent
      ) {
        return null;
      }
      this.storage.sql.exec(
        `UPDATE schedules
         SET sent = sent + 1, last_msg_id = ?, next_ms = ?
         WHERE id = ? AND sent = ? AND next_ms IS NOT NULL`,
        messageId,
        nextMs,
        id,
        expectedSent,
      );
      return this.get(id);
    });
  }
}
