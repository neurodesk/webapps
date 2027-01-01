# Neurodesk Webapps

One monorepo and one composite static site for the browser-native apps listed at
[neurodesk.org/getting-started/hosted/webapps](https://neurodesk.org/getting-started/hosted/webapps/).
Imaging data is processed locally in the browser and is not uploaded.

The complete catalog is generated from `registry/apps.yml`. It is the operational
source of truth for exact upstream commits, licences, maintainers, support status,
public paths, catalog categories and search keywords, app shells, CI toolchains,
release eligibility, and scientific assets.

## Contributing after the webapp migration

Submit all new webapp code and pull requests to this repository. Report webapp bugs
and request features in [this issue tracker](https://github.com/neurodesk/webapps/issues).
The former standalone repositories preserve historical source and instructions.
Use this README's development and deployment instructions for current work.

The following standalone webapps now live here:

| Former repository | Current source |
| --- | --- |
| [spinalcordtoolbox-webapp](https://github.com/neurodesk/spinalcordtoolbox-webapp) | [`apps/spinalcordtoolbox`](apps/spinalcordtoolbox) |
| [calmar-webapp](https://github.com/neurodesk/calmar-webapp) | [`apps/calmar`](apps/calmar) |
| [musclemap-webapp](https://github.com/neurodesk/musclemap-webapp) | [`apps/musclemap`](apps/musclemap) |
| [vesselboost-webapp](https://github.com/neurodesk/vesselboost-webapp) | [`apps/vesselboost`](apps/vesselboost) |

## Architecture

- `apps/*` keeps app-specific scientific workers, workflows, and interfaces local.
- `packages/components` is the framework-free shared browser-imaging library.
- `packages/runtime-support` owns the cross-origin-isolation service worker.
- `exes/*` holds native Rust CLIs (`synthsr`, `synthseg`) built with `make`, not pnpm;
  `packages/synthseg` compiles the same Rust to WASM for the browser.
- `packages/analytics` provides one DNT/GPC-respecting, page-view-only GA4 bootstrap;
  it deliberately exposes no custom-event API.
- `scripts/lib/apps-registry.mjs` is the validated catalog interface used by builds,
  tests, scaffolding, and deployment.
- `scripts/build-static.mjs` supports the native static apps; dicompare remains a
  React/Vite app and QSMbly retains its Rust/WASM build.
- `scripts/build-site.mjs` assembles every app into one `dist/` site.
- `runtime-assets/manifest.json` pins shared browser binaries by checksum; the
  composite site stores one copy below `dist/_runtime/` while standalone app builds
  remain self-contained.
- Large model weights are never committed or copied into `dist/`. They are fetched
  from Hugging Face (`sbollmann/neurodesk-webapps-assets`; `neurodeskorg/webapps` for
  synthsr and synthseg) and cached by each app.

The shared library is adopted incrementally behind parity tests. Scientific workers,
preprocessing contracts, app-specific metrics, and pipeline definitions are not
forced into a generic abstraction.

## Development

Requirements: Node.js 22+, pnpm 11.7, Rust, and `wasm-pack` (for Rust/WASM apps).

```bash
pnpm install
pnpm test:registry
pnpm build
pnpm audit:artifacts
```

`pnpm build` produces:

```text
dist/
  index.html
  _runtime/
  <one directory per registry app>/
```

Individual packages use `pnpm --filter <id> dev|build|test`. To run one app with
hot reload, for example dwi2trx:

```bash
npx pnpm@11.7.0 --filter dwi2trx dev
```

The shared Vite configuration injects the same application bar and theme used by
standalone and deployed builds. A visual difference between `dev` and `build` is
a shared-shell bug, not something to compensate for with app-local CSS.

For recurring test failures, see [CI failure triage](docs/quality/ci-failure-triage.md).
For approval-related CI failures, see [CI approval reporting](docs/quality/ci-approval-reporting.md).

## Deployment

`.github/workflows/deploy-pages.yml` builds and deploys the single artifact to
GitHub Pages. Configure the custom domain `webapps.neurodesk.org` in repository
Pages settings and point its DNS CNAME at the GitHub Pages hostname.
The workflow verifies cross-origin isolation against the deployed Pages URL, not
only against a local server.

GitHub Pages is the only site host. It ignores the generated `_headers` file, so each
imaging app uses its COI service-worker fallback for cross-origin isolation; the
`_headers` file remains in the artifact for standalone dists and header-aware hosts.
The Cloudflare secrets in this repository serve only the Vessel Surfer leaderboard
worker (`site/easter-eggs/vessel-surfer-leaderboard`).

`pnpm audit:artifacts` enforces site, app, file-count, per-file, and duplication
budgets. See [ADR-0002](docs/adr/0002-hosting-capacity-and-runtime-store.md) for the
capacity thresholds and migration trigger.

## Releases

Apps are versioned `MAJOR.MINOR.YYYYMMDD`; the patch is the UTC release date.
Describe a change with `pnpm changeset`, then run `pnpm release` to set the date
versions, write changelog entries and synchronise embedded version strings
(`pnpm release:dry-run` previews the plan; `--same-day` updates a version
already dated today). The plan includes dependent apps and keeps SynthSR and
SYNcro packages in sync with their apps. Shared packages retain semantic versions.
MuscleMap pins `releaseSeries` in its app manifest to the supported upstream
model series, currently `1.4`. Its webapp changesets advance only the date,
including minor and major changesets. Change the series only when adopting a
new upstream model release.
After the change is merged, the manual `release-apps`
workflow accepts selected app ids, `affected`, or `unreleased`, then tests,
builds, and publishes an independent standalone bundle for each app. Every mode
pins each app to the commit that introduced its current `package.json` version
(and refuses when that commit cannot be resolved), so tags (`<app>-v<version>`)
always point to the exact version-introducing commit. Published release assets
in state `uploaded` are never replaced: an explicit list stops in the plan job
if any named app is already published with its uploaded web archive or has
`ci.release` disabled, `affected` skips already-published apps with a notice
and refuses to fall back to the whole catalog on an invalid/equal base or
unreadable diff/graph, and release planning, publishing, and native dispatch
retry transient GitHub 5xx/429/transport errors while publishing through a fresh
draft by release ID (never touching existing drafts), repairing missing or
incomplete `starter` assets, and dispatching native builds only when no run for
that tag is active and uploaded native files are missing. Signed native builds
(`node-cli-portable.yml`, `greedy-native.yml`, `synthsr-native.yml`,
`synthseg-native.yml`, `syncro-native.yml`, `qiba-msk-native.yml`) attach
archive sets (`archive`, `.sha256`, `.validation.txt`, including Greedy's npm
tarball and validation receipts) through the same Node-built-in
`scripts/release-upload.mjs` client: complete `uploaded` sets are kept
untouched, absent or matching incomplete sets repair `starter` assets and
upload missing files with validation receipts last, incomplete sets from
another build are refused without ever deleting an `uploaded` file (while
healthy sibling sets in the same run are still uploaded and verified), and
every set's checksum and receipt are verified against the release's live
archive digest before announcing to the Standalone catalog. Because native
release jobs run at the release tag using that tag's scripts, this retry-safe
upload behaviour takes effect from each app's next version on (SynthSeg
backfills extract the uploader from the workflow commit).
`compute-server-native.yml` publishes new versions through the same fresh-draft
route (not marked latest), never replacing published versions, ignoring
leftover auto-drafts from interrupted publishing runs while keeping deliberate
drafts untouched, and recovering when an existing tag without a release points
to the commit being built. Daily desktop suite releases
(`scripts/desktop/publish.mjs`) use the same fresh-draft
`scripts/release-upload.mjs` route (not marked latest), checking only the
published release by tag, verifying every uploaded file by SHA-256 with
`standalone-catalog.json` last, and leaving existing drafts and published files
untouched. Each release includes that app's
static browser bundle; large model weights remain on Hugging Face and are
fetched at runtime. Greedy's generated browser runtime is included in its
standalone web archive; dispatch `release-apps` with `apps=greedy` for a
Greedy-only release because the default affected plan is catalog-wide for
shared source changes.

## Adding an app

Use `pnpm new-app <id>`, then replace the generated scientific placeholders and
complete its catalog entry. The scaffold already owns the shared shell, theme,
information dialogs, technical console, and their browser smoke test; keep that
wiring instead of copying another app's chrome. CI requires every catalog app to
have a workspace package and any declared scientific asset manifest to exist.

## Licensing

Original Neurodesk code, shared components, site shell, and repository tooling are released under the [MIT License](LICENSE). Individual apps, packages, and vendored third-party components that carry their own `LICENSE` or `NOTICE` files remain under their respective licenses; see [LICENSES.md](LICENSES.md) and `registry/apps.yml` for per-app provenance and licensing. Scientific models, atlases, and example datasets remain under their own manifest terms.
