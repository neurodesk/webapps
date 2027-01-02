# Catalogue sites

The apps are served from several hosts. Each host serves one catalogue. Each app
has one home catalogue and can also be served by others.

| Host | Catalogue | Hosting | Apps |
| --- | --- | --- | --- |
| `webapps.neurodesk.org` | `neuro` | GitHub Pages | every app whose home is not listed below; copies of Histology to MRI and ZARRo |
| `mskapps.sciget.org` | `msk` | Cloudflare Worker, assets only | MuscleMap, SeedSeg, Carotid Flow; copies of dcm2niix, DICOM View, dicompare, MRI2vid, niimath, ANTs Denoise and elastix |
| `microscopyapps.sciget.org` | `microscopy` | Cloudflare Worker, assets only | StarDist, micro-sam, Calcium imaging, Spot detection, Histology to MRI, HistoQC, Microscope QC, Deconvolution, Denoise, NeuroMorph, OME-Zarr Converter, Stitching, Structure Tensor, Light-sheet atlas, ZARRo, Cryo-EM; copies of elastix, niimath and MRI2vid |
| `preclinicalapps.sciget.org` | `preclinical` | Cloudflare Worker, assets only | Brainchomp; copies of dcm2niix, DICOM View, dicompare, MRI2vid, niimath, Degibbs, ANTs Denoise, dwidenoise, Denoise, elastix, QSMbly, ZARRo, Stitching, Structure Tensor, Calcium imaging, NeuroMorph |
| `dermatologyapps.sciget.org` | `dermatology` | Cloudflare Worker, assets only | Dermoscope ABCD, Skin Chromophore, Wound Planimetry, DermCompare, DermViT |
| `dentalapps.sciget.org` | `dental` | Cloudflare Worker, assets only | Ceph Tracer, Mandible Indices, Bone Level, Canal Curvature, Bitewing Contact Overlap, Dental Film Ruler, CBCT Panorama, Mandibular Canal Tracer, Implant Site Planner, Airway & Sinus Volumetry, TMJ Joint Space, Third Molar Risk, CBCT-to-Ceph, PA Ceph, Ceph Superimpose, CVM Staging, Soft Profile, Dental Age, Arch Analysis, Occlusion Map, IOS Superimpose, Prep Checker, Ceph 3D, CBCT-IOS Fuse, Periapical CBCT, Root Resorption, Smile Design, CBCT QA, Ceph AI, DentalSegmentator; copies of dcm2niix, DICOM View, elastix, MedSAM2, MRI2VID and niimath |
| `genomicsapps.sciget.org` | `genomics` | Cloudflare Worker, assets only | FASTQ QC, VCF Inspector, Sanger Trace, Plasmid Map, Volcano & MA, GWAS View, Genome Tracks, Expression Map, Tree View, Interval Tools, Primer Check, Seq Align, Coverage QC, Cell Atlas, Variant Effects, Block Map, Spatial Map, Read Mapper, Plasmid Verify, Expression DE |
| `datascienceapps.sciget.org` | `datascience` | Cloudflare Worker, assets only | Table Profile, Table Cleaner, Feature Scaling, Group Summary, Histogram, Outlier Check, Correlation Matrix, Linear Regression, PCA Explorer, K-Means |
| `omopapps.sciget.org` | `omop` | Cloudflare Worker, assets only | OMOP CDM Inspector, OMOP Data Quality, Concept Set Explorer, OMOP Cohort Builder, Patient Timeline Viewer, Cohort Table 1 & Features, Source Schema Scanner, Code Mapping Reviewer, Achilles Explorer, Cohort Diagnostics, Drug & Condition Eras, Propensity & Balance, Privacy & Disclosure Audit, Treatment Pathways, Self-Controlled Case Series, Patient-Level Prediction, Network Meta & Calibration, Measurement & Unit Auditor, CDM v5.3 ↔ v5.4 Migrator, Survival & Competing Risks, Healthcare Utilization & LOS, Clinical Note De-ID & NLP, OMOP SQL Workbench, FHIR R4 → OMOP CDM, Phenotype Validation & Eval, Oncology Episodes & Regimens; copies of Table Profile, Cohort Explorer, Histogram, Table Join, Data Wrangler, Pivot Tables, Missing Data, Format Converter, Contingency Tables, Logistic Regression, Mixed Effects Models, Survival Analysis, Power Calculator, Meta-Analysis and ROC Explorer |
| `webapps.sciget.org` | hub | Cloudflare Worker, assets only | none: one card per catalogue |

