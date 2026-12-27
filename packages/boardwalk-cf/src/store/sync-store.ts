import { and, asc, eq } from "drizzle-orm";
import type { MessageView } from "@vercel/board";
import { guardJsonBytes, messageRef } from "../model/messages.ts";
import {
  labelsBefore,
  matchesLabelsWithRoot,
  matchesMention,
  parseLabelCondition,
  type LabelCondition,
  type MentionActor,
} from "../model/filters.ts";
import type { JournalEntry, JsonValue, TooLarge } from "../model/types.ts";
import { commit, fenceless } from "./commit.ts";
import {
  syncExternalThreads as syncExternalThreadsTable,
  syncFind as syncFindTable,
  syncReceipts as syncReceiptsTable,
  syncThreads as syncThreadsTable,
} from "./drizzle-schema.ts";
import { initSchema } from "./schema.ts";
import { createBoardDb, type BoardDrizzleDb } from "../storage/drizzle.ts";
import type { SqlRow, SqlValue, Storage } from "../storage/interface.ts";

/** One registered sync entry: a key of the registrant's choosing, and its platform. */
export interface SyncEntry {
  key: string;
  platform: string;
}

/** The board reads matching needs: journal pages, the head, and message views. */
export interface SyncReads {
  eventsAfter(after: number, limit: number): JournalEntry[];
  journalHead(): number;
  /** The message an id names, or null when there is none to read. */
  message(id: number): MessageView | null;
  /** Actors the board has seen, for resolving `@[actor-id]` mentions; empty when omitted. */
  actors?: () => ReadonlyArray<MentionActor>;
}

export interface SyncStoreOptions {
  /** The clock every stored timestamp wears. Defaults to the real one. */
  now?: () => string;
  /** The board reads over the same storage: journal and message views. */
  reads: SyncReads;
  /** How many unacked events one inbox holds. Defaults to `INBOX_UNACKED_MAX`. */
  inboxUnackedMax?: number;
}

/** An inbox that holds as many unacked events as it may: the push is refused whole. */
export type InboxFull = { code: "inbox_full"; key: string; limit: number };

/** Every way a sync-store operation can come back refused, each one typed. */
export type SyncRefusal =
  | { code: "bad_watcher"; watcher: string; reason: string }
  | { code: "too_large"; bytes: number; limit: number }
  | { code: "already_synced"; detail: string }
  | { code: "not_synced"; detail: string }
  | { code: "not_a_target"; detail: string }
  | { code: "wrong_key"; detail: string }
  | { code: "bad_external"; detail: string }
  | InboxFull
  | { code: "not_found" };

/** A registration as stored and read back: the watch tails, the sync entries, the wake spot. */
export interface RegistrationRecord {
  owner: string;
  watch: Record<string, { tail: string }>;
  sync: SyncEntry[];
  url: string | null;
  hash: string;
}

export interface RegisterWatchInput {
  watch: Record<string, { tail: string }>;
  sync?: readonly SyncEntry[];
}

/** One match handed to a pull, leased for five minutes. */
export interface LeasedMatch {
  id: string;
  watcher: string;
  thread: string;
  lease: string;
  attempt: number;
}

/** One inbox event handed to its sync, leased for five minutes. */
export interface InboxLease {
  id: string;
  thread: string;
  lease: string;
  attempt: number;
  event: JsonValue;
  raw: JsonValue;
}

/** One raw inbox row, as the debug read answers it. */
export interface InboxEntryRow {
  id: string;
  channel: string;
  createdAt: string;
  event: JsonValue;
  raw: JsonValue;
}

/** One inbox push item, before it lands. */
export interface InboxPushItem {
  id: string;
  event: JsonValue;
  raw: JsonValue;
}

/** A thread's sync record: its root, channel, targets, and each target's platform thread. */
export interface SyncThreadRecord {
  thread: string;
  root: string;
  channel: string;
  targets: string[];
  external: Record<string, string>;
  /** What each target was attached as, where the attach said. */
  kinds: Record<string, TargetKind>;
}

/** What a sync target is: a platform channel to start a thread in, or a thread to join. */
export type TargetKind = "channel" | "thread";

/** Where a message's copy lives, as a read-back answers it. */
export type ExternalCopy = { thread: string; message: string } & {
  files?: string[] | null;
};

export interface RecordReceiptInput {
  kind: "message" | "files" | "failed";
  boardThread: number;
  messageId: number;
  target: string;
  /** The sync keys the recording caller speaks for; only its own copies land. */
  entries: readonly string[];
  external?: { thread: string; message: string } | null;
  /**
   * The platform's ids for the message's files, or null when it refused them.
   * A delivery that says nothing of its files leaves them as they were.
   */
  files?: readonly string[] | null | undefined;
  error?: string | undefined;
}

export interface ClaimOriginInput {
  thread: string;
  message: string;
  boardThread: number | null;
}

export interface ImportLocation {
  thread: string;
  message?: string | undefined;
}

// ---------------------------------------------------------------------------
// Watcher tails: parsed once at registration, matched against journal events.
// ---------------------------------------------------------------------------

/** The filters a watcher's tail carries, normalized as the events feed takes them. */
interface TailFilters {
  channel?: string;
  re?: string;
  by?: string;
  mentions?: string;
  from?: string;
  text?: string;
  label: LabelCondition[];
}

/** A compiled tail: its filters, and whether `--all` asked for receipts too. */
interface CompiledTail {
  filters: TailFilters;
  all: boolean;
}

/** A watcher row's stored JSON, as this module writes and reads it. */
type WatcherSpec =
  | { kind: "reg"; url: string | null; sync: SyncEntry[] }
  | {
      kind: "watch";
      tail: string;
      filters: TailFilters;
      all: boolean;
      from: number;
      cursor: number;
    }
  | { kind: "sync"; from: number; cursor: number };

const WATCHER_NAME = /^[A-Za-z][A-Za-z0-9-]{0,31}$/;
/** The watcher a registration with sync entries implicitly carries. */
const SYNC_WATCHER = "@sync";
/** The registry row that carries a registration's wake spot and sync entries. */
const REG_NAME = "";

/** The message event types a watcher's tail matches, per the journal's names. */
const MATCHED_TYPES: ReadonlySet<string> = new Set([
  "message.posted",
  "message.edited",
  "message.deleted",
]);

/** How long a pulled match, or a leased inbox event, is its puller's. */
const LEASE_MS = 5 * 60 * 1000;
/** After an error ack, a match or event waits this long before the next pull. */
const RETRY_MS = 1000;
/** The longest a failed match waits: each failure doubles the wait up to here. */
const MATCH_RETRY_MAX_MS = 30_000;
/**
 * How many times one watcher match is handed out before the board gives up on
 * it. One whose every run throws, or takes its runner down, would otherwise
 * hold its thread's lane forever.
 */
