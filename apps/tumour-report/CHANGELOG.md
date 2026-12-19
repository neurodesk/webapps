# tumour-report

## 0.2.20261219

### Minor Changes

- Enable the shared responsive inline viewer contrast controls (Min/Max, W/L, Auto, Reset, and time-sliced background refinement) across 53 NiiVue webapps.
- 4522745: Add portable standalone Node.js CLIs (`exes/node-cli`) for Brain Tumour Report (`@neurodesk/tumour-report`), Brainchomp (`@neurodesk/brainchomp`), and Brainchop (`@neurodesk/brainchop`) with shared core packages, offline unit tests, scientific release validation checks, and cross-platform native release workflows.

### Patch Changes

- Open a selected result directly in another app on the same site. The result picker lists apps that accept the file format, leaves original inputs out and keeps individual downloads available. Table transfers preserve the original cell text while downloaded CSV files keep their spreadsheet protection.
- 685bc7d: Crop the built-in BEAMSTER T1c example volume (and companion validation masks) from the 512 × 512 × 250 radiotherapy FOV to a tight 157 × 218 × 169 head bounding box while preserving the exact RAS affine, removing excess black padding in the viewer.
- Updated dependencies
- Updated dependencies
- Updated dependencies [4522745]
- Updated dependencies
- Updated dependencies [d9f0974]
  - @neurodesk/synthsr@0.7.20261219
  - @neurodesk/tumour-report@0.2.20261219

## 0.1.20261124

### Minor Changes

- 70d8d24: Add Brain Tumour Report (`tumour-report` and `@neurodesk/tumour-report`): single-scan native-space contrast-enhancing brain tumour segmentation using Raidionics v1.3 (`MRI_Brain` + `MRI_TumorCore/t1c`, WebGPU-compatible ONNX export with automatic CPU WASM fallback), per-lesion native-space morphometry with clickable NiiVue centroid navigation, and optional MNI ICBM152 2009a RADS anatomical characterization via Greedy WebAssembly (laterality, MNI lobes, Schaefer 7/17 networks, 64 BCB subcortical white-matter tracts, and Kommers et al. glioblastoma resectability). Verified against `dbouget/raidionics-rads:v1.3.2-py39-cpu` on BEAMSTER native T1c (`Dice = 1.00000` in Node, `0.99971` in Chromium WASM).

### Patch Changes

- Updated dependencies [f316dac]
- Updated dependencies [dce0e7f]
- Updated dependencies [01e85d7]
- Updated dependencies [70d8d24]
- Updated dependencies [94d6e09]
  - @neurodesk/runtime-support@0.10.0
  - @neurodesk/webapp-components@0.29.0
  - @neurodesk/greedy@0.10.20261124
  - @neurodesk/tumour-report@0.2.0
  - @neurodesk/synthsr@0.6.20261124
