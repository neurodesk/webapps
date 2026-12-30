# qsmbly

## 0.32.20261230

### Patch Changes

- 68b14e0: Correct the Privacy text: the website counts page views with Google Analytics, which sets cookies, not with Cloudflare Web Analytics. It is not loaded when the browser sends a Do Not Track or Global Privacy Control signal.
- 53c2287: Handle edge-case inputs and clearer warnings across MR-spectroscopy, QSMbly, Easy MP2RAGE, PhantomKit, and Pipeline Builder:

  - **MR-spectroscopy (`lcmodel`)**: Keep metabolite names and ratios on LCModel prior-outlier rows (`+`/`-`), pair infix and hyphen/dot water references (`P-act`/`P-ref`, `P.act`/`P.ref`, `SVS-ref.nii.gz`), warn when an unsuppressed water scan is loaded as a metabolite spectrum, and show specific loader errors for missing companion files or truncated TWIX files.
  - **QSMbly (`qsmbly`)**: Order multi-echo magnitude and phase files by sidecar `EchoTime` when complete, check annotated echoes before running, let removing JSON sidecars clear wrong echo times without discarding manual order, and show validation and run errors in the status bar.
  - **Easy MP2RAGE (`easy-mp2rage`)**: Read BIDS MP2RAGE sidecar fields (applying slice partial Fourier to scalar `NumberShots` and ignoring B1/SA2RAGE sidecars), note preset or assumed parameters, normalize `-0.5..0.5` and lightly overshooting resampled UNI inputs while refusing out-of-range UNI or millisecond timing parameters.
  - **PhantomKit (`phantomkit`)**: Report template alignment quality (foreground Dice, correlation, and NMI), warn in the status bar, report, and exports when alignment is poor, and retry transient HTTP errors when downloading pinned phantom templates.
  - **Pipeline Builder (`pipeline-builder`)**: Catch step cycles, self-references, and undeclared workflow inputs in step conditions before export while warning on unknown step parameters or unrecognized condition syntax.

- 8f21232: Publish Example Data Wave 2 bundles to Hugging Face (`neurodeskorg/webapps@6f80d6d7790bc000afe0b6e59d165cd7d8b60730`), wire 69 real-measured example bundles across 65 webapps with 207 offline attribution files (`README.md`, verbatim `LICENSE`, `NOTICE.txt`), clear `plasmid-verify` from `registry/upload-only.json`, mirror 12 formerly online-only dental publisher examples into the offline asset lock, and update example hydration, concurrency guards, and disclosures across 15 apps (`cbct-qa`, `ceph-3d`, `cbct-ceph`, `pa-ceph`, `smile-design`, `canal-tracer`, `dental-film-ruler`, `cbct-panorama`, `implant-planner`, `canal-curvature`, `bone-level`, `mandible-indices`, `surfannotate`, `cryo-em`, and `study-deidentify`).
- 1638b6c: Fix immediate post-load visibility, workspace entry, and UX bugs across 20 neuro webapps from the catalog-wide audit:

  - **DICOM & BIDS:** open `dicompare` directly into `/workspace` (preserving handoff hashes and showing idle status notes); display discovered DICOM series immediately on load and auto-render the first converted NIfTI after conversion in `reproin`; render an immediate BIDS inventory and 3-plane slice preview on dataset load in `fastprep`; await first-series conversion and display before resolving example `onLoad` in `dicomview`; gate `Download BIDS ZIP` with a clear readiness hint and show an interactive 3-plane MRI preview alongside `Series review` in `dcm2niix`.
  - **Registration, preprocessing & DWI:** disable `#robustFov` until both images load and stop toggling it from auto-launching registration in `edgereg`; probe `navigator.gpu?.requestAdapter()` asynchronously before enabling `#useGpu` in `fireants`; compute robust percentile display windows after processing in `n4` and `degibbs`; use a transparent `clipPlaneColor` for the 3D brain cutaway in `disconnectome`; clarify the non-WebGPU MindGrab masking notice and match the `"Mask + fit tensor"` prompt in `dwi2trx`.
  - **Lesion & segmentation:** disable `#runLesionPreparationButton` and `#runFullPipelineButton` while a pipeline run is active and update `footer#status` on example/input load in `calmar`; switch back from the `Report` tab to the MRI viewer on new scan loads and hide the overlay opacity slider while viewing `Report` in `openads`; clear stale `#location` coordinates on series/slice/axis switches in `medsam2`; await `show()` before marking imports ready in `brain-extraction`; start `Advanced settings` collapsed in `white-matter-lesions`.
  - **QC, qMRI & privacy:** clear stale `#location` text, remove numbered sidebar headings/subtitle, and wire `ProgressManager` elapsed timer and cancel control in `deface`; clear stale `#location` text and add a live 10 s review countdown hint that requires both 10 s inspection and user interaction before unlocking `#rateSave` in `browserqc`; update `footer#status` on example load, make `Start QSM` the sole primary sidebar action, and surface single-echo `Start T2* & R2*` errors visibly in `#statusText` in `qsmbly`; tighten sidebar field grouping so `Fit pRF model` fits above the fold at 1440×900 in `samsrf`.

