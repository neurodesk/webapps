# @neurodesk/hmc

## 0.7.20261220

### Patch Changes

- @neurodesk/dwi2trx@0.11.20261220

## 0.7.20261219

### Minor Changes

- Add Wave-4 MRI scanner console bindings (`scanner.json` + CLI `--report`) for `calmar`, `niimath`, `topofit`, and `vesselcharter`, and fix single-series `input.4d-dwi` scanner descriptors for `dwi2trx`, `hmc`, and `noddi` so all 32 scanner apps install cleanly in Philips PRIDE v0.3.1 and GE SIGNAWorks v0.2.1.

### Patch Changes

- Updated dependencies
  - @neurodesk/dwi2trx@0.11.20261219

## 0.6.20261219

### Minor Changes

- 5f9182d: Add `scanner.json` bindings and `--report <file>` support to six more MRI portable CLIs (Wave 3: `brain2print`, `browserqc`, `dwi2trx`, `easy-mp2rage`, `hmc`, `noddi`) for zero-rebuild deployment on Philips PRIDE and GE SIGNAWorks scanner consoles.

### Patch Changes

- Updated dependencies [5f9182d]
  - @neurodesk/dwi2trx@0.10.20261219

## 0.5.20261212

### Patch Changes

- @neurodesk/dwi2trx@0.9.20261212

## 0.5.20261124

### Minor Changes

- f316dac: Migrate every MindGrab/MindMap/MindSnap app, package and Node driver from the preview `@brainchop/mindgrab` releases (`0.1.20260813`, `0.1.20260925`, `0.1.20261008`) to `@brainchop/core@1.0.0`.

  - Replaces `-gpu.wasm` binaries with `@brainchop/core`'s pure-JS WebGPU V4 runtime (`models/*.bin`, optional `shader-f16` with `f32` fallback, automatic `LowMem128` + paced Z-chunking), alongside updated WebGL2 (`glGetError` / `isContextLost()` checks) and threaded CPU WASM fallbacks.
  - Picks up explicit `inference-failed` errors on empty masks or degenerate segmentations, MindMap-18 v4.0 Gold, MindSnap-104 v4.0 Gold, MindMap-Fast v3.5 (`16chan18cls` alias), and coil-flare-safe conform (`f_high = 0.98`).
  - Unifies all shared MindGrab WASM binaries under `_runtime/mindgrab/1.0.0/` (`mindgrab-wasm-1-0-0`), strips duplicate bundled MindGrab weights/WASM from `ants`, `fireants`, `greedy`, `brain2print`, and `fastprep`, updates `brainchop-mindgrab` CLI options (`-v`/`--version`, `--no-turbo`), updates package/repository links to `neuroneural/brainchop-core`, and re-records all Chromium CPU validation baselines (MindGrab FreeSurfer SynthSeg Dice 0.9799).

### Patch Changes

- Updated dependencies [f316dac]
- Updated dependencies [01e85d7]
- Updated dependencies [dce0e7f]
- Updated dependencies [3364bea]
- Updated dependencies [94d6e09]
  - @neurodesk/node-drivers@0.4.0
  - @neurodesk/dwi2trx@0.9.20261124
  - @neurodesk/webapp-components@0.29.0

## 0.4.20261119

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/dwi2trx@0.8.20261119

## 0.4.20261113

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/dwi2trx@0.8.20261113
- @neurodesk/dwi2trx@0.8.20261113

## 0.4.20261112

### Patch Changes

- @neurodesk/dwi2trx@0.8.20261112

## 0.4.20261111

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0
  - @neurodesk/dwi2trx@0.8.20261111

## 0.4.20261109

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0
  - @neurodesk/dwi2trx@0.8.20261109

## 0.4.20261108

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0
  - @neurodesk/dwi2trx@0.8.20261108

## 0.4.20261104

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0
  - @neurodesk/dwi2trx@0.8.20261104

## 0.4.20261103

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
  - @neurodesk/dwi2trx@0.8.20261103
- Updated dependencies [8e9346d]
- Updated dependencies [1def103]
- Updated dependencies [239dedd]
- Updated dependencies [71881c8]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/hmc-registration@0.5.0
  - @neurodesk/node-drivers@0.3.2
  - @neurodesk/dwi2trx@0.8.20261103

## 0.4.20261031

### Patch Changes

- Updated dependencies [f860d91]
- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/hmc-registration@0.4.0
  - @neurodesk/webapp-components@0.22.3
  - @neurodesk/node-drivers@0.3.1
  - @neurodesk/dwi2trx@0.8.20261031

## 0.4.20261029

### Patch Changes

- 72861b0: Refuse inputs the motion model cannot hold, with a clear message, instead of failing with "unreachable": a series is checked when it loads (decoded size and DWI volume count), again for the selected model before automatic masking, and with the brain mask before the run. The estimate counts initialisation's whole-grid arrays and the GP prediction's buffers, is measured on the estimator's 1 GiB WebAssembly memory and is shared with the `hmc` command line.
- Updated dependencies [f1ac9b2]
- Updated dependencies [ac283dd]
  - @neurodesk/hmc-registration@0.3.1
  - @neurodesk/dwi2trx@0.8.20261029

## 0.4.20261027

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
  - @neurodesk/dwi2trx@0.8.20261027
