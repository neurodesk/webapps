# dwicorrect

## 0.3.20261230

### Patch Changes

- f228c74: - **NiiMath:** Always run commands on the loaded source volume with overlay off, and fail with a missing-operand message instead of reusing the input image.
  - **Degibbs:** Replace non-finite voxels with 0 during 2D FFT ringing removal (warning on non-finite voxels and any entirely non-finite frames in the status, log, and sidecar) and refuse images with no finite voxels.
  - **SYNcro:** Clear the previous patient's lesion map, pathological scan, and CT flag when replacing or clearing the primary scan.
  - **HMC:** Rotate FSL b-vectors with unit direction cosines, x-flip for `det(affine) > 0`, and unit renormalisation for RAS and anisotropic series.
  - **NODDI:** Cluster b-values within 50 s/mm² so single-shell acquisitions jittered around multiples of 50 (e.g. 745/750/755) disable NODDI.
  - **ME-ICA:** Clear the previous brain mask on new echoes, show active masks in the summary, and warn on millisecond or mixed-unit sidecar `EchoTime`.
  - **DWI Correct:** Report ignored extra images with their grid-offset reason and warn on post-correction within-shell volume misalignment.
  - **SDC:** Report orientation offset and corner displacement when reverse-PE images share matrix size but have different affines.
  - **fastprep:** Allow BIDS anatomical images without a JSON sidecar while still requiring sidecars for `bold`, `phasediff`, and `epi`.
- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [769d02d]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [a72c04c]
- Updated dependencies [a7ab259]
- Updated dependencies [0bc3260]
- Updated dependencies [f228c74]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [a48f3eb]
- Updated dependencies [b08a944]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [dd6faf3]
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
  - @neurodesk/runtime-support@0.11.0
  - @neurodesk/shoreline@0.3.0
  - @neurodesk/sdc@0.9.20261230

## 0.3.20261225

### Patch Changes

- Updated dependencies
  - @neurodesk/sdc@0.9.20261225
- Fix shared workspace input previews, table/chart readability, contrast formatting, NIfTI display scaling, and publisher example caching:

  - Preserve the primary scan and example parameters only when clearing an optional companion input (while still resetting sample files and settings on personal uploads or clearing required inputs), keep the live input preview visible while an analysis is running, and add an "Input preview" choice to the result selector after completion without invalidating downloads.
  - Lazily load TIFF decoding to render `.tif`/`.tiff` single-page, multi-page, and multi-file stacks before running without bundling `geotiff` into non-TIFF apps; pick the first non-empty frame for 4D integer label-map previews instead of averaging across time; choose noise-thresholded mid-volume slices in `bestNonEmptySlice()`; compute robust 1st–99th percentile `displayMin`/`displayMax` and non-empty initial slices in `imageResult()`.
  - Plot strictly monotonic numeric line labels at true numeric x-coordinates, deduplicate repeated x-axis tick labels in grouped bar charts, and right-align numeric `<th>` column headers alongside numeric `<td>` cells.
  - Widen `.nd-contrast-input` so 5+ character W/L values do not clip, allow wide `.nd-report-stack` tables to use full viewer width and scroll cleanly while keeping prose/lists/grids capped at 760px, allow `.nd-stat-card` values to wrap without overflow, and increase horizontal padding (`--nd-space-xs` to `--nd-space-sm`) and word wrapping (`overflow-wrap: break-word` inside `.nd-table-scroll`) on shared `.nd-data-table` cells across all apps.
  - Normalize `-0` to `0` in `formatIntensity()`, add opt-in `calMax: "robust"` (98th non-zero percentile) in `NiftiUtils` for `dwicorrect`'s preview volume while keeping exact raw-max default `cal_max` for byte-reproducible reference baselines, and speed up and cache verified `publisherExample` extractions (including `halleBoneFraction`).

