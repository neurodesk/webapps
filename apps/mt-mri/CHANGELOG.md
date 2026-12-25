# mt-mri

## 0.2.20261225

### Minor Changes

- Add the Magnetization Transfer MRI (`mt-mri`) webapp and `@neurodesk/mt-mri` package for browser-based MTsat, T1, R1, and MTR mapping with Edwards (2026) / Helms (2008) estimators and Helms (2015/2021) / Lipp (2023) B1+ inhomogeneity correction, verified against `vnmd/qmrlab_3.0.0` and `hMRI-toolbox` (`2b7e548`).

### Patch Changes

- 33d957c: The `--report` file of these command lines names its schema version, app and operation, as the other scanner-ready command lines do. PC-MRI Flow and Carotid Flow also summarise the measured flow in it.
- Add portable cross-platform Node CLIs with structured `--report` outputs and BIDS JSON sidecar auto-detection, and MRI `scanner.json` descriptors for `mt-mri` and `pc-flow`.
- Updated dependencies
- Updated dependencies [33d957c]
- Updated dependencies
  - @neurodesk/mt-mri@0.2.20261225
