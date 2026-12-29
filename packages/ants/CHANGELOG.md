# @neurodesk/ants

## 0.7.20261230

### Patch Changes

- 95a7309: Harden registration, denoising, transform resampling, and LST-AI lesion segmentation against common NIfTI edge cases:

  - Refuse 4D multi-volume inputs in ANTs and FireANTs with an actionable message instead of silently losing orientation or failing mid-run, accept scalar int64/uint64 (`1024`/`1280`) NIfTI volumes in ANTs and Greedy, and promote int64/uint64 (and uint32 in EdgeReg) to float32 before running EdgeReg and FireANTs.
  - Preserve the NIfTI-preferred sform geometry when an input has disagreeing sform and qform headers in ANTs, ANTs Denoise, and Greedy without mutating caller `Buffer` inputs, expose `harmonizeSform: false` on Greedy reslice APIs and worker messages for transforms computed in qform space by older versions or native Greedy, and report a notice whenever a header was rewritten (including that qform must be set to sform before applying exported ANTs transforms with native ANTs) or when a sheared sform falls back to an orthogonal qform.
  - Honor image-centre rigid initialization (`initMode: "centers"`) in Greedy so LST-AI registers off-origin scans accurately in both the browser and CLI.
  - Decode ITK C++ exception pointers into readable messages across ANTs and ANTs Denoise, detect plain-text (such as FSL FLIRT) `.mat` files and invalid non-warp NIfTI files in Transform Studio, and reject sheared sforms with accurate qform wording.
  - Replace non-finite voxels (NaN/Infinity) with the finite minimum when below -500 (CT air) or `0` otherwise and emit a notice naming the fill value across ANTs, Greedy, EdgeReg, and FireANTs, refusing only images with no remaining finite intensity variation; measure Greedy and EdgeReg registration overlap using a fixed `-500 HU` foreground threshold for CT volumes (`min < -500`) and a 5% range threshold otherwise over the smaller foreground volume so CT padding, air noise, metal artifacts, and small slabs behave accurately while empty or air-only outputs warn visibly.
  - When initial physical box overlap in EdgeReg is below 50%, run both the original header and centre-aligned start and compare them with contrast-invariant Normalized Mutual Information (NMI) (using full-volume NMI when the moving image has binary/constant foreground so binary masks score cleanly, and nonzero-overlap NMI otherwise, breaking invalid ties by larger overlap), keeping the original header unless the centred start improves NMI by at least 0.05 (preserving partial-overlap and opposite-contrast true-header pairs while fixing corner-origin headers), warn if both starts produce weak alignment (NMI < 1.05), support NIfTI-2 inputs via the shared volume header parser, and offload NIfTI validation and overlap checks to a worker so each input is validated once off the main thread.
  - In FireANTs, initialize with `--try-identity`, inspect the logged physical-space affine rotation against a 35° plausibility limit, retry once from scanner identity alone (`--no-moments`) when exceeded, keep the better plausible result, and warn visibly in status and output when the final affine remains turned beyond 35°.
  - Append 26-connected lesion counts (`Num_Lesions_26`) as the last column in LST-AI CSV exports so existing positional columns remain unchanged, derive regional 26-connected counts from the per-lesion table (excluding unclassified lesions) so edited multi-class lesions stay consistent across the TSV, CSV, and sidebar, and label connectivity on each output row.

- Updated dependencies [95a7309]
- Updated dependencies [17a5895]
- Updated dependencies [c35b57d]
- Updated dependencies [c3fccea]
- Updated dependencies [f086c1c]
  - @neurodesk/registration@0.2.0

## 0.7.20261219

### Minor Changes

- 18cbb2c: Add MRI scanner console `scanner.json` bindings (`apps/<id>/automation.json`) and structured `--report <file>` JSON artifact reporting to 10 additional portable CLIs (`ants`, `brainchomp`, `deface`, `edgereg`, `elastix`, `fireants`, `lst-ai`, `seedseg`, `spinalcordtoolbox`, `vesselboost`) for direct drop-in reuse on Philips PRIDE and GE SIGNAWorks consoles without rebuilding.

## 0.6.20261212

## 0.6.20261124

## 0.5.20261119

## 0.5.20261113

## 0.5.20261111

## 0.5.20261109

## 0.5.20261108

## 0.5.20261104

## 0.5.20261103

## 0.5.20261031

## 0.5.20261027

## 0.5.20261025

## 0.5.20261024

### Patch Changes

- Updated dependencies
  - @neurodesk/registration@0.1.2

## 0.5.20261022

## 0.5.20261020

## 0.5.20261019

## 0.5.20261018

## 0.4.20261018

## 0.4.20261017

## 0.4.20261016

## 0.4.20261015

## 0.4.20261014

## 0.4.20261012

## 0.4.20261010

### Patch Changes

- Updated dependencies
  - @neurodesk/registration@0.1.1

## 0.4.20261009

### Minor Changes

- b4d7594: Add the `ants` command line: `ants MOVING FIXED OUTPUT_DIR` runs the web app's `register` operation in Node with the same ANTs 2.6.2 WebAssembly kernel and ANTsPy `SyN` schedule, and writes the web app's four downloads under the same names. Portable archives for Linux x64 and Windows x64 and a signed macOS installer run offline. Their release check registers the pinned 1 mm example and requires every output to match the web app's own downloads voxel for voxel. MindGrab brain extraction is not included until #162.
