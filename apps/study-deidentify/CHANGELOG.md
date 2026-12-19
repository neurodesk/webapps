# study-deidentify

## 0.2.20261219

### Minor Changes

- 61b01db: Add Study De-identify for browser-local MRI study conversion, defacing, metadata scrubbing and export. Match clinical naming tables, number repeated acquisitions, and report explicitly undefaced outputs separately. Keep the private naming key outside the shared archive.

### Patch Changes

- Add local folder mounts across the shared shell and imaging apps:

  - **Phase 1 (Shared read-only local folders):** Add `@neurodesk/webapp-components/local-mounts` with read-only File System Access API mounting (`showDirectoryPicker`) and `<input webkitdirectory>` snapshot fallback, opt-in IndexedDB handle persistence with `BroadcastChannel` synchronization, a shared **Folders** action in the app bar (with the Menu breakpoint raised to 1240 px so titles remain legible), a **Local folders…** entry in `nd-example-selector`, and `local_mounts: disabled` registry policy enforcement for Study De-identify.
  - **Phase 2 (Result save-back):** Add `Save to local folder` in `nd-result-list` using the downloadable `result.file` (never `handoffFile`), synchronous single-gesture `readwrite` elevation, origin-wide export locking, companion-stem collision pairing, and orphan-free cleanup on abort or error.
  - **Phase 3 (Direct handle integrations):** Add direct local OME-Zarr browsing and chunk streaming in ZARRo, mounted-folder export targets with origin export leases in OME-Zarr Converter and SamSrf, and Save-to-folder export in DICOM View.

- c68cffc: Support volumetric CT, PET, and NM imaging series for NIfTI de-identification in `study-deidentify` (with MRI-only defacing gated by explicit undefaced approval and clear exclusion explanations for 2D/projection modalities such as XA), and support DICOM `PN` format, middle-name, and DOB-corroborated name matching in clinical naming CSVs.
- e3aff09: Recognize standard DICOM instance and procedure-step date/time tags (`InstanceCreationDate`, `PerformedProcedureStepStartDate`, and companions) in `@neurodesk/study-deidentify` so clinical-research exports that retain study dates are not falsely blocked when those tags repeat `StudyDate`, while still blocking distinct or private dates.
- Updated dependencies [61b01db]
- Updated dependencies [18cbb2c]
- Updated dependencies [c68cffc]
- Updated dependencies [e3aff09]
  - @neurodesk/study-deidentify@0.2.20261219
  - @neurodesk/deface@1.6.20261219
