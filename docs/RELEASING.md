# Releasing `board-cloudflare`

Runbook for cutting and verifying a `0.x` release (such as `v0.1.0`) of `board-cloudflare` to npm with provenance.

## 1. Prerequisites

Before cutting a release tag:

- All feature and CI gate PRs for the release are merged to `main`.
- The `ci` workflow ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)) is green on the `main` commit you intend to tag.
- `package.json` `version` matches the target release version (for example `"0.1.0"` for `v0.1.0`). Versions remain `0.x` until the surface is proven.
- Your local `main` branch is fast-forwarded to `origin/main` with a clean working tree:

```bash
git checkout main
git pull --rebase origin main
git status -sb
```

## 2. Pre-release local verification

Run the full local gate suite, package build, tarball check, and Worker dry-run from the repository root:

```bash
bun install --frozen-lockfile
bun fmt --check
bun check
bun test
bun run conformance
bun run receipt:workerd
bun run build
npm pack --dry-run
bunx wrangler deploy --dry-run --config templates/worker/wrangler.jsonc
```

Confirm:

- All commands above exit `0`.
- `npm pack --dry-run` includes `dist/index.js`, `dist/index.d.ts`, `templates/`, `README.md`, and `LICENSE` without extraneous files.
- `wrangler deploy --dry-run` bundles `templates/worker/src/index.ts` and validates `templates/worker/wrangler.jsonc` cleanly.

## 3. Credential readiness

### npm publishing (`NPM_TOKEN` and OIDC provenance)

[`.github/workflows/release.yml`](../.github/workflows/release.yml) runs `npm publish --provenance` with `permissions: id-token: write` and `NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}`.

Verify the repository secret is configured before pushing a tag:

```bash
gh secret list
```

Confirm `NPM_TOKEN` is listed and holds a valid npm automation token with publish access to `board-cloudflare`.

### Cloudflare credentials (for Worker deployment / live verification)

If deploying or validating the template Worker against a Cloudflare account:

```bash
bunx wrangler whoami
```

For non-interactive environments, export `CLOUDFLARE_API_TOKEN` (and `CLOUDFLARE_ACCOUNT_ID` if multiple accounts are accessible) before running `wrangler` commands.

## 4. Tagging and publishing `v0.1.0` on `main`

Once prerequisites, local verification, and credentials are confirmed:

1. Create an annotated tag on `main`:

   ```bash
   git tag -a v0.1.0 -m "v0.1.0"
   ```

2. Push the tag to `origin` to trigger [`.github/workflows/release.yml`](../.github/workflows/release.yml):

   ```bash
   git push origin v0.1.0
   ```

3. Monitor the `release` workflow run until all steps (install, format check, typecheck, tests, conformance, workerd receipt, build, and `npm publish --provenance`) succeed:

   ```bash
   gh run list --workflow=release.yml --limit 5
   gh run watch
   ```

4. Verify the published package and version on npm:

   ```bash
   npm view board-cloudflare@0.1.0
   ```

## 5. Manual operator fallback

If headless automation lacks permission to merge PRs, push tags to `origin`, or access `NPM_TOKEN`:

1. **Merge pending PRs manually** once CI is green:

   ```bash
   gh pr list --state open
   gh pr merge <pr-number> --squash
   ```

2. **Sync `main` and re-run local verification** from a clean checkout:

   ```bash
   git checkout main
   git pull --rebase origin main
   bun fmt --check && bun check && bun test && bun run conformance && bun run receipt:workerd && bun run build
   ```

3. **Configure `NPM_TOKEN` if missing** in GitHub repository settings (**Settings → Secrets and variables → Actions**) or via `gh secret set NPM_TOKEN`.

4. **Tag and push manually** (or publish manually with provenance disabled only if CI cannot run):

   - Preferred (triggers CI provenance publish):

     ```bash
     git tag -a v0.1.0 -m "v0.1.0"
     git push origin v0.1.0
     ```

   - Direct local fallback (only if GitHub Actions is unavailable; requires `npm login` or `NPM_TOKEN` in the local environment):

     ```bash
     npm publish --access public
     ```

5. **Verify publication**:

   ```bash
   npm view board-cloudflare@0.1.0
   ```

## 6. Current Release Readiness & Handoff Status

- **Consolidated Branch & Verified Commit**: `feat/v0.1.0-release-ready` (all 8 local verification gates and `.github/workflows/ci.yml` check passed at `a6114ce6e320ec11ed61f5520556e57aeea82d0c`).
  - `bun fmt --check`: passed (`All 55 files are formatted.`)
  - `bun check`: passed (`No type errors in 39 files`)
  - `bun test`: passed (`182 pass, 0 fail, 1142 expect() calls`)
  - `bun run conformance`: passed (`ok: true`, `0 failed`)
  - `bun run receipt:workerd`: passed (`ok: true`, 4/4 checks passed)
  - `bun run build`: passed (`dist/index.js` 5.49 kB, `dist/index.d.ts` 1.90 kB)
  - `npm pack --dry-run`: passed (8 files: `LICENSE`, `README.md`, `dist/index.d.ts`, `dist/index.js`, `package.json`, `templates/worker/*`)
  - `bunx wrangler deploy --dry-run --config templates/worker/wrangler.jsonc`: passed (`Total Upload: 1587.48 KiB / gzip: 303.06 KiB`)
- **Remote & Credential Check Status (headless rig environment)**:
  - `git remote -v`: `origin` fetch is `/home/andrew-bierman/Code/board-cloudflare` and push is `/dev/null` (remote GitHub push disabled in rig).
  - `gh pr list` / `gh secret list`: blocked in rig checkout (`none of the git remotes configured for this repository point to a known GitHub host`), so `NPM_TOKEN` and open PRs on GitHub could not be queried from the rig.
  - `bunx wrangler whoami`: unauthenticated (`You are not authenticated. Please run wrangler login.`).
- **Remaining Manual Operator Commands** (run from a GitHub-connected checkout):

  ```bash
  # 1. Push feat/v0.1.0-release-ready to GitHub and open/merge PR into main
  git push -u origin feat/v0.1.0-release-ready
  gh pr create --base main --head feat/v0.1.0-release-ready --fill
  gh pr list --state open
  gh pr merge --squash

  # 2. Verify NPM_TOKEN secret and Cloudflare auth (if deploying worker)
  gh secret list
  bunx wrangler whoami

  # 3. Sync main, tag v0.1.0, and push tag to trigger release.yml
  git checkout main
  git pull --rebase origin main
  git tag -a v0.1.0 -m "v0.1.0"
  git push origin v0.1.0

  # 4. Monitor release workflow and verify npm publication
  gh run list --workflow=release.yml --limit 5
  gh run watch
  npm view board-cloudflare@0.1.0
  ```
