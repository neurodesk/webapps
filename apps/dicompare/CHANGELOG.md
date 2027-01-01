# dicompare

## 0.15.20270101

### Patch Changes

- 7a521d6: Build the Electron renderer with the shared offline analytics filter so clean pages build successfully and a restored analytics beacon is removed even without surrounding comments.
- 13d26da: Update the desktop suites and DICOMpare to Electron 45.8.3. Update the router and stylesheet tooling in DICOMpare and the dependency versions used for validation, downloads and archive handling.

## 0.15.20261230

### Patch Changes

- 68b14e0: Correct the Privacy text: the website counts page views with Google Analytics, which sets cookies, not with Cloudflare Web Analytics. It is not loaded when the browser sends a Do Not Track or Global Privacy Control signal.
- 0bc3260: Improve DICOM conversion, inspection, comparison and de-identification across challenging scanner exports:

  - Support Explicit VR Big Endian (`1.2.840.10008.1.2.2`) DICOM headers, numeric VRs and pixel decoding (including normalizing uncompressed 8-bit `OW` payloads before dcm2niix WASM conversion without mutating input files) in the shared DICOM reader, runtime client, DICOM View and dcm2niix.
  - Skip stray non-DICOM or non-MR secondary capture files in dcm2niix when valid MRI series are present, flag truncated DICOM headers as unreadable while keeping complete non-image DICOM objects (such as DICOMDIR/SR) as non-DICOM, warn on both the status bar and series row when input files cannot be read (reporting how many files converted), and surface missing or unequal slice spacing warnings and resampled `_Eq` companions in dcm2niix and DICOM View.
  - Escape unescaped control characters (such as ISO 2022 escape sequences) in dcm2niix JSON sidecars, decode Japanese, Korean, Chinese (including ISO 2022 IR 58) and Thai DICOM character sets in Study De-identify, and map WebAssembly decoder traps to a clear user-facing error message.
  - Keep standard anatomical scan-type suggestions in dcm2niix while avoiding accidental `t1`/`t2` matches on words like `REST1`/`TEST1` and excluding 4D runs from anatomical `T1w`/`T2w`/`FLAIR` export.
  - Accept rescaled int16-to-float32 defacing output (such as Philips MRI) in Study De-identify, export plain gantry-tilted CT `_Tilt` volumes while preserving base sidecar metadata when dcm2niix omits a `_Tilt` JSON and refusing interpolated `_Tilt_Eq`/`_Eq` volumes as unequal slice spacing, drop `_ROI` overlays, record omitted overlays and tilt-corrected volumes in the report, avoid false residual collisions when an institution field repeats the manufacturer or dcm2niix's `"None"` placeholder, and name the colliding standard field when a residual identifier blocks export.
  - Keep the BIDS `sub-`/`ses-` layout when "Anonymize" is enabled in ReproIn while rewriting `Unknown/` stems before `sub-`/`ses-` labels, replacing subject/session labels with typed or neutral labels across paths, tables, `IntendedFor`, text files and logs, stripping provenance identifiers (>= 4 chars) from free-text BIDS entity values with collision disambiguation and companion consistency (warning on shorter patient IDs instead of corrupting valid labels), clearing NIfTI header text fields and extensions, filtering scan sidecars through a strict technical allowlist, scrubbing `participants.tsv`, `scans.tsv` and internal provenance, redacting UIDs and input filenames from both normal and failure logs, noting that Study Description folder names are kept, reporting unreadable sidecars, and warning when no `sub-*` folder is produced.
  - Extract shared functional group metadata from Enhanced MR DICOMs in dicompare (both web worker and `@neurodesk/dicompare` CLI) so Siemens XA, Canon and Philips Enhanced acquisitions evaluate acquisition parameters instead of reporting them as missing.

