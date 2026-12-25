# cartilage-t1rho

## 0.2.20261225

### Minor Changes

- 019243e: Add Cartilage T1rho webapp (`apps/cartilage-t1rho`) and pure-JS relaxometry core (`packages/cartilage-t1rho`) for articular cartilage T1rho/T2 mono-exponential, baseline-offset, and log-linear fitting with optional bilaminar (deep vs. superficial) depth profiling, verified against DOSMA v0.1.2, qMRLab v3.0.0, and SciPy v1.14.1.
- 4e5269e: Add Wave 6 portable cross-platform Node CLIs (`self-check` + `--report`), native release packaging workflows, and scanner descriptor bindings (`scanner.json`) for quantitative MRI (`r2star-iron`, `t1-mapping`, `cartilage-t1rho`, `myelin-water`, `dsc-mri`) and CT (`lung-ct-densitometry`).

### Patch Changes

- effa708: The `--report` file of the quantitative MRI command lines names its schema version, app and operation, and BrowserQC lists its files under `artifacts`, as the other scanner-ready command lines do.
- Updated dependencies [effa708]
- Updated dependencies [4e5269e]
  - @neurodesk/cartilage-t1rho@0.2.20261225