`neurodesk.org` DNS is on AWS Route 53, so the neuro catalogue stays on GitHub
Pages. `sciget.org` DNS is on Cloudflare.

The [Data Science guide](../../packages/datascience-core/README.md) describes the
ten table workflows, their outputs and the conventions they share.

## Registry

`registry/apps.yml` holds the hosts:

- `site.catalogs`: one entry per catalogue, with its `id`, `host`, `hosting`
  (`pages` or `worker`), `title`, `heading`, `description`, `brand` (product
  name, logo and icon files in `site/`, `theme`, home URL and the More Apps label) and `desktop`
  (its offline suite: see [Desktop suites](#desktop-suites)).
- `brand.theme` picks the look of the catalogue's landing page and of every app
  page it serves: `neurodesk` (Inter, neutral greys, the logo green) or `sciget`,
  which follows sciget.org (its greys, its orange accent, the system font stack
  and its wordmark). A `sciget` page carries `<html data-neurodesk-brand="sciget">`
  and `site/app-theme.css` and `site/landing.css` restate their tokens under it; a
  Neurodesk page carries no attribute. The hub takes `site.hub.brand.theme`.
- `brand.icon` is the browser-tab icon of the landing page and every app page;
  `brand.logo` is the header image. SciGet's icon is sciget.org's network graph,
  because its wordmark is unreadable at favicon size.
- `webmcp_origin_trial`: the catalogue's Chrome origin trial token for WebMCP, so
  a browser's built-in agent can use the apps' tools there before the API ships.
  A token is valid for one origin, so each host has its own. The catalogue
  projection writes it as `<meta http-equiv="origin-trial">` into that host's
  app pages only; `dist/` and the other hosts carry none. Empty (the default)
  writes nothing. Register the host at Chrome's origin trials console, paste the
  token here and rebuild; `test/catalog-sites.test.mjs` checks each page.
- `site.hub`: the hub page's host, text and brand.
- `catalog:` on every app: its home catalogue. Its old links redirect there, and
  other hosts' 404 pages send its path there.
- `also_in:` on an app, optional: other catalogues that serve a copy. Each copy
  carries the brand, title and URL of the host that serves it, and appears in that
  host's landing page and DICOM View menu. Analytics counts every copy.
- `former_paths:` on an app: paths it was served from before a rename.
- An optional `result_inputs` list names the subset of `inputs` a neighbouring
  result list can open as a single file through the primary input. For example,
  NiiMath accepts `nifti` results and Table Cleaner accepts `csv` and `tsv`.
  The `table` facet accepts either table extension. Leave out formats that need
  companion files, a particular acquisition or a different input slot. The
  separate `handoff` field controls what DICOM View sends. On Data Science,
  the catalogue tests compare these destinations with the default operation
  in each app's `automation.json`. Register CSV and TSV when the operation
  requires one table and accepts those formats.

Every catalogue host sends to one GA4 stream; the hub sends nothing. The
stream's cross-domain and unwanted-referral lists match `sciget.org` and
`webapps.neurodesk.org` by "contains" (the hub is covered only so that its
links are not counted as referrals), so a new
`*.sciget.org` catalogue needs no GA4 change. A host outside both needs a new
condition in GA4's tag settings; `test/analytics-contract.test.mjs` fails until
it is added there and to `GA4_DOMAIN_CONDITIONS`.

`scripts/lib/apps-registry.mjs` rejects an unknown, missing or repeated
`catalog`, a duplicate catalogue id or host, a catalogue without apps, and any
setup other than exactly one `pages` catalogue on `site.domain`. `also_in` must name other
declared catalogues, each once. To move an app, change its `catalog:`; to serve
it on another host too, add that catalogue to `also_in`.

## Build

`pnpm build` builds each app once, then `scripts/build-site.mjs` writes:

- `dist/`: every app, as before. Each catalogue's desktop suite is projected
  from it (`scripts/desktop/assemble.mjs`).
- `dist-sites/<catalogue>/`: one deployable site per catalogue
  (`scripts/lib/catalog-sites.mjs`).
- `dist-sites/hub/`: the hub page (`scripts/lib/hub-page.mjs`).
- `dist-sites/<site>.wrangler.json`: the Worker configuration of each
  Worker-hosted site, generated from the registry.

A catalogue site holds:

- its apps, themed again with the catalogue's brand and a handoff list of the
  apps on that host. Each app page names its catalogue in
  `<html data-neurodesk-catalog="<id>">`, so an app can open with defaults for
  that audience (ZARRo opens on an OME-Zarr URL on `microscopy`). The all-app
  assembly in `dist/`, standalone builds and the dev server carry no attribute;
  a catalogue's desktop suite is projected the same way and keeps it.
  Only multi-app builds include `resultTargets` in the app information.
  Each page lists the other active destinations on its own site, in title
  order. The desktop suite supports these same-tab transfers too.
  Each page's `rel=canonical` names the app's home URL, so a copy points search
  engines at its home; `og:url` stays the host's own URL, so a shared link opens
  where it was shared from;
- the shared root files the app pages load (`app-shell.js`, `theme.js`, fonts,
  logos, `shell-adapters/`);
- the `_runtime/` families its files reference. A family is the directory two
  levels below `_runtime/` and is copied whole. References are followed between
  families. A `_runtime/` mention that is not a plain string path fails the build;
- its landing page, machine-readable `catalog.json` (schema v1, public fields only without internal `support_status`, served with `Access-Control-Allow-Origin: *`), `standalone.json` entries, `_headers` and `404.html`;
- its usage report, `analytics.json`: its apps' rows from the report
  `scripts/write-analytics.mjs` writes at deploy, with the totals and countries
  that report records for the catalogue (visitors do not add up across apps).
  The landing page header links to the hub. Each catalogue site also emits
  `elsewhere.json` listing the apps it does not serve; when a search with no
  active facets finds nothing locally, `site/landing.js` fetches `elsewhere.json`
  on demand and lists matching apps linking to their home hosts.
  The all-app `dist/` page and the desktop suite's offline page leave it out.

`test/catalog-sites.test.mjs` checks the built sites. Each site holds exactly its
catalogue's apps and exactly the runtime families its files reach. Every
reference that resolves in `dist/` also resolves in the site. Every handoff menu
lists only same-host apps. `pnpm audit:artifacts` audits `dist/` and each site,
and applies the 750 MiB Pages budget to the `pages` site only. Undeclared
duplicate content may be at most 10 % of a site. The audit prints the groups of
identical files that cost the most as `largestDuplicateGroups`. To lower the
share, move a group to a `deduplicate` family in `runtime-assets/manifest.json`,
which needs every reference to the file to be a plain string path.

A family matched by content (`match_by: "sha256"`) lists the apps that share it
under `consumers`. Assembly fails, naming the app and the family, when a listed
app ships other bytes or an unlisted app ships the family's bytes. An app that
moves to another build therefore needs that build registered as a family. A
shared WebAssembly family with `consumers` is also started in a browser:
`pnpm test:runtime-startup` instantiates each consumer's built module and
requires that it fetched the binary from the family's `_runtime/` path. The
target path carries the version, or a hash prefix when the build has none, so
new bytes never replace a URL that a cached worker still requests.

A file that fewer apps load than its family lists its own `consumers`. An app
keeps a file that one of its `app_scoped_runtime_families` pins, even when a
shared family holds the same bytes.

MindGrab's binaries are shared per release (`mindgrab-wasm-<date>`, under
`_runtime/mindgrab/<version>/`). Each app keeps the model modules
(`brainchop-<model>.js`): MindGrab imports them from `assetPath`, a computed
path, and the threaded CPU module starts its pthread workers from its own URL.
Only the binary each module names in a static `new URL` moves. For each app
that shares a threaded CPU binary, `pnpm test:runtime-startup` also segments a
head phantom on the CPU backend through the app's staged module, once per app
and at least once per binary (`SHARED_BINARY_EVERY_SEGMENTATION=1` runs every
pair). On `push` deploys to `main` and automatic download catalogue refreshes
(`catalog_refresh`), `deploy-pages.yml` may reuse a verified
content-fingerprinted MindGrab CPU parity cache when the staged binaries,
loaders, runtime-cache manifests, `@brainchop/core` API, service workers,
harness and Playwright Chromium build are unchanged; all startup probes,
nightly schedules, manual dispatches and `ci.yml` (`site-runtime`) always run
the full check. The WebGPU and WebGL2 binaries are instantiated there but not run:
hosted runners have neither backend.

## Shared tools

General tools keep their home and are copied, through `also_in`, to the
catalogues where they apply without change: conversion, viewing, protocol
checks, image maths, denoising and elastix registration. A copy needs no anatomy
model, template or mask it would infer itself. These are not copied, or not to
the catalogue named:

- N4, which extracts a brain with MindGrab when no mask is given and fixes its
  B-spline spacing at 100 mm;
- Greedy and ANTs, which expect brain-extracted images and offer MNI templates
  (elastix covers registration for every anatomy);
- Degibbs on msk, whose diffusion category would add a diffusion section there.

Microscopy gets niimath and MRI2vid for volumes already in NIfTI, such as the maps
Structure Tensor and Spot detection write; of the general tools only elastix reads
TIFF and OME-Zarr. The preclinical catalogue keeps QSMbly for
its rodent masks (RS2-Net and voxel-scaled BET) and the tissue and rodent
neuroscience microscopy tools; general cell-biology tools stay on microscopy.

## Moved apps

`site/404.html` is a template. `scripts/lib/not-found-page.mjs` renders it per
host with a table from the registry:

- a former path redirects to its app;
- an app of another catalogue redirects to that catalogue's host.

The redirect keeps the rest of the path, the query and the fragment, so
`https://webapps.neurodesk.org/musclemap/?x=1#y` reaches
`https://mskapps.sciget.org/musclemap/?x=1#y`. GitHub Pages and the Worker
(`not_found_handling: 404-page`) both serve `404.html` for a missing path. A
returning visitor's isolation service worker fetches navigations from the
network (`coi-serviceworker.js`), so the 404 page runs. dicompare's route bridge
loads only on the host that serves dicompare.

The legacy domains `musclemap.neurodesk.org` and `seedseg.neurodesk.org` redirect
to `https://webapps.neurodesk.org/<app>/` (checked 2026-11-05). That page is
missing on the neuro host, so the 404 table sends the visitor on to
`mskapps.sciget.org`. The redirect repositories do not need a change.

## Accepted regression

A handoff opens the receiving app on the same origin. DICOM View on
`webapps.neurodesk.org` therefore no longer offers MuscleMap, SeedSeg or Carotid
Flow; the copy of DICOM View on `mskapps.sciget.org` does. The desktop suites
follow the same rule: each lists only its own apps.

## Desktop suites

Each catalogue ships its own offline Electron suite, holding the apps its host
serves. `desktop` in its `site.catalogs` entry names it:

| Key | Use | neuro | msk |
| --- | --- | --- | --- |
| `product_name` | window, archive notes, release title | Neurodesk Webapps | MSK Webapps |
| `app_id` | macOS bundle id and Windows app id | `org.neurodesk.webapps` | `org.sciget.msk` |
| `release` | GitHub tag `<release>-v<version>` and archive prefix | `webapps` | `msk-webapps` |
| `executable` | `.app`, `.exe` and Linux binary name | `neurodesk-webapps` | `msk-webapps` |

Each value is unique, so suites install side by side, and `release` is never an
app id. The neuro values are those of the suite released before catalogues had
their own, so existing installations keep updating.

`scripts/desktop/assemble.mjs --catalog <id>` (the primary catalogue by default)
projects the catalogue site from `dist/` with `projectCatalogSite`, drops the
host-only `404.html`, `_headers` and `.nojekyll`, and copies the offline assets
of those apps only. Its DICOM View therefore hands off only to apps of that suite,
and its model pack holds only their models. The bundle manifest records the
catalogue, and `pack.mjs`, `models-pack.mjs` and `container.mjs` read it from
there; `publish.mjs` takes `--catalog`. The Apptainer SIF is built for the
primary catalogue only.

`registry/standalone.json` lists each published suite under `suites`, keyed by
catalogue id. A catalogue without an entry has not published a suite yet, and its
landing page shows no download link. The `standalone` workflow builds once, then
calls `desktop-suite` for each selected catalogue. Each suite assembles, tests
and publishes independently. A suite runs the offline workflows of the apps
it is home to. A copy's workflow runs in its home suite.
Its model pack is tested with every app it serves that reads a model.

Assembly verifies the full suite and creates the separate model pack from
it. Runners download the smaller `resources-light` archive. Only jobs testing
the extracted model pack also fetch that pack. Before packaging, each app
gets a fresh-profile startup check, either in its workflow or separately
for copies and hardware-only apps. The packaged suite still launches every
app on each platform.

`node scripts/desktop/ci-apps.mjs --catalog neuro --matrix` prints the
test assignments for Neuro. Each suite plans only its own tests during assembly.
The primary catalogue splits long workflows onto a second runner per
platform and a second model-pack runner. Only the main runner packages and
signs each platform. Publication checks every shard's report against the
assigned app IDs and rejects model downloads in the offline pack tests.

## Deployment

On a push to `main`, `main-ci.yml` runs integration checks and the composite
build. It starts `deploy-pages.yml` as soon as those pass, independently of
the queue for long `ci.yml` tests. The called workflow checks the checkout SHA and
unpacks the checksummed `dist/` artifact for that SHA from the same run.
It generates fresh analytics and runs `node scripts/build-site.mjs --project-only`
to project the sites. A scheduled or manual refresh builds from main itself.

Each standalone catalogue update commits separately. Only the follow-up
notifications share a queue, where a pending request can replace an older
one. The scheduled catch-up gets its own notification so a burst of releases
cannot cancel it and trigger a false nightly alert. Each dispatch reads the
latest main branch, including earlier updates.
Automatic catalogue deployments queue separately from pushes, schedules and
manual refreshes. Each queued event keeps the SHA it received at dispatch.
Before installing dependencies, `current` checks the candidate with
`scripts/check-deploy-current.mjs`. Queued `catalog_refresh` runs require an
exact match with `main` so a burst skips stale queued builds quickly, because
each listing commit dispatches its own refresh. Pushes, schedules and manual
runs also pass when `main` is strictly ahead by automatic download-listing
changes only (`registry/standalone.json` and `registry/scanner-releases.json`).
Any unreadable or invalid API response fails the check.

Publication requires the artifact audit, threaded runtime startup, catalogue
integrity checks and shell smoke tests. GPU and full model suites run separately.
Builds and checks can overlap across runs. Before uploading its Pages and Worker
artifacts, `build` checks `main` again with the same listing-only rule so a
download-listing commit during preparation does not discard a finished build,
while any other change on `main` still supersedes it. When the check passes,
`build` uploads its artifacts and calls
[publish-sites.yml](../../.github/workflows/publish-sites.yml).

Only publication takes the `neurodesk-webapps-pages` lock. A refresh can
rebuild without blocking a push, and [queueing pending publications](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)
keeps a later refresh from replacing a waiting push. Once the lock is held,
`check-main` runs `scripts/check-deploy-current.mjs --check-live`. It requires
both the listing-only rule against `main` and that the newest `main` deployment
recorded in `site-publication` and `github-pages` is an ancestor of, or equal
to, the candidate. `record-publication` enters the `site-publication`
environment before `deploy-workers` touches any host, so even a partly finished
Worker rollout records its commit and blocks older candidates from overwriting
it; `github-pages` is also checked to cover the transition before the first
`site-publication` record exists and any direct Pages deploy. A commit behind
the last record skips all hosts with a notice; a diverged record or a failed API
lookup fails the job so updates never stall silently.

`record-publication`, `deploy-workers`, and `deploy` also require `check-main`
to have run in the current `github.run_attempt`. Clicking **Re-run failed jobs**
on a failed publishing step keeps `check-main`'s older output, so those jobs
skip and `require-fresh-check` fails the run with instructions to re-run
`check-main` instead. Re-running the single `check-main` job re-runs `check-main`
and every publishing job that depends on it without repeating the rest of
`main-ci`. Re-running only a failed `verify-workers` job still works when the
publishing jobs already succeeded. The site artifacts are kept for one day; after
that, re-running `check-main` cannot publish, so start a fresh deployment of
`main` instead (`gh workflow run deploy-pages.yml --ref main`). Runs started
before this change keep their old workflow when re-run; do not re-run their
publishing jobs—start a fresh deployment of `main` instead.

If the last recorded commit is not in `main`'s history (after a history rewrite
or a wrong deployment record), `check-main` ends with an error and blocks every
publication until fixed. Inspect both environments with
`gh api "repos/neurodesk/webapps/deployments?environment=site-publication&ref=main&per_page=1"`
and
`gh api "repos/neurodesk/webapps/deployments?environment=github-pages&ref=main&per_page=1"`.
An administrator then restores `main`'s history or deletes the wrong deployment
record, followed by a fresh deployment (`gh workflow run deploy-pages.yml --ref main`).