- Updated dependencies
  - @neurodesk/webapp-components@0.22.1
  - @neurodesk/dwi2trx@0.8.20261027

## 0.4.20261025

### Patch Changes

- @neurodesk/dwi2trx@0.8.20261025
- Updated dependencies [3226bb7]
  - @neurodesk/hmc-registration@0.3.0
- @neurodesk/dwi2trx@0.8.20261025
- @neurodesk/dwi2trx@0.8.20261025
- ab5824c: Default the app, automation and command line to two registration workers based on the completed GP benchmark. Keep explicit worker overrides and the same default for both estimators.

## 0.4.20261024

### Minor Changes

- 328cb77: Add a browser workspace and Node command line for GP and trivial diffusion head-motion correction, with pinned CPU brain masking, explicit worker controls, BIDS derivatives and effective-mask provenance. Verify the hosts against actual production-browser reference outputs.

### Patch Changes

- @neurodesk/dwi2trx@0.8.20261024
- ecaf40a: Release copied text and transform result buffers with the NiFreeze model so repeated full-volume GP runs can reuse the bounded WebAssembly heap without fragmentation. Preserve all scientific output values and the production heap limit.
  - @neurodesk/dwi2trx@0.8.20261024
- Updated dependencies
  - @neurodesk/webapp-components@0.21.1
  - @neurodesk/dwi2trx@0.8.20261024
- 14d97d8: Reject registration tasks cancelled while their inputs are prepared, without posting to terminated workers or leaving the caller waiting. Preserve benchmark trial receipts and support validated resume with matching runtime sources, inputs, settings and machine identity.
- Updated dependencies [328cb77]
- Updated dependencies [25f296e]
  - @neurodesk/webapp-components@0.20.1
  - @neurodesk/dwi2trx@0.8.20261024

## 0.3.3

### Patch Changes

- Add isolated Node and Chromium estimator measurement tools with pinned inputs, completed-work checks, scientific output hashes and process memory sampling. Document correctness preflights and the pending performance matrix without changing worker defaults or scientific acceptance gates.

## 0.3.2

### Patch Changes

- a028e96: Add `@neurodesk/webapp-components/file-io/bids-derivatives`: one module for the BIDS-derivative names (`splitName`, `sourceStem`, `outputNames(fileName, desc)`, `maskName`), the derivative sidecar (`derivativeSidecar(sidecar, description)`, `sidecarText`) and `gzipFile` of the DWI apps. degibbs, dwidenoise, n4, noddi and hmc use it in place of their own copies. Every output name and every file byte stays the same.
- Updated dependencies [14a8b29]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [e2476e7]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.20.0
  - @neurodesk/hmc-registration@0.2.1

## 0.3.1

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.19.3

## 0.3.0

### Minor Changes

- Add the NiFreeze trivial and GP estimator loops using the existing Rust model, mask, median and registration-argument ports. Preserve in-place clipping and explicit visit order, prepare targets lazily, and add a pinned full-reference Node validation harness that retains the required Q53 gate.

## 0.2.4

### Patch Changes

- Updated dependencies [bd5f3a8, 0066f60]
  - @neurodesk/webapp-components@0.22.0

## 0.2.3

### Patch Changes

- a028e96: Add `@neurodesk/webapp-components/file-io/bids-derivatives`: one module for the BIDS-derivative names (`splitName`, `sourceStem`, `outputNames(fileName, desc)`, `maskName`), the derivative sidecar (`derivativeSidecar(sidecar, description)`, `sidecarText`) and `gzipFile` of the DWI apps. degibbs, dwidenoise, n4, noddi and hmc use it in place of their own copies. Every output name and every file byte stays the same.
- Updated dependencies [941884c]
- Updated dependencies [a028e96]
- Updated dependencies [650ce5f]
- Updated dependencies [343c256]
- Updated dependencies [e2476e7]
- Updated dependencies [941884c]
  - @neurodesk/webapp-components@0.21.0
  - @neurodesk/hmc-registration@0.2.1

## 0.2.2

### Patch Changes

- Updated dependencies [3a7e5bb]
- Updated dependencies [72cbb8d]
  - @neurodesk/webapp-components@0.20.0
- Updated dependencies
  - @neurodesk/webapp-components@0.19.2

## 0.2.1

### Patch Changes

- Updated dependencies [3fc9cf2]
  - @neurodesk/webapp-components@0.19.1

## 0.2.0

### Minor Changes

- f74f2ae: Add the `@neurodesk/hmc` package for DWI head-motion correction. It runs a pool of `@neurodesk/hmc-registration` kernels (Web Workers in a browser, worker threads in Node; the caller sets the count), cancels through an `AbortSignal` (the workers are terminated), reports progress per volume and stage, resamples the series once with the per-volume transforms (`--apply` with `BSpline`, order 3, the closest interpolator to NiFreeze's SciPy cubic spline), and writes the BIDS-derivative outputs: `*_desc-hmc_dwi.nii.gz` with the b0 volumes kept, `.bval`, `.bvec`, `*_desc-hmc_motion.tsv`, a JSON sidecar and one ITK `.mat` per volume. The committed `src/hmc.wasm` is the WebAssembly build of the `hmc` crate (`exes/dwi/hmc-wasm`): `.mat` files, motion parameters and the TSV, b-vector rotation by the NiFreeze and SHORELine rules, and NiFreeze's `advanced_clip` with its in-place state.
