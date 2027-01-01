# @neurodesk/totalsegmentator

## 0.2.20270101

### Patch Changes

- @neurodesk/synthsr@0.7.20270101

## 0.2.20261230

### Patch Changes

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
  - @neurodesk/synthsr@0.7.20261230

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