- b5f1b77: Keep the last voxel's value when opening a signed 64-bit NIfTI image. The viewer previously showed zero there.
- d783885: Serve Tagify 4.39.0, the echo-time tag field, with the app instead of loading it from unpkg.com. QSMbly did not start, and no file could be opened, when a network blocked unpkg.com or the service was down. The Privacy text no longer lists the QSMxT navigation bar, which the app had already stopped loading.
- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [a72c04c]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [85025fb]
- Updated dependencies [b1a3f1f]
- Updated dependencies [781ac80]
- Updated dependencies [1ba1091]
- Updated dependencies [0f1fb3e]
- Updated dependencies [781ac80]
- Updated dependencies [db5a0bc]
- Updated dependencies [7ab0d1f]
- Updated dependencies [866b000]
- Updated dependencies [462553f]
- Updated dependencies [c1ece03]
- Updated dependencies [711a8f8]
- Updated dependencies [360d6a6]
- Updated dependencies [915a7cf]
- Updated dependencies [3f35cec]
- Updated dependencies [cf29a26]
- Updated dependencies [ec1f1fb]
- Updated dependencies [7e6a226]
- Updated dependencies [2561cf8]
- Updated dependencies [12a05b1]
- Updated dependencies [26af0f2]
- Updated dependencies [3f5657b]
- Updated dependencies [6c35f9c]
- Updated dependencies [4b8670f]
- Updated dependencies [83597e6]
- Updated dependencies [0252eb4]
- Updated dependencies [f65d3fe]
- Updated dependencies [2911aaa]
- Updated dependencies [340dd99]
- Updated dependencies [c3f08e0]
- Updated dependencies [33d2ee0]
  - @neurodesk/webapp-components@0.30.0

## 0.32.20261219

### Patch Changes