- Updated dependencies [eddfa77]
- Updated dependencies [4b9b3de]
  - @neurodesk/sdc@0.9.20261225

## 0.3.20261220

### Patch Changes

- @neurodesk/sdc@0.8.20261220

## 0.3.20261219

### Minor Changes

- Enable the shared responsive inline viewer contrast controls (Min/Max, W/L, Auto, Reset, and time-sliced background refinement) across 53 NiiVue webapps.

### Patch Changes

- @neurodesk/sdc@0.7.20261219
- Add a BSD-3-Clause dipy OLS fibre-direction option (`directionFit: "ols"`) to `@neurodesk/noddi` (matching dipy `TensorModel(fit_method="OLS")`, while keeping `"wls"` as the default for AMICO 1.5.4 compatibility).

  Fix `dwi-shoreline` post-estimation shell alignment (PEAS) to evaluate mutual information on the interior brain mask (`domain.mask`) instead of the 3-voxel dilated domain (eliminating a boundary `NaN → 0` cliff), and add an opt-in `--peas_pe` flag (`Options::peas_pe_only`) that restricts PEAS to PE-axis translation when interspersed `b0` volumes already anchor 6-DOF head motion across a uniform-polarity shell.

  - @neurodesk/sdc@0.7.20261219

- - Add app-level `LICENSE` and `NOTICE` files for `zarro`, `disconnectome` (including HCP1065 CC BY-SA 4.0 and WU-Minn HCP acknowledgment terms), `me-ica`, `dwicorrect`, and `fastprep`, and commit the accompanying GPL-3.0 text beside `apps/spinalcordtoolbox/vendor/sct/LICENSE`.
  - Automatically stage app, non-MIT workspace dependency, runtime npm dependency, and copyleft corresponding-source license/notice files into composite sites, desktop suites, and standalone release ZIPs, backed by automated license consistency contract tests.
- Updated dependencies
  - @neurodesk/sdc@0.7.20261219

## 0.2.20261212

### Patch Changes

- @neurodesk/sdc@0.6.20261212

## 0.2.20261124

### Minor Changes

- f316dac: Migrate every MindGrab/MindMap/MindSnap app, package and Node driver from the preview `@brainchop/mindgrab` releases (`0.1.20260813`, `0.1.20260925`, `0.1.20261008`) to `@brainchop/core@1.0.0`.

  - Replaces `-gpu.wasm` binaries with `@brainchop/core`'s pure-JS WebGPU V4 runtime (`models/*.bin`, optional `shader-f16` with `f32` fallback, automatic `LowMem128` + paced Z-chunking), alongside updated WebGL2 (`glGetError` / `isContextLost()` checks) and threaded CPU WASM fallbacks.
  - Picks up explicit `inference-failed` errors on empty masks or degenerate segmentations, MindMap-18 v4.0 Gold, MindSnap-104 v4.0 Gold, MindMap-Fast v3.5 (`16chan18cls` alias), and coil-flare-safe conform (`f_high = 0.98`).
  - Unifies all shared MindGrab WASM binaries under `_runtime/mindgrab/1.0.0/` (`mindgrab-wasm-1-0-0`), strips duplicate bundled MindGrab weights/WASM from `ants`, `fireants`, `greedy`, `brain2print`, and `fastprep`, updates `brainchop-mindgrab` CLI options (`-v`/`--version`, `--no-turbo`), updates package/repository links to `neuroneural/brainchop-core`, and re-records all Chromium CPU validation baselines (MindGrab FreeSurfer SynthSeg Dice 0.9799).

### Patch Changes

