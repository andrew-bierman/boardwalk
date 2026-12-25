import {
  HttpError,
  type BoardBinding,
  type Caller,
  type Explanation,
  type GrantView,
  type PrincipalView,
  type Protocol,
  type ProtocolMethods,
} from "@vercel/board";
import {
  checkGrantChange,
  compileAccess,
  explainGrants,
  FULL_ACCESS,
  grantAccess,
  InvalidCan,
  parseCan,
  PERMISSIONS,
  renamedGrants,
  subPrefix,
  type Access,
  type Caller as GrantCaller,
  type GrantFacts,
  type GrantsRenameRefusal,
  type Known,
  type Permission,
} from "@vercel/board/access";
import { accessOf } from "./events.ts";
import type { Tx } from "../store/commit.ts";
import {
  grantRef,
  parseGrantRef,
  type GrantRow,
  type GrantsStore,
  type StoredGrantPrincipal,
  type StoredGrantRecord,
  type WrittenCan,
} from "../store/grants-store.ts";

const GRANT_PATTERNS_MAX = 64;
const GRANT_PRINCIPALS_MAX = 32;
const GRANT_CLAIMS_MAX = 32;
const GRANT_VALUES_MAX = 32;
const GRANT_VALUE_MAX = 1_000;

const PROTO_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const TEAM_ENVIRONMENTS: readonly string[] = [
  "production",
  "preview",
  "development",
];
const VERCEL_ISSUER = /^https:\/\/oidc\.vercel\.com(?:\/[a-z0-9-]+)?$/;
const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";
const PROJECT_ID = /^prj_[A-Za-z0-9]+$/;
const USER_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/;
const LOGIN = /^[a-z0-9][a-z0-9._-]{0,63}@[a-z0-9][a-z0-9.-]{0,127}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const PERMISSION_ORDER = new Map<string, number>(
  PERMISSIONS.map((perm, idx) => [perm, idx]),
);
const NO_ACCESS = compileAccess([]);

type PrincipalInput = Protocol["createGrant"]["input"]["principals"][number];
type RemovalPrincipalInput = NonNullable<
  Protocol["updateGrant"]["input"]["remove"]
>[number];

export interface GrantsRoutesOptions {
  binding?: () => BoardBinding | null;
}

export type GrantsRoutes = Pick<
  ProtocolMethods,
  | "grants"
  | "createGrant"
  | "createGrants"
  | "updateGrant"
  | "explain"
  | "revokeGrant"
> & {
  /**
   * Resolves async team context upfront and returns a synchronous transaction
   * hook that evaluates and rewrites grants atomically inside the channel
   * rename transaction (preventing TOCTOU races across `await`).
   */
  prepareChannelRename(
    caller: Caller,
    rename: { from: string; to: string },
  ): Promise<(tx: Tx) => void>;
};

interface ResolvedIdentity {
  principal: Known & { access: Access };
  actorId: string;
}

function badRequest(message: string, code = "invalid_request"): HttpError {
  return new HttpError(400, code, message);
}

function invalidGrant(message: string): HttpError {
  return new HttpError(400, "invalid_grant", message);
}

function forbidden(message: string): HttpError {
  return new HttpError(403, "forbidden", message);
}

function notFound(message: string, code: string): HttpError {
  return new HttpError(404, code, message);
}

function unreachable(what: string): HttpError {
  return forbidden(
    `this token can't ${what}: it needs manage wherever that grant reaches`,
  );
}

function isPermission(value: string): value is Permission {
  return PERMISSION_ORDER.has(value);
}

function privateHost(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (
    name.startsWith("[") ||
    /^\d+(\.\d+){3}$/.test(name) ||
    /^\d+$/.test(name)
  ) {
    return true;
  }
  if (!name.includes(".") || name === "localhost") return true;
  return /\.(localhost|local|internal|home|lan|corp|intranet)$/.test(name);
}

function issuerName(iss: string): string {
  const url = new URL(iss);
  return `${url.host}${url.pathname.replace(/\/+$/, "")}`.replace(
    /[%:]/g,
    (char) => (char === "%" ? "%25" : "%3A"),
  );
}

function workflowPath(workflow: string): string {
  return workflow.includes("/") ? workflow : `.github/workflows/${workflow}`;
}

function environmentsOf(given: readonly string[]): string[] {
  const rank = (env: string): number => {
    const idx = TEAM_ENVIRONMENTS.indexOf(env);
    return idx === -1 ? TEAM_ENVIRONMENTS.length : idx;
  };
  return [...new Set(given)].sort(
    (a, b) => rank(a) - rank(b) || a.localeCompare(b),
  );
}

function grantIssuers(
  grants: readonly { readonly principals: readonly StoredGrantPrincipal[] }[],
): string[] {
  const issuers = new Set<string>();
  for (const grant of grants) {
    for (const principal of grant.principals) {
      if (principal.kind === "oidc") issuers.add(principal.issuer);
    }
  }
  return [...issuers];
}

function checkIssuer(issuer: string, trusted: readonly string[]): void {
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    throw invalidGrant(
      `an oidc principal's issuer is an https URL, got ${issuer}`,
    );
  }
  const normalized = issuer.replace(/\/+$/, "");
  if (VERCEL_ISSUER.test(normalized)) {
    throw invalidGrant(
      "name Vercel's deployments as a project or all-projects, not as an oidc issuer",
    );
  }
  if (normalized === GITHUB_ISSUER) {
    throw invalidGrant(
      "name GitHub Actions runs as a github principal, not as an oidc issuer",
    );
  }
  if (
    url.protocol !== "https:" ||
    url.search !== "" ||
    url.hash !== "" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw invalidGrant(
      `an oidc principal's issuer is an https URL with no query or credentials, got ${issuer}`,
    );
  }
  if (privateHost(url.hostname)) {
    throw invalidGrant(
      `an oidc principal's issuer is on the internet, not ${url.hostname}`,
    );
  }
  const name = issuerName(issuer);
  const other = trusted.find(
    (candidate) =>
      candidate !== issuer &&
      /^https:/.test(candidate) &&
      issuerName(candidate) === name,
  );
  if (other !== undefined) {
    throw invalidGrant(
      `issuers ${other} and ${issuer} name the same principals, oidc:${name}:<sub>: use ${other}`,
    );
  }
}

