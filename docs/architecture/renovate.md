# Renovate

`neurodesk/webapps` uses the **Mend-hosted Renovate** GitHub App with
`.github/renovate.json`. Routine updates have a Thursday window (06:00 through
11:59 UTC) and a three-day minimum release age. `toolSettings.nodeMaxMemory` is
set to `2048` MiB so `pnpm` lockfile regeneration stays above Node's ~1.4 GiB
container default heap limit without exceeding hosted container RAM.

The `.github/workflows/renovate.yml` workflow validates `.github/renovate.json`
with `renovate-config-validator --strict --no-global` on pull requests and
provides manual `workflow_dispatch` runs (read-only dry runs by default, or
manual live runs on `refs/heads/main` when optional self-hosted GitHub App
credentials are configured). Its scheduled self-hosted trigger is disabled
while Mend-hosted Renovate manages the repository.

| Managed updates | When a draft can open |
| --- | --- |
| Dev tooling minors and patches (including internal quality packages), Playwright and its overrides, pnpm, GitHub Actions minors, patches and digests, desktop Docker digests | Weekly (Thursday window) |
| pnpm lockfile maintenance, Renovate action and digest-pinned image minors, patches and digests | First Thursday of the month |
| Majors, pre-1.0 dev tooling minors, shipped npm dependencies, bundled app devDependencies (`geotiff`, `zarrita`, `fast-png`, `fflate`, `ajv`, `electron`) and scientific runtimes | After Dependency Dashboard approval |
| pnpm overrides other than weekly Playwright updates, dependency-cruiser | After Dependency Dashboard approval |
| Rust crates grouped by lock root, Python pins grouped by directory | After Dependency Dashboard approval |
| GitHub vulnerability alerts (Dependabot) | On the next run (1-day release age for pnpm compatibility, capped to 3 open security PRs/branches; ungrouped and bypasses approval and disabling rules) |

`vulnerabilityAlerts.enabled` is `true`, so an alert also reaches a dependency
that a package rule disables, including the pins listed as manual below.

OSV vulnerabilities are surfaced in the Dependency Dashboard
(`osvVulnerabilitySummary: "unresolved"`) without automatically opening PRs
(`osvVulnerabilityAlerts: false`). Once the existing backlog is cleared, OSV PRs
can be evaluated separately. Note that `pnpm-lock.yaml` lockfile maintenance
re-resolves the shared lockfile across the workspace, including upstream-synced
apps' lockfile entries.

| Unmanaged files or pins | Update procedure |
| --- | --- |
| Apps with an `upstream.json` | Security fixes only; routine updates arrive through the [upstream sync workflow](upstream-sync.md). |
| Generated gh-aw workflows and action locks | Recompile from the workflow sources. |
| Tests, fixtures, examples, validation and vendor trees | Update alongside the code they verify. |
| Pinned Python conversion/reference/export requirements (`apps/musclemap/scripts/requirements-{conversion,reference}.txt`, `apps/synthsr/scripts/requirements-convert.txt`, `apps/zarro/scripts/nextbrain/requirements.txt`, `packages/topofit/requirements-export.txt`) | Security fixes only; otherwise update alongside the model conversion pipeline they verify. |
| Node engines, GitHub runner labels, action `with` inputs, `Azure/login` and `dtolnay/rust-toolchain` | Update manually with the relevant workflow tests. |
| Rust toolchains, QSM git crates (`qsm-core`, `qsmxt-engine`) and Cargo lockfile maintenance | Update in the owning Rust workspace and run its parity checks. |
| `packageExtensions` pinned parser (`@swc/core` in `pnpm-workspace.yaml`) | Update manually alongside `dependency-cruiser`. |

## Optional self-hosted GitHub App

Mend-hosted Renovate does not require repository credentials. The setup below
is only needed if you want to run live `workflow_dispatch` executions from
`.github/workflows/renovate.yml` or migrate back to self-hosted runs:

The dedicated App opens draft pull requests that trigger CI and commits via the
GitHub API (`RENOVATE_PLATFORM_COMMIT=enabled`). The workflow token can read the
repository for a manual dry run on `main`. A manual live run requires both
credentials.

