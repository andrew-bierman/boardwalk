# 🏖️ Releasing `boardwalk-cf`

Runbook for publishing a `0.x` version of `boardwalk-cf` (Boardwalk) to npm with provenance.

Nobody edits a version number. When a pull request merges to `main`, the [`version`](../.github/workflows/version.yml) workflow works out the next version from its commits and pushes an annotated tag `vX.Y.Z`:

- `✨ feat` and breaking changes raise the minor number, and everything else that ships raises the patch number.
- A merge with only docs, tests or CI commits gets no tag.
- On `main` every version field reads `0.0.0`. The tag points at a child of the merged commit in which [the declared files](../.github/version.json) hold the real number.
- To choose the next number yourself, raise `start` in [`.github/version.json`](../.github/version.json) in a pull request.

**A tag publishes nothing.** Publishing is a separate step that a person starts on a tag, as described below. Publish newer versions only: npm moves `latest` to whatever was published last, even an older version.

The Claude Code plugin manifests carry no version on purpose. The plugin installs from `main`, and without a version Claude Code tracks the commit, so users get every update.

## 1. Prerequisites

Before publishing a tag:

- The tag you want exists. `git fetch --tags && git tag --sort=-v:refname | head` lists the newest first.
- The `ci` workflow ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)) is green on the `main` commit it was made from (`git rev-parse vX.Y.Z^`).
- Versions remain `0.x` until the surface is proven.

Check the tag out in a clean working tree:

```bash
git fetch origin --tags
git checkout vX.Y.Z
git status -sb
```

## 2. Pre-release local verification

Use a fresh checkout of the release candidate with Node.js 22.18 or newer,
npm, and the Bun version pinned in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml)
(currently 1.5.0). `bun run receipt:workerd` allocates free ephemeral loopback
ports (or uses `WORKERD_PORT` when set), injects its test `BOARD_TOKEN` via
`--var`, and persists state to a disposable scratch directory under `TMPDIR`,
so it never writes or deletes `templates/worker/.dev.vars`.

Run these commands from the repository root. Use a disk-backed scratch
directory for the receipts and bundle output.

```bash
set -euo pipefail
mkdir -p "$HOME/.cache"
release_scratch=$(mktemp -d "${TMPDIR:-$HOME/.cache}/board-release.XXXXXXXX")

git rev-parse HEAD
bun --version
node --version
npm --version
bun install --frozen-lockfile
./node_modules/.bin/wrangler --version
bun fmt --check
bun lint --max-warnings=0
bun run build
bun run typecheck
bun test --timeout 30000
bun run conformance "--json out=$release_scratch/conformance.json"
bun run receipt:workerd "--json out=$release_scratch/workerd.json"
bun run verify-package
(cd packages/boardwalk-cf && npm pack --dry-run --json) > "$release_scratch/pack.json"
node -e 'const [pack] = require(process.argv[1]); for (const file of pack.files) console.log(file.path)' "$release_scratch/pack.json"
```

Confirm each command exits successfully, both receipts report `"ok": true`,
and the `packages/boardwalk-cf/dist/` entries exist on disk (`index.js`, `index.d.ts`, `do.js`, `do.d.ts`, `sync.js`, `sync.d.ts`, and any shared chunk). `bun run verify-package` validates the `npm pack --dry-run --json` manifest against [`packages/boardwalk-cf/package.json`](../packages/boardwalk-cf/package.json) and repeats the check in a disposable scratch copy with canary `.wrangler`, `.dev.vars*`, and `.env*` files to verify exclusions automatically. The printed package paths must include:

- `dist/index.js`, `dist/index.d.ts`, `dist/do.js`, `dist/do.d.ts`, `dist/sync.js`, `dist/sync.d.ts` (plus any shared `dist/*.js` chunk)
- `package.json`, `README.md`, and `LICENSE`

Review any additional paths against the manifest and confirm `.wrangler`, `.dev.vars*`, and `.env*` paths are absent.

From the same shell, bundle the Worker using the installed Wrangler CLI and the
template's working directory and config.

```bash
(
  cd templates/worker
  ../../node_modules/.bin/wrangler deploy --dry-run --outdir "$release_scratch/worker"
)
```

Confirm Wrangler exits successfully, reports the `BOARD` binding for
`BoardBackendDO`, and writes `$release_scratch/worker/index.js`. Keep the
receipts and package report with the commit SHA recorded above.

## 3. Credential readiness

### npm publishing (`NPM_TOKEN` and OIDC provenance)

[`.github/workflows/release.yml`](../.github/workflows/release.yml) runs `npm publish --provenance` with `permissions: id-token: write` and `NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}`, then creates the GitHub Release using `contents: write` (`gh release create "${GITHUB_REF_NAME}" --generate-notes --verify-tag`).

