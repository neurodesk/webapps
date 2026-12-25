# dsc-mri

## 0.2.20261225

### Minor Changes

- 822646a: Add DSC-MRI Brain Perfusion (`dsc-mri`) webapp and `@neurodesk/dsc-mri` engine verified against `FAIR-Unipd/dsc-mri-toolbox` (GNU Octave) and `OSIPI/DCE-DSC-MRI_CodeCollection` + `osipy 0.1.4` (Python) on real 3T human glioblastoma DSC-MRI data from TCIA UPENN-GBM (CC BY 4.0).
- 4e5269e: Add Wave 6 portable cross-platform Node CLIs (`self-check` + `--report`), native release packaging workflows, and scanner descriptor bindings (`scanner.json`) for quantitative MRI (`r2star-iron`, `t1-mapping`, `cartilage-t1rho`, `myelin-water`, `dsc-mri`) and CT (`lung-ct-densitometry`).

### Patch Changes

- effa708: The `--report` file of the quantitative MRI command lines names its schema version, app and operation, and BrowserQC lists its files under `artifacts`, as the other scanner-ready command lines do.
- Updated dependencies [822646a]
- Updated dependencies [effa708]
- Updated dependencies [4e5269e]
  - @neurodesk/dsc-mri@0.2.20261225