- 8f21232: Publish Example Data Wave 2 bundles to Hugging Face (`neurodeskorg/webapps@6f80d6d7790bc000afe0b6e59d165cd7d8b60730`), wire 69 real-measured example bundles across 65 webapps with 207 offline attribution files (`README.md`, verbatim `LICENSE`, `NOTICE.txt`), clear `plasmid-verify` from `registry/upload-only.json`, mirror 12 formerly online-only dental publisher examples into the offline asset lock, and update example hydration, concurrency guards, and disclosures across 15 apps (`cbct-qa`, `ceph-3d`, `cbct-ceph`, `pa-ceph`, `smile-design`, `canal-tracer`, `dental-film-ruler`, `cbct-panorama`, `implant-planner`, `canal-curvature`, `bone-level`, `mandible-indices`, `surfannotate`, `cryo-em`, and `study-deidentify`).
- 1638b6c: Fix immediate post-load visibility, workspace entry, and UX bugs across 20 neuro webapps from the catalog-wide audit:

  - **DICOM & BIDS:** open `dicompare` directly into `/workspace` (preserving handoff hashes and showing idle status notes); display discovered DICOM series immediately on load and auto-render the first converted NIfTI after conversion in `reproin`; render an immediate BIDS inventory and 3-plane slice preview on dataset load in `fastprep`; await first-series conversion and display before resolving example `onLoad` in `dicomview`; gate `Download BIDS ZIP` with a clear readiness hint and show an interactive 3-plane MRI preview alongside `Series review` in `dcm2niix`.
  - **Registration, preprocessing & DWI:** disable `#robustFov` until both images load and stop toggling it from auto-launching registration in `edgereg`; probe `navigator.gpu?.requestAdapter()` asynchronously before enabling `#useGpu` in `fireants`; compute robust percentile display windows after processing in `n4` and `degibbs`; use a transparent `clipPlaneColor` for the 3D brain cutaway in `disconnectome`; clarify the non-WebGPU MindGrab masking notice and match the `"Mask + fit tensor"` prompt in `dwi2trx`.
  - **Lesion & segmentation:** disable `#runLesionPreparationButton` and `#runFullPipelineButton` while a pipeline run is active and update `footer#status` on example/input load in `calmar`; switch back from the `Report` tab to the MRI viewer on new scan loads and hide the overlay opacity slider while viewing `Report` in `openads`; clear stale `#location` coordinates on series/slice/axis switches in `medsam2`; await `show()` before marking imports ready in `brain-extraction`; start `Advanced settings` collapsed in `white-matter-lesions`.
  - **QC, qMRI & privacy:** clear stale `#location` text, remove numbered sidebar headings/subtitle, and wire `ProgressManager` elapsed timer and cancel control in `deface`; clear stale `#location` text and add a live 10 s review countdown hint that requires both 10 s inspection and user interaction before unlocking `#rateSave` in `browserqc`; update `footer#status` on example load, make `Start QSM` the sole primary sidebar action, and surface single-echo `Start T2* & R2*` errors visibly in `#statusText` in `qsmbly`; tighten sidebar field grouping so `Fit pRF model` fits above the fold at 1440×900 in `samsrf`.