Verify the repository secret is configured before publishing:

```bash
gh secret list
```

Confirm `NPM_TOKEN` is listed and holds a valid npm automation token with publish access to `boardwalk-cf`.

### Cloudflare credentials (for Worker deployment / live verification)

If deploying or validating the template Worker against a Cloudflare account:

```bash
bunx wrangler whoami
```

For non-interactive environments, export `CLOUDFLARE_API_TOKEN` (and `CLOUDFLARE_ACCOUNT_ID` if multiple accounts are accessible) before running `wrangler` commands.

## 4. Publishing a tag

Once prerequisites, local verification, and credentials are confirmed:

1. Start [`.github/workflows/release.yml`](../.github/workflows/release.yml) on the tag. It refuses to run on a branch:

   ```bash
   gh workflow run release.yml --ref vX.Y.Z
   ```

2. Monitor the `release` workflow run until all steps (tag check, install, format check, lint, build, typecheck, Worker template typecheck, tests, conformance, workerd receipt, Worker dry-run bundle, package verification, `npm publish --provenance`, and GitHub Release creation) succeed:

   ```bash
   gh run list --workflow=release.yml --limit 5
   gh run watch
   ```

3. Verify the published package on npm and the GitHub Release:

   ```bash
   npm view boardwalk-cf@X.Y.Z
   gh release view vX.Y.Z
   ```

## 5. Manual operator fallback

If headless automation lacks permission to merge PRs, start workflows, or access `NPM_TOKEN`:

1. **Merge pending PRs manually** once CI is green:

   ```bash
   gh pr list --state open
   gh pr merge <pr-number> --merge --delete-branch
   ```

2. **Wait for the version tag** that the merge produces, and check it out.

   ```bash
   git fetch origin --tags
   git checkout vX.Y.Z
   ```

   Complete [Pre-release local verification](#2-pre-release-local-verification) before proceeding.

3. **Configure `NPM_TOKEN` if missing** in GitHub repository settings (**Settings → Secrets and variables → Actions**) or via `gh secret set NPM_TOKEN`.

4. **Publish the tag** (or publish manually without provenance only if CI cannot run):

   - Preferred (CI provenance publish): start the `release` workflow on the tag, from the Actions tab or with `gh workflow run release.yml --ref vX.Y.Z`.

   - Direct local fallback (only if GitHub Actions is unavailable; requires `npm login` or `NPM_TOKEN` in the local environment). Run it from the checked-out tag, never from `main`, where the version reads `0.0.0`:

     ```bash
     (cd packages/boardwalk-cf && npm publish --access public)
     ```

5. **Verify publication**:

   ```bash
   npm view boardwalk-cf@X.Y.Z
   ```

## 6. Historical release verification

The eight local checks below and the CI workflow check passed on the early pre-monorepo branch `feat/v0.1.0-release-ready` at commit `a6114ce6e320ec11ed61f5520556e57aeea82d0c` (historical snapshot recorded before the `/do` subpath export was added in PR #6 and before the rename to `boardwalk-cf`).

- **Historical verification results**
  - `bun fmt --check`: passed (`All 55 files are formatted.`)
  - `bun check`: passed (`No type errors in 39 files`)
  - `bun test`: passed (`182 pass, 0 fail, 1142 expect() calls`)
  - `bun run conformance`: passed (`ok: true`, `0 failed`)
  - `bun run receipt:workerd`: passed (`ok: true`, 4/4 checks passed)
  - `bun run build`: passed (`dist/index.js` 5.49 kB, `dist/index.d.ts` 1.90 kB)
  - `npm pack --dry-run`: passed (8 files: `LICENSE`, `README.md`, `dist/index.d.ts`, `dist/index.js`, `package.json`, `templates/worker/*`)
  - `bunx wrangler deploy --dry-run --config templates/worker/wrangler.jsonc`: passed (`Total Upload: 1587.48 KiB / gzip: 303.06 KiB`)
- **Historical remote and credential notes from that isolated rig checkout**:
  - `git remote -v`: local bare-mirror fetch remote with push set to `/dev/null` (remote GitHub push disabled in the rig).
  - `gh pr list` / `gh secret list`: blocked in the rig checkout (`none of the git remotes configured for this repository point to a known GitHub host`), so `NPM_TOKEN` and open PRs on GitHub could not be queried from the rig.
  - `bunx wrangler whoami`: unauthenticated (`You are not authenticated. Please run wrangler login.`).

For a new release candidate, follow
[Pre-release local verification](#2-pre-release-local-verification),
[Publishing a tag](#4-publishing-a-tag), and the
[Manual operator fallback](#5-manual-operator-fallback) if needed.
