# dce-mri

## 0.2.20261225

### Minor Changes

- 2a94bd3: Add DCE-MRI webapp and `@neurodesk/dce-mri` package for dynamic contrast-enhanced MRI pharmacokinetic modelling (Extended Tofts, Standard Tofts, Patlak, and model-free iAUC) with exact SPGR/relative/concentration conversion, fine-grid Parker (2006) and CSV plasma AIF support, and a pinned CC BY 3.0 `ProstateX-0000` 4D example.

### Patch Changes

- effa708: The `--report` file of the quantitative MRI command lines names its schema version, app and operation, and BrowserQC lists its files under `artifacts`, as the other scanner-ready command lines do.
- Add Wave 7A portable cross-platform Node CLIs (`b1-b0-mapping`, `mt-mri`, `cest-mri`, `dixon-fat`, `dce-mri`, `pc-flow`, `cardiac-cine`) with structured `--report` outputs, BIDS JSON sidecar auto-detection, cross-platform release workflows, and MRI `scanner.json` descriptor bindings for `b1-b0-mapping`, `mt-mri`, `cest-mri`, `dixon-fat`, and `pc-flow`.
- Add Wave 8 scanner contracts for GE SIGNAWorks and Philips PRIDE (`dce-mri`, `cardiac-cine`, `carotid-flow`), add inline `--dt-s` / `--frame-times-s` timing support to `@neurodesk/dce-mri`, and add `--report` JSON artifact output to `@neurodesk/carotid-flow`.
- Updated dependencies [2a94bd3]
- Updated dependencies [effa708]
- Updated dependencies
- Updated dependencies
  - @neurodesk/dce-mri@0.2.20261225
