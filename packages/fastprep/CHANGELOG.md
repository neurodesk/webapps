# @neurodesk/fastprep

## 0.3.7

### Patch Changes

- Updated dependencies
  - @neurodesk/sdc@0.9.20261225

## 0.3.6

### Patch Changes

- Updated dependencies [eddfa77]
- Updated dependencies [4b9b3de]
  - @neurodesk/sdc@0.9.20261225

## 0.3.5

### Patch Changes

- @neurodesk/sdc@0.8.20261220

## 0.3.4

### Patch Changes

- @neurodesk/sdc@0.7.20261219

## 0.3.3

### Patch Changes

- @neurodesk/sdc@0.7.20261219

## 0.3.2

### Patch Changes

- SYNcro's pipeline is one Rust core (`exes/syncro`) for the web app and the standalone command. The standalone `syncro` runs native SynthSR, MindGrab (the public BrainChop Core 1.0.0 release binaries, the version the web app uses), greedy-rs and niimath (ANTs SyN from an installed ANTs with `--normalization ants`), with no Node runtime and no model download; `--threads` caps every tool and `--device` chooses where SynthSR and MindGrab run. On a 1 mm T1 with a TRACE scan and lesion it takes 17 s (ANTs 22 s), against 91 s (108 s) for the Node command. The web app runs the same core as WebAssembly and gives the same commands; its outputs agree with the native command's within the release-check tolerances. SynthStrip is no longer part of SYNcro: MindGrab is its brain extractor, with a new MindGrab device setting (automatic or CPU). `--brain-extractor`, `--cache-dir`, `--offline` and `download-models` are removed. fastprep's browser drivers move to the shared `@neurodesk/pipeline-drivers`; the registration kernel exposes its raw argv entry for them.

  The standalone release builds Greedy from the same checkout as the browser and retains the notarized macOS
  installer and Windows signing support. The browser keeps the verified MNI template separate from uploads
  and accepts qform-only NIfTI-2 scans, including 180-degree rotations.

  The Linux archive targets Ubuntu 24.04 and compatible distributions. The CLI reports a tool's launch error
  during self-check, including missing system libraries.

- Updated dependencies
  - @neurodesk/sdc@0.7.20261219

## 0.3.1

### Patch Changes

- @neurodesk/sdc@0.6.20261212

## 0.3.0

### Minor Changes

- f316dac: Migrate every MindGrab/MindMap/MindSnap app, package and Node driver from the preview `@brainchop/mindgrab` releases (`0.1.20260813`, `0.1.20260925`, `0.1.20261008`) to `@brainchop/core@1.0.0`.

  - Replaces `-gpu.wasm` binaries with `@brainchop/core`'s pure-JS WebGPU V4 runtime (`models/*.bin`, optional `shader-f16` with `f32` fallback, automatic `LowMem128` + paced Z-chunking), alongside updated WebGL2 (`glGetError` / `isContextLost()` checks) and threaded CPU WASM fallbacks.
  - Picks up explicit `inference-failed` errors on empty masks or degenerate segmentations, MindMap-18 v4.0 Gold, MindSnap-104 v4.0 Gold, MindMap-Fast v3.5 (`16chan18cls` alias), and coil-flare-safe conform (`f_high = 0.98`).
  - Unifies all shared MindGrab WASM binaries under `_runtime/mindgrab/1.0.0/` (`mindgrab-wasm-1-0-0`), strips duplicate bundled MindGrab weights/WASM from `ants`, `fireants`, `greedy`, `brain2print`, and `fastprep`, updates `brainchop-mindgrab` CLI options (`-v`/`--version`, `--no-turbo`), updates package/repository links to `neuroneural/brainchop-core`, and re-records all Chromium CPU validation baselines (MindGrab FreeSurfer SynthSeg Dice 0.9799).

### Patch Changes

- Updated dependencies [f316dac]
- Updated dependencies [dce0e7f]
- Updated dependencies [94d6e09]
  - @neurodesk/sdc@0.6.20261124
  - @neurodesk/webapp-components@0.29.0

## 0.2.19

### Patch Changes

- Updated dependencies [3db69e4]
  - @neurodesk/webapp-components@0.28.1
  - @neurodesk/sdc@0.5.20261119

## 0.2.18

### Patch Changes

- Updated dependencies [3ae3eb4]
- Updated dependencies [3f0eab6]
  - @neurodesk/webapp-components@0.28.0
  - @neurodesk/sdc@0.5.20261113

