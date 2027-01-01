# Offline Neurodesk Webapps

## Distributions

Each catalogue ships one Electron application that contains the webapps its host serves and their complete runtime assets ([catalogue sites](catalogue-sites.md#desktop-suites)). The supported desktop targets are macOS ARM64, Linux x64 and Windows x64. Each release ships one archive per platform plus one platform-independent model pack, after the app's available upstream Neurodesk containers. The models are byte-identical on every platform, so publishing them once instead of four times removes about 6 GB from each release.

| Distribution | Execution profile |
| --- | --- |
| Desktop suite | Local or airgapped workstation; one File menu selects any app |
| Model pack | The same models for every platform; extracted once for offline or shared HPC use |
| Apptainer SIF | The same Linux suite with its system libraries, Xvfb and an init process; graphical HPC use and JSON automation jobs |
| Existing native executables | Separate Greedy, SynthSR, SynthSeg and SYNcro releases on the platforms listed in the catalog |

The suite runs the browser's compiled WebAssembly, WebGPU and Python pipelines. It does not depend on the separately published native executables. `assemble.mjs --catalog ID --app ID[,ID...] --out DIRECTORY` can generate a subset of a catalogue's apps from the same registry and asset lock; the published release is the complete suite of each catalogue.

## Cold-start offline operation

`registry/offline-assets.sources.json` declares external inputs. The lock records their exact URLs, hashes, sizes and dependencies. Assembly verifies the cache and copies the complete dependency closure into the release, including neural-network weights, templates, atlases, WebAssembly, Pyodide and Python wheels. Large files stay out of Git.

The desktop host serves app files through a loopback server. HTTPS requests resolve exclusively to verified packaged files. Unlisted requests fail. Only manifest-listed models may come from the pack, the cache or the network. Profiles begin empty during tests. `--verify` checks the packaged site and model files against the manifest.

The renderer uses Electron's sandbox with context isolation and no Node integration. Local OME-Zarr access requires an explicit directory selection or `--zarr DIRECTORY`; the resulting temporary URL cannot escape that directory through path traversal or symlinks.

## Models

`without-models.mjs` derives the shipped platform bundle from the verified full bundle. It removes every locked model and matching site copy, including MuscleMap's split model. The manifest retains exact source URLs, hashes and sizes. Local model pieces are reconstructed from their pinned complete model.

`models-pack.mjs` writes those same models into `RELEASE-VERSION-models.tar.gz`, `RELEASE` being the catalogue's `desktop.release`. Each entry is named after the SHA-256 of its contents, which is the layout of the model cache the application already keeps. Split model files stay out of the pack because the application derives them from their pinned parent at runtime.

The main process resolves a model from the pack directory first, then the cache, then the network. `NEURODESK_MODELS_DIR` names the pack directory and must be an absolute path. A pack file is served in place after its size and checksum match, so a read-only pack can be shared between users and bind-mounted into HPC jobs. Nothing is ever written into the pack. Without a pack, the main process verifies downloaded model bytes before serving them, caches them, and reuses them on later runs. Concurrent requests share one download. Corrupt downloads are rejected and retried on the next request.

One edition is built and tested on all three platforms and as Apptainer images. The package tests exercise an actual first-use model download plus all-app startup. A separate job extracts the published pack, sets `NEURODESK_MODELS_DIR`, and runs the offline workflow suite inside a network namespace with no route out. Tests verify pack resolution without cache writes, offline cache reuse, and rejection of corrupt or unlisted models.

## HPC execution

The compiled executable accepts `--app ID` and `--job JOB.json --output DIRECTORY`. A JSON job drives the same controls as the GUI, supplies local input files, waits for results and exports files. Success writes `job-result.json` and exits zero. Failure exits nonzero. The output directory must be new or empty.

The SIF includes Xvfb for jobs without a physical display. `tini` lets Xvfb complete its startup handshake and handles child processes. Chromium runs without its setuid sandbox inside the container; the normal desktop renderer keeps its sandbox enabled.

NiiMath's batch profile is tested numerically in Docker with `--network=none` and in Apptainer. Existing native executable workflows provide additional headless coverage. Other apps can run interactively in a graphical HPC session. JSON automation requires a release-specific sequence of controls; it is not a stable scientific CLI for each app. Drawing and exploration workflows still need the user's choices.

WebGPU methods require compatible GPU hardware and drivers. All 24 representative offline workflows passed on a local Apple silicon GPU. Hosted CI executes eight portable workflows on all three desktop platforms and starts every installed app. The container startup matrix covers all 24 apps. GPU computation on a particular HPC cluster needs that site's driver and graphics configuration; software-rendered CI does not establish GPU parity there. See the exact coverage in [standalone validation](standalone-validation.md).

## Release and interface contract

`registry/standalone.json` supplies real GitHub binary URLs, platform information, checksums, the model pack record and upstream Neurodesk container choices. The published `suite` entry holds four platform downloads and one `models` record. The shared dialog renders it for every app, including VesselBoost and SynthSeg. Compilation commands are not standalone downloads. The lightNIIng bar link is removed; the required ecosystem statement remains in About.

The release workflow builds the locked bundle, tests each platform, tests the installed executables and builds/tests the SIF. Publication requires every distribution job to pass. Files larger than GitHub's asset limit are split into numbered parts. The dialog lists the platform downloads in one bordered section, offers the model pack as a clearly optional extra, and hides extraction commands inside installation disclosures. Hashes remain in machine-readable release metadata. Installation instructions include local reassembly commands; no network access is needed after transferring the complete set.

`publish.mjs` verifies the individual parts and reassembled archive hashes of the four platform archives and the model pack, requires the passing networkless pack run, and publishes through a fresh draft by release ID (`scripts/release-upload.mjs`, leaving any existing drafts untouched and refusing to replace published releases) after every uploaded file's SHA-256 digest is verified with `standalone-catalog.json` last. Its generated catalog records every app version and the source revision. Web deployment uses the last imported suite catalog independently of current app versions. The deployed-interface test opens every app's Standalone dialog and checks its release links.

Upstream Neurodesk containers are optional alternatives. Docker pulls use published Docker Hub tags. Apptainer downloads use exact filenames from Neurocommand's `cvmfs/log.txt` and the official Neurodesk worker endpoint. The suite SIF carries the tested webapp pipelines and bundled assets. See [container assignments](standalone-container-research.md) for verified upstream versions and unavailable releases.

## Future applications

`pnpm new-app ID` creates the shared shell integration and the standalone/source/lock entries. Descriptor coverage must exactly match the app registry; a public app cannot opt out of desktop packaging.

Every app must have an executable offline workflow test. Unknown workflows fail. New apps automatically enter the full hosted-CI workflow list; the existing hardware exceptions are explicit and documented. App authors must declare new assets and exercise the scientific stages they add. The host records missing and external requests as test failures.

`pnpm release` versions individual apps without adding a desktop release. The `standalone` workflow builds and publishes one Electron suite per catalogue, and the primary catalogue's HPC image, only on its daily 03:23 UTC cron schedule. Each suite includes its catalogue's apps from the default branch commit selected for that run. The bundle job selects one UTC date, and every job uses it to stamp the desktop version as `MAJOR.MINOR.YYYYMMDD`. Explicit desktop changesets still control the committed release series.

Web releases and deployments do not wait for the desktop suite. The published suite records the app versions it contains, which can trail web releases until the next daily build. Import its `standalone-catalog.json` into `registry/standalone.json` (`suites.<catalogue>`) to update that catalogue's download link. The generator, catalog validation, offline tests and publication checks continue to require desktop coverage for every app.

For installation and scheduler examples, read [the packaged user guide](../../packages/desktop/STANDALONE.md).
