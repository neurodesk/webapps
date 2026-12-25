# pc-flow

## 0.2.20261225

### Minor Changes

- 954c515: Add the PC-MRI Flow Quantification (`pc-flow`) webapp and `@neurodesk/pc-flow` package for single-slice 2D cine phase-contrast MRI blood and CSF flow analysis with explicit phase decoding, magnitude-weighted static-tissue polynomial background correction, 2D plus temporal aliasing unwrapping, dynamic 4D/3D ROI quantification, and sign-separated multi-vessel detection.

### Patch Changes

- 33d957c: The `--report` file of these command lines names its schema version, app and operation, as the other scanner-ready command lines do. PC-MRI Flow and Carotid Flow also summarise the measured flow in it.
- Add portable cross-platform Node CLIs with structured `--report` outputs and BIDS JSON sidecar auto-detection, and MRI `scanner.json` descriptors for `mt-mri` and `pc-flow`.
- Updated dependencies [954c515]
- Updated dependencies [33d957c]
- Updated dependencies
  - @neurodesk/pc-flow@0.2.20261225