After a burst of standalone releases, the final queued refresh matches `main`
and publishes the newest download listings when it is dispatched and completes
normally; otherwise the daily scheduled deployment catches up. If a push arrives
during publication, it waits for the current release and its checks to finish.

1. Deploy the Worker sites and hub with
   `wrangler deploy --config dist-sites/<site>.wrangler.json`, using the
   `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets. Check each
   domain and the hub's catalogue links.
2. Publish `dist-sites/neuro` to GitHub Pages once the Workers are live.
   The neuro site's 404 page can then redirect to the new Worker sites.
3. Run the deployed checks (`pnpm test:deployed`,
   `test/standalone-downloads.smoke.mjs`, `pnpm test:image-uploads`) once per
   catalogue. The Worker checks run in parallel with the Pages deployment.

The Cloudflare API token needs Workers Scripts edit on the account, plus
Workers Routes and DNS edit on the `sciget.org` zone. Wrangler needs these to
attach the custom domains.

## Adding a catalogue

1. Add an entry to `site.catalogs` with `hosting: worker`, and add its logo and
   icon to `site/` (and to `sharedSiteAssets` in `scripts/build-site.mjs`) if it
   has a new brand.
2. Set `catalog:` on its apps.
3. Add its site to the `worker-sites` artifact in `deploy-pages.yml` and to the
   `deploy-workers` and `verify-workers` matrices and the hub check in
   `publish-sites.yml`. `test/catalog-site-projection.test.mjs` checks all four
   against the registry.
4. Build, then run `node --test test/catalog-sites.test.mjs` and
   `pnpm audit:artifacts`.