- Accept upstream deletions of unused files retained during sync (#557): `apps/dicompare/src/types/fieldValues.ts` (removed upstream in `astewartau/dicompare-web#37`) and `apps/qsmbly/js/modules/file-io/index.js` and `apps/qsmbly/js/modules/mask/index.js` (removed upstream in `astewartau/qsmbly#217`).

## 0.31.20261124

### Patch Changes

- dce0e7f: Show clear, phone-sized status-bar and technical-log guidance when a webapp hits browser or graphics memory limits, when a processing worker terminates unexpectedly mid-run, or when a mobile browser kills and reloads an active tab without firing `pagehide`. Route updates through the shared `ProgressManager`, `ConsoleOutput`, and React status owners without disturbing active cancellation controls, discard failed worker sessions so retries start fresh, preserve `GPUOutOfMemoryError` identity across empty-message WebGPU error scopes, and include `navigator.deviceMemory` in Support issue templates.
- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/webapp-components@0.29.0

## 0.31.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1

## 0.31.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
  - @neurodesk/webapp-components@0.28.0

## 0.31.20261112

### Patch Changes

- Set the pinned QSMxT source commit explicitly during native builds and parse revision-bearing version banners. Verify the source commit during staging and installation checks.
- b14944a: Update the QSM engine to QSMxT 11.0.0 and pass image geometry to N4 and BET.
  Preserve the shared file readers, worker protocol and dicompare report renderer.

## 0.31.20261111

### Patch Changes

- a73f0ae: Every hosted app page names its home page as canonical, so search engines index one page for an app that several catalogues serve. A copy keeps its own share link (`og:url`). When a catalogue's search finds no app of its own, its landing page lists the matching apps of other catalogues, each linking to the host that serves it.
- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0

## 0.31.20261110

### Patch Changes

- 0745d63: Also served from the new Preclinical Webapps catalogue (preclinicalapps.sciget.org). dcm2niix, DICOM View, dicompare, MRI2vid, niimath, ANTs Denoise and elastix are also served from mskapps.sciget.org, where DICOM View hands off to MuscleMap, SeedSeg and Carotid Flow again; niimath and MRI2vid are also served from microscopyapps.sciget.org. QSMbly serves its deep-learning WebAssembly gzipped (6.5 MB instead of 24.8 MB) and inflates it in the browser.

## 0.31.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0

## 0.31.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0

## 0.31.20261104

### Patch Changes

- 6343993: Merge upstream astewartau/qsmbly 0b6e3d3..dab1846:

  - Repin qsmxt-engine to QSMxT 921e5fc (now pinned at 9994450; QSM.rs v0.40.0) (#196)
  - Parity script: find a run's record, methods and graph under nested workflow folders (#195)
  - next.html: each step's run state on its header line, not under the chevron (#198)
  - next.html: the pipeline rules' recommendations and reference pipelines (#194) (#197)

  Adapt the browser Rust bindings to the new masking and ARLO APIs, preserving voxel-major inputs, echo ordering, and masked outputs.

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0

## 0.31.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
  - @neurodesk/webapp-components@0.22.4

## 0.31.20261031

### Patch Changes

- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/webapp-components@0.22.3

## 0.31.20261027

### Patch Changes

- fd54995: Load the dicompare protocol checker, its worker and schemas from webapps.neurodesk.org/dicompare instead of the unavailable dicompare.neurodesk.org deployment. Keep QSMbly's worker in single-app offline bundles and preserve the URL adaptations during upstream sync. SeedSeg continues to use its locally staged report assets.
- Preserve engine panic diagnostics during cleanup and replace a trapped worker before retry. Keep verified model downloads usable when cache writes exceed quota. Verify the updated production browser pipeline and its exported command against the pinned native release under the existing tolerances.
- 80c3d01: Merge upstream astewartau/qsmbly cf88ee3..0b6e3d3, with qsmxt-engine at QSMxT 1f72772 and QSM.rs 95be94b:

  - A run that dies inside the engine reports the panic's message instead of "attempted to take ownership of Rust value while it was borrowed".
  - SynthSeg segmentation runs in sliding windows, and BFRnet, iQFM, iQSM and iQSM+ run tiled with the deep-learning tiling setting, so they fit the browser's WASM heap.
  - QSMART's BET mask is applied as a normalisation rule and a threshold you chose is kept. QSMbly marks its mask recipe as chosen so exported commands and methods describe the mask that ran.
  - MEDI filters the dipole kernel with the SMV kernel's k-space response; χ-separation (MEDI) weights the R2′ term as Shin et al. 2021 do and its TV weights default to 30 instead of 1000, so χ+ and χ− now separate instead of both following R2′; AutoQSM negates the field into the network's training convention; TGV's oblique stencil uses a fast DST-I (about 10× faster).
  - χ-sepnet runs in a 192×192×128 sliding-window patch.
  - TFI's MERIT switch and QSMART's SDF spatial radius are removed: both had no effect on the result.
  - The default real-brain reconstruction (ROMEO, V-SHARP, RTS) is unchanged: its recorded χ map and mask are identical to the previous release's.

- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1

## 0.31.20261024

### Patch Changes

- Updated dependencies [bd5f3a8, 0066f60]
  - @neurodesk/webapp-components@0.22.0
- Updated dependencies [941884c]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.21.0
- Updated dependencies [3a7e5bb]
- Updated dependencies [72cbb8d]
  - @neurodesk/webapp-components@0.20.0
- Updated dependencies [3fc9cf2]
  - @neurodesk/webapp-components@0.19.1
- Updated dependencies
  - @neurodesk/webapp-components@0.21.1
- Updated dependencies [328cb77]
  - @neurodesk/webapp-components@0.20.1
- Updated dependencies [14a8b29]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.20.0
- Updated dependencies
  - @neurodesk/webapp-components@0.19.3
- Updated dependencies
  - @neurodesk/webapp-components@0.19.2

## 0.31.20261022

### Patch Changes

- Updated dependencies [d32b485]
  - @neurodesk/webapp-components@0.19.0

## 0.31.20261020

### Patch Changes

- Updated dependencies [c865c0c]
  - @neurodesk/webapp-components@0.17.1
- Updated dependencies [a36fde4]

  - @neurodesk/webapp-components@0.18.0

- Updated dependencies [14db080]

- Updated dependencies [03261d0]

- Updated dependencies [c865c0c]

  - @neurodesk/webapp-components@0.17.0

- Updated dependencies [ea2a6d2]

- Updated dependencies [3f1d770]

- Updated dependencies [d9718cd]

- Updated dependencies [c1a4dda]

- Updated dependencies [3329c39]

- Updated dependencies [46935f7]

  - @neurodesk/webapp-components@0.16.0

- Updated dependencies [d9718cd]

  - @neurodesk/webapp-components@0.16.3

- Updated dependencies [4b40da1]

  - @neurodesk/webapp-components@0.17.0

  - @neurodesk/webapp-components@0.16.3

- Updated dependencies [a36fde4]

- Updated dependencies

- Updated dependencies

  - @neurodesk/webapp-components@0.17.0

- Updated dependencies

  - @neurodesk/webapp-components@0.18.0

- Updated dependencies
  - @neurodesk/webapp-components@0.17.1
- Updated dependencies [4b40da1]

- Updated dependencies
  - @neurodesk/webapp-components@0.17.2
- Updated dependencies [14db080]

## 0.31.20261019

### Patch Changes

- Updated dependencies [af2e8db]

- Updated dependencies [b3404ec]

  - @neurodesk/webapp-components@0.16.3

- 521ae0d: Adopt upstream QSMxT's shared engine for magnitude/phase QSM, multi-echo CLEAR-SWI and T2*/R2* mapping. Its V-SHARP default omits deconvolution and its B0 direction follows the image affine; these intentionally change the previous browser map.

  Preserve the Neurodesk workspace, shared examples, cancellation and field-map paths. Repair phase-sidecar and worker interoperability, validate echo grids and mixed-endian inputs, retain magnitude-only relaxometry through QSMxT's ARLO implementation, and report exact loaded dependency commits.

  Pin the portable native command to the checksum-verified QSMxT 10.0.0 release. Validate the exact exported real-brain reconstruction command against the new browser with unchanged numerical tolerances and no B0 replay override. Keep the separate upstream Preact preview outside the monorepo app.

## 0.31.20261018

### Patch Changes

- Updated dependencies [7c0d201]

  - @neurodesk/webapp-components@0.16.2

- Updated dependencies [46935f7]

  - @neurodesk/webapp-components@0.16.1

- Updated dependencies [ea2a6d2]

- Updated dependencies [0511cd7]

- Updated dependencies [3329c39]

  - @neurodesk/webapp-components@0.16.0

- Updated dependencies [b67e4e9]

  - @neurodesk/webapp-components@0.15.1

- Updated dependencies [b68209b]

  - @neurodesk/webapp-components@0.15.0

- 45ae49a: Remove verified dead code from the unused-code report (#256): dicompare's unused technical-log helpers, QSMbly's duplicate `QsmEchoViewer` export and Deface's unused `@neurodesk/webapp-components` devDependency. The calmar and SCT task tests now import the modules they check by literal path.

- Updated dependencies [2ae93ae]

- Updated dependencies [ccb2970]

- Updated dependencies [67a5a8f]

  - @neurodesk/webapp-components@0.14.4

- Updated dependencies [b67e4e9]
  - @neurodesk/webapp-components@0.15.1

## 0.31.20261017

### Patch Changes

- Updated dependencies [b547d52]
  - @neurodesk/webapp-components@0.14.3

## 0.31.20261016

### Patch Changes

- Persist checksum-verified model and example caches across browser restarts. Bind runtime caches to each document’s checksum manifest to avoid reusing bytes from a different deployment.

- Updated dependencies

  - @neurodesk/webapp-components@0.14.2

- Updated dependencies [7443048]

  - @neurodesk/webapp-components@0.14.1

- Updated dependencies [7443048]
  - @neurodesk/webapp-components@0.14.1

## 0.31.20261015

### Minor Changes

- c63094f: QSMbly has a portable command line for Linux, Windows and macOS: QSMxT 9.22.0,
  the native build of the qsm-core v0.38.0 pipeline the app runs. The command the
  app exports runs with `qsmbly` in place of `qsmxt`. Deep-learning weights
  download on first use from pinned URLs, or ahead of time with
  `qsmbly download-models`.

### Patch Changes

- dd65e6a: Visual refresh: Inter, neutral greys with the Neurodesk logo green for action,
  focus and selection only, a compact 48px app bar, sentence-case section titles
  and a quieter status bar. The example menu is now the input control: examples,
  then Choose files… and Choose folder…. The whole window, the viewer included,
  accepts dropped files; a drop mid-session replaces the inputs with Undo in the
  status bar. Before any input the status reads "Drag and drop files". MuscleMap
  drops its separate drop box and Add File(s) button.

  Page drops fill empty image slots in order while keeping DICOM series together.
  New selections supersede unfinished drop traversal, and registration apps load
  each dropped image in order. The shared drop handler also respects the different
  native input and file-field event contracts.
  Failed imports leave only successfully loaded slots occupied, and Undo can
  restore loaded examples.

- 70fcd50: Require the complete verified native weight registry before every processing command, including QSMART, so native downloads from mutable URLs are unreachable. Both offline environment switches now reject incomplete model packs. Preserve explicit model-directory and offline settings in portable launchers, and permit first-use downloads for releases that do not bundle models.

  Mirror all native examples to a commit-pinned dataset and use it for CLI downloads. Offline mode rejects example downloads; help and example listing remain available. Reject native SLURM generation and the TUI because their scheduler jobs bypass verified model preflight.

  Always verify and re-extract native release archives before packaging, including source npm packs. Explain the browser's image +z B0 assumption and the phase-sidecar adjustment used by browser replay validation.

- Updated dependencies [dd65e6a]

- Updated dependencies [dcc74e7]
  - @neurodesk/webapp-components@0.14.0

## 0.30.20261014

### Patch Changes

- ad92e2f: Merge upstream astewartau/qsmbly 2f91e83..d2afebc:

  - One numerical path: total- and local-field maps and QSMART run through the same config-driven qsm-core stages as raw phase, so the same settings give the same numbers whichever input they start from (#142). Field strength is always required; TGV and MEDI on a field map ask for its echo time.
  - TGV's regularization level decides its alphas from the first run, and the exported command names the alphas that ran (#142). V-SHARP and iLSQR defaults come from the generated qsm-core defaults (#131).
  - Deep-learning tile patches are capped at 120 voxels so they fit browser memory (#137).
  - Gzipped NIfTI masks and field maps are decoded with their scaling, and field-map voxel sizes set the defaults (#130). A 4D mask is refused instead of silently truncated.
  - The WASM module failing to load is reported instead of hanging, and Cancel during loading settles (#128). Mask paths report errors that used to fail silently (#126).
  - File names are escaped in the mask list and the import triage (#132). dicompare loads on first use, so an unreachable dicompare.neurodesk.org only disables the report (#130).
  - Accessibility: labelled controls, hidden-attribute settings panels, and dialogs that take focus, trap Tab, close on Escape and return focus (#133, #139; the shared ModalManager now does this for every app). Tagify is pinned to 4.39.0 with subresource integrity.
  - The shared decodeNiftiBuffer can stop after the header (`{ maxBytes }`).

- Updated dependencies [27c9549]

- Updated dependencies [850e642]

- Updated dependencies [ad92e2f]
  - @neurodesk/webapp-components@0.13.0

## 0.30.20261012

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.12.3

## 0.30.20261010

### Minor Changes

- Release the shared endian-aware NIfTI reader integration under a new minor version, preserving the already released registry citation changes and fixing the input-grid test header.

### Patch Changes

- Preserve original operation failures while draining GPU error scopes and reject failed DICOM field fallback tasks without hanging. Resolve correctness findings with switch scopes, safe own-property checks, equivalent regular expressions and documented optional cleanup/cache behavior. Surface actionable release, filesystem and schema preload failures; retain scientific literals and arithmetic.

- Updated dependencies
  - @neurodesk/webapp-components@0.12.2

## 0.29.20261010

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.12.1

- Show the complete registry citation list through the shared Cite dialog, include the single-step TGV paper, and check upstream DOI coverage during sync.

- Updated dependencies
  - @neurodesk/webapp-components@0.12.1

## 0.29.20261009

### Patch Changes

- 501ea0c: Load Inter from `css/inter.css`, which names the Google Fonts v20 WOFF2 files directly, instead of the `fonts.googleapis.com` stylesheet, whose response can change. The page now loads one variable-weight file per script subset.

- 8ac4f60: Default the smallest V-SHARP kernel radius to twice the largest voxel dimension, as QSM.jl does. Anisotropic data previously started from twice the smallest dimension; isotropic data is unchanged.

- Updated dependencies [66bf9e9]

- Updated dependencies [501ea0c]
  - @neurodesk/webapp-components@0.12.0

## 0.29.20261007

### Patch Changes

- 22aa4bf: Merge upstream astewartau/qsmbly 6e01b15..2f91e83:

  - Load the uploaded mask instead of just listing it (#110)
  - Fix multi-echo DICOM imports, image classification, and gzip file filters (#111)
  - Fix the settings modal saving values no control ever supplied (#112)
  - Add explicit mask alignment repair and anatomical overlays (#114)
  - Classify BIDS part-mag/part-phase images (#113)
  - Automatically preview mismatched masks on the reference image (#115)
  - Bump qsmxt-config to v9.22.0 (#109)
  - Add mouse brain masking (RS2-Net, with voxel-scaled BET fallback) (#116)

  RS2-Net weights (63 MB, GPL-3.0) come through the shared downloader from the pinned
  qsmxt/qsm-onnx-weights revision and are listed in the offline inventory. The shared file-io
  module gains `classifyImageComponent` and `sameNiftiGrid`. The shared dcm2niix runtime moves to
  @niivue/dcm2niix 1.3.20260724, which converts enhanced multi-echo DICOM into one image per echo.

- Updated dependencies [22aa4bf]

  - @neurodesk/webapp-components@0.11.1

- Updated dependencies

  - @neurodesk/webapp-components@0.11.0

- 70f2770: Space the technical log's Copy and Clear buttons apart by grouping them in the shared `nd-console-actions` row; they had run together as "CopyClear". Remove the unused legacy `.console-clear` styles.

- Updated dependencies [70f2770]

  - @neurodesk/webapp-components@0.10.2

- Updated dependencies [70f2770]
  - @neurodesk/webapp-components@0.10.2

## 0.29.20261004

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.10.1

- Updated dependencies [0204fe1]

- Updated dependencies [ec85a09]

  - @neurodesk/webapp-components@0.10.0

  - @neurodesk/webapp-components@0.9.0

- Updated dependencies [ec85a09]

  - @neurodesk/webapp-components@0.10.0

- Updated dependencies
  - @neurodesk/webapp-components@0.9.0

## 0.29.20261003

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.8.0

## 0.29.20260930

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.6.2

- Updated dependencies

  - @neurodesk/webapp-components@0.7.0

- Updated dependencies

  - @neurodesk/webapp-components@0.6.2

  - @neurodesk/webapp-components@0.7.0

## 0.29.20260928

### Patch Changes

- 93381e8: Remove the static bottom bar (version, privacy sentence, duplicate More Apps and GitHub links) from the six inference-workspace apps. The shared app bar already shows the version and links, and Privacy has its own dialog. The unused `.app-footer` and `.nd-app-footer` rules leave the shared stylesheets and the hosted theme.

- 93381e8: Every app now opens on its workspace and shows live status only in the bottom bar: a short message, a progress bar, elapsed time and a cancel × that appears while a run can be cancelled. Start pages, landing overlays and welcome modals are gone, and their copy moved to About. Every app has a technical log below the viewer that starts collapsed. Sidebar help longer than 90 characters moved into info tooltips or About, and each sidebar has one primary action. `ProgressManager` now drives the design-system footer, including the elapsed counter and the cancel button.

  The shared example selector shows one short line once an example loads; the description and expected result moved to a tooltip beside the Example label. NiiMath gained the shared layout tabs and About dialog and no longer ships app CSS.

- Updated dependencies

- Updated dependencies [93381e8]

  - @neurodesk/webapp-components@0.6.0

- Use portable underscore MCP tool names, explicit input cardinality, and declared SynthSeg browser geometry limits for preflight validation. Preserve duplicate DICOM filenames during conversion, release viewer sessions when their windows close, and prevent cancellation/retry races.

  Resolve QSM voxel-dependent defaults for supplied masks before reconstruction, so generated-mask and supplied-mask runs produce the same output. Add complete Mac scientific validation commands and evidence checks. The SynthSeg GPU buffer ceiling remains unchanged.

- Updated dependencies

  - @neurodesk/webapp-components@0.6.1

- Updated dependencies [93381e8]

  - @neurodesk/webapp-components@0.6.0

  - @neurodesk/webapp-components@0.6.1

### Minor Changes

- Expose typed operations across the application catalog, including multiple inputs, DICOM series selection, variable artifacts and viewer workflows. Share awaited processing and cancellation between each app and its agent adapter. Publish verified result reports and scientific provenance.

  Add bounded desktop viewer sessions and MCP controls using public viewer APIs. Native SynthSeg now reports per-label counts and physical volumes. Include real-model CPU checks and a Mac runner for Metal, WebGPU and buffer-planning evidence without raising the validated SynthSeg limit.

## 0.28.20260928

### Minor Changes

- Update the shared webapp components to 0.5.0. Advance the minor version so the changed bundle does not reuse the existing 0.27.20260928 release version.

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.5.0

## 0.27.20260928

### Patch Changes

- Pin Tagify JavaScript and CSS to 4.38.0 so standalone offline verification keeps using the existing locked files after upstream releases.

## 0.27.20260924

### Patch Changes

- Updated dependencies [39a9ea5]
  - @neurodesk/webapp-components@0.4.5

## 0.27.20260923

### Patch Changes

- 3e6b9a7: Add a Support action to the shared application bar, so every webapp offers one
  route to the maintainers. It opens a GitHub issue on the monorepo that is
  already filled in: the app and its build, the browser, the window size, whether
  WebGPU and cross-origin isolation are available, and headings that ask for
  reproduction steps or, for a feature suggestion, what the app should do instead.
  The prefilled page address keeps only origin and path, because app state in a
  query or fragment can name a user's own files.

## 0.27.20260920

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.4.2

- Updated dependencies [4959500]

  - @neurodesk/webapp-components@0.4.4

- Updated dependencies

  - @neurodesk/webapp-components@0.4.3

- Updated dependencies

  - @neurodesk/webapp-components@0.4.2

  - @neurodesk/webapp-components@0.4.3

## 0.27.20260918

### Minor Changes

- Sync QSMbly with upstream 6e01b15: update QSM.rs to 0.35.0 and qsmxt-config to 9.21.0, add threaded classical and lazy-loaded deep-learning WASM, HD-BET, signal-based mask refinement and reconstruction fixes. Preserve the shared shell and real brain example, and credit the upstream application in About.

### Patch Changes

- Replace shared UI builders with light-DOM custom elements for consoles, file fields, result lists, viewer toolbars and example selectors. Migrate app callers, isolate control IDs and upload scopes, and preserve state while cleaning up listeners and cancelled downloads across component removal.

- Updated dependencies
  - @neurodesk/webapp-components@0.4.1

## 0.26.20260918

### Patch Changes

- Replace the example with real 3 T, 1 mm brain magnitude and phase MRI from the QSMxT OSF dataset, mirrored at a pinned Hugging Face revision with acquisition metadata and provenance.

- Updated dependencies
  - @neurodesk/webapp-components@0.3.1

## 0.26.20260916

### Minor Changes

- Initialize upload controllers before fetching the example catalog. Keep file pickers disabled until initialization finishes, and preserve DICOM imports when the catalog is slow or unavailable.

## 0.25.20260916

### Patch Changes

- Standardize example selection across the app catalog with complete scientific input bundles, shared cancellation and retry, and explicit processing. Add missing examples, curate existing datasets, fix QSMbly retry and mask worker messaging, fix TopoFit cancellation, and require example manifests and browser coverage for every app and the generator.

- Updated dependencies
  - @neurodesk/webapp-components@0.3.0

## 0.25.20260915

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.2.0

  - @neurodesk/webapp-components@0.2.2

- Updated dependencies

  - @neurodesk/webapp-components@0.2.1

- Updated dependencies

  - @neurodesk/webapp-components@0.2.2

- Updated dependencies

  - @neurodesk/webapp-components@0.2.0

  - @neurodesk/webapp-components@0.2.1

### Minor Changes

- Add a shared Standalone action and offline desktop packaging with included, checksum-verified models and runtime dependencies. Remove the lightNIIng topbar link while retaining its About statement.

## 0.24.20260914

### Patch Changes

- Add optional TopoFit mid-surface normals and flat cortical patches, matching OpenRecon's atlas eligibility, geodesic search, plane-fit criteria and local ribbon geometry. Export native-grid patch-and-normal QC, individual patch surfaces, paired geometry JSON, normals CSV and measurements; support hemisphere, radius, count, quality and native-grid ROI settings. Pin the fsaverage atlas on Hugging Face. Compare the geometry with OpenRecon on both full-resolution validation hemispheres.

  Keep anatomical surfaces in 3-Plane view and give registration sphere files the FreeSurfer parser extension for display. Remove the repeated sidebar warning and single-option contrast selector. Suppress consecutive duplicate technical-log messages across apps, including QSMbly and CALMaR, and report model-download progress when its percentage changes.

- Updated dependencies

  - @neurodesk/webapp-components@0.1.4

- Updated dependencies [3cd773f]

- Updated dependencies [4add8da]

  - @neurodesk/webapp-components@0.1.5

- Updated dependencies [4add8da]

  - @neurodesk/webapp-components@0.1.5

## 0.24.20260910

### Minor Changes

- Release the complete application catalog after integrating BrowserQC, dwi2trx and SynthSeg. Preserve shared interface behavior and publish bundles with synchronized date versions.

## 0.23.20260910

### Changes

- Adopt MAJOR.MINOR.YYYYMMDD versioning, link every app to the lightNIIng ecosystem (lightniing.org) from the app bar and About dialog, and keep build scratch files off the shared /tmp volume.

## 0.23.4

### Patch Changes

- Apply the shared design system and the registry-driven About and Cite dialogs. Every app now states that it is developed and hosted by the Neurodesk team, lists the packages under the hood, names the lightning.org ecosystem, and cites one paper per implemented method plus the Neurodesk platform paper. SynthSR, SYNcro, Deface, BrowserQC and NiiMath use the shared workspace vocabulary (compact sections, one scan picker, shared toolbar, status bar and dialogs).

- Updated dependencies
  - @neurodesk/webapp-components@0.1.3

## 0.23.3

### Patch Changes

- cd790d5: Finish shared imaging convergence by centralizing worker sessions, input handling, app-specific controllers, workspace styles, and runtime clients. Strengthen shell contracts and regression coverage.

## 0.23.2

### Patch Changes

- 5560336: Consolidate imaging workers, pipeline execution, viewer behavior, NIfTI serialization, runtime wrappers, shared styling, and hosted shell controls. Fix CALMaR analysis startup and layout, and remove horizontal overflow from Deface controls.

## 0.23.1

### Patch Changes

- 46be48e: Add a persistent light and dark theme switch to the webapp catalog and every hosted or standalone webapp bundle.

## 0.23.0

### Minor Changes

- Sync with upstream QSMbly v0.23.0: adopt the QSMxT ecosystem landing flow, update QSM.rs to v0.23.0 and qsmxt-config to v9.11.0, add six FANSI-family dipole inversions, and add TFI reconstruction.

## 0.18.4

### Patch Changes

- Standardize the Neurodesk app shell and add DNT/GPC-respecting page-view analytics with aggregate per-app usage statistics.

## 0.18.3

### Patch Changes

- Align the application interfaces with the Neurodesk design system and point app source links at the webapps monorepo.

## 0.18.2

### Patch Changes

- 4a4dd72: Apply the Neurodesk designer-guide theme to hosted and standalone webapp bundles.