1. Open the [GitHub App creation form](https://github.com/organizations/neurodesk/settings/apps/new).
2. Name the App `neurodesk-webapps-renovate`. Set its homepage to `https://github.com/neurodesk/webapps` and clear **Webhook → Active**.
3. Under **Repository permissions**, grant **Read and write** for **Contents**, **Pull requests**, **Issues**, **Workflows** and **Commit statuses**. Grant **Read-only** for **Checks** and **Dependabot alerts**.
4. Select **Only on this account** and create the App. Copy its **Client ID**, then select **Generate a private key**.
5. Under **Install App**, select **neurodesk → Only select repositories → webapps** and install.
6. Store the Client ID and private key as repository-level Actions configuration. Supply the downloaded PEM file on standard input.

   ```sh
   gh variable set RENOVATE_CLIENT_ID --repo neurodesk/webapps --body '<Client ID>'
   gh secret set RENOVATE_PRIVATE_KEY --repo neurodesk/webapps < path/to/downloaded-key.pem
   ```

Enable **Dependabot alerts** in the repository security settings so GitHub
vulnerability alerts populate `vulnerabilityAlerts`. To rotate the key, generate
a new key on the App, replace the repository secret, verify a run uses the App
and revoke the previous key. Remove downloaded PEM files after use.

## First run

Run a full dry run on `main` outside the Thursday window. Inspect the log for
the selected token, extracted dependencies and proposed groups.

```sh
gh workflow run renovate.yml --ref main -f dry_run=full -f log_level=debug -f ignore_schedule=true
gh run list --workflow renovate.yml --event workflow_dispatch --limit 1
gh run view <run-id> --log
```

With the App installed, run the same plan live to create the Dependency
Dashboard and eligible drafts. This command overrides the weekly and monthly
windows.

```sh
gh workflow run renovate.yml --ref main -f dry_run=off -f ignore_schedule=true
```

## Reviewing a Renovate pull request

1. Review the group and its coupled pins while the PR is a draft. Pushing a
   manual commit transfers branch maintenance to its author.
2. For scientific runtimes (both minor/patch and major updates), check
   `runtime-assets/manifest.json`,
   `packages/node-drivers/validation/reference.json`, `AUDITED_NV_MCP` and
   `registry/offline-assets.sources.json`. Regenerate affected offline locks
   with `node scripts/lock-example-assets.mjs`. Add a changeset if an app
   should ship the update.
3. For a patched dependency, run `pnpm patch <name>@<new-version>`, apply the
   patch to that version and run `pnpm patch-commit <edit-dir>`. Verify the
   patch and its workspace entry. For `dependency-cruiser`, update the versioned
   `packageExtensions` key and its `@swc/core` pin in `pnpm-workspace.yaml`
   together. For `pnpm` bumps, check `README.md` and `apps/dwi2trx/README.md`
   for hardcoded `pnpm@<version>` examples.
4. For action majors, update `node24Actions` in
   `test/workflow-action-runtimes.test.mjs`, the `actions/cache/*` refs in
   `test/build-and-deploy-cache.test.mjs`, and recompile affected gh-aw
   workflows. For Rust changes, run the owning workspace's parity tests and
   refresh dependent lockfiles for path dependencies. Note that security alerts
   bypass grouping and approval rules (including Cargo, Python, and pnpm
   overrides), so verify coupled pins before promoting a security draft.
5. Wait for green draft `ci` and `quality` runs on the current head. Apply the
   `stop-updating` label before promoting if you want to freeze Renovate pushes
   while reviewing (security fixes, dashboard approvals, and rebase requests can
   otherwise push outside the Thursday window; explicit rebase checkboxes still
   override `stop-updating`). Then run `gh pr ready <number>`. Promote at most
   three whole-catalogue PRs per day. Each ready PR has two full-plan runs per
   24 hours. Verify all affected checks on that head before merging.
6. Before editing a ready PR, run `gh pr ready <number> --undo` and confirm
   `gh pr view <number> --json isDraft --jq .isDraft` returns `true`. Repeat the
   draft checks after pushing.

## Dependency Dashboard

Tick the checkbox beside the group you want in the **Dependency Dashboard**
issue. Renovate reads the approval on its next daily run. To make a family
automatic, add a narrow package rule after its approval rule in
`.github/renovate.json`, set `dependencyDashboardApproval` to `false` for the
intended update types while keeping majors gated, and update `test/renovate.test.mjs`
and the table above.

## Adding a pin

In a GitHub Actions workflow, put `# renovate: datasource=<x> depName=<y>`
directly above the corresponding `*_VERSION:` value (handled by
`customManagers:githubActionsVersions`). For digest-pinned GHCR Docker images,
add a digest-aware `customManagers` regex and a narrow
`minimumReleaseAgeBehaviour: "timestamp-optional"` package rule (as used for
`RENOVATE_IMAGE` in `.github/workflows/renovate.yml`), because GHCR does not
expose release timestamps to Renovate's Docker datasource.
