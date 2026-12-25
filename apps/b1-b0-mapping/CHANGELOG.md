# b1-b0-mapping

## 0.2.20261225

### Minor Changes

- f27b73b: Add B1+ & B0 Field Mapping (`b1-b0-mapping`) quantitative MRI webapp and `@neurodesk/b1-b0-mapping` numerical engine supporting Actual Flip-Angle Imaging (AFI), Double-Angle Method (DAM), Bloch-Siegert shift B1+ mapping, and dual-echo B0 field mapping with 3D congruent Laplacian and magnitude-sorted (`sunwrap`) phase unwrapping, verified against live qMRLab v3.0.0 and SciPy v1.15.2 container oracles across three pinned 3T human brain examples.

### Patch Changes

- effa708: The `--report` file of the quantitative MRI command lines names its schema version, app and operation, and BrowserQC lists its files under `artifacts`, as the other scanner-ready command lines do.
- Add Wave 7A portable cross-platform Node CLIs (`b1-b0-mapping`, `mt-mri`, `cest-mri`, `dixon-fat`, `dce-mri`, `pc-flow`, `cardiac-cine`) with structured `--report` outputs, BIDS JSON sidecar auto-detection, cross-platform release workflows, and MRI `scanner.json` descriptor bindings for `b1-b0-mapping`, `mt-mri`, `cest-mri`, `dixon-fat`, and `pc-flow`.
- Updated dependencies [f27b73b]
- Updated dependencies [effa708]
- Updated dependencies
  - @neurodesk/b1-b0-mapping@0.2.20261225
