# myelin-water

## 0.2.20261225

### Minor Changes

- 32fe3d1: Add the Myelin Water Imaging (`myelin-water`) webapp and `@neurodesk/myelin-water` package implementing DECAES v0.7.1-matched EPG stimulated-echo modeling, Gram/Householder-QR Tikhonov NNLS ($\chi^2$ and L-curve), $T_2$ spectrum partitioning, and two pinned CC BY 4.0 examples (CALIPR 3T 56-echo human brain and qMRLab 32-echo masked demo).
- 4e5269e: Add Wave 6 portable cross-platform Node CLIs (`self-check` + `--report`), native release packaging workflows, and scanner descriptor bindings (`scanner.json`) for quantitative MRI (`r2star-iron`, `t1-mapping`, `cartilage-t1rho`, `myelin-water`, `dsc-mri`) and CT (`lung-ct-densitometry`).

### Patch Changes

- effa708: The `--report` file of the quantitative MRI command lines names its schema version, app and operation, and BrowserQC lists its files under `artifacts`, as the other scanner-ready command lines do.
- Updated dependencies [32fe3d1]
- Updated dependencies [effa708]
- Updated dependencies [4e5269e]
  - @neurodesk/myelin-water@0.2.20261225
