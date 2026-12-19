# @neurodesk/totalsegmentator

## 0.2.20261219

### Minor Changes

- Add machine-readable `scanner.json` run contracts stamped into portable CLI archives, Ed25519-signed `scanner-catalog.json` generation/verification, static Linux ELF glibc/GLIBCXX baseline verification, structured `--report <file>` JSON output across all 12 scanner CLIs, `--classical-only` offline mode + `--report` for QSMbly, and the consolidated pure-Rust `exes/qiba-msk` CLI.
- bea53ef: Add a standalone portable command-line executable (`totalsegmentator`) bundling Node.js, ONNX Runtime CPU, and all 12 openly licensed Apache-2.0 TotalSegmentator v2 models for offline execution on Linux, macOS, and Windows.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies [d9f0974]
  - @neurodesk/synthsr@0.7.20261219

## 0.2.0

### Minor Changes

- 36e91c5: Add the TotalSegmentator webapp to the `msk` catalogue (`mskapps.sciget.org`), powered by openly licensed Apache-2.0 TotalSegmentator v2 nnU-Net models running locally in the browser on WebGPU or WebAssembly. Supports whole-body CT (`total`, 117 structures, 3 mm fast or 1.5 mm 5-part with selectable anatomical subsets), whole-body MRI (`total_mr`, 50 structures, 3 mm fast or 1.5 mm 2-part with selectable subsets), MRI vertebrae (`vertebrae_mr`, 25 structures), and CT abdominal muscles (`abdominal_muscles`, 22 structures, automatically cropped to `body_trunc` with the 6 mm body model), with canonical RAS round-trip reorientation, per-structure volume and intensity statistics (Results tab and TSV export), interactive mask editing, DICOM/NIfTI loading, and WebMCP automation.

### Patch Changes

- @neurodesk/synthsr@0.6.20261124
