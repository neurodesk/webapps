# cardiac-cine

## 0.2.20261225

### Minor Changes

- 56476f4: Add the Cardiac Cine (`cardiac-cine`) webapp and `@neurodesk/cardiac-cine` package for 4D short-axis cardiac cine MRI disk-summation ventricular volumetry, myocardial mass, physical-space radial wall thickness, systolic wall thickening, equivalent-radius shortening, and regional sector / gated AHA 17-segment analysis.

### Patch Changes

- Display `"—"` instead of a blank for unavailable Cardiac Output in `cardiac-cine` when heart rate is omitted.
- 33d957c: The `--report` file of these command lines names its schema version, app and operation, as the other scanner-ready command lines do. PC-MRI Flow and Carotid Flow also summarise the measured flow in it.
- Add portable cross-platform Node CLIs with structured `--report` outputs and BIDS JSON sidecar auto-detection, and MRI `scanner.json` descriptors for `mt-mri` and `pc-flow`.
- Add scanner contracts for GE SIGNAWorks and Philips PRIDE (`cardiac-cine`, `carotid-flow`), and `--report` JSON output to `@neurodesk/carotid-flow`.
- Updated dependencies [56476f4]
- Updated dependencies [33d957c]
- Updated dependencies
- Updated dependencies
  - @neurodesk/cardiac-cine@0.2.20261225