- 3b0c6a7: Accept upstream deletions of unused files retained during sync (#557): `apps/dicompare/src/types/fieldValues.ts` (removed upstream in `astewartau/dicompare-web#37`) and `apps/qsmbly/js/modules/file-io/index.js` and `apps/qsmbly/js/modules/mask/index.js` (removed upstream in `astewartau/qsmbly#217`).
- fba4131: Merge upstream astewartau/dicompare-web v0.15.8 (a112527..2ce9020):

  - Set a Linux maintainer so the .deb builds without an author email (#40)
  - Embed follow-ups: public analyze/validate API, dicompare 0.12.0, README URLs, print fixes (#41)
  - chore: bump version to 0.15.8

- f25e35e: Merge upstream astewartau/dicompare-web v0.15.7 (753039d..a112527):

  - Remove six unused types
  - Merge pull request #37 from stebo85/remove-unused-types
  - Remove the author email address; contact is through GitHub issues (#38)
  - Fix links to the renamed dicompare repository (#39)
  - chore: bump version to 0.15.7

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

## 0.15.20261216

### Patch Changes

- Keep only public, measured inputs in the example menu and offline inventory.

## 0.15.20261124

### Patch Changes

- dce0e7f: Show clear, phone-sized status-bar and technical-log guidance when a webapp hits browser or graphics memory limits, when a processing worker terminates unexpectedly mid-run, or when a mobile browser kills and reloads an active tab without firing `pagehide`. Route updates through the shared `ProgressManager`, `ConsoleOutput`, and React status owners without disturbing active cancellation controls, discard failed worker sessions so retries start fresh, preserve `GPUOutOfMemoryError` identity across empty-message WebGPU error scopes, and include `navigator.deviceMemory` in Support issue templates.
- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/webapp-components@0.29.0

## 0.15.20261120

### Patch Changes

- 94da230: Remove the personal email address from the app metadata and use the Neurodesk team contact for the Debian package.

## 0.15.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1

## 0.15.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
  - @neurodesk/webapp-components@0.28.0

## 0.15.20261111

### Patch Changes

- a73f0ae: Every hosted app page names its home page as canonical, so search engines index one page for an app that several catalogues serve. A copy keeps its own share link (`og:url`). When a catalogue's search finds no app of its own, its landing page lists the matching apps of other catalogues, each linking to the host that serves it.
- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0

## 0.15.20261110

### Patch Changes

- 3877250: The musculoskeletal and microscopy catalogues are now titled "MSK Webapps" and "Microscopy Webapps", without "SciGet". The page title and the app bar's "More … web apps" link follow; the SciGet logo and hub link stay.
- 0745d63: Also served from the new Preclinical Webapps catalogue (preclinicalapps.sciget.org). dcm2niix, DICOM View, dicompare, MRI2vid, niimath, ANTs Denoise and elastix are also served from mskapps.sciget.org, where DICOM View hands off to MuscleMap, SeedSeg and Carotid Flow again; niimath and MRI2vid are also served from microscopyapps.sciget.org. QSMbly serves its deep-learning WebAssembly gzipped (6.5 MB instead of 24.8 MB) and inflates it in the browser.

## 0.15.20261109

### Patch Changes

- 99de1ca: Merge upstream astewartau/dicompare-web v0.15.6 (5dbbeea..753039d):

  - chore: update schema DOI mapping [skip ci]
  - Add "Load example data" with a synthetic example session
  - Merge pull request #36 from astewartau/feat/load-example-data
  - chore: bump version to 0.15.6

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0

## 0.15.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0

## 0.15.20261106

## 0.15.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0

## 0.15.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
  - @neurodesk/webapp-components@0.22.4

## 0.15.20261031

### Patch Changes

- d8ac48c: Convert DICOM with @niivue/dcm2niix 1.4.20261029 in every app and command line. The shared client is a thin layer over its `convert`, which pairs sidecars and gradients, times out and terminates its worker; bundler-less apps stage the same JPEG build (JPEG-LS and JPEG 2000) from npm instead of a committed 1.3 copy, and all apps share one WASM. A conversion that yields some images now keeps them; dcm2niix's last log line is reported when none are produced. Output names drop the `input_` prefix and never include the input folder, whose name can identify a patient.
- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/webapp-components@0.22.3

## 0.15.20261027

### Patch Changes

- fd54995: Load the dicompare protocol checker, its worker and schemas from webapps.neurodesk.org/dicompare instead of the unavailable dicompare.neurodesk.org deployment. Keep QSMbly's worker in single-app offline bundles and preserve the URL adaptations during upstream sync. SeedSeg continues to use its locally staged report assets.
- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1

## 0.15.20261024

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

## 0.15.20261022

### Patch Changes

- Updated dependencies [d32b485]
  - @neurodesk/webapp-components@0.19.0

## 0.15.20261020

### Patch Changes

- Updated dependencies [c865c0c]
  - @neurodesk/webapp-components@0.17.1
- DICOM View's "Open in White matter lesions" button is now an "Open in another webapp"
  menu that lists every app of the site from the registry. Most apps receive the converted
  NIfTI image; apps the registry marks `handoff: dicom` (dicompare, QSMbly, dwi2trx, NODDI,
  Carotid Flow) receive the series' DICOM files, and `handoff: none` keeps an app that cannot
  use a single series (Zarro, FastPrep, SurfAnnotate, LCModel) out of the menu. The shared shell
  receives a handoff for every app the way a page drop opens files, through the app's own
  inputs; dicompare opens the files as reference acquisitions, and White matter lesions
  keeps its own receiver.

  A multiframe DICOM whose frames lie in different planes, such as a scanner's MPR head
  scout, which dcm2niix refuses, now shows each frame as its own correctly placed slice
  instead of failing with exit code 2. `readDicomFrames` in `@neurodesk/dicom2vid` reads a
  file's frames with their own position, orientation and pixel spacing.

  Dropping files or a folder on the image now opens them. FreeBrowse draws NiiVue inside a
  shadow root, so the page drop never saw the canvas and NiiVue swallowed the drop; the page
  drop now reads the event's composed path. It also no longer routes files to the
  automation contract's hidden input.

  DICOM View opens series in the ACS layout, without the 3D render, with FreeBrowse's
  panel closed.

- Updated dependencies [a36fde4]
- Updated dependencies
- Updated dependencies
  - @neurodesk/webapp-components@0.17.0
- Updated dependencies [ea2a6d2]
- Updated dependencies [3f1d770]
- Updated dependencies [d9718cd]
- Updated dependencies [c1a4dda]
- Updated dependencies [3329c39]
- Updated dependencies [46935f7]

  - @neurodesk/webapp-components@0.16.0

- Updated dependencies [a36fde4]

  - @neurodesk/webapp-components@0.18.0

- 14db080: DICOM View's "Open in White matter lesions" button is now an "Open in another webapp"
  menu that lists every app of the site from the registry. Most apps receive the converted
  NIfTI image; apps the registry marks `handoff: dicom` (dicompare, QSMbly, dwi2trx, NODDI,
  Carotid Flow) receive the series' DICOM files, and `handoff: none` keeps an app that cannot
  use a single series (Zarro, FastPrep, SurfAnnotate, LCModel) out of the menu. The shared shell
  receives a handoff for every app the way a page drop opens files, through the app's own
  inputs; dicompare opens the files as reference acquisitions, and White matter lesions
  keeps its own receiver.

- Updated dependencies [14db080]

- Updated dependencies [03261d0]

- Updated dependencies [c865c0c]

  - @neurodesk/webapp-components@0.17.0

- Updated dependencies [ea2a6d2]

- Updated dependencies [3f1d770]

- Updated dependencies [d9718cd]

- Updated dependencies [c1a4dda]

- Updated dependencies [3329c39]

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
- 14db080: DICOM View's "Open in White matter lesions" button is now an "Open in another webapp"
  menu that lists every app of the site from the registry. Most apps receive the converted
  NIfTI image; apps the registry marks `handoff: dicom` (dicompare, QSMbly, dwi2trx, NODDI,
  Carotid Flow) receive the series' DICOM files, and `handoff: none` keeps an app that cannot
  use a single series (Zarro, FastPrep, SurfAnnotate, LCModel) out of the menu. The shared shell
  receives a handoff for every app the way a page drop opens files, through the app's own
  inputs; dicompare opens the files as reference acquisitions, and White matter lesions
  keeps its own receiver.

## 0.15.20261019

### Patch Changes

- Updated dependencies [af2e8db]

- Updated dependencies [b3404ec]
  - @neurodesk/webapp-components@0.16.3

## 0.15.20261018

### Patch Changes

- Updated dependencies [b68209b]
  - @neurodesk/webapp-components@0.15.0
- 6e46e80: Restore schema catalog and detail URLs on direct entry and reload on the composite GitHub Pages site, including browser-local schema IDs and external schema query URLs.
- 45ae49a: Remove verified dead code from the unused-code report (#256): dicompare's unused technical-log helpers, QSMbly's duplicate `QsmEchoViewer` export and Deface's unused `@neurodesk/webapp-components` devDependency. The calmar and SCT task tests now import the modules they check by literal path.
- Updated dependencies [2ae93ae]
- Updated dependencies [ccb2970]
- Updated dependencies [67a5a8f]

  - @neurodesk/webapp-components@0.14.4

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

- 6e46e80: Restore schema catalog and detail URLs on direct entry and reload on the composite GitHub Pages site, including browser-local schema IDs and external schema query URLs.

- 45ae49a: Remove verified dead code from the unused-code report (#256): dicompare's unused technical-log helpers, QSMbly's duplicate `QsmEchoViewer` export and Deface's unused `@neurodesk/webapp-components` devDependency. The calmar and SCT task tests now import the modules they check by literal path.

- Updated dependencies [2ae93ae]

- Updated dependencies [ccb2970]

- Updated dependencies [b67e4e9]
  - @neurodesk/webapp-components@0.15.1

## 0.15.20261017

### Patch Changes

- 5b32319: Keep the schema catalog and read-only viewer technical log reachable above the status footer, including multiline clipboard errors.
- 0ca8624: Preserve empty contains constraints and arbitrary acquisition names in browser schema downloads. Report clipboard failures through the status footer and technical log on both workspace and schema viewer pages.
- Report asynchronous UI failures through the status footer and technical log, retain awaited session loading, and allow failed thumbnail preparation to retry.

  Retain the command line's schema-generation Python after upstream moved web schema exports to JavaScript. Its generated schema and reference outputs are unchanged.

- Merge upstream astewartau/dicompare-web 7c56841..d3d0879:

  - Describe the third-party requests in Privacy
  - Scope the third-party requests to the website
  - fix: keep graded constraints and messages on imported series fields
  - fix: handle promise rejections that were silently dropped (#26)
  - chore: remove unused files, exports, types and dependencies
  - fix: show schema upload errors in the workspace schema library
  - fix: save graded constraints and custom messages when exporting schemas
  - fix: keep a rule's enabledSystemFields through import and save
  - Merge remote-tracking branch 'origin/fix/unhandled-promise-rejections' into chore/remove-unused-code
  - Merge pull request #27 from astewartau/fix/series-field-graded-import
  - Merge pull request #28 from astewartau/fix/unhandled-promise-rejections
  - Merge pull request #29 from astewartau/chore/remove-unused-code
  - Merge pull request #30 from astewartau/fix/graded-schema-export
  - chore: bump version to 0.15.4
  - fix: make no third-party requests from the desktop app
  - Merge pull request #31 from astewartau/fix/desktop-no-external-requests
  - Merge pull request #24 from stebo85/fix/privacy-third-party

- Updated dependencies [b547d52]

  - @neurodesk/webapp-components@0.14.3

- 5b32319: Keep the schema catalog and read-only viewer technical log reachable above the status footer, including multiline clipboard errors.

- 0ca8624: Preserve empty contains constraints and arbitrary acquisition names in browser schema downloads. Report clipboard failures through the status footer and technical log on both workspace and schema viewer pages.

- Report asynchronous UI failures through the status footer and technical log, retain awaited session loading, and allow failed thumbnail preparation to retry.

## 0.15.20261016

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.14.2
- Updated dependencies [7443048]

  - @neurodesk/webapp-components@0.14.1

- Updated dependencies

  - @neurodesk/webapp-components@0.14.2

- Updated dependencies [7443048]
  - @neurodesk/webapp-components@0.14.1

## 0.15.20261015

### Minor Changes

- 81ec8a2: Add the `dicompare` portable command line. It runs the web app's Pyodide build
  and pinned dicompare wheel in Node, offline, with the worker's own Python calls:
  `analyze`, `compare` (the compliance report) and `build-schema`, plus the app's
  schema library. Its reports match the web app's downloads.

### Patch Changes

- Updated dependencies [dd65e6a]
- Updated dependencies [dcc74e7]

  - @neurodesk/webapp-components@0.14.0

- Updated dependencies [dd65e6a]

- Updated dependencies [dcc74e7]
  - @neurodesk/webapp-components@0.14.0

## 0.14.20261014

### Patch Changes

- Updated dependencies [27c9549]
- Updated dependencies [850e642]
- Updated dependencies [ad92e2f]

  - @neurodesk/webapp-components@0.13.0

- Updated dependencies [27c9549]

- Updated dependencies [850e642]

- Updated dependencies [ad92e2f]
  - @neurodesk/webapp-components@0.13.0

## 0.14.20261012

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.12.3

## 0.14.20261010

### Patch Changes

- Preserve original operation failures while draining GPU error scopes and reject failed DICOM field fallback tasks without hanging. Resolve correctness findings with switch scopes, safe own-property checks, equivalent regular expressions and documented optional cleanup/cache behavior. Surface actionable release, filesystem and schema preload failures; retain scientific literals and arithmetic.
- Updated dependencies
  - @neurodesk/webapp-components@0.12.2
- Declare workspace dependencies without expanding SYNcro portable runtime installations. Mark dicompare type imports explicitly and separate the unchanged NeSVoR reference validator from worker orchestration to remove dependency cycles.
- Updated dependencies

  - @neurodesk/webapp-components@0.12.1

- Preserve original operation failures while draining GPU error scopes and reject failed DICOM field fallback tasks without hanging. Resolve correctness findings with switch scopes, safe own-property checks, equivalent regular expressions and documented optional cleanup/cache behavior. Surface actionable release, filesystem and schema preload failures; retain scientific literals and arithmetic.

- Updated dependencies

  - @neurodesk/webapp-components@0.12.2

- Declare workspace dependencies without expanding SYNcro portable runtime installations. Mark dicompare type imports explicitly and separate the unchanged NeSVoR reference validator from worker orchestration to remove dependency cycles.

  - @neurodesk/webapp-components@0.12.1

- Updated dependencies
  - @neurodesk/webapp-components@0.12.1

## 0.14.20261009

### Patch Changes

- 777c39f: State what dicompare actually requests in Privacy: on the website, the Pyodide runtime from cdn.jsdelivr.net, Python packages from PyPI, and Cloudflare Web Analytics page views, none carrying data from your files; the desktop and Standalone versions make none of these requests. Previously the app's own Privacy text said it used no analytics or external services.
- Updated dependencies [66bf9e9]
- Updated dependencies [501ea0c]

  - @neurodesk/webapp-components@0.12.0

- 777c39f: State what dicompare actually requests in Privacy: on the website, the Pyodide runtime from cdn.jsdelivr.net, Python packages from PyPI, and Cloudflare Web Analytics page views, none carrying data from your files; the desktop and Standalone versions make none of these requests. Previously the app's own Privacy text said it used no analytics or external services.

- Updated dependencies [66bf9e9]

- Updated dependencies [501ea0c]
  - @neurodesk/webapp-components@0.12.0

## 0.14.20261007

### Patch Changes

- 118632c: Merge upstream astewartau/dicompare-web f0462e2..7c56841 (upstream 0.11.1 to 0.15.3):

  - Runs the dicompare Python package 0.11.1 (was 0.6.0) with the patched pydicom 2.4.5 it requires; the offline bundle ships both wheels.
  - Validation rules use dicompare's `ctx` rule API and can declare parameters, which the rule table and editor show and edit.
  - Field constraints have a severity (fail, or warn as reference only), notes, graded pass/warn/fail ranges set on a number-line editor, and custom messages; tables and printed reports show them.
  - The field picker reads dicompare's canonical field registry, including derived fields, and offers enumerated values.
  - Schema lint hints, a production-faithful rule test harness, and confirmation of custom schema uploads in the Schema Library.
  - New library schemas (HC-ChiSep, Axon diameter mapping, Protocols for DWI analysis); the validation-function library was rebuilt and existing schemas revised (tolerances, reference-only SAR/dB/dt).
  - The worker rejects requests after five minutes of silence and recovers from a crashed worker; dialogs share one accessible modal with focus trapping; tooltips render above sticky table headers.

- Updated dependencies [22aa4bf]
  - @neurodesk/webapp-components@0.11.1
- Updated dependencies
  - @neurodesk/webapp-components@0.11.0
- Updated dependencies [70f2770]

  - @neurodesk/webapp-components@0.10.2

- Updated dependencies [22aa4bf]

  - @neurodesk/webapp-components@0.11.1

- Updated dependencies

  - @neurodesk/webapp-components@0.11.0

- Updated dependencies [70f2770]
  - @neurodesk/webapp-components@0.10.2

## 0.14.20261004

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.10.1
- Updated dependencies [0204fe1]
- Updated dependencies [ec85a09]
  - @neurodesk/webapp-components@0.10.0
- Updated dependencies

  - @neurodesk/webapp-components@0.9.0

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

## 0.14.20261003

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.8.0

## 0.14.20260930

### Patch Changes

- Updated dependencies
- Updated dependencies

  - @neurodesk/webapp-components@0.7.0

- Updated dependencies

  - @neurodesk/webapp-components@0.6.2

- Updated dependencies

  - @neurodesk/webapp-components@0.7.0

  - @neurodesk/webapp-components@0.7.0

## 0.14.20260929

### Patch Changes

- Run DICOMpare's unit tests and Playwright workflows with their respective runners. Build each app before its browser CI checks so clean runners receive the generated scientific runtimes and contracts required by automation.

## 0.14.20260928

### Patch Changes

- ccece98: Keep populated reference and test-data controls from overlapping on narrow screens.

- Updated dependencies

  - @neurodesk/webapp-components@0.6.1

- 93381e8: Every app now opens on its workspace and shows live status only in the bottom bar: a short message, a progress bar, elapsed time and a cancel × that appears while a run can be cancelled. Start pages, landing overlays and welcome modals are gone, and their copy moved to About. Every app has a technical log below the viewer that starts collapsed. Sidebar help longer than 90 characters moved into info tooltips or About, and each sidebar has one primary action. `ProgressManager` now drives the design-system footer, including the elapsed counter and the cancel button.

  The shared example selector shows one short line once an example loads; the description and expected result moved to a tooltip beside the Example label. NiiMath gained the shared layout tabs and About dialog and no longer ships app CSS.

- Updated dependencies
- Updated dependencies [93381e8]
- Updated dependencies [93381e8]

  - @neurodesk/webapp-components@0.6.0

- Updated dependencies

- Updated dependencies [93381e8]

  - @neurodesk/webapp-components@0.6.0

  - @neurodesk/webapp-components@0.6.1

### Minor Changes

- Expose typed operations across the application catalog, including multiple inputs, DICOM series selection, variable artifacts and viewer workflows. Share awaited processing and cancellation between each app and its agent adapter. Publish verified result reports and scientific provenance.

  Add bounded desktop viewer sessions and MCP controls using public viewer APIs. Native SynthSeg now reports per-label counts and physical volumes. Include real-model CPU checks and a Mac runner for Metal, WebGPU and buffer-planning evidence without raising the validated SynthSeg limit.

## 0.13.20260928

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.5.0

## 0.13.20260924

### Patch Changes

- Updated dependencies [39a9ea5]
  - @neurodesk/webapp-components@0.4.5

## 0.13.20260923

### Patch Changes

- 3e6b9a7: Add a Support action to the shared application bar, so every webapp offers one
  route to the maintainers. It opens a GitHub issue on the monorepo that is
  already filled in: the app and its build, the browser, the window size, whether
  WebGPU and cross-origin isolation are available, and headings that ask for
  reproduction steps or, for a feature suggestion, what the app should do instead.
  The prefilled page address keeps only origin and path, because app state in a
  query or fragment can name a user's own files.

## 0.13.20260920

### Patch Changes

- Updated dependencies [4959500]

  - @neurodesk/webapp-components@0.4.4

- Updated dependencies

  - @neurodesk/webapp-components@0.4.3

- Updated dependencies

  - @neurodesk/webapp-components@0.4.2

- Updated dependencies [4959500]

  - @neurodesk/webapp-components@0.4.4

  - @neurodesk/webapp-components@0.4.3

## 0.13.20260918

### Patch Changes

- Updated dependencies

  - @neurodesk/webapp-components@0.3.1
  - @neurodesk/webapp-components@0.4.1

- Replace shared UI builders with light-DOM custom elements for consoles, file fields, result lists, viewer toolbars and example selectors. Migrate app callers, isolate control IDs and upload scopes, and preserve state while cleaning up listeners and cancelled downloads across component removal.
- Updated dependencies

  - @neurodesk/webapp-components@0.4.0

- Replace shared UI builders with light-DOM custom elements for consoles, file fields, result lists, viewer toolbars and example selectors. Migrate app callers, isolate control IDs and upload scopes, and preserve state while cleaning up listeners and cancelled downloads across component removal.

- Updated dependencies
  - @neurodesk/webapp-components@0.4.0

## 0.13.20260916

### Patch Changes

- Standardize example selection across the app catalog with complete scientific input bundles, shared cancellation and retry, and explicit processing. Add missing examples, curate existing datasets, fix QSMbly retry and TopoFit cancellation, and require example manifests and browser coverage for every app and the generator.
- Updated dependencies

  - @neurodesk/webapp-components@0.3.0

- Standardize example selection across the app catalog with complete scientific input bundles, shared cancellation and retry, and explicit processing. Add missing examples, curate existing datasets, fix QSMbly retry and TopoFit cancellation, and require example manifests and browser coverage for every app and the generator.

- Updated dependencies
  - @neurodesk/webapp-components@0.3.0

## 0.13.20260915

### Minor Changes

- Add a shared Standalone action and offline desktop packaging with included, checksum-verified models and runtime dependencies. Remove the lightNIIng topbar link while retaining its About statement.

## 0.12.20260910

### Minor Changes

- Release the complete application catalog after integrating BrowserQC, dwi2trx and SynthSeg. Preserve shared interface behavior and publish bundles with synchronized date versions.

## 0.11.20260910

### Changes

- Adopt MAJOR.MINOR.YYYYMMDD versioning, link every app to the lightNIIng ecosystem (lightniing.org) from the app bar and About dialog, and keep build scratch files off the shared /tmp volume.

## 0.11.9

### Patch Changes

- Apply the shared design system and the registry-driven About and Cite dialogs. Every app now states that it is developed and hosted by the Neurodesk team, lists the packages under the hood, names the lightning.org ecosystem, and cites one paper per implemented method plus the Neurodesk platform paper. SynthSR, SYNcro, Deface, BrowserQC and NiiMath use the shared workspace vocabulary (compact sections, one scan picker, shared toolbar, status bar and dialogs).

## 0.11.8

### Patch Changes

- cd790d5: Finish shared imaging convergence by centralizing worker sessions, input handling, app-specific controllers, workspace styles, and runtime clients. Strengthen shell contracts and regression coverage.

## 0.11.7

### Patch Changes

- 5560336: Consolidate imaging workers, pipeline execution, viewer behavior, NIfTI serialization, runtime wrappers, shared styling, and hosted shell controls. Fix CALMaR analysis startup and layout, and remove horizontal overflow from Deface controls.

## 0.11.6

### Patch Changes

- 46be48e: Add a persistent light and dark theme switch to the webapp catalog and every hosted or standalone webapp bundle.

## 0.11.5

### Patch Changes

- Standardize the Neurodesk app shell and add DNT/GPC-respecting page-view analytics with aggregate per-app usage statistics.

## 0.11.4

### Patch Changes

- Align the application interfaces with the Neurodesk design system and point app source links at the webapps monorepo.

## 0.11.3

### Patch Changes

- 4a4dd72: Apply the Neurodesk designer-guide theme to hosted and standalone webapp bundles.
