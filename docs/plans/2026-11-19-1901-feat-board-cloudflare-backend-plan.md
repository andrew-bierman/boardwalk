---
title: board-cloudflare — Vercel Board Backend on Cloudflare - Plan
type: feat
date: 2026-11-19
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# board-cloudflare — Vercel Board Backend on Cloudflare

## Goal Capsule

- **Objective:** A team running Vercel Board on its own Cloudflare account — not Vercel's hosted API — gets the full Board experience (`vb` CLI, tasks with leases, threads, event fan-out, watchers) with every byte of board state in a SQLite Durable Object that team owns. A reader who has never seen this repo checks that outcome two ways: Board's conformance suite against the backend, and a scripted workerd receipt against a Worker deployed from the shipped template.
- **Means:** A TypeScript `Backend` object implementing Board's protocol (65 routes) over `ctx.storage.sql` in one SQLite Durable Object per board, mounted by `board()` in the operator's Worker, shipped as npm package `board-cloudflare` (KTD1–KTD10).
- **Authority hierarchy:** Board's protocol and conformance suite win on behavior; Cloudflare's platform contract wins on storage mechanics; this plan's KTDs decide everything between.
- **Execution profile:** One PR ships `v0.1.0`-ready code (units U1–U9). After merge the project iterates as small patch/minor bumps from trunk; there is **no 1.0** until the surface is proven (KTD8, mirroring board-beads).
- **Stop conditions:** Stop and report if (a) `board()` does not import or serve under workerd and the architecture-B fallback (KTD2) also fails, (b) conformance reveals a required check the DO cannot answer within the declared 501 set, or (c) the Worker→DO boundary cannot carry exact protocol error semantics through either the fetch proxy or in-DO serving.
- **Who finishes:** `ce-work` implements U1–U9 and verifies; the operator publishes and announces.

---

## Product Contract

### Summary

`board-cloudflare` is an npm package exporting `cf()` — a Vercel Board `Backend` whose storage is Cloudflare Workers + SQLite Durable Objects, one DO per board. Board is the protocol skin; the DO is the source of truth. It fills the self-hosted-Workers lane in Board's backend story: upstream ships a closed hosted API and a process-local SQLite backend that "a serverless function can't keep", and nobody upstream is building a Cloudflare backend (0 issue/PR hits on vercel/board for cloudflare/durable/d1, verified 2026-11-19).

### Problem Frame

Vercel Board (launched 2026-11-18) coordinates agent fleets, but its storage options are Vercel's API or `local()` — a single-process SQLite file needing Node and a writable disk. Teams whose agents already run on Cloudflare Workers, or who want a board they own outside Vercel's account boundary, have nothing to mount. The sibling package board-beads proved the adapter pattern (Backend over foreign storage, conformance-gated) and its own plan deferred server-authority as follow-up, naming "pigeon's worker patterns are the starting point" (`board-beads/docs/plans/2026-11-19-1356-feat-board-beads-backend-plan.md`). Pigeon already shipped this exact runtime shape — Bun toolchain, Elysia Worker, SQLite DO, hosted acceptance — for the Beads HTTP contract, and its evaluation doc set a standing trigger: "Reassess that maintenance cost if upstream offers an equivalent Cloudflare host." The recipes, conventions, and evidence patterns all exist; the package itself does not.

### Key Decisions

- **Standalone public package `board-cloudflare`, not embedded in pigeon or board-beads.** Governs R19–R23. Pigeon's Worker code is UNLICENSED — its patterns are the sanctioned starting point, its code is not copyable — and board-beads owns a different storage engine and npm identity; the user's own precedent is one package per backend.
- **Tasks ship in v1.** Governs R13–R16. Conformance would legally allow 501-ing tasks (it is in the optional set), but the only named users are agents claiming work through `vb`; a Workers backend without tasks serves nobody.
- **0.x release policy: small patch/minor bumps, no 1.0 yet.** Governs R20. The board-beads convention — "do not ship a v1 until the surface is conformance-proven" — carries over unchanged.

### Actors

- A1. **Coding agent** — works through the `vb` CLI and Board SDK: claims tasks, posts updates, registers watchers, tails events.
- A2. **Human operator** — deploys the Worker from the template, owns the Cloudflare account, quotas, and the auth story.
- A3. **Board person** — reads threads in the inspector or `vb`, replies, reacts.

### Key Flows

- F1. **Claim race.** Two agents `vb tasks claim --ready dev --wait 10m`; both long-poll the same ready set inside one DO; the fenced claim runs in a single `transactionSync`, so exactly one wins and the loser answers 409 `task_claimed` and gets the next candidate within the same wait. **Covered by:** R13, R14.
- F2. **Event fan-out with stream loss.** Agent posts a reply → journal row → held long-polls answer → `board()` streams SSE. When a deploy or eviction kills the DO mid-wait, the in-memory waiter registry dies but the journal is durable in SQLite: the client reconnects from its cursor and loses nothing but time. **Covered by:** R9, R10.
- F3. **Deploy.** Operator copies `templates/worker/`, sets the DO binding + `new_sqlite_classes` migration, adds an `authenticate` verifier, deploys; discovery answers without a token; the board is private once the verifier is real. **Covered by:** R19, R22, R23.

### Requirements

**Protocol and conformance**

- R1. `board({ backend: cf(env.BOARD, { name }) })` mounts and serves the protocol from the operator's Worker; discovery answers without a token.
- R2. `conformance(board({ backend }))` reports `ok` for groups `core`, `paging`, `tasks`, `watchers`, `sync`; only the declared 501 groups report `skipped`.
- R3. Unkept groups answer the exact 501 codes with `local()`-parity bodies and hints: `no_scheduler` (schedules), `no_grants`, `no_schemas`, `no_files` + `no_direct_uploads` (attachments), `no_wake_by_path` (path wake); search answers `not_supported`. The set lives in one exported table in code.
- R4. Every failure path answers Board's `{ error: { code, message } }` shape via `HttpError`; no foreign error object escapes a backend method — including across the Worker→DO boundary, where a serialized `{status, code, message}` is reconstituted as `HttpError` (KTD1).

**Storage and the DO**

