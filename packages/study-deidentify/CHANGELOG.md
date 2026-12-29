# @neurodesk/study-deidentify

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
