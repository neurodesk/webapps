# Unused code reports

Run `pnpm quality:unused` after `pnpm install --frozen-lockfile --ignore-scripts`.
No app builds, model downloads, native compilers or browser runtimes are required.
The `unused-code` job of the independent `quality` workflow runs on every pull
request and main push. It writes a GitHub job summary and uploads `quality-artifacts/unused-code` with
`knip.json`, `summary.md` and `diagnostics.log`. Scan warnings also appear in the
summary so incomplete analysis is visible without downloading diagnostics.

First-party unused files (`kind: "files"`, excluding upstream-tracked apps with
`upstream.json`) are ratcheted against `config/unused-code-baseline.json` using
normalized path, finding kind and symbol identity without line numbers. Each
baseline entry requires a specific reason; adding a new unbaselined unused file
or leaving a resolved entry in the baseline fails the job. Unused exports,
types, duplicate symbols, dependencies, devDependencies and upstream-tracked
apps remain report-only candidates for review. Invalid configuration,
configuration modules that throw, scanner crashes, missing executables and invalid
JSON output fail the job. The pinned Knip CLI's `--no-exit-code` suppresses findings
only; the adapter requires a successful process, a valid report and a clean
first-party unused-file baseline. Tests exercise
both successful canary findings, baseline ratchets and real configuration failures.

## Coverage and entry rules

`knip.config.mjs` discovers every pnpm workspace with `@manypkg/get-packages`.
Each workspace gets a project glob covering JavaScript and TypeScript sources,
including `.mts` and `.cts`;
new workspaces receive the same coverage automatically. A tracked-file coverage
test rejects source files outside configured projects and explicit exclusions.
Ordinary source files are not all entries. The following roots account for externally invoked code:

- Local script tags in `index.html` and `web/index.html`, including static apps.
- Package exports, bins and framework configurations discovered by Knip plugins.
  Published `dist` exports also register matching `src` files without a build.
- Tests, end-to-end fixtures, validation programs, bin programs, tools and scripts.
  `scripts/lib` remains ordinary library code, reachable through callers.
- Site shell, landing page and theme injected by the site build.
- Topofit and Zarro version records read by `scripts/lib/app-versions.mjs`.
  They remain explicit roots even though app code does not import them.
- Explicit workers referenced by string URLs, Electron and Cloudflare entries,
  component showcase and template mains, and the prebuilt FreeBrowse entry.
- The shared shell modules in `SHELL_COMPONENTS` (`scripts/lib/standalone.mjs`),
  which `site/app-shell.js` imports from their staged copies by URL.
- fastprep's report script `exes/fastprep/core/src/assets/sdc.js`, which the Rust
  report inlines with `include_str!`.
- Shared JavaScript sources named in `runtime-assets/manifest.json` and the
  runtime module worker `packages/greedy/src/worker.js` loaded by URL.
- NeSVoR verification programs, surfannotate's icon renderer, the isolated lint
  canary runner `test-utils/lint-coverage-suite.mjs`, and the DR-BUDDI validation
  runner (`exes/drbuddi-probe/validation/{browser,worker}.mjs`).

Knip follows imports, literal dynamic imports and `new URL(..., import.meta.url)`
worker references. New runtime modules loaded through constructed URLs need an
explicit entry. Literal entries are checked for existence during configuration
loading. Local HTML scripts are parsed as HTML, with served web-root resolution;
unknown missing scripts fail configuration. Known generated HTML runtimes have
exact per-app exceptions in the configuration and stay excluded after local staging. Dist APIs map to JavaScript or
TypeScript sources and fail if a source mapping is missing.
Add a narrowly named root and explain its caller here.

Generated distributions, node_modules, vendor copies, public runtime assets and
validation result archives are excluded. Project negations are checked against
the documented shared exclusions and exact per-workspace exceptions; a new
exclusion cannot silently hide source files. Generated model catalogs are excluded.
The committed easy-mp2rage WASM glue and vesselboost preprocessing glue are excluded
in their own workspaces. QSMbly's imported NiiVue copy is excluded. Declaration
files are excluded from unused-file suggestions; unused types remain reported.
The root project includes imported configuration modules under `config` and native
JavaScript demos under `exes`. Configuration modules remain ordinary sources,
reachable through callers. The canonical
`templates/app-template` contains scaffolding placeholders and is checked by the
app-generator tests instead of Knip. `docs/architecture/examples` holds historical
source snapshots and is excluded. Other new root source directories fail the
tracked-file coverage test until they are configured. Public entry exports remain protected
because external users can import them.
Exports used within their own file are not suggested for removal.

The report includes unused files, exports, types, duplicate exports, dependencies
and devDependencies. Build staging through computed paths and vendored shared
pipelines can produce dependency candidates even when a package is required.
Check package scripts and staging code before removing one. Source parsed only
at runtime inside an HTML string or `page.evaluate` can also require manual review.

QSMbly, SeedSeg and dicompare remain upstream-owned. Their findings are visible,
but any cleanup must respect `upstream.json` and the upstream synchronization
contract. Do not mass-delete their findings from this report.

Review each candidate with a repository-wide reference search and relevant unit
or workflow checks. Also check runtime inventories, release version synchronization,
published exports and source strings in browser tests before deleting a file.
Keep fixes separate from reporting changes so each deletion has reviewable evidence.

## First cleanup

The first cleanup removes `test-utils/ui-parity.mjs`, FireANTs' scaffold
`src/config.js`, NeSVoR's `formatSpacing`, and Zarro's `isWebGpuAvailable` and
`backendSwitchUrl`. Repository-wide reference searches found no callers. The
active backend reader and stack description functions remain covered by app tests
and production builds. FireANTs' removed config is not a release version target.

Compared with reporting commit `89c79036`, file candidates fall from 21 to 17 and
export candidates from 72 to 69. Two files and three exports were deleted. Two
additional file findings were corrected by registering Topofit and Zarro's
release-maintained version records as roots. Those historical scans also reported
14 types, one duplicate export, 13 dependencies and four devDependencies.
Run `pnpm quality:unused` for current counts after dependency changes.

## Triage records

- [2026-11-30](unused-code-triage-2026-11-30.md) accepts the three upstream file
  deletions retained by the QSMbly (#793) and dicompare (#986) syncs, confirms
  all eight upstream-owned findings from the 2026-10-22 record are gone, and
  notes the newly exposed upstream `SeriesComplianceResult` type in dicompare.

- [2026-10-22](unused-code-triage-2026-10-22.md) registers two runtime-loaded
  files as roots, removes SYNcro's dead `templateAsset` export and lists the
  eight upstream-owned findings that remain.

- [2026-10-17](unused-code-triage-2026-10-17.md) records the dicompare upstream
  sync, the fresh 29-candidate report, retained runtime contracts and the eight
  upstream-owned follow-up findings.

- [2026-10-14](unused-code-triage-2026-10-14.md) classifies every candidate in a
  fresh report. It removes 29 dead exports and one dead file, and lists the
  runtime entries, upstream-owned findings, redundant dependency declarations and
  open decisions that remain. Its later sections record the follow-up removals;
  only upstream-owned findings and owner-kept helpers remain.

Add a dated record like this one when a cleanup changes the candidate list.
Scientific transform and output helpers need parity evidence before their public
APIs change. The test `documented runtime roots stay registered as Knip entries`
in `test/unused-code.test.mjs` fails if an explicit runtime root listed above
loses its entry.