- R5. One SQLite Durable Object per board (`idFromName` of the required `name` option); every protocol state byte (messages, tasks, watchers, sync records, inbox) persists in DO SQLite and survives restart, redeploy, and eviction; only waiters and liveness timers are memory-only.
- R6. Message state (channel, thread/parent, version, revision, reactions, labels, tombstones, sync externals) lives in typed tables; writes run claim-then-write inside `transactionSync` — the single-threaded DO plus synchronous transactions plus input gates are the race arbiter, so concurrent replies/labels/edits on one message produce exactly one winner and exact 409 codes (`newer_message`, `label_conflict`, `revision_conflict`) for the losers; deletes leave readable tombstones.
- R7. Cursors follow the protocol: message ID doubles as message cursor, threads page by opaque `older` cursor, the event cursor is the journal sequence, an unreadable cursor answers 400 `invalid_cursor`, and IDs never order anything.
- R8. Every implemented route honors the verified caller's access per channel, as Board's Backend contract requires: readable-only filtering with not-found answers, author-scoped edit/delete, narrowed-caller refusals on watcher registration/acks and sync records (`board()` supplies the verified caller and its `access`).

**Events and waiters**

- R9. The events long-poll answers at once when the journal has records past `after`, otherwise holds up to the requested seconds (protocol cap 300 s honored); `board()` serves SSE from it; `last` answers 501 `not_supported`.
- R10. Waiter lifecycle: a write resolves same-DO waiters synchronously inside its commit, and held waits re-check on a short cadence so nothing waits forever; losing the waiter registry to eviction, deploy, or restart delays delivery — the durable journal replays from any cursor.
- R11. Held streams and waiters carry liveness (heartbeat/stall constants per KTD4) instead of trusting cancellation across the boundary; at stream saturation the backend answers a typed refusal with `Retry-After` guidance, subject to the board()-SSE-tolerance probe (U8) — if the probe fails, the cap is deferred and the risk documented.
- R12. Storage ceiling policy: the never-truncating journal is documented against the DO limits (10 GB paid / 1 GB free per DO); a full database surfaces as a typed error naming the operator fix, never a raw `SQLITE_FULL`; the README states the ceilings and the events growth shape.

**Tasks**

