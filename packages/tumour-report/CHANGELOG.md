# @neurodesk/tumour-report

## 0.2.20261219

### Minor Changes

- Add machine-readable `scanner.json` run contracts stamped into portable CLI archives, Ed25519-signed `scanner-catalog.json` generation/verification, static Linux ELF glibc/GLIBCXX baseline verification, structured `--report <file>` JSON output across all 12 scanner CLIs, `--classical-only` offline mode + `--report` for QSMbly, and the consolidated pure-Rust `exes/qiba-msk` CLI.
- 4522745: Add portable standalone Node.js CLIs (`exes/node-cli`) for Brain Tumour Report (`@neurodesk/tumour-report`), Brainchomp (`@neurodesk/brainchomp`), and Brainchop (`@neurodesk/brainchop`) with shared core packages, offline unit tests, scientific release validation checks, and cross-platform native release workflows.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies [d9f0974]
  - @neurodesk/synthsr@0.7.20261219

## 0.2.0

### Minor Changes

- 70d8d24: Add Brain Tumour Report (`tumour-report` and `@neurodesk/tumour-report`): single-scan native-space contrast-enhancing brain tumour segmentation using Raidionics v1.3 (`MRI_Brain` + `MRI_TumorCore/t1c`, WebGPU-compatible ONNX export with automatic CPU WASM fallback), per-lesion native-space morphometry with clickable NiiVue centroid navigation, and optional MNI ICBM152 2009a RADS anatomical characterization via Greedy WebAssembly (laterality, MNI lobes, Schaefer 7/17 networks, 64 BCB subcortical white-matter tracts, and Kommers et al. glioblastoma resectability). Verified against `dbouget/raidionics-rads:v1.3.2-py39-cpu` on BEAMSTER native T1c (`Dice = 1.00000` in Node, `0.99971` in Chromium WASM).

### Patch Changes

- Updated dependencies [01e85d7]
  - @neurodesk/greedy@0.10.20261124
  - @neurodesk/synthsr@0.6.20261124