- 94d6e09: In a browser that offers WebMCP, every app registers tools with the browser's built-in AI agent. The agent can read what the app does, load any of its examples, use the files you already opened or ask you to choose others, run any operation and wait for its report, run it again with other settings without asking for the files again, move and restyle the viewer, and save an output of the run it names. When it needs a decision, it asks you in a dialog that says an AI agent is asking, and closing the dialog declines. It uses files you opened in the app only after you confirm them in a dialog that lists them. It loads data from a web address only after you allow that address, the viewer gets that one file and not a redirect, and for a ZARRo store the dialog names the store's address, under which ZARRo then reads without following a redirect. It changes only how the viewer shows images, never their data or position, it never removes what the viewer shows unless the dialog says so, and it cannot capture the viewer or save images from it. When you use the page yourself, a request the agent already started does nothing more, and before it uses its files or the results of its latest run again it asks you in one dialog that names them and what that run was given, its files and the address it read; declining releases them. A dialog names what it asks about as it is when it opens, and if that changes before you allow it, it shows the change in place and asks again; loading the same example again is no change, and on the third change the dialog closes as declined. Escape, the close button and a click beside the dialog all decline, also after it showed a change. After you allow it, the agent gets that run's report and outputs exactly as the run ended, even if the page shows other results by then. Opening other files, picking an example or a handoff releases them at once, so it never runs on or reports an earlier examination by mistake. It can read what the viewer shows at any time, as you see it. Each app's Privacy dialog says what such an agent can read and do. Browsers without WebMCP load none of this. No browser enables WebMCP by default yet: Chrome offers it behind a testing flag, and each catalogue can hold an origin trial token for its host.

  Automation contracts can mark a parameter `required: true`. Easy MP2RAGE's acquisition values, QSMbly's echo times and field strength and micro-sam's prompts are now required, and the desktop contract schema and NeuroFlow tools accept and publish the mark.

- Updated dependencies [f316dac]
- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/runtime-support@0.10.0
  - @neurodesk/sdc@0.6.20261124
  - @neurodesk/webapp-components@0.29.0

## 0.1.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/runtime-support@0.9.27
  - @neurodesk/sdc@0.5.20261119

## 0.1.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
- Updated dependencies [9312d3a]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/runtime-support@0.9.26
  - @neurodesk/sdc@0.5.20261113
- @neurodesk/sdc@0.5.20261113

## 0.1.20261112

### Patch Changes

- @neurodesk/sdc@0.5.20261112

## 0.1.20261111

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0
  - @neurodesk/runtime-support@0.9.25
  - @neurodesk/sdc@0.5.20261111

## 0.1.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0
  - @neurodesk/runtime-support@0.9.24
  - @neurodesk/sdc@0.5.20261109

## 0.1.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0
  - @neurodesk/runtime-support@0.9.23
  - @neurodesk/sdc@0.5.20261108

## 0.1.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0
  - @neurodesk/runtime-support@0.9.22
  - @neurodesk/sdc@0.5.20261104

## 0.1.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
  - @neurodesk/sdc@0.5.20261103
  - @neurodesk/runtime-support@0.9.21
- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
- Updated dependencies [9868d87]
- Updated dependencies [71881c8]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/sdc@0.4.20261103
  - @neurodesk/runtime-support@0.9.20

## 0.1.20261031

### Patch Changes

- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/runtime-support@0.9.19
  - @neurodesk/webapp-components@0.22.3
  - @neurodesk/sdc@0.3.20261031

## 0.1.20261029

### Patch Changes

- @neurodesk/sdc@0.3.20261029

## 0.1.20261027

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
  - @neurodesk/runtime-support@0.9.18
  - @neurodesk/sdc@0.3.20261027
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1
  - @neurodesk/runtime-support@0.9.17
  - @neurodesk/sdc@0.3.20261027

## 0.1.20261025

### Patch Changes

- Updated dependencies [74b9c63]
- Updated dependencies [4bc35f7]
  - @neurodesk/runtime-support@0.9.16
  - @neurodesk/sdc@0.3.20261025
- Updated dependencies [99037b6]
  - @neurodesk/runtime-support@0.9.15
  - @neurodesk/sdc@0.2.20261025

## 0.1.20261024

### Minor Changes

