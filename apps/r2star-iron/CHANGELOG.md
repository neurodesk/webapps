# r2star-iron

## 0.2.20261225

### Minor Changes

- f3ff30c: Add the `r2star-iron` webapp and `@neurodesk/r2star-iron` package for multi-echo GRE R2*, T2*, and field-matched hepatic iron (LIC) mapping with five container-verified estimators (`mono_exp`, `sqexp`, `offset`, `truncation`, `wls_loglin`) and two pinned CC BY 4.0 3T example datasets.
- 4e5269e: Add Wave 6 portable cross-platform Node CLIs (`self-check` + `--report`), native release packaging workflows, and scanner descriptor bindings (`scanner.json`) for quantitative MRI (`r2star-iron`, `t1-mapping`, `cartilage-t1rho`, `myelin-water`, `dsc-mri`) and CT (`lung-ct-densitometry`).

### Patch Changes

- effa708: The `--report` file of the quantitative MRI command lines names its schema version, app and operation, and BrowserQC lists its files under `artifacts`, as the other scanner-ready command lines do.
- Updated dependencies [effa708]
- Updated dependencies [f3ff30c]
- Updated dependencies [4e5269e]
  - @neurodesk/r2star-iron@0.2.20261225
