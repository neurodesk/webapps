# @neurodesk/study-deidentify

## 0.3.20270101

### Patch Changes

- @neurodesk/mri2vid@0.6.20270101

## 0.3.20261230

### Patch Changes

- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [a72c04c]
- Updated dependencies [0bc3260]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [85025fb]
- Updated dependencies [b1a3f1f]
- Updated dependencies [781ac80]
- Updated dependencies [1ba1091]
- Updated dependencies [0f1fb3e]
- Updated dependencies [781ac80]
- Updated dependencies [db5a0bc]
- Updated dependencies [7ab0d1f]
- Updated dependencies [866b000]
- Updated dependencies [462553f]
- Updated dependencies [c1ece03]
- Updated dependencies [711a8f8]
- Updated dependencies [360d6a6]
- Updated dependencies [915a7cf]
- Updated dependencies [3f35cec]
- Updated dependencies [cf29a26]
- Updated dependencies [ec1f1fb]
- Updated dependencies [7e6a226]
- Updated dependencies [2561cf8]
- Updated dependencies [12a05b1]
- Updated dependencies [26af0f2]
- Updated dependencies [3f5657b]
- Updated dependencies [6c35f9c]
- Updated dependencies [4b8670f]
- Updated dependencies [83597e6]
- Updated dependencies [0252eb4]
- Updated dependencies [f65d3fe]
- Updated dependencies [2911aaa]
- Updated dependencies [340dd99]
- Updated dependencies [c3f08e0]
- Updated dependencies [33d2ee0]
  - @neurodesk/webapp-components@0.30.0
  - @neurodesk/mri2vid@0.6.20261230
  - @neurodesk/deface@1.8.20261230

## 0.3.20261229

### Patch Changes

- Updated dependencies [f8d5bab]
- Updated dependencies
- Updated dependencies [e710a36]
  - @neurodesk/deface@1.8.20261229

## 0.3.20261227

### Patch Changes

- Improve de-identification across challenging scanner exports:

  - Decode Japanese, Korean, Chinese (including ISO 2022 IR 58) and Thai DICOM character sets, and map WebAssembly decoder traps to a clear user-facing error message.
  - Accept rescaled int16-to-float32 defacing output (such as Philips MRI), export plain gantry-tilted CT `_Tilt` volumes while preserving base sidecar metadata when dcm2niix omits a `_Tilt` JSON and refusing interpolated `_Tilt_Eq`/`_Eq` volumes as unequal slice spacing, drop `_ROI` overlays, record omitted overlays and tilt-corrected volumes in the report, avoid false residual collisions when an institution field repeats the manufacturer or dcm2niix's `"None"` placeholder, and name the colliding standard field when a residual identifier blocks export.

- Updated dependencies [a9e5c0f]
- Updated dependencies
  - @neurodesk/deface@1.8.20261227

## 0.3.20261224

### Patch Changes

- Updated dependencies [e17486b]
  - @neurodesk/deface@1.7.20261224

## 0.2.20261219

### Minor Changes

- 61b01db: Add Study De-identify for browser-local MRI study conversion, defacing, metadata scrubbing and export. Match clinical naming tables, number repeated acquisitions, and report explicitly undefaced outputs separately. Keep the private naming key outside the shared archive.

### Patch Changes

- c68cffc: Support volumetric CT, PET, and NM imaging series for NIfTI de-identification in `study-deidentify` (with MRI-only defacing gated by explicit undefaced approval and clear exclusion explanations for 2D/projection modalities such as XA), and support DICOM `PN` format, middle-name, and DOB-corroborated name matching in clinical naming CSVs.
- e3aff09: Recognize standard DICOM instance and procedure-step date/time tags (`InstanceCreationDate`, `PerformedProcedureStepStartDate`, and companions) in `@neurodesk/study-deidentify` so clinical-research exports that retain study dates are not falsely blocked when those tags repeat `StudyDate`, while still blocking distinct or private dates.
- Updated dependencies [18cbb2c]
  - @neurodesk/deface@1.6.20261219