- 3fc9cf2: DWI Correct is a new app that corrects a diffusion MRI series in the browser, as FSL eddy does: head motion, eddy-current distortion, susceptibility distortion and slices that lost signal are estimated together, and each volume is resampled once with Jacobian modulation. Drop the series with its bval, bvec and JSON sidecar, as loose files or a BIDS folder, with an optional reverse phase-encoding b0, topup `_fieldcoef` image or field map in Hz. Each volume is registered to a prediction from the others (3dSHORE for 72 or more diffusion-weighted volumes, else a Gaussian process); slices far below their prediction are replaced, tested as single slices and as multiband groups. The field comes from the reverse-PE b0 through the SDC app's PyHySCO port and the brain mask from MindGrab. The outputs are BIDS derivatives: the corrected series with its bval, rotated bvec and sidecar, the movement and outliers per volume, the mask, the field, a before/after GIF and the log. The example is OpenNeuro ds006676 sub-001 (CC0), a multiband 3 series of 141 volumes with a PA b0.

  `@neurodesk/shoreline` holds the threaded and single-threaded WebAssembly builds of `exes/dwi/shoreline`, the Rust command line that the app runs on files held in memory. It is implemented from the eddy papers without FSL code.

  `@neurodesk/webapp-components`: numeric table cells do not wrap; a wide table scrolls instead. `parseNiftiHeader` gives the header's `intentCode`. `assertImageValues` refuses an image with NaN or infinite values, or with one value in every voxel, and names it in the message. The imaging workspace has `.nd-viewer-image`, an image shown in place of the viewer canvas, and `.nd-file-info-lines`, file information with one item per line and `.nd-file-info-gap` before a group.

### Patch Changes

- Updated dependencies [bd5f3a8, 0066f60]
  - @neurodesk/webapp-components@0.22.0
  - @neurodesk/runtime-support@0.9.12
  - @neurodesk/sdc@0.2.20261024
- Updated dependencies [941884c]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.21.0
  - @neurodesk/runtime-support@0.9.11
  - @neurodesk/sdc@0.2.20261024
- Updated dependencies [3a7e5bb]
- Updated dependencies [72cbb8d]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/runtime-support@0.9.10
  - @neurodesk/sdc@0.2.20261024
- Updated dependencies [3fc9cf2]
  - @neurodesk/shoreline@0.2.0
  - @neurodesk/webapp-components@0.19.1
  - @neurodesk/runtime-support@0.9.9
  - @neurodesk/sdc@0.2.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.21.1
  - @neurodesk/runtime-support@0.9.14
  - @neurodesk/sdc@0.2.20261024
- Updated dependencies [328cb77]
  - @neurodesk/webapp-components@0.20.1
  - @neurodesk/runtime-support@0.9.13
  - @neurodesk/sdc@0.2.20261024
- @neurodesk/sdc@0.2.20261024
- Updated dependencies
  - @neurodesk/sdc@0.2.20261024
- Updated dependencies [14a8b29]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/runtime-support@0.9.12
  - @neurodesk/sdc@0.2.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.19.3
  - @neurodesk/runtime-support@0.9.11
  - @neurodesk/sdc@0.2.20261024
- Pair acquisition JSON and gradient inputs by automation role so metadata survives diffusion pipelines. Split DWI Correct and SDC inputs into single-image roles, require explicit acquisition values for automated correction, and expose correction settings. Export a corrected mean-b0 image for downstream brain masks. Use a generic single-volume error for shared image readers.
- Generate artifact format qualifiers from MIME types and gradient roles, and preserve explicit artifact encodings. Keep gradient input formats in contract metadata until NeuroFlow gains inspectors. Type DWI brain masks as masks so pipeline bindings reject scalar images.
- Updated dependencies
  - @neurodesk/webapp-components@0.19.2
  - @neurodesk/runtime-support@0.9.10
  - @neurodesk/sdc@0.2.20261024
