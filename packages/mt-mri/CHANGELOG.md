# @neurodesk/mt-mri

## 0.2.20261230

### Patch Changes

- 8605d6c: B1 and B0 mapping require scan-specific flip angles, timing and field strength for the selected method. DCE requires verified RF excitation spacing and flip angle for SPGR conversion. Matching sidecars can supply these values.

  MTsat and variable flip angle T1 mapping now read flip angles and repetition times from matching JSON files or ask for them. Both recognize BIDS excitation repetition times. Replacing a B1+ map or mask keeps the scan and discards the old companion. Browser automation can load split DICOM echoes and their timings. The workspace explains when NIfTI-2 scans cannot be previewed.

  Command-line readers warn when they assume millimetres for uncoded spatial units. ASL, T2 and PET SUVR tables and CSVs identify population standard deviations. Tumor Kinetics uses its usual thresholds for missing optional settings and respects an explicit zero diameter.

## 0.2.20261225

### Minor Changes

- Add the Magnetization Transfer MRI (`mt-mri`) webapp and `@neurodesk/mt-mri` package for browser-based MTsat, T1, R1, and MTR mapping with Edwards (2026) / Helms (2008) estimators and Helms (2015/2021) / Lipp (2023) B1+ inhomogeneity correction, verified against `vnmd/qmrlab_3.0.0` and `hMRI-toolbox` (`2b7e548`).

### Patch Changes

- 33d957c: The `--report` file of these command lines names its schema version, app and operation, as the other scanner-ready command lines do. PC-MRI Flow and Carotid Flow also summarise the measured flow in it.
- Add portable cross-platform Node CLIs with structured `--report` outputs and BIDS JSON sidecar auto-detection, and MRI `scanner.json` descriptors for `mt-mri` and `pc-flow`.
