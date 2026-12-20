import type { Permission } from "@vercel/board/access";
import type { SqlValue, Storage } from "../storage/interface.ts";

/** A principal as a grant stores it, matching Board's GrantPrincipal union. */
export type StoredGrantPrincipal =
  | { kind: "user"; userId: string; email?: string }
  | {
      kind: "project";
      projectId: string;
      name?: string;
      environments: readonly string[];
      teamId?: string;
    }
  | {
      kind: "github";
      repository: string;
      repositoryId?: string;
      workflow?: string;
      branch?: string;
      event?: string;
    }
  | {
      kind: "oidc";
      issuer: string;
      claims: Readonly<Record<string, string | readonly string[]>>;
      audience?: string;
    }
  | { kind: "all-users" }
  | { kind: "all-projects"; environments: readonly string[] }
  | { kind: "app"; clientId: string; name?: string }
  | { kind: "all-apps" }
  | { kind: "everyone" };

/** A grant's `can` map as written (preserving empty-permission overrides). */
export type WrittenCan = Readonly<
  Record<string, "all" | readonly Permission[]>
>;

/** One grant row as persisted in SQLite. */
export interface GrantRow {
  id: number;
  principals: StoredGrantPrincipal[];
  can: WrittenCan;
  by: string | null;
  at: string | null;
}

/** One grant in the shape `@vercel/board` policy/access evaluation consumes. */
export interface StoredGrantRecord {
  id: string;
  principals: readonly StoredGrantPrincipal[];
  can: WrittenCan;
}

export interface GrantsStoreOptions {
  /** Clock for stored grant timestamps; defaults to real UTC ISO timestamps. */
  now?: () => string;
}

/** Formats a numeric grant row id into Board's `g<n>` ref format. */
export function grantRef(id: number): string {
  return `g${id}`;
}