function checkClaims(
  issuer: string,
  given: Readonly<Record<string, string | readonly string[]>>,
  removal: boolean,
): Record<string, string | string[]> {
  const entries = Object.entries(given);
  if (!removal && !entries.some(([name]) => name === "sub")) {
    throw invalidGrant(
      `name a sub for ${issuer}, like project_path:acme/api:*: it signs tokens for everyone it serves, and only a sub says whose a token is`,
    );
  }
  if (entries.length > GRANT_CLAIMS_MAX) {
    throw invalidGrant(
      `an oidc principal names at most ${GRANT_CLAIMS_MAX} claims`,
    );
  }
  const safe = Object.create(null) as Record<string, string | string[]>;
  for (const [name, value] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    if (PROTO_KEYS.has(name)) {
      throw invalidGrant(`claim name ${JSON.stringify(name)} is not allowed`);
    }
    const values =
      typeof value === "string"
        ? [value]
        : Array.isArray(value)
          ? [...new Set(value)]
          : [];
    if (
      values.length === 0 ||
      values.some((one) => typeof one !== "string" || one === "")
    ) {
      throw invalidGrant(
        `claim ${name} has no value to match: give a string, or a list of them`,
      );
    }
    if (
      values.length > GRANT_VALUES_MAX ||
      values.some((one) => one.length > GRANT_VALUE_MAX)
    ) {
      throw invalidGrant(
        `claim ${name} lists at most ${GRANT_VALUES_MAX} values of up to ${GRANT_VALUE_MAX} characters`,
      );
    }
    const wild =
      name === "sub" && !removal
        ? values.find((one) => one.includes("*") && subPrefix(one) === null)
        : undefined;
    if (wild === "*") {
      throw invalidGrant(
        `sub * is everyone ${issuer} serves: name a sub, or how one starts, like project_path:acme/api:*`,
      );
    }
    if (wild !== undefined) {
      throw invalidGrant(
        `a sub's * goes last, right after a : or a /, like project_path:acme/api:*, got ${wild}`,
      );
    }
    const sorted = [...values].sort();
    safe[name] = sorted.length === 1 ? sorted[0]! : sorted;
  }
  const claims: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(safe)) {
    claims[k] = v;
  }
  return claims;
}

