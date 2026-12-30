# @neurodesk/browserqc

## 1.8.20261230

### Patch Changes

- dad41e6: Fix edge-case handling across segmentation and image quality-control apps:

  - **SynthSeg**: require Hounsfield air and soft-tissue bands (including zero-padded full and clipped CTs) before auto-enabling CT mode so MRI scans with negative interpolation undershoot are not clipped to 0–80 HU, and report in the status bar when CT mode is enabled automatically.
  - **Spinal Cord Toolbox**: validate morphometry slice indices against the cord mask's superior-inferior slice count before running (locking controls during header validation so superseded runs cannot publish), fail clearly when a morphometry CSV has no numeric metrics, and prefix downloaded masks with the input file stem.
  - **BrainQCNet**: replace non-finite (NaN/Inf) voxels with zero during foreground cropping with an analysis-log warning instead of turning affected slices black, and validate areas-per-axis limits immediately after cropping before model download or slice classification.
  - **BrowserQC**: reject 4D multi-volume and non-scalar images at load with a clear message, replace non-finite (NaN/Inf) float voxels with 0 in calculation data with a status and log warning (refusing all-non-finite or zero-contrast images immediately), forward the last line of MindGrab's error log on worker failure, and explain that tissue-composition CSF is the brain-mask remainder outside GM and WM while `csf.nii` exports ventricles only.
  - **Brain2Print**: reject 4D multi-volume and RGB/complex NIfTI-1 and NIfTI-2 images at load and before segmentation with a clear message.
  - **LimbStack**: warn in the status bar, analysis log, seam notes, and metrics table when stitched stations leave a slice gap, and refuse 4D series missing `.bval`/`.bvec` files instead of finishing with zero outputs.
  - **MuscleMap**: catch per-scan segmentation errors so completed segmentations stay listed and downloadable, name the failing file, and continue processing remaining scans.
  - **SeedSeg**: reorient nnU-Net v2 inputs to canonical axial LAS order from the NIfTI affine before inference and map probabilities back to the input voxel grid so marker detection does not depend on stored axis order.
  - **Brainchomp**: detect rodent scans whose physical field of view looks ×10 human-scaled, warn with a one-click option to divide voxel sizes by 10 (preserving and scaling qform/sform transforms), and allow explicit large-FOV overrides in the UI, CLI, and automation contract.

## 1.8.20261225

### Patch Changes

- effa708: The `--report` file of the quantitative MRI command lines names its schema version, app and operation, and BrowserQC lists its files under `artifacts`, as the other scanner-ready command lines do.

## 1.8.20261219

### Minor Changes

- 5f9182d: Add `scanner.json` bindings and `--report <file>` support to six more MRI portable CLIs (Wave 3: `brain2print`, `browserqc`, `dwi2trx`, `easy-mp2rage`, `hmc`, `noddi`) for zero-rebuild deployment on Philips PRIDE and GE SIGNAWorks scanner consoles.

## 1.7.20261124

### Minor Changes

- f316dac: Migrate every MindGrab/MindMap/MindSnap app, package and Node driver from the preview `@brainchop/mindgrab` releases (`0.1.20260813`, `0.1.20260925`, `0.1.20261008`) to `@brainchop/core@1.0.0`.

  - Replaces `-gpu.wasm` binaries with `@brainchop/core`'s pure-JS WebGPU V4 runtime (`models/*.bin`, optional `shader-f16` with `f32` fallback, automatic `LowMem128` + paced Z-chunking), alongside updated WebGL2 (`glGetError` / `isContextLost()` checks) and threaded CPU WASM fallbacks.
  - Picks up explicit `inference-failed` errors on empty masks or degenerate segmentations, MindMap-18 v4.0 Gold, MindSnap-104 v4.0 Gold, MindMap-Fast v3.5 (`16chan18cls` alias), and coil-flare-safe conform (`f_high = 0.98`).
  - Unifies all shared MindGrab WASM binaries under `_runtime/mindgrab/1.0.0/` (`mindgrab-wasm-1-0-0`), strips duplicate bundled MindGrab weights/WASM from `ants`, `fireants`, `greedy`, `brain2print`, and `fastprep`, updates `brainchop-mindgrab` CLI options (`-v`/`--version`, `--no-turbo`), updates package/repository links to `neuroneural/brainchop-core`, and re-records all Chromium CPU validation baselines (MindGrab FreeSurfer SynthSeg Dice 0.9799).