/** Parses a `g<n>` grant ref into its positive integer id, or null if invalid. */
export function parseGrantRef(id: string): number | null {
  const match = /^g([1-9]\d{0,15})$/.exec(id);
  if (match === null) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * The grants a board starts with:
 * - g1: all-users -> * : all
 * - g2: all-projects (production, preview, development) -> * : read, post, react, label, sync
 * - g3: all-apps -> * : read, post, react, label
 * Any of these may be updated or revoked like user-created grants; seeding runs
 * once per board (tracked in `grants_meta`) so revoking all defaults never re-seeds them.
 */
const STARTING_GRANTS: readonly {
  id: number;
  principals: readonly StoredGrantPrincipal[];
  can: WrittenCan;
}[] = [
  {
    id: 1,
    principals: [{ kind: "all-users" }],
    can: { "*": "all" },
  },
  {
    id: 2,
    principals: [
      {
        kind: "all-projects",
        environments: ["production", "preview", "development"],
      },
    ],
    can: { "*": ["read", "post", "react", "label", "sync"] },
  },
  {
    id: 3,
    principals: [{ kind: "all-apps" }],
    can: { "*": ["read", "post", "react", "label"] },
  },
];

const GRANTS_TABLES: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS grants (
    id INTEGER PRIMARY KEY,
    principals TEXT NOT NULL,
    can TEXT NOT NULL,
    by TEXT,
    at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS grants_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
];

function decodeRow(row: Record<string, SqlValue>): GrantRow {
  const principals = JSON.parse(
    String(row.principals),
  ) as StoredGrantPrincipal[];
  const can = JSON.parse(String(row.can)) as WrittenCan;
  return {
    id: Number(row.id),
    principals,
    can,
    by: row.by === null || row.by === undefined ? null : String(row.by),
    at: row.at === null || row.at === undefined ? null : String(row.at),
  };
}

/**
 * Durable SQLite store for in-board access grants on the single Storage seam.
 * Initializes its own tables idempotently and executes all mutations synchronously.
 */
export class GrantsStore {
  private readonly storage: Storage;
  private readonly now: () => string;

  constructor(storage: Storage, options: GrantsStoreOptions = {}) {
    this.storage = storage;
    this.now = options.now ?? (() => new Date().toISOString());
    this.init();
  }

  private init(): void {
    this.storage.transactionSync(() => {
      for (const ddl of GRANTS_TABLES) {
        this.storage.sql.exec(ddl);
      }
      const next = this.storage.sql
        .exec("SELECT value FROM grants_meta WHERE key = 'next_id'")
        .toArray()[0];
      if (next === undefined) {
        for (const seed of STARTING_GRANTS) {
          this.storage.sql.exec(
            "INSERT OR IGNORE INTO grants (id, principals, can, by, at) VALUES (?, ?, ?, NULL, NULL)",
            seed.id,
            JSON.stringify(seed.principals),
            JSON.stringify(seed.can),
          );
        }
        this.storage.sql.exec(
          "INSERT INTO grants_meta (key, value) VALUES ('next_id', '4')",
        );
      }
    });
  }

  /** Lists all current grants in ascending numeric id order. */
  list(): GrantRow[] {
    const rows = this.storage.sql
      .exec("SELECT id, principals, can, by, at FROM grants ORDER BY id ASC")
      .toArray();
    return rows.map(decodeRow);
  }

  /** Reads one grant by numeric id, or null if absent. */
  get(id: number): GrantRow | null {
    const row = this.storage.sql
      .exec("SELECT id, principals, can, by, at FROM grants WHERE id = ?", id)
      .toArray()[0];
    return row === undefined ? null : decodeRow(row);
  }

  /** Reads all grants in the StoredGrant shape consumed by Board's policy engine. */
  storedGrants(): StoredGrantRecord[] {
    return this.list().map((row) => ({
      id: grantRef(row.id),
      principals: row.principals,
      can: row.can,
    }));
  }

  /** Atomically creates one or more grants in a single transaction, returning them in order. */
  createMany(
    entries: readonly {
      principals: readonly StoredGrantPrincipal[];
      can: WrittenCan;
      by: string;
    }[],
  ): GrantRow[] {
    if (entries.length === 0) return [];
    const at = this.now();
    return this.storage.transactionSync(() => {
      const metaRow = this.storage.sql
        .exec("SELECT value FROM grants_meta WHERE key = 'next_id'")
        .toArray()[0];
      let nextId = metaRow === undefined ? 1 : Number(metaRow.value);
      const created: GrantRow[] = [];
      for (const entry of entries) {
        const id = nextId++;
        this.storage.sql.exec(
          "INSERT INTO grants (id, principals, can, by, at) VALUES (?, ?, ?, ?, ?)",
          id,
          JSON.stringify(entry.principals),
          JSON.stringify(entry.can),
          entry.by,
          at,
        );
        created.push({
          id,
          principals: [...entry.principals],
          can: entry.can,
          by: entry.by,
          at,
        });
      }
      this.storage.sql.exec(
        "INSERT INTO grants_meta (key, value) VALUES ('next_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        String(nextId),
      );
      return created;
    });
  }

  /** Replaces a grant's principals and `can` in one transaction, returning null if absent. */
  update(
    id: number,
    patch: {
      principals: readonly StoredGrantPrincipal[];
      can: WrittenCan;
      by: string;
    },
  ): GrantRow | null {
    const at = this.now();
    return this.storage.transactionSync(() => {
      const existing = this.storage.sql
        .exec("SELECT id FROM grants WHERE id = ?", id)
        .toArray()[0];
      if (existing === undefined) return null;
      this.storage.sql.exec(
        "UPDATE grants SET principals = ?, can = ?, by = ?, at = ? WHERE id = ?",
        JSON.stringify(patch.principals),
        JSON.stringify(patch.can),
        patch.by,
        at,
        id,
      );
      return {
        id,
        principals: [...patch.principals],
        can: patch.can,
        by: patch.by,
        at,
      };
    });
  }

  /** Deletes a grant by numeric id; returns true if a row was removed. */
  revoke(id: number): boolean {
    return this.storage.transactionSync(() => {
      const existing = this.storage.sql
        .exec("SELECT id FROM grants WHERE id = ?", id)
        .toArray()[0];
      if (existing === undefined) return false;
      this.storage.sql.exec("DELETE FROM grants WHERE id = ?", id);
      return true;
    });
  }

  /**
   * Rewrites the `can` maps of affected grants inside an already-open transaction
   * (used by atomic channel rename so the channel and its grant lines commit together).
   */
  applyCansWith(
    run: (query: string, ...bindings: SqlValue[]) => void,
    changes: readonly { id: number; can: WrittenCan; by: string }[],
  ): void {
    if (changes.length === 0) return;
    const at = this.now();
    for (const change of changes) {
      run(
        "UPDATE grants SET can = ?, by = ?, at = ? WHERE id = ?",
        JSON.stringify(change.can),
        change.by,
        at,
        change.id,
      );
    }
  }
}
