# @neurodesk/histo2mri

## 0.2.20261219

### Minor Changes

- Replace Histology to MRI (`histo2mri`) with the curved-surface `histo2mri` (v0.2.0) and `cleanslide` (v0.2.0) registration pipeline:

  - New DOM-free Rust/WebAssembly engine (`@neurodesk/histo2mri`, `exes/histo2mri`) running full section preprocessing, patch matching, robust TPS, curved-sheet refinement, and version 5 transform grid export in Web Workers.
  - Section mounting setup, 3D NiiVue histology-on-MRI overlay, zoomed full-resolution MRI-on-histology viewer (`NVSlide`), sheet and full-resolution TIFF exports, ZIP export, and optional remote `neurodesk-compute` container execution.
  - Retire the previous Greedy-based implementation and its portable Node CLI builds under `histo2mri` (preserving historical releases), pointing Standalone to the `histo2mri` Neurodesk container and `neurodesk-compute`.
  - WebMCP `automation.json`: replace the previous `register` operation with `export-command` (breaking change for browser-agent callers expecting `register`).
  - Discover subjects and microscopy sections in a BIDS folder and register the selected raw or cleaned section.
  - Optionally preprocess a raw MRI in the browser using the histo2mri 0.2.0 recipe, with N4 in WebAssembly and SynthSeg 2.0 on WebGPU. The model downloads on demand and a size and WebGPU check points to local compute or the exported command when needed. Download the prepared MRI, brain mask, provenance and QC image from Output.
  - Shared imaging workspace styles: `.nd-field` columns and `.nd-file` drop-zone labels now wrap long values and file names instead of widening the sidebar.

- Add portable standalone command-line packages (via `exes/node-cli`) for six microscopy apps:
  `lightsheet-atlas`, `calcium-imaging`, `neuromorph`, `stitching`, `microscope-qc`, and `histo2mri`,
  sharing each app's scientific core between the web application and CLI.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies [d9f0974]
- Updated dependencies [7ebdb11]
  - @neurodesk/synthseg@0.12.20261219