### Patch Changes

- Updated dependencies [f316dac]
- Updated dependencies [01e85d7]
  - @neurodesk/node-drivers@0.4.0

## 1.6.20261119

## 1.6.20261113

## 1.6.20261111

## 1.6.20261109

## 1.6.20261108

## 1.6.20261104

## 1.6.20261103

### Patch Changes

- Updated dependencies [71881c8]
  - @neurodesk/node-drivers@0.3.2

## 1.6.20261031

### Patch Changes

- Updated dependencies [d8ac48c]
  - @neurodesk/node-drivers@0.3.1

## 1.6.20261027

## 1.6.20261025

## 1.6.20261024

### Patch Changes

- Updated dependencies [5b5ff35]
  - @neurodesk/node-drivers@0.3.0

## 1.6.20261022

## 1.6.20261020

### Patch Changes

- ea2a6d2: Deface and BrowserQC take the avg152 T1 2 mm template from the shared template
  catalogue (`registry/templates.json`) and download it with `fetchTemplateFile`,
  which checks its size and SHA-256 and caches it. Before, Deface fetched the template
  and its face mask with no checksum; the face mask now goes through `fetchModel` with
  its manifest checksum too. BrowserQC's air template, its manifest and Deface's
  manifest name the catalogue URL, so the offline bundle carries one copy of the file
  instead of three. BrowserQC cites the ICBM152 template paper. `fetchTemplateFile`
  names the template when its bytes do not match the pin.

## 1.6.20261019

## 1.6.20261018

### Patch Changes

- ea2a6d2: Deface and BrowserQC take the avg152 T1 2 mm template from the shared template
  catalogue (`registry/templates.json`) and download it with `fetchTemplateFile`,
  which checks its size and SHA-256 and caches it. Before, Deface fetched the template
  and its face mask with no checksum; the face mask now goes through `fetchModel` with
  its manifest checksum too. BrowserQC's air template, its manifest and Deface's
  manifest name the catalogue URL, so the offline bundle carries one copy of the file
  instead of three. BrowserQC cites the ICBM152 template paper. `fetchTemplateFile`
  names the template when its bytes do not match the pin.

## 1.6.20261017

## 1.6.20261016

## 1.6.20261015

### Patch Changes

- 5e230a9: BrowserQC offers the brain mask and the GM, WM and CSF fraction maps (or the label map) as downloads under Image quality. The file names start with the input name. About states that the CSF map covers the ventricles only and that the three maps are separate fractions. The package README gives the correct data type of the fraction maps: uint8 with `scl_slope`, not float32.

## 1.5.20261014

## 1.5.20261012

## 1.5.20261010

### Patch Changes

- Move caller-pinned MindGrab and niimath Node drivers and their independent browser parity validation to dependency-free `@neurodesk/node-drivers`. Migrate every command line and remove the old runtime-support exports. Keep SynthSR and SynthStrip browser runtimes out of production Node deployments so portable brain-extraction and BrowserQC archives omit browser dependencies.

- Updated dependencies
  - @neurodesk/node-drivers@0.2.0

## 1.5.20261009

### Minor Changes

- 9dd8eb1: Add the `browserqc` command line: `browserqc T1w.nii.gz OUTPUT_DIR` runs the web app's quality control in Node, with the same MindGrab segmentation on the CPU and the same niimath `--qc` WebAssembly, and writes the web app's downloads (`qc.json`, the brain mask and the tissue fractions or labels) under the same names. `--model` chooses any of the app's four models and `--bids` embeds a sidecar. Portable archives for Linux x64 and Windows x64 and a signed macOS installer include the MindGrab models and the MNI air template, and run offline. Their release check runs the pinned example with all four models, and a plain `.nii` copy without a sidecar, and requires every download to match the web app's CPU downloads byte for byte.

  The app and the command line share the pipeline in `@neurodesk/browserqc`. The app now passes a NIfTI file's own bytes to MindGrab and niimath instead of NiiVue's re-serialised copy, and checks the air template's SHA-256 after download.

### Patch Changes

- Updated dependencies [64ffefa]
  - @neurodesk/runtime-support@0.3.0
