# @neurodesk/study-deidentify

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