const MATCH_ATTEMPTS_MAX = 5;
/**
 * How many times one inbox event is handed out before the inbox gives up on
 * it. An event whose every try fails or times out would otherwise hold its
 * platform thread's lane forever.
 */
export const INBOX_ATTEMPTS_MAX = 5;

/**
 * At most this many unacked events wait in one principal's sync key inbox. A
 * push past it is refused, so a sync that stopped pulling can't grow the
 * database without bound; the sender retries once the inbox drains.
 */
export const INBOX_UNACKED_MAX = 10_000;

/** How far one consume pass reaches into the journal, at a time. */
const CONSUME_PAGE = 200;
/** At most this many watchers one registration holds (the plan's local cap). */
const WATCHERS_MAX = 32;

/** Splits a tail expression the way a shell would: quotes group, `\` escapes. */
function words(expression: string): string[] {
  const out: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  for (let i = 0; i < expression.length; i++) {
    const char = expression[i]!;
    if (quote !== null) {
      if (char === quote) quote = null;
      else if (char === "\\" && quote === '"' && i + 1 < expression.length)
        word = (word ?? "") + expression[++i]!;
      else word = (word ?? "") + char;
    } else if (/\s/.test(char)) {
      if (word !== null) out.push(word);
      word = null;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= "";
    } else if (char === "\\" && i + 1 < expression.length) {
      word = (word ?? "") + expression[++i]!;
    } else {
      word = (word ?? "") + char;
    }
  }
  if (quote !== null) throw new Error(`unterminated ${quote}`);
  if (word !== null) out.push(word);
  return out;
}