## 0.2.17

### Patch Changes

- @neurodesk/sdc@0.5.20261113

## 0.2.16

### Patch Changes

- @neurodesk/sdc@0.5.20261112

## 0.2.15

### Patch Changes

- Updated dependencies [d643e8d]
- Updated dependencies [3beb743]
- Updated dependencies [a2675b9]
- Updated dependencies [8fca61b]
- Updated dependencies [83f5bb1]
- Updated dependencies [65a2e2b]
  - @neurodesk/webapp-components@0.27.0
  - @neurodesk/sdc@0.5.20261111

## 0.2.14

### Patch Changes

- Updated dependencies [6ca6f49]
  - @neurodesk/webapp-components@0.26.0
  - @neurodesk/sdc@0.5.20261109

## 0.2.13

### Patch Changes

- Updated dependencies [fbe693d]
- Updated dependencies [af1bc1e]
- Updated dependencies [7539ad5]
- Updated dependencies [aa722fe]
- Updated dependencies [8327887]
- Updated dependencies [6102c59]
  - @neurodesk/webapp-components@0.25.0
  - @neurodesk/sdc@0.5.20261108

## 0.2.12

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.24.0
  - @neurodesk/sdc@0.5.20261104

## 0.2.11

### Patch Changes

- Updated dependencies [491c3ce]
  - @neurodesk/webapp-components@0.23.0
  - @neurodesk/sdc@0.5.20261103

## 0.2.10

### Patch Changes

- Updated dependencies [8e9346d]
- Updated dependencies [239dedd]
- Updated dependencies [9868d87]
- Updated dependencies [71881c8]
  - @neurodesk/webapp-components@0.22.4
  - @neurodesk/sdc@0.4.20261103

## 0.2.9

### Patch Changes

- Updated dependencies [d8ac48c]
- Updated dependencies [b84a269]
  - @neurodesk/webapp-components@0.22.3
  - @neurodesk/sdc@0.3.20261031

## 0.2.8

### Patch Changes

- 4761b2c: Pass `-ia-image-centers` through the browser Greedy driver now that the WebAssembly affine takes the start as an argument.
  - @neurodesk/sdc@0.3.20261029

## 0.2.7

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.2
  - @neurodesk/sdc@0.3.20261027

## 0.2.6

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.22.1
  - @neurodesk/sdc@0.3.20261027

## 0.2.5

### Patch Changes

- Updated dependencies [4bc35f7]
  - @neurodesk/sdc@0.3.20261025

## 0.2.4

### Patch Changes

- @neurodesk/sdc@0.2.20261025

## 0.2.3

### Patch Changes

- Updated dependencies
  - @neurodesk/webapp-components@0.21.1
  - @neurodesk/sdc@0.2.20261024

## 0.2.2

### Patch Changes

- Updated dependencies [328cb77]
  - @neurodesk/webapp-components@0.20.1
  - @neurodesk/sdc@0.2.20261024

## 0.2.1

### Patch Changes

- @neurodesk/sdc@0.2.20261024

## 0.2.0

### Minor Changes

- Estimate PEPOLAR fields from validated reverse phase-encoding EPI references using the existing PyHySCO solver, with a lazy browser runtime and Jacobian-modulated BOLD correction. Preserve phasediff processing and document the deliberate difference from Python's SuCor method.

## 0.1.20261018

### Patch Changes

- c93ed0b: Denoise runs with three or more echoes with ME-ICA (meica, a Rust port of tedana): components are classified on the motion- and distortion-corrected echoes and the rejected ones regressed from each preprocessed series (`desc-denoised`). The report adds a Multi-echo ICA section and runs the task GLM on both series. Adds a pinned multi-echo example.

  Reject undeclared ME-ICA browser options, extra scalar values and missing option values.

## 0.1.20261017

### Patch Changes

- 1c11f1c: New app: fastprep, fMRI preprocessing of one BIDS subject in the browser (Rust/WASM port of fastprep.py with greedy, niimath, MindGrab, SynthSR and glm), with an HTML report and zipped derivatives. Drop a BIDS folder anywhere on the page, or choose one from the input menu.

  Reject invalid BOLD repetition times and nonfinite confounds, escape report metadata, rerun the GLM when its BOLD sidecar changes, and restore example inputs through page-drop Undo.