function checkPrincipal(
  input: PrincipalInput | RemovalPrincipalInput,
  trusted: readonly string[],
  removal: boolean,
  team: string | null,
  logins: boolean,
): StoredGrantPrincipal {
  switch (input.kind) {
    case "user": {
      if (input.email !== undefined && input.userId !== undefined) {
        throw invalidGrant("a user is its email or its userId, not both");
      }
      if (input.email !== undefined && !logins) {
        throw invalidGrant(
          `this board can't look up ${input.email}: it verifies tokens itself, so name the user by ID, { kind: 'user', userId }`,
        );
      }
      const login = (
        input.email ??
        (logins && input.userId?.includes("@") ? input.userId : undefined)
      )?.toLowerCase();
      if (login !== undefined) {
        if (!LOGIN.test(login)) {
          throw invalidGrant(
            `a user here is the login they're known by, like ada@example.com, got ${login}`,
          );
        }
        return { kind: "user", userId: login };
      }
      if (input.userId === undefined || !USER_ID.test(input.userId)) {
        throw invalidGrant("a user is its userId, letters, numbers, and ._-");
      }
      return { kind: "user", userId: input.userId };
    }
    case "project": {
      if (!PROJECT_ID.test(input.project)) {
        throw invalidGrant(
          `this board can't look up the project ${input.project}: it verifies tokens itself, so name it by ID, prj_…`,
        );
      }
      if (removal) {
        return { kind: "project", projectId: input.project, environments: [] };
      }
      if (input.environments === undefined || input.environments.length === 0) {
        throw invalidGrant(
          `a project names the environments its deployments get in from, like ['production']`,
        );
      }
      return {
        kind: "project",
        projectId: input.project,
        environments: environmentsOf(input.environments),
        ...(team !== null ? { teamId: team } : {}),
      };
    }
    case "all-projects": {
      if (removal) {
        return { kind: "all-projects", environments: [] };
      }
      if (input.environments === undefined || input.environments.length === 0) {
        throw invalidGrant(
          `all-projects names the environments its deployments get in from, like ['production']`,
        );
      }
      const custom = input.environments.filter(
        (env) => !TEAM_ENVIRONMENTS.includes(env),
      );
      if (custom.length > 0) {
        throw invalidGrant(
          `all-projects names production, preview, or development: ${custom[0]} is one project's`,
        );
      }
      return {
        kind: "all-projects",
        environments: environmentsOf(input.environments),
      };
    }
    case "github": {
      if (!REPOSITORY.test(input.repository)) {
        throw invalidGrant(
          `a github principal's repository is owner/name, got ${input.repository}`,
        );
      }
      return {
        kind: "github",
        repository: input.repository,
        ...(input.workflow !== undefined
          ? { workflow: workflowPath(input.workflow) }
          : {}),
        ...(input.branch !== undefined
          ? { branch: input.branch.replace(/^refs\/heads\//, "") }
          : {}),
        ...(input.event !== undefined ? { event: input.event } : {}),
      };
    }
    case "oidc": {
      checkIssuer(input.issuer, trusted);
      return {
        kind: "oidc",
        issuer: input.issuer,
        claims: checkClaims(input.issuer, input.claims, removal),
        ...(input.audience !== undefined ? { audience: input.audience } : {}),
      };
    }
    case "app": {
      if (!USER_ID.test(input.app)) {
        throw invalidGrant(
          `an app is its client ID, letters, numbers, and ._-, got ${input.app}`,
        );
      }
      return { kind: "app", clientId: input.app };
    }
    case "all-users":
    case "all-apps":
    case "everyone":
      return { kind: input.kind };
  }
}

function checkCan(
  raw: Readonly<Record<string, "all" | readonly string[]>>,
): WrittenCan {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw invalidGrant(
      "a grant's can is a map from channel pattern to permissions, like { 'ci/': ['read', 'post'] }",
    );
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) {
    throw invalidGrant(
      "a grant's can names at least one channel pattern, like { '*': ['read'] }",
    );
  }
  if (entries.length > GRANT_PATTERNS_MAX) {
    throw invalidGrant(
      `a grant's can names at most ${GRANT_PATTERNS_MAX} channel patterns`,
    );
  }
  const sorted = [...entries].sort(([a], [b]) =>
    a === "*" ? -1 : b === "*" ? 1 : a.localeCompare(b),
  );
  // Build on a null-prototype map first so `__proto__` never touches Object.prototype.
  const validated = Object.create(null) as Record<string, "all" | Permission[]>;
  for (const [pattern, perms] of sorted) {
    if (perms === "all") {
      validated[pattern] = "all";
      continue;
    }
    if (!Array.isArray(perms)) {
      throw invalidGrant(
        `${pattern} takes 'all' or a list of permissions: ${PERMISSIONS.join(", ")}`,
      );
    }
    const dedup = new Set<Permission>();
    for (const perm of perms) {
      if (typeof perm !== "string" || !isPermission(perm)) {
        throw invalidGrant(
          `unknown permission ${String(perm)} at ${pattern}: use ${PERMISSIONS.join(", ")}, or all`,
        );
      }
      dedup.add(perm);
    }
    validated[pattern] = [...dedup].sort(
      (a, b) => (PERMISSION_ORDER.get(a) ?? 0) - (PERMISSION_ORDER.get(b) ?? 0),
    );
  }
  try {
    compileAccess(validated);
  } catch (error) {
    if (error instanceof InvalidCan) {
      throw invalidGrant(error.message);
    }
    throw error;
  }
  const out: Record<string, "all" | Permission[]> = {};
  for (const [pattern, perms] of Object.entries(validated)) {
    out[pattern] = perms;
  }
  return out;
}

function principalKey(principal: StoredGrantPrincipal): string {
  return JSON.stringify(principal);
}

function checkGrant(
  body: {
    readonly principals: readonly PrincipalInput[];
    readonly can: Readonly<Record<string, "all" | readonly string[]>>;
  },
  trusted: readonly string[],
  team: string | null,
  logins: boolean,
): { principals: StoredGrantPrincipal[]; can: WrittenCan } {
  if (body.principals.length === 0) {
    throw invalidGrant("a grant names at least one principal");
  }
  if (body.principals.length > GRANT_PRINCIPALS_MAX) {
    throw invalidGrant(
      `a grant names at most ${GRANT_PRINCIPALS_MAX} principals`,
    );
  }
  const seen = [...trusted];
  const checked = body.principals.map((input) => {
    const principal = checkPrincipal(input, seen, false, team, logins);
    if (principal.kind === "oidc") seen.push(principal.issuer);
    return principal;
  });
  const unique = [
    ...new Map(
      checked.map((principal) => [principalKey(principal), principal]),
    ).values(),
  ];
  return {
    principals: unique,
    can: checkCan(body.can),
  };
}

function removes(
  removal: StoredGrantPrincipal,
  principal: StoredGrantPrincipal,
): boolean {
  if (removal.kind !== principal.kind) return false;
  switch (removal.kind) {
    case "user":
      return principal.kind === "user" && removal.userId === principal.userId;
    case "project":
      return (
        principal.kind === "project" &&
        removal.projectId === principal.projectId
      );
    case "github":
      return (
        principal.kind === "github" &&
        removal.repository === principal.repository &&
        (removal.workflow === undefined ||
          removal.workflow === principal.workflow) &&
        (removal.branch === undefined || removal.branch === principal.branch) &&
        (removal.event === undefined || removal.event === principal.event)
      );
    case "oidc":
      return (
        principal.kind === "oidc" &&
        removal.issuer === principal.issuer &&
        removal.audience === principal.audience &&
        JSON.stringify(removal.claims) === JSON.stringify(principal.claims)
      );
    case "app":
      return (
        principal.kind === "app" && removal.clientId === principal.clientId
      );
    default:
      return true;
  }
}

function joined(
  added: StoredGrantPrincipal,
  principal: StoredGrantPrincipal,
): StoredGrantPrincipal | null {
  if (added.kind !== principal.kind) return null;
  if (added.kind === "project" && principal.kind === "project") {
    if (added.projectId !== principal.projectId) return null;
    return {
      ...principal,
      environments: environmentsOf([
        ...principal.environments,
        ...added.environments,
      ]),
    };
  }
  if (added.kind === "all-projects" && principal.kind === "all-projects") {
    return {
      kind: "all-projects",
      environments: environmentsOf([
        ...principal.environments,
        ...added.environments,
      ]),
    };
  }
  return principalKey(added) === principalKey(principal) ? principal : null;
}

function principalView(principal: StoredGrantPrincipal): PrincipalView {
  switch (principal.kind) {
    case "user":
      return {
        kind: "user",
        userId: principal.userId,
        email: principal.email ?? null,
      };
    case "project":
      return {
        kind: "project",
        projectId: principal.projectId,
        name: principal.name ?? null,
        environments: [...principal.environments],
        teamId: principal.teamId ?? null,
      };
    case "github":
      return {
        ...principal,
        repositoryId: principal.repositoryId ?? null,
      };
    case "oidc":
      return {
        kind: "oidc",
        issuer: principal.issuer,
        claims: Object.fromEntries(
          Object.entries(principal.claims).map(([name, value]) => [
            name,
            typeof value === "string" ? value : [...value],
          ]),
        ),
        ...(principal.audience !== undefined
          ? { audience: principal.audience }
          : {}),
      };
    case "all-projects":
      return {
        kind: "all-projects",
        environments: [...principal.environments],
      };
    case "app":
      return {
        kind: "app",
        clientId: principal.clientId,
        name: principal.name ?? null,
      };
    case "all-users":
    case "all-apps":
    case "everyone":
      return { kind: principal.kind };
  }
}

export function grantView(row: GrantRow): GrantView {
  return {
    id: grantRef(row.id),
    principals: row.principals.map(principalView),
    can: Object.fromEntries(
      Object.entries(row.can).map(([pattern, grant]) => [
        pattern,
        grant === "all" ? "all" : [...grant],
      ]),
    ),
    capped: false,
    by: row.by,
    at: row.at,
  };
}

/** Converts a wire `GrantView` back to `StoredGrantRecord` for `cf().trust.grants()`. */
export function grantViewToStored(view: GrantView): StoredGrantRecord {
  const principals: StoredGrantPrincipal[] = view.principals.map(
    (principal): StoredGrantPrincipal => {
      switch (principal.kind) {
        case "user":
          return {
            kind: "user",
            userId: principal.userId,
            ...(principal.email !== null ? { email: principal.email } : {}),
          };
        case "project":
          return {
            kind: "project",
            projectId: principal.projectId,
            environments: [...principal.environments],
            ...(principal.name !== null ? { name: principal.name } : {}),
            ...(principal.teamId !== null ? { teamId: principal.teamId } : {}),
          };
        case "github":
          return {
            kind: "github",
            repository: principal.repository,
            ...(principal.repositoryId !== null
              ? { repositoryId: principal.repositoryId }
              : {}),
            ...(principal.workflow !== undefined
              ? { workflow: principal.workflow }
              : {}),
            ...(principal.branch !== undefined
              ? { branch: principal.branch }
              : {}),
            ...(principal.event !== undefined
              ? { event: principal.event }
              : {}),
          };
        case "oidc":
          return {
            kind: "oidc",
            issuer: principal.issuer,
            claims: principal.claims,
            ...(principal.audience !== undefined
              ? { audience: principal.audience }
              : {}),
          };
        case "all-projects":
          return {
            kind: "all-projects",
            environments: [...principal.environments],
          };
        case "app":
          return {
            kind: "app",
            clientId: principal.clientId,
            ...(principal.name !== null ? { name: principal.name } : {}),
          };
        case "all-users":
        case "all-apps":
        case "everyone":
          return { kind: principal.kind };
      }
    },
  );
  return {
    id: view.id,
    principals,
    can: view.can,
  };
}

function identityOf(caller: Caller): ResolvedIdentity {
  if ("identity" in caller) {
    const { principal, actor } = caller.identity;
    return {
      principal: {
        id: principal.id,
        kind: principal.kind,
        handle: principal.handle,
        ...(principal.facts !== undefined ? { facts: principal.facts } : {}),
        ...(principal.scope !== undefined ? { scope: principal.scope } : {}),
        access: principal.access,
      },
      actorId: actor.id,
    };
  }
  const access = accessOf(caller);
  return {
    principal: {
      id: "board:client",
      kind: "person",
      handle: "board",
      ...(caller.can !== undefined ? { scope: caller.can } : {}),
      access,
    },
    actorId:
      caller.self === null ? "board:client" : `board:client:${caller.self}`,
  };
}

export function isOwner(principal: Known): boolean {
  if (principal.id.startsWith("board:")) return true;
  return (
    principal.kind === "person" &&
    principal.id.startsWith("local:user:") &&
    principal.facts?.issuer !== "host"
  );
}

function lists(identity: ResolvedIdentity): boolean {
  if (identity.principal.access.at("manage", "*")) return true;
  return (
    isOwner(identity.principal) &&
    (identity.principal.scope === undefined ||
      compileAccess(parseCan(identity.principal.scope)).at("manage", "*"))
  );
}

function mayList(identity: ResolvedIdentity, what: string): void {
  if (!lists(identity)) {
    throw forbidden(`this token can't ${what}: it needs manage at *`);
  }
}

function withoutEveryone(
  grants: readonly StoredGrantRecord[],
): StoredGrantRecord[] {
  return grants.flatMap((grant) => {
    const principals = grant.principals.filter(
      (principal) => principal.kind !== "everyone",
    );
    return principals.length === 0 ? [] : [{ ...grant, principals }];
  });
}

function userIdOf(id: string): string {
  return id.split(":").slice(2).join(":");
}

function factsFromId(id: string): Known["facts"] | undefined {
  const deployment = /^vercel:project:([^:]+):([^:]+)$/.exec(id);
  if (!deployment) return undefined;
  return {
    issuer: "vercel",
    iss: "",
    claims: {
      project_id: deployment[1]!,
      environment: deployment[2]!,
    },
  };
}

export function buildGrantFacts(
  principal: Known,
  grants: readonly StoredGrantRecord[],
  team: string | null,
): GrantFacts<StoredGrantRecord> | "fixed" | null {
  const hosted = principal.facts?.issuer === "host";
  if (
    principal.id.startsWith("board:") ||
    (principal.kind === "external" && !hosted)
  ) {
    return "fixed";
  }
  if (principal.kind === "person") {
    return {
      caller: { kind: "user", userId: userIdOf(principal.id) },
      member: true,
      grants,
    };
  }
  const facts =
    (hosted ? undefined : principal.facts) ?? factsFromId(principal.id);
  if (!facts) return null;
  const claims = facts.claims;
  if (facts.issuer === "vercel") {
    const ownerId =
      typeof claims.owner_id === "string" ? claims.owner_id : undefined;
    const caller: GrantCaller = {
      kind: "project",
      projectId: String(claims.project_id ?? ""),
      environment: String(claims.environment ?? ""),
      ...(ownerId !== undefined ? { teamId: ownerId } : {}),
    };
    return {
      caller,
      teamProject: team !== null && ownerId === team,
      grants,
    };
  }
  if (facts.issuer === "github") {
    const caller: GrantCaller = {
      kind: "github",
      repository: String(claims.repository ?? ""),
      ...(claims.repository_id !== undefined
        ? { repositoryId: String(claims.repository_id) }
        : {}),
      ...(claims.workflow_ref !== undefined
        ? { workflowRef: String(claims.workflow_ref) }
        : {}),
      ...(claims.ref !== undefined ? { ref: String(claims.ref) } : {}),
      ...(claims.event_name !== undefined
        ? { event: String(claims.event_name) }
        : {}),
    };
    return { caller, grants };
  }
  if (facts.issuer === "oidc") {
    const caller: GrantCaller = {
      kind: "oidc",
      issuer: facts.iss,
      claims,
      ...(facts.audiences !== undefined ? { audiences: facts.audiences } : {}),
    };
    return { caller, grants };
  }
  return null;
}

export function evaluateAccess(
  principal: Known,
  grants: readonly StoredGrantRecord[],
  team: string | null,
): Access | null {
  const scope =
    principal.scope === undefined ? undefined : parseCan(principal.scope);
  const built = buildGrantFacts(principal, grants, team);
  if (built === null) return null;
  if (built === "fixed") {
    return scope === undefined ? FULL_ACCESS : FULL_ACCESS.narrow(scope);
  }
  const decided = grantAccess({
    ...built,
    ...(scope !== undefined ? { can: scope } : {}),
  });
  return decided?.caller ?? null;
}

function evaluateExplain(
  principal: Known,
  channel: string,
  grants: readonly StoredGrantRecord[],
  team: string | null,
): {
  pattern: string | null;
  over: string[];
  level: "principal" | "group" | "everyone" | null;
  grants: StoredGrantRecord[];
  permissions: Permission[];
} {
  const scope =
    principal.scope === undefined
      ? null
      : compileAccess(parseCan(principal.scope));
  const allowed = (permissions: readonly Permission[]): Permission[] =>
    scope
      ? permissions.filter((perm) => scope.can(perm, channel))
      : [...permissions];
  const built = buildGrantFacts(principal, grants, team);
  if (built === null) {
    return {
      pattern: null,
      over: [],
      level: null,
      grants: [],
      permissions: [],
    };
  }
  if (built === "fixed") {
    return {
      pattern: null,
      over: [],
      level: null,
      grants: [],
      permissions: allowed(
        PERMISSIONS.filter((perm) => FULL_ACCESS.can(perm, channel)),
      ),
    };
  }
  const explained = explainGrants(built, channel);
  return {
    pattern: explained.pattern,
    over: explained.over,
    level: explained.level,
    grants: explained.grants,
    permissions: allowed(explained.permissions),
  };
}

function principalNamed(
  query: Protocol["explain"]["input"],
  team: string | null,
  logins: boolean,
): Known {
  if (query.user !== undefined) {
    if (query.user.includes("@")) {
      if (!logins) {
        throw badRequest(
          `this board can't look up ${query.user}: it verifies tokens itself, so name the user by ID`,
        );
      }
      const login = query.user.toLowerCase();
      return {
        id: `vercel:user:${login}`,
        kind: "person",
        handle: login,
      };
    }
    return {
      id: `vercel:user:${query.user}`,
      kind: "person",
      handle: query.user,
    };
  }
  if (query.project !== undefined) {
    if (!PROJECT_ID.test(query.project)) {
      throw badRequest(
        `this board can't look up the project ${query.project}: it verifies tokens itself, so name it by ID, prj_…`,
      );
    }
    const environment = query.environment ?? "production";
    const claims: Record<string, string> = {
      project_id: query.project,
      environment,
      ...(team !== null ? { owner_id: team } : {}),
    };
    return {
      id: `vercel:project:${query.project}:${environment}`,
      kind: "deployment",
      handle: query.project,
      facts: {
        issuer: "vercel",
        iss: "",
        claims,
      },
    };
  }
  if (query.github !== undefined) {
    const repository = query.github;
    const branch = query.branch ?? "main";
    const claims: Record<string, string> = {
      repository,
      ref: `refs/heads/${branch}`,
    };
    if (query.workflow !== undefined) {
      claims.workflow_ref = `${repository}/${workflowPath(query.workflow)}@refs/heads/${branch}`;
    }
    if (query.event !== undefined) {
      claims.event_name = query.event;
    }
    return {
      id: `github:repo:${repository}`,
      kind: "workflow",
      handle: repository,
      facts: {
        issuer: "github",
        iss: GITHUB_ISSUER,
        claims,
      },
    };
  }
  const iss = query.oidc ?? "";
  const safeClaims = Object.create(null) as Record<string, string>;
  for (const pair of query.claim ?? []) {
    const at = pair.indexOf("=");
    if (at <= 0) {
      throw badRequest(`a claim is name=value, and ${pair} isn't one`);
    }
    const key = pair.slice(0, at);
    if (PROTO_KEYS.has(key)) {
      throw badRequest(`claim name ${JSON.stringify(key)} is not allowed`);
    }
    safeClaims[key] = pair.slice(at + 1);
  }
  const claims: Record<string, string> = {};
  for (const [k, v] of Object.entries(safeClaims)) {
    claims[k] = v;
  }
  let name: string;
  try {
    name = issuerName(iss);
  } catch {
    throw badRequest(`an oidc issuer is an https URL, got ${iss}`);
  }
  return {
    id: `oidc:${name}:${claims.sub ?? "explain"}`,
    kind: "workflow",
    handle: claims.sub ?? "oidc",
    facts: {
      issuer: "oidc",
      iss,
      claims,
      ...(query.audience !== undefined ? { audiences: [query.audience] } : {}),
    },
  };
}

interface Standing {
  caller: Access;
  own: Access;
  then?: { caller: Access; own: Access };
}

function changerAccess(
  identity: ResolvedIdentity,
  grants: readonly StoredGrantRecord[],
  team: string | null,
): { caller: Access; own: Access } | null {
  if (isOwner(identity.principal)) {
    if (identity.principal.scope === undefined) return null;
    const scoped = compileAccess(parseCan(identity.principal.scope));
    return { caller: scoped, own: scoped };
  }
  const caller = evaluateAccess(identity.principal, grants, team);
  const own = evaluateAccess(identity.principal, withoutEveryone(grants), team);
  if (caller === null || own === null) {
    throw forbidden(
      "this token can't change grants: it may do nothing on this board",
    );
  }
  return { caller, own };
}

function standingOf(
  identity: ResolvedIdentity,
  before: readonly StoredGrantRecord[],
  team: string | null,
  left?: readonly StoredGrantRecord[],
): Standing | null {
  const access = changerAccess(identity, before, team);
  if (access === null || left === undefined) return access;
  if (isOwner(identity.principal)) {
    return { ...access, then: access };
  }
  const caller = evaluateAccess(identity.principal, left, team) ?? NO_ACCESS;
  const own =
    evaluateAccess(identity.principal, withoutEveryone(left), team) ??
    NO_ACCESS;
  return { ...access, then: { caller, own } };
}

const THIS_GRANT = { what: "this grant", doing: "this grant" };
const ISSUER_NAMED = {
  what: "naming an oidc issuer",
  doing: "naming an oidc issuer",
};

function namesIssuer(principals: readonly StoredGrantPrincipal[]): boolean {
  return principals.some((principal) => principal.kind === "oidc");
}

function judge(
  identity: ResolvedIdentity,
  standing: Standing | null,
  change: {
    changed?: { readonly can: WrittenCan };
    revoked?: { readonly can: WrittenCan };
  },
  after: readonly StoredGrantRecord[],
  named: { what: string; doing: string } = THIS_GRANT,
): void {
  if (standing === null) return;
  const refused = checkGrantChange({
    ...standing,
    after,
    ...change,
  });
  if (refused === null) return;
  if (refused.reason === "reach") {
    if (change.revoked && !lists(identity)) throw unreachable(named.what);
    throw forbidden(
      `${change.revoked ? `this token can't ${named.what}: it` : named.what} reaches ${refused.pattern}, where you can't manage grants`,
    );
  }
  if (refused.reason === "lockout") {
    const where =
      change.revoked && !lists(identity)
        ? "where it reaches"
        : `in ${refused.pattern}`;
    throw new HttpError(
      409,
      "grant_lockout",
      `${named.doing} would leave you unable to manage grants ${where}`,
      {
        hint: "Name yourself with manage there, in a grant made before it or in the same write. Or send lockMeOut to go ahead: only someone who still manages grants there could change it then.",
      },
    );
  }
  throw forbidden(
    `you can't let anyone in: everyone gets ${refused.permission} in ${refused.pattern}, which you can't`,
  );
}

function withCans(
  grants: readonly StoredGrantRecord[],
  changes: readonly { id: string; can: WrittenCan }[],
): StoredGrantRecord[] {
  return grants.map((grant) => {
    const change = changes.find((one) => one.id === grant.id);
    return change ? { ...grant, can: change.can } : grant;
  });
}

function renameRefused(
  refused: GrantsRenameRefusal,
  from: string,
  listed: boolean,
): HttpError {
  const refusal = (message: string, hint: string): HttpError =>
    new HttpError(409, "channel_granted", message, { hint });
  const and = (ids: readonly string[]): string =>
    ids.length > 1
      ? `${ids.slice(0, -1).join(", ")} and ${ids[ids.length - 1]}`
      : (ids[0] ?? "a grant");
  const these = (ids: readonly string[]): string =>
    listed ? and(ids) : ids.length > 1 ? "grants" : "a grant";
  const those = (ids: readonly string[]): string =>
    listed ? and(ids) : ids.length > 1 ? "those grants" : "that grant";

  switch (refused.reason) {
    case "nested": {
      const [near, far] = refused.patterns;
      const [nearer, farther] = refused.grants;
      return refusal(
        `${these(nearer)} at ${near} and ${these(farther)} at ${far} both decide ${from}: only one can go with it`,
        `Take ${near} out of ${those(nearer)} or ${far} out of ${those(farther)}, or close ${near} to everyone.`,
      );
    }
    case "granted":
      return refusal(
        `${these(refused.grants)} ${refused.grants.length > 1 ? "name" : "names"} ${refused.pattern} already, and would decide ${from} there`,
        `Take ${refused.pattern} out of ${those(refused.grants)}, or rename ${from} to another path.`,
      );
    case "channel":
      return refusal(
        `a channel is under ${refused.pattern} already, which the grants of ${from} would reach`,
        `Rename ${from} to a path with no channel under it.`,
      );
    case "full":
      return refusal(
        `${these([refused.grant])} reaches ${from} and has no room for another pattern`,
        `Take a pattern out of ${those([refused.grant])} first.`,
      );
  }
}

export function createGrantsRoutes(
  store: GrantsStore,
  options: GrantsRoutesOptions = {},
): GrantsRoutes {
  const teamOf = async (): Promise<string | null> => {
    const binding = options.binding?.() ?? null;
    if (binding === null) return null;
    try {
      return (await binding.project()).teamId;
    } catch {
      return null;
    }
  };

  const loginsOf = (): boolean => options.binding?.()?.logins ?? false;

  const createBatch = async (
    caller: Caller,
    bodies: readonly {
      readonly principals: readonly PrincipalInput[];
      readonly can: Readonly<Record<string, "all" | readonly string[]>>;
    }[],
    lockMeOut: boolean | undefined,
  ): Promise<GrantView[]> => {
    const identity = identityOf(caller);
    const team = await teamOf();
    const logins = loginsOf();
    const before = store.storedGrants();
    const nextBase =
      before.reduce((max, grant) => {
        const num = parseGrantRef(grant.id) ?? 0;
        return num > max ? num : max;
      }, 3) + 1;

    const made: StoredGrantRecord[] = [];
    for (const body of bodies) {
      const checked = checkGrant(
        body,
        grantIssuers([...before, ...made]),
        team,
        logins,
      );
      made.push({
        id: grantRef(nextBase + made.length),
        principals: checked.principals,
        can: checked.can,
      });
    }

    const after = [...before, ...made];
    const standing = standingOf(
      identity,
      before,
      team,
      lockMeOut ? undefined : after,
    );
    made.forEach((grant, at) => {
      const named =
        made.length === 1
          ? THIS_GRANT
          : {
              what: `grant ${at + 1} of ${made.length}`,
              doing: `grant ${at + 1} of ${made.length}`,
            };
      judge(identity, standing, { changed: grant }, after, named);
      if (namesIssuer(grant.principals)) {
        judge(
          identity,
          standing ? { caller: standing.caller, own: standing.own } : null,
          { changed: { can: { "*": "all" } } },
          after,
          ISSUER_NAMED,
        );
      }
    });

    const rows = store.createMany(
      made.map((grant) => ({
        principals: grant.principals,
        can: grant.can,
        by: identity.actorId,
      })),
    );
    return rows.map(grantView);
  };

  return {
    async grants(caller): Promise<Protocol["grants"]["output"]> {
      const identity = identityOf(caller);
      mayList(identity, "list grants");
      return { grants: store.list().map(grantView) };
    },

    async createGrant(
      caller,
      input,
    ): Promise<Protocol["createGrant"]["output"]> {
      const { lockMeOut, ...body } = input;
      const [grant] = await createBatch(caller, [body], lockMeOut);
      return { grant: grant! };
    },

    async createGrants(
      caller,
      input,
    ): Promise<Protocol["createGrants"]["output"]> {
      const grants = await createBatch(caller, input.grants, input.lockMeOut);
      return { grants };
    },

    async updateGrant(
      caller,
      input,
    ): Promise<Protocol["updateGrant"]["output"]> {
      const identity = identityOf(caller);
      const team = await teamOf();
      const logins = loginsOf();
      const numericId = parseGrantRef(input.id);
      const row = numericId === null ? null : store.get(numericId);
      if (row === null) {
        if (!lists(identity)) throw unreachable(`update ${input.id}`);
        throw notFound(`grant not found: ${input.id}`, "grant_not_found");
      }
      const before = store.storedGrants();
      const ref = grantRef(row.id);
      const named = {
        what: `update ${input.id}`,
        doing: `updating ${input.id}`,
      };
      const beforeStanding = standingOf(identity, before, team);
      judge(
        identity,
        beforeStanding,
        { revoked: row },
        before.filter((other) => other.id !== ref),
        named,
      );

      const others = grantIssuers(before.filter((other) => other.id !== ref));
      let principals: StoredGrantPrincipal[] = [...row.principals];
      for (const rem of input.remove ?? []) {
        const removal = checkPrincipal(rem, others, true, null, logins);
        const kept = principals.filter((p) => !removes(removal, p));
        if (kept.length === principals.length) {
          throw badRequest(
            `${input.id} doesn't name that ${removal.kind} principal`,
            "not_in_grant",
          );
        }
        principals = kept;
      }
      for (const addItem of input.add ?? []) {
        const added = checkPrincipal(
          addItem,
          [...others, ...grantIssuers([{ principals }])],
          false,
          team,
          logins,
        );
        const at = principals.findIndex((p) => joined(added, p) !== null);
        if (at === -1) {
          principals.push(added);
        } else {
          principals[at] = joined(added, principals[at]!)!;
        }
      }
      if (principals.length === 0) {
        throw badRequest(
          `that leaves ${input.id} naming no one: revoke it instead`,
          "grant_empty",
        );
      }
      if (principals.length > GRANT_PRINCIPALS_MAX) {
        throw invalidGrant(
          `a grant names at most ${GRANT_PRINCIPALS_MAX} principals`,
        );
      }
      const nextCan = input.can === undefined ? row.can : checkCan(input.can);
      const after: StoredGrantRecord[] = [
        ...before.filter((other) => other.id !== ref),
        { id: ref, principals, can: nextCan },
      ];
      const finalStanding = standingOf(
        identity,
        before,
        team,
        input.lockMeOut ? undefined : after,
      );
      judge(
        identity,
        finalStanding,
        {
          revoked: row,
          ...(input.add !== undefined || input.can !== undefined
            ? { changed: { can: nextCan } }
            : {}),
        },
        after,
        named,
      );
      const newlyAddedPrincipals = principals.filter(
        (principal) => !row.principals.includes(principal),
      );
      if (namesIssuer(newlyAddedPrincipals)) {
        judge(
          identity,
          beforeStanding,
          { changed: { can: { "*": "all" } } },
          after,
          ISSUER_NAMED,
        );
      }

      const updated = store.update(row.id, {
        principals,
        can: nextCan,
        by: identity.actorId,
      });
      if (updated === null) {
        throw notFound(`grant not found: ${input.id}`, "grant_not_found");
      }
      return { grant: grantView(updated) };
    },

    async explain(caller, query): Promise<Explanation> {
      const identity = identityOf(caller);
      const named =
        query.user !== undefined ||
        query.project !== undefined ||
        query.github !== undefined ||
        query.oidc !== undefined ||
        query.app !== undefined;
      if (named) {
        mayList(identity, "explain what another principal may do");
      }
      if (query.app !== undefined) {
        return {
          channel: query.channel,
          pattern: null,
          over: [],
          level: null,
          grants: [],
          capped: null,
          can: [],
        };
      }
      const team = await teamOf();
      const target: Known = named
        ? principalNamed(query, team, loginsOf())
        : {
            id: identity.principal.id,
            kind: identity.principal.kind,
            handle: identity.principal.handle,
            ...(identity.principal.facts !== undefined
              ? { facts: identity.principal.facts }
              : {}),
            ...(identity.principal.scope !== undefined
              ? { scope: identity.principal.scope }
              : {}),
          };
      const allRows = store.list();
      const stored = allRows.map((row) => ({
        id: grantRef(row.id),
        principals: row.principals,
        can: row.can,
      }));
      const decided = evaluateExplain(target, query.channel, stored, team);
      const byId = new Map<number, GrantRow>(
        allRows.map((row) => [row.id, row]),
      );
      const shown = lists(identity) ? decided.grants : [];
      return {
        channel: query.channel,
        pattern: decided.pattern,
        over: decided.over,
        level: decided.level,
        grants: shown.flatMap((grant) => {
          const num = parseGrantRef(grant.id);
          const row = num === null ? undefined : byId.get(num);
          return row ? [grantView(row)] : [];
        }),
        capped: null,
        can: decided.permissions,
      };
    },

    async revokeGrant(
      caller,
      input,
    ): Promise<Protocol["revokeGrant"]["output"]> {
      const identity = identityOf(caller);
      const team = await teamOf();
      const numericId = parseGrantRef(input.id);
      const row = numericId === null ? null : store.get(numericId);
      if (row === null) {
        if (!lists(identity)) throw unreachable(`revoke ${input.id}`);
        return { revoked: false };
      }
      const before = store.storedGrants();
      const ref = grantRef(row.id);
      const after = before.filter((other) => other.id !== ref);
      const standing = standingOf(
        identity,
        before,
        team,
        input.lockMeOut ? undefined : after,
      );
      judge(identity, standing, { revoked: row }, after, {
        what: `revoke ${input.id}`,
        doing: `revoking ${input.id}`,
      });
      return { revoked: store.revoke(row.id) };
    },

    async prepareChannelRename(caller, rename) {
      const identity = identityOf(caller);
      const team = await teamOf();
      return (tx: Tx) => {
        const paths = tx
          .rows("SELECT path FROM channels ORDER BY path ASC")
          .map((row) => String(row.path));
        const others = paths.filter(
          (path) => path !== rename.from && path !== rename.to,
        );
        const under = {
          from: others.some((path) => path.startsWith(`${rename.from}/`)),
          to: others.some((path) => path.startsWith(`${rename.to}/`)),
        };
        const before = store.storedGrants();
        const result = renamedGrants({
          grants: before,
          from: rename.from,
          to: rename.to,
          under,
        });
        if ("refused" in result) {
          throw renameRefused(result.refused, rename.from, lists(identity));
        }
        const standing = changerAccess(identity, before, team);
        if (standing !== null) {
          if (!standing.caller.can("manage", rename.from)) {
            throw forbidden(
              `this token can't manage ${rename.from}, so it can't rename it`,
            );
          }
          if (!standing.caller.can("manage", rename.to)) {
            throw forbidden(
              `this token can't manage ${rename.to}, so it can't rename there`,
            );
          }
          if (result.patterns.length > 0) {
            const after = withCans(before, result.then);
            const refused = checkGrantChange({
              ...standing,
              after,
              revoked: {
                can: Object.fromEntries(
                  result.patterns.map((pattern) => [
                    pattern,
                    [] as Permission[],
                  ]),
                ),
              },
            });
            if (refused !== null) {
              throw forbidden(
                lists(identity)
                  ? `this token can't rename ${rename.from}: its grants would change at ${refused.pattern}, where you can't manage grants`
                  : `this token can't rename ${rename.from}: it needs manage wherever the channel's grants would change`,
              );
            }
          }
        }
        const changes = result.then.flatMap((change) => {
          const id = parseGrantRef(change.id);
          return id === null
            ? []
            : [{ id, can: change.can, by: identity.actorId }];
        });
        store.applyCansWith(tx.run, changes);
      };
    },
  };
}