/** Compiles a watcher's tail into its filters; anything it can't parse throws. */
export function compileTail(spec: string): CompiledTail {
  const values: Record<string, string | boolean | string[]> = {};
  const positionals: string[] = [];
  const args = words(spec);
  const flags = new Set([
    "re",
    "by",
    "mentions",
    "label",
    "source",
    "text",
    "all",
  ]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith("--") || arg === "--") {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    if (!flags.has(name)) throw new Error(`--${name} isn't a filter`);
    if (name === "all") {
      if (eq !== -1) throw new Error("--all takes no value");
      values.all = true;
      continue;
    }
    let value: string;
    if (eq !== -1) value = arg.slice(eq + 1);
    else {
      const next = args[i + 1];
      if (next === undefined || (next.length > 1 && next.startsWith("-"))) {
        throw new Error(`--${name} needs a value`);
      }
      value = next;
      i++;
    }
    if (name === "label")
      values.label = [...((values.label as string[] | undefined) ?? []), value];
    else values[name] = value;
  }
  if (positionals.length > 1)
    throw new Error(`expected one channel, got: ${positionals.join(" ")}`);
  const channel = positionals[0];
  if (values.mentions === "me")
    throw new Error(`a watcher has no "me": use --mentions @handle`);
  const label = (values.label as string[] | undefined) ?? [];
  return {
    filters: {
      ...(channel !== undefined ? { channel } : {}),
      ...(typeof values.re === "string"
        ? { re: values.re.replace(/^#/, "") }
        : {}),
      ...(typeof values.by === "string"
        ? { by: values.by.replace(/^@/, "") }
        : {}),
      ...(typeof values.mentions === "string"
        ? { mentions: values.mentions.replace(/^@/, "") }
        : {}),
      ...(typeof values.source === "string" ? { from: values.source } : {}),
      ...(typeof values.text === "string" ? { text: values.text } : {}),
      label: label.map(parseLabelCondition),
    },
    all: values.all === true,
  };
}

/** By UTF-16 code unit, as `sort()` orders strings: the same in every runtime. */
const byCodeUnit = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

/** What a registration's hash carries: its tails and sync entries, canonical. */
function watchersHash(
  watch: Record<string, { tail: string }>,
  sync: readonly SyncEntry[],
): string {
  const canonical: unknown[] = Object.keys(watch)
    .sort(byCodeUnit)
    .map((id) => [id, watch[id]!.tail]);
  if (sync.length > 0)
    canonical.push([
      "sync",
      [...sync]
        .sort((a, b) => byCodeUnit(a.key, b.key))
        .map((entry) => [entry.key, entry.platform]),
    ]);
  return JSON.stringify(canonical);
}

function decodeJson(value: SqlValue): unknown | undefined {
  if (typeof value !== "string") return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

/** Decodes a watcher row's spec; null when it isn't one this build wrote. */
function decodeSpec(raw: SqlValue): WatcherSpec | null {
  const parsed = decodeJson(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return null;
  const spec = parsed as { kind?: unknown };
  return spec.kind === "reg" || spec.kind === "watch" || spec.kind === "sync"
    ? (parsed as WatcherSpec)
    : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The registry row id for one owner's watcher of `name`. */
function watcherRowId(owner: string, name: string): string {
  return `${owner}\u001f${name}`;
}

/** The platform thread key a sync-find row is stored under. */
const findKey = (externalThread: string, externalMessage: string): string =>
  `${externalThread}\u001f${externalMessage}`;

/** `slack:C0123:1727.1` is a platform thread; `slack:C0123` and `github:owner/repo` are channels. */
const isThreadTarget = (target: string): boolean =>
  target.slice(target.indexOf(":") + 1).includes(":");

/** The lease stamp, and whether one still holds, on ISO strings. */
function liveUntil(raw: SqlValue, nowMs: number): boolean {
  if (typeof raw !== "string") return false;
  const until = Date.parse(raw);
  return Number.isFinite(until) && until > nowMs;
}

/** One pending match, as the leases and acks read it. */
interface PendingMatch {
  watcher: string;
  name: string;
  seq: number;
  lane: string;
  sync: boolean;
  lease: string | null;
  /** The times it was handed out so far. */
  attempt: number;
  messageId: number | null;
}

/** A watcher row this module consumes the journal for: any but the registry row. */
type Consumable = {
  row: SqlRow;
  spec: Extract<WatcherSpec, { kind: "watch" | "sync" }>;
};

/**
 * The sync side of the storage core: watcher registrations and their tail
 * matches, the generic sync records (threads, external threads, receipts,
 * platform-message finds), and the inbox with its once-only leases. It runs on
 * the same Storage and the same claim-then-write commit the board store uses,
 * and reads the same journal the events feed reads — the board's message state
 * stays in the board store's tables, sync's own records live here.
 */
export class SyncStore {
  private readonly now: () => string;
  private readonly reads: SyncReads;
  private readonly db: BoardDrizzleDb;
  private readonly inboxUnackedMax: number;

  constructor(
    private readonly storage: Storage,
    options: SyncStoreOptions,
  ) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.reads = options.reads;
    this.inboxUnackedMax = options.inboxUnackedMax ?? INBOX_UNACKED_MAX;
    this.db = createBoardDb(storage);
    initSchema(storage);
  }

  // ── registrations ───────────────────────────────────────────────────────

  /**
   * Replaces one principal's registration: its watch tails (compiled here, so
   * a tail that doesn't parse is refused before anything is written), its sync
   * entries, and — with any — the `@sync` watcher that sees every message
   * change. Matches pending for the registration it replaces go with it. One
   * that changes nothing writes nothing: a client registers again whenever it
   * starts, and what is pending, leased, or not yet read stays as it was.
   */
  registerWatcher(
    owner: string,
    input: RegisterWatchInput,
  ):
    | { ok: true; record: RegistrationRecord }
    | { ok: false; refusal: Extract<SyncRefusal, { code: "bad_watcher" }> } {
    const names = Object.keys(input.watch);
    if (names.length > WATCHERS_MAX) {
      return {
        ok: false,
        refusal: {
          code: "bad_watcher",
          watcher: "*",
          reason: `a registration holds at most ${WATCHERS_MAX} watchers`,
        },
      };
    }
    const compiled = new Map<string, CompiledTail>();
    for (const name of names) {
      if (!WATCHER_NAME.test(name)) {
        return {
          ok: false,
          refusal: {
            code: "bad_watcher",
            watcher: name,
            reason:
              "ids start with a letter and use up to 32 letters, numbers, and hyphens",
          },
        };
      }
      try {
        compiled.set(name, compileTail(input.watch[name]!.tail));
      } catch (error) {
        return {
          ok: false,
          refusal: {
            code: "bad_watcher",
            watcher: name,
            reason: error instanceof Error ? error.message : String(error),
          },
        };
      }
    }
    const sync = [...(input.sync ?? [])];
    const watch: Record<string, { tail: string }> = {};
    for (const name of names) watch[name] = { tail: input.watch[name]!.tail };
    const record: RegistrationRecord = {
      owner,
      watch,
      sync,
      url: null,
      hash: watchersHash(watch, sync),
    };
    const current = this.registrationOf(owner);
    if (
      current !== null &&
      current.url === record.url &&
      current.hash === record.hash
    ) {
      return { ok: true, record: current };
    }
    commit(this.storage, {
      claim: fenceless,
      conflict: () => ({ code: "not_found" }) as SyncRefusal,
      apply: (tx) => {
        tx.run(
          "DELETE FROM watcher_matches WHERE watcher IN (SELECT id FROM watchers WHERE actor = ?)",
          owner,
        );
        tx.run("DELETE FROM watchers WHERE actor = ?", owner);
        const head = this.reads.journalHead();
        const stamp = this.now();
        const put = (name: string, spec: WatcherSpec): void => {
          tx.run(
            "INSERT INTO watchers (id, tail, actor, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            watcherRowId(owner, name),
            JSON.stringify(spec),
            owner,
            stamp,
            stamp,
          );
        };
        put(REG_NAME, { kind: "reg", url: null, sync });
        for (const name of names) {
          const one = compiled.get(name)!;
          put(name, {
            kind: "watch",
            tail: watch[name]!.tail,
            filters: one.filters,
            all: one.all,
            from: head,
            cursor: head,
          });
        }
        if (sync.length > 0)
          put(SYNC_WATCHER, { kind: "sync", from: head, cursor: head });
        return { ok: true, value: record };
      },
    });
    return { ok: true, record };
  }

  /** One principal's registration, or null when it has none. */
  registrationOf(owner: string): RegistrationRecord | null {
    const rows = this.storage.sql
      .exec("SELECT id, tail FROM watchers WHERE actor = ? ORDER BY id", owner)
      .toArray();
    return this.recordOf(owner, rows);
  }

  /** Every registration on the board, one per owning principal. */
  registrations(): RegistrationRecord[] {
    const rows = this.storage.sql
      .exec("SELECT actor, id, tail FROM watchers ORDER BY actor, id")
      .toArray();
    const owners: string[] = [];
    const byOwner = new Map<string, SqlRow[]>();
    for (const row of rows) {
      const owner = String(row.actor);
      if (!byOwner.has(owner)) owners.push(owner);
      byOwner.set(owner, [...(byOwner.get(owner) ?? []), row]);
    }
    const records: RegistrationRecord[] = [];
    for (const owner of owners) {
      const record = this.recordOf(owner, byOwner.get(owner) ?? []);
      if (record !== null) records.push(record);
    }
    return records;
  }

  /** Builds one registration record from its rows; null when none is there. */
  private recordOf(owner: string, rows: SqlRow[]): RegistrationRecord | null {
    let reg: { url: string | null; sync: SyncEntry[] } | null = null;
    const watch: Record<string, { tail: string }> = {};
    for (const row of rows) {
      const spec = decodeSpec(row.tail ?? null);
      if (spec === null) continue;
      if (spec.kind === "reg") {
        reg = { url: spec.url, sync: spec.sync };
        continue;
      }
      if (spec.kind === "watch") {
        const id = String(row.id);
        const name = id.slice(id.indexOf("\u001f") + 1);
        watch[name] = { tail: spec.tail };
      }
    }
    if (reg === null) return null;
    return {
      owner,
      watch,
      sync: reg.sync,
      url: reg.url,
      hash: watchersHash(watch, reg.sync),
    };
  }

  // ── tail matching ───────────────────────────────────────────────────────

  /**
   * Runs every watcher of one principal over the journal rows it hasn't seen,
   * appending a match row for each event its tail matches. The per-watcher
   * cursor rides in its stored spec, so a match is made once and pulled later.
   */
  consume(owner: string): void {
    const rows = this.storage.sql
      .exec("SELECT id, tail FROM watchers WHERE actor = ?", owner)
      .toArray()
      .map((row) => ({ row, spec: decodeSpec(row.tail ?? null) }))
      .filter(
        (entry): entry is Consumable =>
          entry.spec !== null && entry.spec.kind !== "reg",
      );
    if (rows.length === 0) return;

    const advances: {
      watcher: string;
      spec: Consumable["spec"];
      cursor: number;
      matches: JournalEntry[];
    }[] = [];
    for (const { row, spec } of rows) {
      let cursor = spec.cursor;
      const matches: JournalEntry[] = [];
      for (;;) {
        const batch = this.reads.eventsAfter(cursor, CONSUME_PAGE);
        if (batch.length === 0) break;
        for (const entry of batch) {
          cursor = entry.seq;
          if (this.tailMatches(owner, String(row.id), spec, entry)) {
            matches.push(entry);
          }
        }
        if (batch.length < CONSUME_PAGE) break;
      }
      if (cursor !== spec.cursor) {
        advances.push({
          watcher: String(row.id),
          spec,
          cursor,
          matches,
        });
      }
    }
    // An idle poll saw no events past any cursor, so nothing changed: do not
    // open a write transaction or rewrite unchanged watcher rows.
    if (advances.length === 0) return;

    commit(this.storage, {
      claim: fenceless,
      conflict: () => ({ code: "not_found" }) as SyncRefusal,
      apply: (tx) => {
        for (const advance of advances) {
          for (const entry of advance.matches) {
            tx.run(
              "INSERT OR IGNORE INTO watcher_matches (watcher, seq, lease_until, acked, created_at) VALUES (?, ?, NULL, 0, ?)",
              advance.watcher,
              entry.seq,
              this.now(),
            );
          }
          const next: WatcherSpec = {
            ...advance.spec,
            cursor: advance.cursor,
          };
          tx.run(
            "UPDATE watchers SET tail = ? WHERE id = ?",
            JSON.stringify(next),
            advance.watcher,
          );
        }
        return { ok: true as const, value: null };
      },
    });
  }

  /**
   * Whether one journal row is a message change the spec's tail matches. A
   * tail that filters on labels also sees them change, into its view or out of
   * it, but for the changes its own watcher made: those would wake it forever.
   */
  private tailMatches(
    owner: string,
    watcher: string,
    spec: WatcherSpec,
    entry: JournalEntry,
  ): boolean {
    const relabeled =
      entry.type === "labels.changed" &&
      spec.kind === "watch" &&
      spec.filters.label.length > 0 &&
      entry.actor !==
        `${owner}+${watcher.slice(watcher.indexOf("\u001f") + 1)}`;
    if (!relabeled && !MATCHED_TYPES.has(entry.type)) return false;
    const payload = entry.payload;
    const id =
      isRecord(payload) && typeof payload.id === "number" ? payload.id : null;
    if (id === null) return false;
    const message = this.reads.message(id);
    if (message === null) return false;
    if (spec.kind === "sync") return true;
    if (spec.kind !== "watch") return false;
    if (this.filtersMatch(message, spec.filters)) return true;
    const before = labelsBefore(entry, message);
    return (
      before !== null &&
      this.filtersMatch({ ...message, labels: before }, spec.filters)
    );
  }

  /** The tail's filters against one message view; labels fall back to the root. */
  private filtersMatch(message: MessageView, filters: TailFilters): boolean {
    if (filters.channel !== undefined) {
      const subtree = filters.channel.endsWith("/")
        ? filters.channel.slice(0, -1)
        : null;
      if (subtree !== null) {
        if (
          message.channel !== subtree &&
          !message.channel.startsWith(`${subtree}/`)
        )
          return false;
      } else if (message.channel !== filters.channel) {
        return false;
      }
    }
    if (
      filters.re !== undefined &&
      message.id !== filters.re &&
      message.re !== filters.re
    )
      return false;
    if (filters.by !== undefined) {
      const by = message.by;
      if (
        by.actor !== filters.by &&
        by.principal !== filters.by &&
        message.author?.handle !== filters.by
      )
        return false;
    }
    if (filters.mentions !== undefined) {
      if (
        !matchesMention(message.text, filters.mentions, {
          knownActors: this.reads.actors?.() ?? [],
        })
      ) {
        return false;
      }
    }
    if (filters.from !== undefined) {
      const carried = message.from === null ? "board" : message.from;
      if (carried !== filters.from) return false;
    }
    if (
      filters.text !== undefined &&
      !message.text.toLowerCase().includes(filters.text.toLowerCase())
    )
      return false;
    if (filters.label.length > 0) {
      const root =
        message.re === null ? null : this.reads.message(Number(message.re));
      if (
        !matchesLabelsWithRoot(
          message.labels,
          root === null ? null : root.labels,
          filters.label,
        )
      ) {
        return false;
      }
    }
    return true;
  }

  // ── match leases ────────────────────────────────────────────────────────

  /**
   * Leases what one principal's watchers may run now: each (watcher, thread)
   * lane's oldest free match, one thread at a time and in order, each leased
   * five minutes. A match its registrant can no longer see is dropped, and a
   * lease whose time has passed reads as free — expiry is derived, never
   * written on a read.
   */
  leaseMatches(
    owner: string,
    options: {
      visible(channel: string, sync: boolean): boolean;
      limit: number;
      now: number;
    },
  ): LeasedMatch[] {
    const iso = (ms: number): string => new Date(ms).toISOString();
    const anyPending = this.storage.sql
      .exec(
        `SELECT 1 AS ok FROM watcher_matches wm
         JOIN watchers w ON w.id = wm.watcher
         WHERE w.actor = ? AND wm.acked = 0 LIMIT 1`,
        owner,
      )
      .toArray();
    // An idle pull has nothing to lease or drop, so it opens no write transaction.
    if (anyPending.length === 0) return [];
    return this.storage.transactionSync(() => {
      const pending = this.pendingOf(owner, options.now);
      const lanes = new Map<
        string,
        { head: PendingMatch; rest: PendingMatch[] }
      >();
      for (const match of pending) {
        const lane = lanes.get(match.lane);
        if (lane === undefined)
          lanes.set(match.lane, { head: match, rest: [] });
        else lane.rest.push(match);
      }
      const ordered = [...lanes.values()].sort(
        (a, b) => a.head.seq - b.head.seq,
      );
      const leased: LeasedMatch[] = [];
      for (const lane of ordered) {
        if (leased.length >= options.limit) break;
        const head = lane.head;
        // A live lease holds its lane: the next pull waits it out.
        if (head.lease !== null) continue;
        // Every try it had failed or ran out: it is given up on, so the
        // matches behind it in its lane can go. The next pull takes them.
        if (head.attempt >= MATCH_ATTEMPTS_MAX) {
          this.giveUpMatch(head, "its last lease ran out");
          continue;
        }
        const message =
          head.messageId === null ? null : this.reads.message(head.messageId);
        if (message === null) {
          this.dropMatch(head.watcher, head.seq);
          continue;
        }
        if (!options.visible(message.channel, head.sync)) {
          this.dropMatch(head.watcher, head.seq);
          continue;
        }
        const thread = message.thread;
        const lease = iso(options.now + LEASE_MS);
        this.storage.sql.exec(
          "UPDATE watcher_matches SET lease_until = ?, attempt = ? WHERE watcher = ? AND seq = ?",
          lease,
          head.attempt + 1,
          head.watcher,
          head.seq,
        );
        leased.push({
          id: `${head.seq}-${head.name}`,
          watcher: head.name,
          thread,
          lease,
          attempt: head.attempt,
        });
      }
      return leased;
    });
  }

  /** Records how a pulled match went: done, skipped, or an error that retries. */
  ackMatch(
    owner: string,
    id: string,
    input: { lease: string; error?: string; skip?: boolean },
  ): "acked" | "gone" | "stale" {
    return this.storage.transactionSync(() => {
      const now = Date.parse(this.now());
      const found = this.pendingOf(owner, now).find(
        (match) => `${match.seq}-${match.name}` === id,
      );
      if (found === undefined) return "gone" as const;
      if (input.skip === true) {
        this.storage.sql.exec(
          "UPDATE watcher_matches SET acked = 1 WHERE watcher = ? AND seq = ?",
          found.watcher,
          found.seq,
        );
        return "acked" as const;
      }
      if (found.lease !== input.lease) return "stale" as const;
      if (typeof input.error === "string") {
        // The try was counted when it was leased: an error only schedules the
        // next one, or ends the match when it was the last.
        if (found.attempt >= MATCH_ATTEMPTS_MAX) {
          this.giveUpMatch(found, input.error);
          return "acked" as const;
        }
        const wait = Math.min(
          MATCH_RETRY_MAX_MS,
          RETRY_MS * 2 ** Math.max(0, found.attempt - 1),
        );
        this.storage.sql.exec(
          "UPDATE watcher_matches SET lease_until = ? WHERE watcher = ? AND seq = ?",
          new Date(now + wait).toISOString(),
          found.watcher,
          found.seq,
        );
        return "acked" as const;
      }
      this.storage.sql.exec(
        "UPDATE watcher_matches SET acked = 1 WHERE watcher = ? AND seq = ?",
        found.watcher,
        found.seq,
      );
      return "acked" as const;
    });
  }

  /** A registration's pending matches, oldest first, with their lanes named. */
  private pendingOf(owner: string, nowMs: number): PendingMatch[] {
    const rows = this.storage.sql
      .exec(
        `SELECT wm.watcher, wm.seq, wm.lease_until, wm.attempt FROM watcher_matches wm
         JOIN watchers w ON w.id = wm.watcher
         WHERE w.actor = ? AND wm.acked = 0 ORDER BY wm.seq`,
        owner,
      )
      .toArray();
    const out: PendingMatch[] = [];
    for (const row of rows) {
      const spec = this.specOf(String(row.watcher));
      if (spec === null || spec.kind === "reg") continue;
      const name =
        spec.kind === "sync"
          ? SYNC_WATCHER
          : String(row.watcher).slice(
              String(row.watcher).indexOf("\u001f") + 1,
            );
      const payload = decodeJson(
        this.storage.sql
          .exec("SELECT payload FROM journal WHERE seq = ?", Number(row.seq))
          .toArray()[0]?.payload ?? null,
      );
      const messageId =
        isRecord(payload) && typeof payload.id === "number" ? payload.id : null;
      const threadRef =
        isRecord(payload) &&
        (typeof payload.thread === "number" ||
          typeof payload.thread === "string")
          ? String(payload.thread)
          : messageId === null
            ? null
            : messageRef(messageId);
      const lease =
        typeof row.lease_until === "string" ? row.lease_until : null;
      out.push({
        watcher: String(row.watcher),
        name,
        seq: Number(row.seq),
        lane: `${String(row.watcher)}\u001f${threadRef ?? ""}`,
        sync: spec.kind === "sync",
        lease: lease !== null && liveUntil(lease, nowMs) ? lease : null,
        attempt: Number(row.attempt),
        messageId,
      });
    }
    return out;
  }

  /** One watcher row's stored spec, or null when the row isn't there. */
  private specOf(watcher: string): WatcherSpec | null {
    const raw = this.storage.sql
      .exec("SELECT tail FROM watchers WHERE id = ?", watcher)
      .toArray()[0]?.tail;
    return decodeSpec(raw ?? null);
  }

  /** Ends a match whose tries are spent, and says so where an operator looks. */
  private giveUpMatch(match: PendingMatch, error: string): void {
    this.storage.sql.exec(
      "UPDATE watcher_matches SET acked = 1 WHERE watcher = ? AND seq = ?",
      match.watcher,
      match.seq,
    );
    console.error("[boardwalk-cf] watch.failed", {
      id: `${match.seq}-${match.name}`,
      attempts: match.attempt,
      error,
    });
  }

  private dropMatch(watcher: string, seq: number): void {
    this.storage.sql.exec(
      "DELETE FROM watcher_matches WHERE watcher = ? AND seq = ?",
      watcher,
      seq,
    );
  }

  // ── sync records ────────────────────────────────────────────────────────

  /**
   * The ownership claims an import's origin must pass before its message or
   * recovered replay records are written: a platform thread belongs to one
   * board thread board-wide, and a platform message to one board message.
   */
  claimOrigin(
    input: ClaimOriginInput,
    _from: string,
  ): { ok: true } | { ok: false; refusal: SyncRefusal } {
    const read = this.storage.transactionSync(() => {
      const owner = this.externalThreadOwner(input.thread);
      if (owner !== null && owner !== input.boardThread) {
        return {
          ok: false as const,
          refusal: {
            code: "already_synced" as const,
            detail: `${input.thread} is already synced with another thread`,
          },
        };
      }
      if (owner === null && input.boardThread !== null) {
        return {
          ok: false as const,
          refusal: {
            code: "not_synced" as const,
            detail: `${input.thread} isn't synced with this thread`,
          },
        };
      }
      const copy = this.findRow(findKey(input.thread, input.message));
      if (copy !== null) {
        return {
          ok: false as const,
          refusal: {
            code: "already_synced" as const,
            detail: `${input.message} in ${input.thread} is already on the board`,
          },
        };
      }
      return { ok: true as const };
    });
    return read;
  }

  /** Records where an import's message came from, after its write landed. */
  recordImport(input: {
    externalThread: string;
    externalMessage: string;
    boardThread: number;
    messageId: number;
    channel: string;
    asThread: boolean;
  }): void {
    commit(this.storage, {
      claim: fenceless,
      conflict: () => ({ code: "not_found" }) as SyncRefusal,
      apply: (tx) => {
        const owner = this.externalThreadOwner(input.externalThread);
        if (owner !== null && owner !== input.boardThread) {
          return { ok: true as const, value: null };
        }
        if (input.asThread) {
          tx.run(
            "INSERT OR IGNORE INTO sync_external_threads (external, thread) VALUES (?, ?)",
            input.externalThread,
            input.boardThread,
          );
          // A thread that arrives from a platform syncs with its platform
          // thread from birth: that thread is a target it joined, so what
          // the board says in it goes back there. Receipts add the rest.
          const record = this.readThreadRecord(input.boardThread) ?? {
            thread: messageRef(input.boardThread),
            root: messageRef(input.boardThread),
            channel: input.channel,
            targets: [],
            external: {},
            kinds: {},
          };
          if (
            !record.targets.includes(input.externalThread) ||
            record.external[input.externalThread] !== input.externalThread
          ) {
            this.writeThreadRecord(input.boardThread, {
              ...record,
              targets: record.targets.includes(input.externalThread)
                ? record.targets
                : [...record.targets, input.externalThread],
              external: {
                ...record.external,
                [input.externalThread]: input.externalThread,
              },
              kinds: { ...record.kinds, [input.externalThread]: "thread" },
            });
          }
        }
        tx.run(
          "INSERT OR IGNORE INTO sync_find (key, thread, message_id) VALUES (?, ?, ?)",
          findKey(input.externalThread, input.externalMessage),
          input.boardThread,
          input.messageId,
        );
        return { ok: true as const, value: null };
      },
    });
  }

  /** The board message an import's change names, or null when none does. */
  locate(origin: ImportLocation): number | null {
    return this.storage.transactionSync(() => {
      if (origin.message !== undefined) {
        return (
          this.findRow(findKey(origin.thread, origin.message))?.messageId ??
          null
        );
      }
      const owner = this.externalThreadOwner(origin.thread);
      if (owner === null) return null;
      const record = this.readThreadRecord(owner);
      return record === null ? null : Number(record.root);
    });
  }

  /**
   * Remembers that a platform message was deleted before the board ever
   * imported it, so a late or redelivered create for it lands nothing. A
   * message the board already knows is left as it is. Only a platform thread
   * the board already holds can remember one: answers whether it was recorded.
   */
  recordDeletedOrigin(
    externalThread: string,
    externalMessage: string,
  ): boolean {
    return this.storage.transactionSync(() => {
      const boardThread = this.externalThreadOwner(externalThread);
      if (boardThread === null) return false;
      this.storage.sql.exec(
        "INSERT OR IGNORE INTO sync_find (key, thread, message_id) VALUES (?, ?, NULL)",
        findKey(externalThread, externalMessage),
        boardThread,
      );
      return true;
    });
  }

  /** Whether a platform message was deleted before the board imported it. */
  originDeleted(externalThread: string, externalMessage: string): boolean {
    return this.storage.transactionSync(() => {
      const row = this.findRow(findKey(externalThread, externalMessage));
      return row !== null && row.messageId === null;
    });
  }

  /** A thread's sync record, as views read it. */
  threadRecord(boardThread: number): SyncThreadRecord | null {
    return this.readThreadRecord(boardThread);
  }

  /**
   * Attaches a target to a thread's sync record, making the record when the
   * thread has none yet. `attached` says whether the target was new. When
   * `targetKind` is `"thread"`, also claims external-thread ownership so
   * subsequent imports into that platform thread resolve to `boardThread`.
   */
  attachTarget(
    boardThread: number,
    channel: string,
    target: string,
    targetKind?: TargetKind,
  ): { ok: true; attached: boolean } | { ok: false; refusal: SyncRefusal } {
    return this.storage.transactionSync(() => {
      if (targetKind === "thread") {
        const owner = this.externalThreadOwner(target);
        if (owner !== null && owner !== boardThread) {
          return {
            ok: false as const,
            refusal: {
              code: "already_synced" as const,
              detail: `${target} is already synced with another thread`,
            },
          };
        }
      }
      const row = this.readThreadRecord(boardThread);
      const targets = row === null ? [] : [...row.targets];
      const already = targets.includes(target);
      if (!already) targets.push(target);
      const external = row === null ? {} : { ...row.external };
      const claimedNow = targetKind === "thread" && external[target] !== target;
      if (targetKind === "thread") {
        external[target] = target;
        this.storage.sql.exec(
          "INSERT OR IGNORE INTO sync_external_threads (external, thread) VALUES (?, ?)",
          target,
          boardThread,
        );
      }
      if (already && !claimedNow) {
        return { ok: true as const, attached: false };
      }
      this.writeThreadRecord(boardThread, {
        thread: messageRef(boardThread),
        root: row === null ? messageRef(boardThread) : row.root,
        channel: row === null ? channel : row.channel,
        targets,
        external,
        kinds: {
          ...(row === null ? {} : row.kinds),
          ...(targetKind !== undefined ? { [target]: targetKind } : {}),
        },
      });
      return { ok: true as const, attached: !already };
    });
  }

  /**
   * Records what a sync delivered about one message. A delivery's target must
   * be one of the caller's keys, one the thread syncs with, and — with an
   * external location — one no other board thread or message syncs with.
   */
  recordReceipt(
    input: RecordReceiptInput,
  ): { ok: true } | { ok: false; refusal: SyncRefusal } {
    return this.storage.transactionSync(() => {
      const keyAt = input.target.indexOf(":");
      const key = keyAt === -1 ? input.target : input.target.slice(0, keyAt);
      if (!input.entries.includes(key)) {
        return {
          ok: false as const,
          refusal: {
            code: "wrong_key" as const,
            detail: `this caller doesn't sync ${key} here`,
          },
        };
      }
      const record = this.readThreadRecord(input.boardThread);
      if (record === null || !record.targets.includes(input.target)) {
        return {
          ok: false as const,
          refusal: {
            code: "not_a_target" as const,
            detail: `the thread doesn't sync with ${input.target}`,
          },
        };
      }
      const external = input.external ?? null;
      if (external !== null) {
        if (!external.thread.startsWith(`${key}:`)) {
          return {
            ok: false as const,
            refusal: {
              code: "bad_external" as const,
              detail: `a delivery to ${input.target} lands under ${key}`,
            },
          };
        }
        const owner = this.externalThreadOwner(external.thread);
        if (owner !== null && owner !== input.boardThread) {
          return {
            ok: false as const,
            refusal: {
              code: "already_synced" as const,
              detail: `${external.thread} is already synced with another thread`,
            },
          };
        }
        const copy = this.findRow(findKey(external.thread, external.message));
        if (
          copy !== null &&
          copy.messageId !== null &&
          copy.messageId !== input.messageId
        ) {
          return {
            ok: false as const,
            refusal: {
              code: "already_synced" as const,
              detail: `${external.message} in ${external.thread} is another board message's`,
            },
          };
        }
      }
      const previous = this.db
        .select({ data: syncReceiptsTable.data })
        .from(syncReceiptsTable)
        .where(
          and(
            eq(syncReceiptsTable.messageId, input.messageId),
            eq(syncReceiptsTable.target, input.target),
          ),
        )
        .get();
      const stored = decodeJson(previous?.data ?? null);
      const data: Record<string, unknown> = isRecord(stored)
        ? { ...stored }
        : {};
      if (external !== null) {
        data.thread = external.thread;
        data.message = external.message;
      }
      if (input.kind === "files") {
        data.files =
          input.files === null || input.files === undefined
            ? null
            : [...input.files];
        delete data.error;
      }
      if (input.kind === "message") {
        // Files are unset until they are sent: a delivery that went without
        // them says nothing, and must not read as a platform's refusal.
        if (input.files !== undefined)
          data.files = input.files === null ? null : [...input.files];
        else if (data.files === null) delete data.files;
        delete data.error;
      }
      if (input.kind === "failed" && input.error !== undefined)
        data.error = input.error;
      this.storage.sql.exec(
        "INSERT INTO sync_receipts (message_id, target, data) VALUES (?, ?, ?) ON CONFLICT (message_id, target) DO UPDATE SET data = excluded.data",
        input.messageId,
        input.target,
        JSON.stringify(data),
      );
      if (external !== null) {
        this.storage.sql.exec(
          "INSERT OR REPLACE INTO sync_find (key, thread, message_id) VALUES (?, ?, ?)",
          findKey(external.thread, external.message),
          input.boardThread,
          input.messageId,
        );
        // A root that lands in a platform channel starts a platform thread
        // there. The board thread syncs with it from then on: its replies
        // go to it, and what the platform says in it comes back here.
        const targetKind =
          record.kinds[input.target] ??
          (isThreadTarget(input.target) ? "thread" : "channel");
        if (
          input.kind === "message" &&
          input.messageId === input.boardThread &&
          targetKind === "channel"
        ) {
          this.storage.sql.exec(
            "INSERT OR IGNORE INTO sync_external_threads (external, thread) VALUES (?, ?)",
            external.thread,
            input.boardThread,
          );
          if (record.external[input.target] !== external.thread) {
            this.writeThreadRecord(input.boardThread, {
              ...record,
              external: { ...record.external, [input.target]: external.thread },
            });
          }
        }
      }
      return { ok: true as const };
    });
  }

  /**
   * One message's copies on the caller's own sync targets, by target: where
   * a receipt says it landed, and for a message a platform wrote, where it
   * came from — the importing principal's alone, when `principal` names one.
   */
  copiesOf(
    messageIds: readonly number[],
    entries: readonly string[],
    principal?: string,
  ): Record<string, Record<string, ExternalCopy>> {
    const out: Record<string, Record<string, ExternalCopy>> = {};
    const keyOf = (target: string): string => {
      const keyAt = target.indexOf(":");
      return keyAt === -1 ? target : target.slice(0, keyAt);
    };
    for (const id of messageIds) {
      const rows = this.db
        .select({
          target: syncReceiptsTable.target,
          data: syncReceiptsTable.data,
        })
        .from(syncReceiptsTable)
        .where(eq(syncReceiptsTable.messageId, id))
        .orderBy(asc(syncReceiptsTable.target))
        .all();
      const copies: Record<string, ExternalCopy> = {};
      // An imported message is its platform message's copy already, so a
      // change the board makes to it can reach the platform one.
      const imported = this.reads.message(id);
      const origin = imported?.origin ?? null;
      if (
        imported !== null &&
        origin !== null &&
        entries.includes(keyOf(origin.thread)) &&
        (principal === undefined || imported.by.principal === principal)
      ) {
        copies[origin.thread] = {
          thread: origin.subthread ?? origin.thread,
          message: origin.message,
        };
      }
      for (const row of rows) {
        const target = row.target;
        if (!entries.includes(keyOf(target))) continue;
        const data = decodeJson(row.data);
        if (!isRecord(data) || typeof data.thread !== "string") continue;
        const copy: ExternalCopy = {
          thread: data.thread,
          message: String(data.message ?? ""),
        };
        if (Array.isArray(data.files)) copy.files = data.files as string[];
        else if (data.files === null) copy.files = null;
        copies[target] = copy;
      }
      out[messageRef(id)] = copies;
    }
    return out;
  }

  private readThreadRecord(boardThread: number): SyncThreadRecord | null {
    const row = this.db
      .select({ data: syncThreadsTable.data })
      .from(syncThreadsTable)
      .where(eq(syncThreadsTable.thread, boardThread))
      .get();
    const parsed = decodeJson(row?.data ?? null);
    if (!isRecord(parsed)) return null;
    const root = parsed.root;
    const storedChannel = parsed.channel;
    const targets = parsed.targets;
    const external = parsed.external;
    if (
      typeof root !== "string" ||
      typeof storedChannel !== "string" ||
      !Array.isArray(targets) ||
      !targets.every((one) => typeof one === "string") ||
      !isRecord(external)
    )
      return null;
    const liveMessage = this.reads.message(boardThread);
    const channel = liveMessage?.channel ?? storedChannel;
    const map: Record<string, string> = {};
    for (const [target, at] of Object.entries(external))
      if (typeof at === "string") map[target] = at;
    const kinds: Record<string, TargetKind> = {};
    if (isRecord(parsed.kinds))
      for (const [target, kind] of Object.entries(parsed.kinds))
        if (kind === "channel" || kind === "thread") kinds[target] = kind;
    return {
      thread: messageRef(boardThread),
      root,
      channel,
      targets: targets as string[],
      external: map,
      kinds,
    };
  }

  private writeThreadRecord(
    boardThread: number,
    record: SyncThreadRecord,
  ): void {
    const encoded = JSON.stringify({
      root: record.root,
      channel: record.channel,
      targets: record.targets,
      external: record.external,
      ...(Object.keys(record.kinds).length > 0 ? { kinds: record.kinds } : {}),
    });
    this.db
      .insert(syncThreadsTable)
      .values({ thread: boardThread, data: encoded })
      .onConflictDoUpdate({
        target: syncThreadsTable.thread,
        set: { data: encoded },
      })
      .run();
  }

  /** The board thread a platform thread belongs to, or null when none does. */
  private externalThreadOwner(external: string): number | null {
    const row = this.db
      .select({ thread: syncExternalThreadsTable.thread })
      .from(syncExternalThreadsTable)
      .where(eq(syncExternalThreadsTable.external, external))
      .get();
    return row ? row.thread : null;
  }

  private findRow(
    key: string,
  ): { thread: number; messageId: number | null } | null {
    const row = this.db
      .select({
        thread: syncFindTable.thread,
        messageId: syncFindTable.messageId,
      })
      .from(syncFindTable)
      .where(eq(syncFindTable.key, key))
      .get();
    if (!row) return null;
    return {
      thread: row.thread,
      messageId: row.messageId,
    };
  }

  /** The board thread a platform thread belongs to, for a lookup by it. */
  ownedThread(external: string): number | null {
    return this.externalThreadOwner(external);
  }

  /** The board message a platform message is a copy of, or came in as. */
  findMessageId(
    externalThread: string,
    externalMessage: string,
  ): number | null {
    return this.storage.transactionSync(
      () =>
        this.findRow(findKey(externalThread, externalMessage))?.messageId ??
        null,
    );
  }

  // ── the inbox ───────────────────────────────────────────────────────────

  /**
   * Pushes platform events into one principal's sync key inbox, deduplicated
   * by their platform ids: a second push of an id already there lands nothing.
   * The whole batch lands together or not at all, and not at all when its new
   * events would take the inbox past its unacked cap.
   */
  pushInbox(
    owner: string,
    key: string,
    items: readonly InboxPushItem[],
  ): { ok: true } | { ok: false; refusal: TooLarge | InboxFull } {
    for (const item of items) {
      const tooLarge = guardJsonBytes({ event: item.event, raw: item.raw });
      if (tooLarge !== null) return { ok: false, refusal: tooLarge };
    }
    const rowId = (item: InboxPushItem): string =>
      `${owner}\u001f${key}\u001f${item.id}`;
    const limit = this.inboxUnackedMax;
    const outcome = commit<InboxFull, null>(this.storage, {
      claim: fenceless,
      conflict: () => ({ code: "inbox_full", key, limit }),
      apply: (tx) => {
        const fresh = new Set<string>();
        for (const item of items) {
          const id = rowId(item);
          if (
            tx.rows("SELECT 1 AS ok FROM inbox_events WHERE id = ?", id)
              .length === 0
          )
            fresh.add(id);
        }
        // A push of ids already here lands nothing, so it is never refused.
        if (fresh.size > 0) {
          const waiting = tx.rows(
            "SELECT COUNT(*) AS n FROM (SELECT 1 FROM inbox_events WHERE owner = ? AND key = ? AND acked = 0 LIMIT ?)",
            owner,
            key,
            limit + 1,
          );
          if (Number(waiting[0]?.n ?? 0) + fresh.size > limit) {
            return {
              ok: false as const,
              conflict: { code: "inbox_full" as const, key, limit },
            };
          }
        }
        for (const item of items) {
          const thread =
            isRecord(item.event) && typeof item.event.thread === "string"
              ? item.event.thread
              : "";
          tx.run(
            `INSERT OR IGNORE INTO inbox_events
               (id, owner, key, dedupe, thread, arrival, event, raw, lease_until, acked, attempt, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, ?)`,
            rowId(item),
            owner,
            key,
            item.id,
            thread,
            tx.nextId("inbox"),
            JSON.stringify(item.event),
            item.raw === undefined ? null : JSON.stringify(item.raw),
            this.now(),
          );
        }
        return { ok: true as const, value: null };
      },
    });
    if (!outcome.ok) return { ok: false, refusal: outcome.conflict };
    return { ok: true };
  }

  /**
   * Leases the owning principal's next inbox events: one platform thread's
   * oldest at a time, in order, until each is acked. An event its puller can
   * no longer have is dropped; a lease whose time has passed reads as free.
   * Lanes are picked from the small columns alone; an event's payload is read
   * only once it is leased.
   */
  nextInbox(
    owner: string,
    key: string,
    options: { visible(): boolean; limit: number; now: number },
  ): InboxLease[] {
    return this.storage.transactionSync(() => {
      const rows = this.storage.sql
        .exec(
          "SELECT id, thread, lease_until, attempt FROM inbox_events WHERE owner = ? AND key = ? AND acked = 0 ORDER BY arrival",
          owner,
          key,
        )
        .toArray();
      // Each lane's head is its oldest unacked event; rows come oldest first,
      // so the first row seen for a thread is its head, and lanes keep the
      // order of their heads.
      const heads = new Map<string, SqlRow>();
      for (const row of rows) {
        const lane = String(row.thread);
        if (!heads.has(lane)) heads.set(lane, row);
      }
      const leased: InboxLease[] = [];
      for (const [lane, head] of heads) {
        if (leased.length >= options.limit) break;
        const attempt = Number(head.attempt);
        if (liveUntil(head.lease_until ?? null, options.now)) continue;
        // Every try it had ran out or failed: the inbox gives up on it, so
        // the events behind it in its lane can go. The next pull takes them.
        if (attempt >= INBOX_ATTEMPTS_MAX) {
          this.storage.sql.exec(
            "UPDATE inbox_events SET acked = 1 WHERE id = ? AND owner = ?",
            String(head.id),
            owner,
          );
          continue;
        }
        if (!options.visible()) {
          this.storage.sql.exec(
            "DELETE FROM inbox_events WHERE id = ? AND owner = ?",
            String(head.id),
            owner,
          );
          continue;
        }
        const lease = new Date(options.now + LEASE_MS).toISOString();
        this.storage.sql.exec(
          "UPDATE inbox_events SET lease_until = ?, attempt = ? WHERE id = ? AND owner = ?",
          lease,
          attempt + 1,
          String(head.id),
          owner,
        );
        const payload = this.storage.sql
          .exec(
            "SELECT event, raw FROM inbox_events WHERE id = ? AND owner = ?",
            String(head.id),
            owner,
          )
          .toArray()[0];
        leased.push({
          id: String(head.id),
          thread: lane,
          lease,
          attempt,
          event: (decodeJson(payload?.event ?? null) ?? {}) as JsonValue,
          raw: (decodeJson(payload?.raw ?? null) ?? null) as JsonValue,
        });
      }
      return leased;
    });
  }

  /** Records how a leased inbox event went: done, or an error that retries. */
  ackInbox(
    owner: string,
    key: string,
    id: string,
    input: { lease: string; error?: string },
  ): "acked" | "gone" | "stale" {
    return this.storage.transactionSync(() => {
      const now = Date.parse(this.now());
      const row = this.storage.sql
        .exec(
          "SELECT lease_until, attempt, acked FROM inbox_events WHERE id = ? AND owner = ? AND key = ?",
          id,
          owner,
          key,
        )
        .toArray()[0];
      if (!row || row.acked === 1) return "gone" as const;
      if (row.lease_until !== input.lease) return "stale" as const;
      if (
        typeof input.error === "string" &&
        Number(row.attempt) < INBOX_ATTEMPTS_MAX
      ) {
        this.storage.sql.exec(
          // The try was counted when it was leased: an error only schedules
          // the retry, so one failure is one attempt. The last try's failure
          // schedules none: the event is done with, as an ack would leave it.
          "UPDATE inbox_events SET lease_until = ? WHERE id = ? AND owner = ? AND key = ?",
          new Date(now + RETRY_MS).toISOString(),
          id,
          owner,
          key,
        );
        return "acked" as const;
      }
      this.storage.sql.exec(
        "UPDATE inbox_events SET acked = 1 WHERE id = ? AND owner = ? AND key = ?",
        id,
        owner,
        key,
      );
      return "acked" as const;
    });
  }

  /**
   * The owning principal's raw inbox events, newest first, for debugging sync.
   * The channel filter and the limit run in SQL, so a read holds no more
   * payloads than it answers.
   */
  listInbox(
    owner: string,
    key: string,
    options: { channel?: string; limit: number },
  ): InboxEntryRow[] {
    const filtered = options.channel !== undefined;
    const bindings: SqlValue[] = [owner, key];
    if (options.channel !== undefined) bindings.push(options.channel);
    bindings.push(options.limit);
    const rows = this.storage.sql
      .exec(
        `SELECT id, event, raw, created_at FROM inbox_events
         WHERE owner = ? AND key = ?${
           filtered
             ? " AND CASE WHEN json_valid(event) THEN COALESCE(json_extract(event, '$.channel'), '') END = ?"
             : ""
         }
         ORDER BY arrival DESC LIMIT ?`,
        ...bindings,
      )
      .toArray();
    const out: InboxEntryRow[] = [];
    for (const row of rows) {
      const event = decodeJson(row.event ?? null);
      if (!isRecord(event)) continue;
      out.push({
        id: String(row.id),
        channel: typeof event.channel === "string" ? event.channel : "",
        createdAt: String(row.created_at),
        event: event as JsonValue,
        raw: (decodeJson(row.raw ?? null) ?? null) as JsonValue,
      });
    }
    return out;
  }
}
