# @neurodesk/histo2mri

## 0.2.20261230

### Patch Changes

- 4980af0: Make compute server set-up clear from the app to a working connection. Spinal Cord Toolbox gains server steps in its Standalone dialog, and the connection panel of every app that uses a server has a "Download and set up compute server" button that opens them. The steps for NeSVoR, Spinal Cord Toolbox and Histology to MRI cover a trusted certificate for clinical use, how to check the server's own certificate, the browser's local network permission, the pairing code the server prints after "pair code:", and how to keep results: closing the tab ends access to its jobs, and finished jobs are deleted after one hour by default. In the desktop suite they explain which servers and certificates it accepts. Cryo-EM says that its projects and Slurm jobs outlive the tab.

  NeSVoR calls the server option "Remote compute server" instead of "Remote NVIDIA GPU", keeps its Processing section open after connecting and warns when the server has no GPU; the copy of its page that a server hosts explains connecting and keeping results. Histology to MRI is listed with a compute server option, and its buttons now say "Run on compute server" and "Preprocess MRI on compute server". The PACS connection of Brain Extraction and Easy MP2RAGE no longer describes the server's processing tools or its GPU.

- 283ee6c: Histology to MRI highlights one run button at a time: **Run on compute server** while a server that offers histo2mri is connected, and **Run in browser** otherwise. When this browser cannot preprocess the raw MRI, one short line says why and what to do instead; the measurements and limits are in its info icon and the technical log.
- Updated dependencies [dad41e6]
- Updated dependencies [d408a43]
  - @neurodesk/synthseg@0.12.20261230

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