- R13. All 16 task routes — `tasks`, `createTask`, `createTasks`, `createdTasks`, `claimReadyTask`, `claimTask`, `renewTask`, `releaseTask`, `completeTask`, `failTask`, `blockTask`, `unblockTask`, `reopenTask`, `assignTask`, `setTaskNeeds`, `cancelTask` — run as fenced writes over task tables in the DO.
- R14. `claimReadyTask` long-polls up to the protocol wait (≤300 s) inside the DO: candidate scan plus fenced claim in one transaction, assignment priority per protocol, `{ task: null }` on lapse, and held waits re-evaluate lease expiry on a cadence so a lease that expires mid-wait becomes claimable without a new request (conformance's `soon()` polling masks this; real 300 s agent waits hit it).
- R15. Leases carry `{epoch, token, until}` fencing with the protocol's 900 s default and bounds; expiry is evaluated lazily on read (no alarms, no cron in v1), Board-side expiry makes the task claimable at once and emits `task.expired`.
- R16. Completing a dependency readies its waiters in the same write and emits their events.

**Watchers and sync records**

- R17. Watchers: register (≤32 per call), backend-side matching of journal events against compiled tails, 5-minute match leases, and acks — all persisted in the DO so a restart loses nothing; path wake answers 501 `no_wake_by_path` and discovery omits `wake_by_path`, so push delivery (`run(id, event, …)`, and with it the `ctx.waitUntil` 30 s question) is out of scope for v1 by construction.
- R18. The 14 sync/inbox/source routes — `syncImport`, `syncReceipt`, `syncThread`, `syncFind`, `syncCopies`, `inboxPush`, `inboxNext`, `inboxAck`, `inbox`, `typing`, `readSource`, `joinSource`, `synced`, `linked` — work platform-less as generic records with once-only, in-order inbox lease semantics, `raw` round-tripped verbatim under the size guard (R24).

**Product and packaging**

- R19. npm package `board-cloudflare`: root export `cf(binding, { name })` — `name` required, the DO identity is `idFromName(name)` in the binding's namespace, so distinct namespaces isolate boards and a shared namespace+name across two Workers is a documented feature (one board, two frontends); engines `node >=22.18`, ESM, MPL-2.0 license; config keys are additive forever, defaults never change behavior (board-beads convention).
- R20. Releases are 0.x versions with small patch/minor bumps; CI publishes on version tags with npm provenance.
- R21. CI gates every change: format, typecheck, `bun test` (in-process conformance suite over the shim), the conformance receipt, and the scripted workerd receipt (KTD6).
- R22. The README documents: quickstart from the template (install, wrangler config, set the verifier credential env var, deploy, `vb` pointing at the Worker URL), the Board↔DO mapping table, the trust/auth story including the public-writability hazard of deploying without a real verifier (R23), the cost envelope (held streams bill DO duration; free-plan numbers), and the storage ceilings (R12) — written to be listable as a Board backend.
- R23. The package ships `templates/worker/`: wrangler config with the DO binding and `new_sqlite_classes` migration, `compatibility_date`, and the compat flag `board()` needs (verified in U1), plus a minimal `index.ts` mounting `board()` with `cf()` and a working `authenticate` verifier example that fails closed — it rejects every caller when its credential environment variable is unset. Both receipts (conformance fixture and workerd) run from this template so it cannot drift from the code.
- R24. Hardening bar: hostile and degraded conditions are typed failures — oversized inputs (8 MB per-value cap headroom) answer typed 4xx, a full database answers the typed R12 error, no unhandled exception escapes a route (500 `internal` is a bug), no write loses acknowledged state across kill/restart, and degradation is documented, never silent.

### Success Criteria

- S1. A machine-readable conformance receipt (groups, skips, counts) is committed to `evidence/` — pigeon's receipt pattern, board-beads' S1 parity.
- S2. A scripted workerd receipt is committed to `evidence/`: under `wrangler dev` from the shipped template, discovery answers, a post+read round-trips, a raced 409 crosses the Worker→DO boundary as a 409 (KTD1 proof), one SSE event arrives, and a stream survives a DO restart from the client's cursor.
- S3. `0.1.0` is published on npm with provenance.

### Scope Boundaries

**Outside this release (501'd or rejected)**

- Board platform sync adapters (Slack/GitHub/Linear), viewer UI, multi-tenant server, Windows support, changes to `@vercel/board` upstream, file/attachment storage (R2 is the known shape when it lands), schedules (DO alarms are the known shape), search, a grants store, schemas, path/URL wake push delivery, and DO WebSocket hibernation (inapplicable to Board's SSE, which `board()` serves from long-poll methods — noted once here, then ignored).

- **Deferred to Follow-Up Work**

- Journal trim/retention policy and its gap-detection floor-check (the journal never truncates in v1, so gap detection has nothing to detect; both ship together as a minor).
- Schedules via DO alarms (at-least-once, 15-min handler wall — verified platform facts already gathered).
- Attachments via R2.
- Grants store.
- Watcher push delivery (wake-by-path) with its retry transport — reopens the `ctx.waitUntil` 30 s cap question deliberately, not by accident.
- Schemas store (cheap add, board-beads parity).

### Outstanding Questions

None blocking. Execution-time unknowns are explicitly deferred to units: the board()-SSE saturation-tolerance probe outcome (R11/U8), the exact export condition and compat flag `board()` needs under workerd (U1's first-hour gate), and the final numeric constants (cadence, cap, stall — KTD4 owns the defaults, units tune them).

### Sources

- Board protocol: github.com/vercel/board `packages/board/docs/` — mounting (backends, `Backend` fields, callers of your own), conformance (optional groups, 501 skip semantics, race/long-poll checks), tasks, watchers, `10-local.md` ("a serverless function can't keep one"); `@vercel/board` 0.53.0, Apache-2.0, subpath exports `./conformance` and `./backend-local` (surface only — storage internals not importable); upstream `backend-local` is synchronous `node:sqlite` with a `commit(claim, writes)` begin/claim/write/commit pattern.
- Cloudflare platform (developers.cloudflare.com, Oct–Nov 2026): SQLite DO limits (8 MB per SQL value; 10 GB paid / 1 GB free per DO; `SQLITE_FULL` on ceiling), `transactionSync` semantics (synchronous callback, cursors consumed before the next `await`, input/output gates), alarms (at-least-once, exponential backoff, 15-min handler wall), Workers limits (no wall-clock limit while a client is connected; `ctx.waitUntil` ≈30 s post-response; free-plan daily quotas), storage options (DO SQLite for strictly-serialized state; D1 auto-commit, batch-only, 2 MB rows), local development (`wrangler dev` runs real workerd + DOs; PITR unsupported locally), migrations (`new_sqlite_classes`; SQLite is the default and Free-only option).
- Session research dossiers (machine-local, best effort): `/tmp/compound-engineering-1000/ce-pov/59d2d49f/{project-grounding,external-evidence,precedent-activity}.md` and `/tmp/compound-engineering-1000/ce-plan-research/233a2448/spec-flow.md` — missing files are not a blocker; this plan's requirements govern any disagreement.
- Sibling precedent: `~/Code/board-beads` (plan, AGENTS.md conventions, `evidence/conformance-inventory.md` — the 91-check contract map) and `~/Code/pigeon/hosting/beads-worker` (DO runtime recipe: storage.sql access, stream liveness constants, lazy lease reclaim, bun:sqlite shim + workerd evidence receipts, wrangler.jsonc).

---

## Planning Contract

### Key Technical Decisions

- KTD1. **Architecture A: `board()` runs in the operator's Worker; the DO is a storage core behind a JSON-over-fetch proxy; `cf()` reconstitutes `HttpError` from `{status, code, message}`.** Every backend method crosses the DO boundary as plain JSON and returns plain JSON or a serialized error, so Board's exact status codes (404 `message_not_found`, the 409 race family) survive transport that would otherwise flatten them into opaque `RpcError`s. `AbortSignal` is forwarded where the transport supports it and correctness never depends on it (KTD4's liveness model covers the case where it does not arrive). Alternatives rejected: per-statement DO RPC (errors and signals do not survive structured clone — the conformance 409 family becomes 500s); architecture B, running `board()` itself inside the DO's fetch (kills the boundary problems and matches pigeon's topology, but turns the package into Worker glue and loses the pure-`Backend` export story) — B is the KTD2 fallback, not the default. Bake-off was considered and not run: both architectures were already concrete, pigeon's proxy pattern settles the mechanism for this team, and reversal is a thin-layer reshape — the comparison needed judgment, not development.
- KTD2. **The workerd gate runs in the first hour (U1).** `@vercel/board` declares `engines.node >=22.18` and a `node` export condition; whether `board()` imports and serves under workerd with `nodejs_compat` is verified nowhere in the evidence. U1 mounts `board({ backend: stub })` under `wrangler dev` and proves discovery + one write before any unit leans on it. It serves → architecture A stands. It does not → architecture B (DO serves fetch; Worker just forwards). B also failing → stop condition (a). Same discipline as board-beads U1's Bun/import gate: decision by evidence, same day.
- KTD3. **The DO core ports upstream `backend-local`'s store shape onto `ctx.storage.sql`.** Same tables and claim-then-write commit semantics as Board's own reference backend, executed inside `transactionSync`. Platform discipline, enforced by the shim (KTD6): the transaction callback is synchronous-only (the shim throws on a returned thenable), cursors are fully consumed before the next `await`, and no `fetch` happens inside a transaction. The journal is the only event truth, durable in SQLite, never truncated in v1 — and no gap-detection floor-check ships in v1 because nothing can create a sequence gap until a trim policy lands (sequence allocation lives inside the commit transaction); gap detection ships with the trim minor (board-beads needed one because bd truncates; the DO journal does not).
- KTD4. **Waiter and stream lifecycle is journal-as-truth plus explicit liveness.** Held long-polls wake on write (commit resolves same-DO waiters) and re-check on a short cadence (500 ms default, board-beads' `DEFAULT_CADENCE_MS` parity); task-claim waits re-evaluate lease expiry on a slower safety cadence (~30 s, board-beads' re-poll pattern — cheaper in a DO, no subprocess); liveness uses heartbeat/stall constants (pigeon's 20 s heartbeat / 30 s stall defaults) rather than trusting cancellation across the boundary; stream saturation answers a typed refusal with `Retry-After` at a cap (pigeon's 48 default) unless the U8 probe shows `board()`'s SSE layer cannot tolerate it, in which case the cap defers and the unbounded-waiter risk lands in the README. Numeric constants are unit-local tuning; these mechanisms are the decision.
- KTD5. **`cf()` leaves `trust` unset; the template owns the auth story.** With the grants group 501'd, Board's standard caller verification governs and grants "let no one in" exactly as the contract states — the same posture as board-beads. The template ships a minimal working `authenticate` verifier example, and the README names the hazard plainly: deploying with no real verifier leaves the board writable by whoever can reach it. The header-gated conformance checks stay legally skipped in-process and are proven over HTTP in the workerd receipt.
- KTD6. **Two-legged verification: in-process conformance over a bun:sqlite shim, plus a scripted workerd receipt.** The shim implements the same Storage interface the DO core codes against (`bun:sqlite` locally, `ctx.storage.sql` in workerd — pigeon's proven split), so `conformance(board({ backend }))` runs in-process under Bun as the fast gate, with the shim throwing on async transaction callbacks to enforce KTD3's discipline. The workerd leg is a script driving `unstable_dev` against the shipped template, proving S2's five behaviors and writing `evidence/*.json`; Bun executes wrangler as an npm CLI, and programmatic APIs (`getPlatformProxy`) are banned from this repo (known Bun hang, oven-sh/bun#16240). `@cloudflare/vitest-plugin` is rejected: pinned to vitest ^4.1.0 against Board's own vitest 5 (workers-sdk#15618), and this repo is bun:test. No mocks of Board, the DO runtime, or the transport anywhere.
- KTD7. **v0.1.0 implements tasks and 501s exactly: search, schedules, grants, schemas, attachments** (+ `no_wake_by_path`, `no_direct_uploads`). Conformance's optional set is `{search, schedules, tasks, grants, schemas, attachments}`; watchers and sync are unskippable and implemented. The table is one exported record; codes and hint strings match `local()`'s verified bodies.
- KTD8. **Toolchain and packaging mirror board-beads exactly:** TypeScript on Bun tooling targeting Node ≥22.18 ESM (`bun fmt`/`bun check`/`bun test`), tsdown builds the publish output, MPL-2.0, gitmoji commits, one unit per commit, strict types with `noUncheckedIndexedAccess`, 0.x-only release policy, CI receipts committed to `evidence/`. "No mocks" here means: the shim and the workerd receipt are the real fixtures — nothing stubs Board, the SQL engine, or the transport.
- KTD9. **`cf(binding, { name })` — `name` required.** The DO identity is `idFromName(name)` within the binding's namespace; two Workers sharing namespace+name intentionally share one board. Options are additive forever (board-beads KTD14 convention); the shim/storage seam rides an explicit option so tests instantiate the core directly without a DO runtime.
- KTD10. **Hardening bar (board-beads KTD15 parity, platform-adjusted):** every boundary input validated (oversized → typed 4xx with the 8 MB cap as the ceiling), corrupt or foreign rows read as typed results without poisoning unrelated reads, `SQLITE_FULL` surfaces as the typed R12 error naming the operator fix, kill-restart proofs show acknowledged writes survive and unacknowledged writes resolve atomically-or-absent, and no route answers 500 `internal` under hostile input.

### Assumptions

- `board()` imports and serves under workerd with `nodejs_compat` (its deps — `jose`, `zod` — are Workers-compatible; the Bun in-process twin was proven by board-beads on 2026-11-19). This is the KTD2 first-hour gate, and the plan's largest unverified bet.
- DO RPC/fetch proxy carries `AbortSignal` imperfectly or not at all; correctness never depends on cancellation arriving — liveness constants cover orphaned waiters (pigeon's stall model).
- `board()`'s SSE layer tolerates a typed saturation refusal (the R11/U8 probe); if it does not, v1 ships without the stream cap and documents the risk.
- Board's SSE client reconnects cleanly from its cursor after a stream break — implied by the protocol's cursor contract but never exercised by the conformance suite; S2's restart case is the evidence either way.
- Free-plan quotas fit a team board: an idle board costs ~nothing, and one always-connected SSE client consumes on the order of 85% of the ~13k GB-s/day free duration budget — hence the README cost section (R22) and liveness constants chosen to bound idle cost (KTD4).
- Bun resolves `@vercel/board`'s exports in-process (proved by board-beads U1, 2026-11-19).

### High-Level Technical Design

Component topology:

```mermaid
flowchart TB
  vb[vb CLI / agents] --> w["Operator Worker: board() — HTTP, SSE, auth, policy"]
  w --> cf["cf() — Backend: JSON fetch-proxy, HttpError reconstitution"]
  cf -->|"POST /{method} {caller, input}"| do_["DO core (one per board): 65 methods over ctx.storage.sql"]
  do_ --> sql[("SQLite: messages, tasks, watchers, sync, inbox, journal")]
  do_ --> waiters["waiter registry + liveness timers (memory-only)"]
```

Events long-poll and stream-loss sequence (F2):

```mermaid
sequenceDiagram
  participant C as vb (SSE client)
  participant W as Worker: board()
  participant D as DO core
  C->>W: GET /events (SSE, streamMaxMs 280s)
  W->>D: events(caller, {after, wait})
  D->>D: journal head > after? answer now : hold waiter
  alt write commits in this DO
    D->>D: journal append (transactionSync) resolves waiter
    D-->>W: {events}
    W-->>C: SSE frame
  else DO evicted / redeployed mid-wait
    Note over D: waiter registry lost; journal durable
    W-->>C: stream breaks
    C->>W: reconnect from last cursor
    W->>D: events(after=cursor) — replay from journal, nothing lost
  else client disconnects mid-wait
    Note over D: stall timeout reclaims the waiter slot (KTD4)
  end
```

Task claim race (F1) — one transaction, one winner:

```mermaid
flowchart LR
  idle["ready task (unclaimed)"] -->|"claimReadyTask: scan + fenced claim in one transactionSync"| claimed["claimed: {epoch, token, until}"]
  claimed -->|"renew (token+epoch checked)"| claimed
  claimed -->|"complete / fail (fenced close)"| done["completed / failed + waiters readied (R16)"]
  claimed -->|"release"| idle
  idle -->|"expiry seen on read (lazy, no alarms)"| expired["task.expired → claimable"]
  waiting["waiting (needs open)"] -->|"dependency completes → same write"| idle
```

### Output Structure

Greenfield repo; the layout mirrors board-beads' shape with one storage seam replacing the transport seam:

```
board-cloudflare/
├── package.json / tsconfig.json / tsconfig.strict.json / tsdown.config.ts
├── README.md / LICENSE / CONTRIBUTING.md / CHANGELOG.md / AGENTS.md
├── .github/workflows/{ci,release}.yml
├── templates/worker/          # wrangler config + index.ts + authenticate example (U7; skeleton in U1)
├── src/
│   ├── backend.ts             # route registry + 501 table (KTD7)
│   ├── storage/               # U2: the seam — interface + bun:sqlite shim (the only engine-aware code)
│   ├── store/                 # U2: schema, claim-then-write commit, journal (engine-agnostic)
│   ├── model/                 # U2: types, message mapping, cursors, labels
│   ├── routes/                # U3–U6: threads, events, tasks, watchers, sync
│   ├── events/                # U4: waiter registry + liveness
│   ├── tasks/                 # U5: lease fencing + claim waits
│   ├── do/                    # U7: the DurableObject class wrapping the core
│   └── cf.ts                  # U7: the Backend factory (proxy + HttpError reconstitution)
├── scripts/                   # conformance.ts (U8), receipt-workerd.ts (U1 skeleton → U8)
├── test/
│   ├── helpers/do-shim.ts     # the shim lives here for tests; src/storage exports the interface
│   └── failure-modes.test.ts  # U9
├── evidence/                  # conformance + workerd receipts
└── docs/plans/
```

### Alternatives Considered

- **Architecture B — `board()` inside the DO's fetch, Worker forwards raw requests.** Kills the error/signal crossing entirely and matches pigeon's serving topology; rejected as the default because it turns the package into Worker glue and abandons the pure-`Backend` export story that makes it legible next to `backend-local` and `beads()`. Remains the KTD2 fallback if the workerd gate fails `board()` in the Worker.
- **Per-statement DO RPC (js-rpc) instead of a fetch proxy.** Rejected: custom `HttpError` subclasses and their `status`/`code` do not survive structured clone — every exact protocol code flattens into `RpcError`, failing the race and not-found checks.
- **D1 instead of a Durable Object.** Rejected: auto-commit with batch-only transactionality cannot fence Board's claim races (read-then-write inside one transaction is the conformance's core demand), adds a network hop per statement, and caps rows at 2 MB.
- **Porting pigeon's `beads-worker` code.** Rejected on license: pigeon is UNLICENSED — patterns and constants are cited, zero lines are copied. Upstream `vercel/board` is Apache-2.0, so its *store shape* informs the port with attribution discipline; the implementation is fresh MPL-2.0 code.
- **Running `local()` on a small VM instead of building this.** Rejected: `local()` is unsupported outside Node-with-disk by upstream's own docs, and the product goal is a Workers-native backend teams can mount in the account their agents already run in.

### Risks and Dependencies

- **Upstream churn**: `@vercel/board` is 0.x and fast-moving (same-day patches during launch week). Pin the exact version; the conformance gate re-runs on every bump; adopt API changes as deliberate version bumps, never silently.
- **workerd compatibility is unproven** (KTD2): the first-hour gate converts this from bet to fact; stop condition (a) is the honest exit if both architectures fail.
- **SSE reconnect from a cursor is assumed, not evidenced**: S2's restart case produces the evidence; if it fails, the README documents the failure mode and the watcher-pull pattern becomes the recommended posture.
- **Duration billing under held streams**: every waiter and SSE client bills DO duration; the liveness constants and the README cost section bound and disclose it (R22). One always-connected client ≈ 85% of free-plan daily duration.
- **DO namespace misconfiguration silently shares state** across boards/environments: `name` is required (KTD9) and the README documents per-namespace isolation and the intentional sharing pattern.
- **The bun:sqlite shim's blind spots** (await-in-transaction, cursor-after-await, stub-crossing serialization) are structural: the shim enforces the sync-transaction rule, and S2's workerd receipt is the only place the rest gets proven — which is why it is a CI gate (R21), not a manual step.

---

## Implementation Units

### PR1: board-cloudflare 0.1.0 — conformance-green Board backend on Cloudflare Durable Objects

All units ship in this PR: U1 first (it settles KTD2), U2 next, U3∥U4 after U2, U5 and U6 once U2 and U4 land (event-dependent scenarios gate on U4), U7 after U2 (parallel with U5/U6), U8 closes, U9 sweeps.

### U1. Scaffold, tooling, CI, and the workerd gate

- **Goal:** A greenfield repo that passes its gates, can publish, and has converted the plan's largest bet (`board()` under workerd) into a measured fact.
- **Requirements:** R19, R21, R23; KTD2, KTD8.
- **Dependencies:** none.
- **Files:** `package.json`, `tsconfig.json`, `tsconfig.strict.json`, `tsdown.config.ts`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `LICENSE`, `CONTRIBUTING.md`, `README.md` (skeleton), `AGENTS.md` (mirroring board-beads': commands, hard rules, plan-IDs-out-of-files), `templates/worker/` (skeleton wrangler config + `index.ts`), `scripts/receipt-workerd.ts` (skeleton), `test/helpers/do-shim.ts` (empty seam).
- **Approach:**
  1. Package `board-cloudflare`, engines `node >=22.18`, ESM, MPL-2.0, dep `@vercel/board` pinned exact; scripts `fmt`/`check`/`test`/`conformance`/`receipt:workerd`.
  2. First-hour gate: with a stub Backend, prove under Bun in-process (board-beads parity) *and* under `wrangler dev` from the template skeleton — discovery answers and one write lands with `board()` in the Worker. Record which compat flag and export condition it took.
  3. Gate outcome decides KTD2: A stands, or the B fallback is invoked and every later unit's mount shape follows the B story.
  4. CI: fmt + check + test + conformance + receipt gates, Bun-native, mirroring board-beads' workflow shape; release workflow publishes on `v*` tags with provenance.
- **Patterns to follow:** board-beads U1 step-for-step; pigeon's 14-line wrangler.jsonc for the DO binding/migration shape.
- **Test scenarios:**
  - `bun run check` fails on a planted type error and passes clean (gate proven both ways).
  - Stub-backend board mounts in-process under Bun and answers discovery (R1's in-process twin).
  - Stub-backend board mounts under `wrangler dev` from the template skeleton and answers discovery over HTTP — the KTD2 fact, with the compat flag recorded in the receipt JSON.
  - Test expectation for the release workflow: none — exercised at tag time (S3).
- **Verification:** gates green locally and in CI; the workerd fact (serves/fails, flag, condition) recorded in `evidence/` and in the PR body; KTD2 resolved by evidence.

### U2. DO storage core: schema port, shim, journal, commit primitive

- **Goal:** The storage engine exists as typed, tested code that runs on both `bun:sqlite` (shim) and `ctx.storage.sql` (workerd) before any route uses it.
- **Requirements:** R5–R7, R12, R24; KTD3, KTD9, KTD10.
- **Dependencies:** U1.
- **Files:** `src/storage/interface.ts`, `src/storage/shim.ts`, `src/store/schema.ts`, `src/store/commit.ts`, `src/store/journal.ts`, `src/model/types.ts`, `src/model/messages.ts`, `src/model/cursors.ts`, `src/model/labels.ts`, colocated `*.test.ts`.
- **Approach:**
  1. Storage seam: the narrow interface the core codes against (`exec`, transaction, alarm-less); shim backed by `bun:sqlite`; DO binding backed by `ctx.storage.sql`; the shim throws if a transaction callback returns a thenable (KTD3 discipline, enforced not documented).
  2. Schema port: upstream `backend-local`'s table shape (messages, threads, labels, reactions, tombstones, journal, watchers, sync, inbox) remapped to DO SQLite types; `transactionSync` wraps the upstream commit pattern: begin → claim query → writes → commit, claim miss rolls back.
  3. Journal: append-only seq table, the only event truth; sequence allocation inside the commit transaction, so a failed write leaves no gap.
  4. Model layer: version/revision semantics (edit bumps both; react bumps version), tombstones readable, cursor schemes (message ID, composite `older`, journal seq) with typed invalid-cursor, label namespaces (`bc.*` backend-owned; Board's reserved prefix rejected from callers).
  5. Size guard: one function bounding message and sync-`raw` payloads under the 8 MB per-value cap with headroom; oversized → typed 4xx result object.
- **Patterns to follow:** upstream `backend-local` store shape (Apache-2.0, fresh implementation, NOTICE-conscious); board-beads `src/model/*` semantics; pigeon `storage.ts` for the `sql.exec` access pattern.
- **Test scenarios:**
  - version/revision matrix on the shim: create 1/1; edit +1/+1; react +1/same; stale revision → conflict result.
  - Three concurrent claim-writes on one row through `commit(claim, writes)`: exactly one winner, losers get typed conflict results — no mutex, the transaction is the arbiter.
  - Journal: append yields gapless seq across success and failed-write cases; cursor round-trips encode/decode and garbage answers typed invalid-cursor.
  - Shim throws on an async transaction callback (discipline proof); a deliberately awaited cursor-consumption pattern is caught in review, never silently passes.
  - Tombstone: deleted message stays readable with the flag; absent row maps to not-found.
  - Size guard: an oversized payload returns the typed 4xx result; a payload just under the cap passes.
  - Same suite runs green with the shim swapped for an in-memory SQLite — proving the seam, not the engine (the engine proof is U8's workerd receipt).
- **Verification:** `bun test src/store src/model` green on the shim; every route-layer unit imports only from `src/store`/`src/model`; schema and journal survive a shim close/reopen with all rows intact (durability shape proof).

### U3. Threads and messages routes

- **Goal:** Board's core conversation surface works end-to-end over the core.
- **Requirements:** R1, R2 (core group), R4, R6–R8; KTD7's table starts here with the core answers.
- **Dependencies:** U2.
- **Files:** `src/routes/threads.ts`, `src/routes/threads.test.ts`, `src/backend.ts` (route registry starts here).
- **Approach:**
  1. discovery, me, channels, createChannel, actors, channelMessages, threads, message, posted, post, edit, delete, react, label over the model layer; channels as rows keyed per board.
  2. Tombstones on delete; `revision_conflict` on stale edits; reactions/labels through the claim-then-write commit; `posted` idempotent by handle+ID.
  3. Caller access honored per channel (R8): readable-only filtering with not-found answers, author-scoped edit/delete, narrowed-caller refusals.
  4. Oversized inputs answer the size guard's typed 4xx (R24).
- **Patterns to follow:** board-beads `src/routes/threads.ts` semantics (same protocol, different storage); conformance `core` check list.
- **Test scenarios:**
  - Post a root message and a reply; `threads` returns both with paging via `older`; message ID doubles as cursor.
  - Edit bumps version+revision; stale-revision edit → 409 `revision_conflict`; react bumps version only.
  - Delete → tombstone visible on read; second delete answers protocol-correct already-deleted.
  - Label add/remove round-trips; reserved-prefix caller label rejected; label-filtered listing works.
  - Three concurrent edits/labels/replies on one message — one winner, losers carry exact 409 codes (`newer_message` / `label_conflict` / `revision_conflict`).
  - Narrowed caller: a caller narrowed off a channel reads not-found there and cannot edit another author's message.
  - Restart the backend object against the same shim database: all messages and threads still read (R5 persistence shape).
- **Verification:** route tests green; conformance `core` failures at this checkpoint come only from checks awaiting U4–U6 surfaces; all units landed, `core` reports `ok` per R2.

### U4. Events long-poll and the waiter registry

- **Goal:** The event feed that powers SSE, watchers, and claim waits — with its loss and liveness story.
- **Requirements:** R9–R11; KTD3, KTD4.
- **Dependencies:** U2 (parallel with U3).
- **Files:** `src/routes/events.ts`, `src/events/waiters.ts`, `src/routes/events.test.ts`.
- **Approach:**
  1. Long-poll: answer at once when journal seq > `after`; otherwise register a waiter and hold until a commit resolves it, the cadence re-check fires (500 ms default), or `wait` expires (cap 300 s honored); `last` answers 501 `not_supported`.
  2. Waiter registry is memory-only with stall-based reclamation (heartbeat/stall constants from KTD4); a registry lost to restart delays delivery, never loses it — the cursor replays from the journal.
  3. Journal events map to Board event shapes via the model layer; unreadable cursors → 400 `invalid_cursor` with the re-baseline hint (decode failures are the only reachable invalid-cursor path in v1).
  4. Saturation: at the stream cap, answer the typed refusal with `Retry-After` guidance (U8 probes `board()`'s tolerance; the answer is wired either way).
- **Patterns to follow:** board-beads `src/routes/events.ts` + `src/events/poller.ts` semantics; pigeon `stream.ts` liveness constants.
- **Test scenarios:**
  - Write then poll with `after=0`: event arrives immediately with correct seq ordering.
  - Long-poll with no writes returns empty after the wait; a concurrent write releases the waiter early (wake-on-write proof).
  - Held wait re-checks on cadence: a write that lands without resolving the waiter (registry rebuilt post-restart) is picked up on the next cadence tick.
  - Registry wipe (simulated restart): reconnect from the old cursor replays everything durable; nothing lost.
  - Truncation: `Test expectation: none — the journal never truncates in v1; the floor-check ships with the trim minor (Scope Boundaries).`
  - Saturation: cap + 1 waiters → the typed refusal with `Retry-After`; the first waiter still resolves on write.
- **Verification:** `bun test src/routes/events` green; SSE smoke via `board()`'s fetch handler in the harness (U8).

### U5. Tasks (16 routes) with fencing, claim long-poll, lazy expiry

- **Goal:** The differentiator — Board's task surface as fenced writes in one transactional DO.
- **Requirements:** R2 (tasks group), R8, R13–R16, R24; KTD4, KTD7.
- **Dependencies:** U2, U4 (events for `task.expired` and claim-wake).
- **Files:** `src/routes/tasks.ts`, `src/tasks/leases.ts`, `src/routes/tasks.test.ts`.
- **Approach:**
  1. Full verb mapping per R13; batch create (1–100, key refs, cycle check) pre-validated before any write so a bad batch creates none of its tasks.
  2. Fencing `{epoch, token, until}`: per-task claim counter + random token; renew checks both; protocol default 900 s and bounds.
  3. `claimReadyTask`: candidate scan + fenced claim in one transaction; assignment priority per protocol; held waits re-evaluate lease expiry on the safety cadence (~30 s) so mid-wait expiry becomes claimable (R14); `{ task: null }` on lapse; wake on task-relevant commits (U4 waiters).
  4. Lazy expiry on read emits `task.expired` and flips claimable — no alarms, no cron (v1 boundary).
  5. Caller access (R8): task reads filter by readability; owner-or-manage refusals (`task_not_owned`) on narrowed callers for block/unblock/reopen/assign/needs/cancel.
  6. Dependency completion readies waiters in the same write (R16).
- **Patterns to follow:** board-beads `src/routes/tasks.ts` + `src/tasks/leases.ts` semantics; conformance `tasks` group checks (claim long-poll `wait: 10`, `soon()` races, fenced losses).
- **Test scenarios:**
  - Create with `needs` → waiting; complete the need → waiter flips ready and emits events in the same write (R16).
  - Claim → renew → complete happy path with `{epoch, token, until}` asserted; wrong token → 409 `claim_lost`.
  - Three agents claim one task concurrently: exactly one winner, others 409 `task_claimed` (F1).
  - Long-poll returns the claimed task within the wait when a second writer readies a task mid-poll; `{ task: null }` on quiet lapse.
  - Lease expiry during a held claim wait: the safety cadence makes it claimable inside the same wait (R14's masked-in-tests case).
  - Expiry-on-read flips claimable and emits `task.expired`; release clears the claim; block/unblock/reopen/assign/needs/cancel round-trip with their 409 codes on wrong-state input.
  - Batch create with a duplicate or cycling key → 409 and no tasks exist afterward.
  - Narrowed caller: non-owner's block/unblock/assign → 403 `task_not_owned`.
- **Verification:** tasks tests green; conformance `tasks` group failing-check list empties in the U8 harness.

### U6. Watchers (4) + sync/inbox/source records (14)

- **Goal:** The two unskippable conformance groups, platform-less.
- **Requirements:** R2 (watchers, sync groups), R8, R17, R18, R24; KTD4, KTD5, KTD7.
- **Dependencies:** U2, U4 (parallel with U5).
- **Files:** `src/routes/watchers.ts`, `src/routes/sync.ts`, colocated tests.
- **Approach:**
  1. Watchers: register stores compiled tails (≤32 per call); the journal consumer (U4) runs matches, leasing each 5 minutes in persisted state; ack clears; `wake_by_path` absent from discovery and register answering 501 `no_wake_by_path` (push delivery is out of scope by construction — R17).
  2. Sync records: `syncImport` post/edit/delete round-trips messages with external refs; `syncReceipt`/`syncThread`/`syncFind`/`syncCopies` read them back.
  3. Inbox: push appends (dedupe by event id, size guard), next leases items once in order until acked, ack clears; `typing`/`readSource`/`joinSource`/`synced`/`linked` answer protocol-correct minimal bodies drawn from the conformance source.
  4. Caller access (R8): narrowed callers get protocol refusals on registration/acks and sync records; reads filter by readability.
- **Patterns to follow:** board-beads `src/routes/watchers.ts` + `src/routes/sync.ts`; conformance source's sync group checks.
- **Test scenarios:**
  - Register → matching event → match appears leased → ack clears; restart against the same shim database: lease and registration survive (persistence).
  - Non-matching event produces no match; a 33-watcher registration → protocol error.
  - syncImport post → message readable with external ref; edit/delete round-trip; syncFind/syncCopies reflect imports; syncReceipt records and reads back.
  - Inbox: push N events, next leases exactly one at a time until acked; re-push of the same id is ignored (once-only).
  - Narrowed caller: watcher ack and sync writes answer protocol refusals.
- **Verification:** conformance `watchers` and `sync` groups pass in the U8 harness.

### U7. `cf()` proxy, Worker mount, and the template

- **Goal:** The workerd-side package surface: the Backend factory that proxies to the DO core, and the template operators deploy.
- **Requirements:** R1, R4, R19, R23; KTD1, KTD5, KTD9.
- **Dependencies:** U2 (parallel with U5/U6).
- **Files:** `src/cf.ts`, `src/do/board-do.ts`, `src/cf.test.ts`, `templates/worker/` (finalized: wrangler config, `index.ts`, `authenticate` example), `README.md` (template section).
- **Approach:**
  1. `board-do.ts`: the DurableObject class wrapping the U2 core — one `fetch` endpoint answering `{method, caller, input}` JSON, returning JSON or `{status, code, message}`; `idFromName(options.name)` resolves the singleton per board.
  2. `cf.ts`: the `Backend` object whose methods serialize `(caller, input)` to the DO endpoint and reconstitute responses into protocol shapes; any `{status, code, message}` answer is rethrown as a real `HttpError` (KTD1's whole point — proven by U8's 409-crossing receipt check); `signal` forwarded where the transport carries it, never load-bearing (KTD4).
  3. Options per KTD9: `cf(binding, { name })`, `name` required, storage-seam option for tests; `keeps: true`, `trust` unset (KTD5), `bind()` no-op beyond validation.
  4. Template: wrangler config with binding + `new_sqlite_classes` migration + the compat flag U1 recorded; minimal `index.ts` mounting `board()` with `cf()` and the `authenticate` example, which fails closed (rejects all callers when its credential env var is unset); the README documents the public-writability hazard and per-namespace isolation.
- **Patterns to follow:** pigeon's DO class shape (`extends DurableObject`, storage binding) and its JSON-over-transport error mapping; board-beads' export-surface minimalism.
- **Test scenarios:**
  - Proxy round-trip on the shim-backed DO class in-process: method call → JSON → protocol answer; a serialized `{status: 409, code, message}` reconstitutes as `HttpError` with status 409 intact (the KTD1 unit proof, before the receipt proves it over HTTP).
  - `cf()` without `name` throws at construction; two `cf()` instances with different names resolve different DO identities.
  - Template wrangler config parses and `wrangler deploy --dry-run` succeeds from `templates/worker/` (migration trap proof: the DO class without the migration tag fails the dry run — assert the passing shape).
  - Test expectation for live deploy: none — the U8 receipt covers behavior under `wrangler dev`.
- **Verification:** `bun test src/cf` green; dry-run build green; the template and the receipt script share one mount path so they cannot drift (R23).

### U8. Conformance harness, 501 table, workerd receipt, docs, release

- **Goal:** The done-bar executes in CI on both legs, and the package ships.
- **Requirements:** R2, R3, R20–R23; KTD6–KTD9.
- **Dependencies:** U3–U7.
- **Files:** `scripts/conformance.ts`, `scripts/receipt-workerd.ts`, `src/backend.ts` (501 table finalized), `README.md` (full), `evidence/conformance-0.1.0.json`, `evidence/workerd-0.1.0.json`, `CHANGELOG.md`.
- **Approach:**
  1. `bun run conformance`: mounts `conformance(board({ backend: coreOverShim }))` in-process, writes the machine receipt to `evidence/`; CI fails on any non-skip failure.
  2. `bun run receipt:workerd`: drives `unstable_dev` against `templates/worker/` under `wrangler dev` and proves S2's five behaviors — discovery, post+read round-trip, a raced 409 crossing the proxy as 409, one SSE frame, and a stream reconnecting from its cursor after a DO restart — writing the receipt JSON; the receipt injects a test-only token for the verifier through wrangler dev env config, so the authenticated behaviors pass in CI with no real credential; CI gate, not a manual step.
  3. The 501 table (KTD7) snapshot-tested: each declared group answers its exact code/body; search answers `not_supported`; parity with `local()`'s bodies.
  4. The U8 probe: one check holds a long-poll to saturation and records whether `board()`'s SSE layer tolerates the typed refusal — the outcome lands in the receipt and decides R11's cap-vs-defer branch.
  5. README per R22: quickstart from the template, mapping table, trust/auth hazard, cost envelope with the free-plan numbers, ceilings (R12), limitations; tag `v0.1.0` → provenance publish (S3) → CHANGELOG starts the bump cadence.
- **Patterns to follow:** pigeon's `evidence/*.json` receipts; board-beads' conformance harness (`scripts/conformance.ts` in-process shape, one injection point); gitmoji release tag.
- **Test scenarios:**
  - Harness runs conformance in-process and writes a parseable receipt; a planted route failure turns the run red (gate proven).
  - Receipt script proves all five S2 behaviors against the template; the 409-crossing check fails if the proxy reconstitutes errors incorrectly (KTD1's end-to-end proof).
  - 501 table snapshot: exact codes/bodies for every declared skip; `no_direct_uploads` never exercised (no check calls uploads).
  - Restart-during-stream: SSE client holds a stream, the DO object is reset (dev-runtime restart), the client reconnects from its cursor and receives the missed event — the reconnect assumption's evidence.
  - Test expectation for the npm publish itself: none — proven by the tag run (S3).
- **Verification:** CI green end-to-end on both legs; both receipts committed; S1 and S2 demonstrated; release tagged and published.

### U9. Hardening sweep — failure modes, corrupt state, limits

- **Goal:** Every failure mode a real user hits produces a typed, documented outcome; hostile state never crashes the backend, corrupts the DO, or silently degrades.
- **Requirements:** R4, R5–R12, R24; KTD3, KTD10.
- **Dependencies:** U3–U7.
- **Files:** `test/failure-modes.test.ts`, plus hardening fixes surfaced by it (each fix lands in the unit owning the file).
- **Approach:**
  1. Corrupt-state fixtures: rows with unparseable or foreign shapes — reads serve what they can with typed corrupt/not-found results; unrelated rows keep serving; writes to corrupt rows answer typed errors.
  2. Ceiling: drive the shim database to its configured limit → the typed R12 error naming the operator fix; reads and deletes keep working (the documented `SQLITE_FULL` shape).
  3. Kill-restart: kill the process mid-write; reopen the shim database; acknowledged writes survived, unacknowledged writes resolved atomically-or-absent (transaction proof).
  4. Limits and hostile input: oversized message and sync-`raw` payloads → typed 4xx; unicode/emoji/CJK round-trips; hostile principal shapes → sanitized or rejected per protocol.
  5. Orphaned waiters: dropped clients' slots reclaimed on the stall cadence; the cap holds under churn.
- **Patterns to follow:** board-beads U9 sweep shape; pigeon's fail-closed posture.
- **Test scenarios:**
  - The sweep runs every route with hostile inputs and asserts no route answers 500 `internal`.
  - Kill-restart proof per the approach; corrupt-row isolation proof (fresh write to a DIFFERENT message succeeds post-corruption).
  - Ceiling path answers typed; saturation churn reclaims waiter slots within one stall window.
- **Verification:** `bun test test/failure-modes.test.ts` green; the sweep is a required CI step.

---

## Verification Contract

| Gate             | Command                                                  | Applies to                  | Done signal                                                                                        |
| ---------------- | -------------------------------------------------------- | --------------------------- | -------------------------------------------------------------------------------------------------- |
| Format           | `bun fmt --check`                                        | every change                | zero findings                                                                                      |
| Types            | `bun check` (strict + `noUncheckedIndexedAccess`)        | every change                | zero errors                                                                                        |
| Unit/integration | `bun test`                                               | every change                | green on the shim; no mocks of Board, the SQL engine, or the transport                             |
| Conformance      | `bun run conformance`                                    | every change; release block | `ok` on core/paging/tasks/watchers/sync; skips only per KTD7; receipt written to `evidence/`        |
| Workerd receipt  | `bun run receipt:workerd` (unstable_dev from template)   | every change; release block | S2's five behaviors proven over HTTP in workerd; receipt written to `evidence/`                     |
| Release          | tag `v0.1.0` → release workflow                          | release                     | npm publish with provenance; receipts updated                                                       |

The shim (`test/helpers/do-shim.ts`) is the only way tests touch storage in-process; the workerd receipt is the only way they touch the real runtime. Tests never target an operator's deployed Worker.

---

## Definition of Done

- R2 holds: conformance receipt green on the five implemented groups, skips exactly per KTD7, committed as `evidence/conformance-0.1.0.json` (S1).
- S2's workerd receipt green and committed, including the 409-crossing and restart-during-stream cases.
- `0.1.0` published with provenance; CHANGELOG records the release (S3).
- Every unit's test scenarios exist and pass; nothing stubs Board, the SQL engine, or the transport.
- The KTD2 outcome (workerd fact) and the R11 probe outcome are recorded in receipts and the PR body.
- Cleanup: no abandoned experimental code, no commented-out routes, no TODO left in shipped files; the 501 table is the single place unimplemented groups appear.
- README + template answer: how state maps to the DO, what the trust/auth story requires (and the hazard of skipping it), what happens on ceiling and on stream loss, what the board costs to idle, and which Board groups are 501 — a cold reader can deploy and operate the backend without this session's context.
