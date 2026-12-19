# brainchomp

## 0.3.20261219

### Patch Changes

- Updated dependencies [18cbb2c]
  - @neurodesk/brainchomp@0.3.20261219

## 0.2.20261219

### Minor Changes

- d56c7b5: Upgrade Brainchop from legacy TensorFlow.js/WebGL to `@brainchop/core@1.0.0` (WebGPU V4, WebGL2, and threaded CPU fallbacks) with MindMap-24, MindMap-16, MindSnap-104, CAT-lite GM/WM/CSF tissue fraction maps, native-space output, and shared mask editing, reusing the deduplicated `_runtime/mindgrab/1.0.0/` binaries.

  Add Brainchomp as a new rodent brain extraction app in the `preclinical` catalogue (`preclinicalapps.sciget.org`), powered by vendored `brainchomp-lib` (`0.1.20261015`, WebGPU/WebGL2/CPU WASM), quadruped header reorientation, shared mask editing, and pinned rodent MRI examples.

- Enable the shared responsive inline viewer contrast controls (Min/Max, W/L, Auto, Reset, and time-sliced background refinement) across 53 NiiVue webapps.
- 4522745: Add portable standalone Node.js CLIs (`exes/node-cli`) for Brain Tumour Report (`@neurodesk/tumour-report`), Brainchomp (`@neurodesk/brainchomp`), and Brainchop (`@neurodesk/brainchop`) with shared core packages, offline unit tests, scientific release validation checks, and cross-platform native release workflows.

### Patch Changes

- Open a selected result directly in another app on the same site. The result picker lists apps that accept the file format, leaves original inputs out and keeps individual downloads available. Table transfers preserve the original cell text while downloaded CSV files keep their spreadsheet protection.
- Updated dependencies
- Updated dependencies [4522745]
- Updated dependencies
- Updated dependencies [d9f0974]
  - @neurodesk/synthsr@0.7.20261219
  - @neurodesk/brainchomp@0.2.20261219
