# cest-mri

## 0.2.20261225

### Minor Changes

- 5ed0d32: Add the browser-native CEST-MRI Analysis webapp (`apps/cest-mri`) and pure-JavaScript engine (`@neurodesk/cest-mri`) supporting arbitrary-order Z-spectrum M0 normalization, Reinsch cubic smoothing spline (`csaps`) and WASSR-style water-Lorentzian or external B0 correction, MTRasym and spillover-corrected MTRrex mapping, and 3-pool/4-pool multi-pool Lorentzian fitting, verified against pinned Python (`csaps`, SciPy) and GNU Octave (`CEST_EVAL`) containers with two CC BY 4.0 Zenodo example datasets.

### Patch Changes

- effa708: The `--report` file of the quantitative MRI command lines names its schema version, app and operation, and BrowserQC lists its files under `artifacts`, as the other scanner-ready command lines do.
- Add Wave 7A portable cross-platform Node CLIs (`b1-b0-mapping`, `mt-mri`, `cest-mri`, `dixon-fat`, `dce-mri`, `pc-flow`, `cardiac-cine`) with structured `--report` outputs, BIDS JSON sidecar auto-detection, cross-platform release workflows, and MRI `scanner.json` descriptor bindings for `b1-b0-mapping`, `mt-mri`, `cest-mri`, `dixon-fat`, and `pc-flow`.
- Updated dependencies [5ed0d32]
- Updated dependencies [effa708]
- Updated dependencies
  - @neurodesk/cest-mri@0.2.20261225
