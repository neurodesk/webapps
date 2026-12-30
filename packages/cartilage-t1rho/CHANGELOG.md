# @neurodesk/cartilage-t1rho

## 0.2.20261230

### Patch Changes

- 8605d6c: B1 and B0 mapping require scan-specific flip angles, timing and field strength for the selected method. DCE requires verified RF excitation spacing and flip angle for SPGR conversion. Matching sidecars can supply these values.

  MTsat and variable flip angle T1 mapping now read flip angles and repetition times from matching JSON files or ask for them. Both recognize BIDS excitation repetition times. Replacing a B1+ map or mask keeps the scan and discards the old companion. Browser automation can load split DICOM echoes and their timings. The workspace explains when NIfTI-2 scans cannot be previewed.

  Command-line readers warn when they assume millimetres for uncoded spatial units. ASL, T2 and PET SUVR tables and CSVs identify population standard deviations. Tumor Kinetics uses its usual thresholds for missing optional settings and respects an explicit zero diameter.

## 0.2.20261225

### Minor Changes

- 4e5269e: Add Wave 6 portable cross-platform Node CLIs (`self-check` + `--report`), native release packaging workflows, and scanner descriptor bindings (`scanner.json`) for quantitative MRI (`r2star-iron`, `t1-mapping`, `cartilage-t1rho`, `myelin-water`, `dsc-mri`) and CT (`lung-ct-densitometry`).

### Patch Changes

- effa708: The `--report` file of the quantitative MRI command lines names its schema version, app and operation, and BrowserQC lists its files under `artifacts`, as the other scanner-ready command lines do.
