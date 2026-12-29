# study-deidentify

## 0.3.20261229

### Patch Changes

- Explain how long Hellinger registration can take and point to the faster option.
- Updated dependencies [f8d5bab]
- Updated dependencies
- Updated dependencies [e710a36]
  - @neurodesk/deface@1.8.20261229
  - @neurodesk/study-deidentify@0.3.20261229

## 0.3.20261227

### Patch Changes

- Improve de-identification across challenging scanner exports:

  - Decode Japanese, Korean, Chinese (including ISO 2022 IR 58) and Thai DICOM character sets, and map WebAssembly decoder traps to a clear user-facing error message.
  - Accept rescaled int16-to-float32 defacing output (such as Philips MRI), export plain gantry-tilted CT `_Tilt` volumes while preserving base sidecar metadata when dcm2niix omits a `_Tilt` JSON and refusing interpolated `_Tilt_Eq`/`_Eq` volumes as unequal slice spacing, drop `_ROI` overlays, record omitted overlays and tilt-corrected volumes in the report, avoid false residual collisions when an institution field repeats the manufacturer or dcm2niix's `"None"` placeholder, and name the colliding standard field when a residual identifier blocks export.

- Updated dependencies [a9e5c0f]
- Updated dependencies
- Updated dependencies
  - @neurodesk/deface@1.8.20261227
  - @neurodesk/study-deidentify@0.3.20261227

## 0.3.20261224

### Minor Changes

- e17486b: Register the openly licensed MNI152NLin2009cAsym head instead of avg152T1 in the allineate methods, and draw the face mask in code instead of downloading one without a recorded licence. Defaced images from these methods differ from earlier versions.

### Patch Changes

- Publish Example Data Wave 2 bundles to Hugging Face (`neurodeskorg/webapps@6f80d6d7790bc000afe0b6e59d165cd7d8b60730`), wire 69 real-measured example bundles across 65 webapps with 207 offline attribution files (`README.md`, verbatim `LICENSE`, `NOTICE.txt`), clear `plasmid-verify` from `registry/upload-only.json`, mirror 12 formerly online-only dental publisher examples into the offline asset lock, and update example hydration, concurrency guards, and disclosures across 15 apps (`cbct-qa`, `ceph-3d`, `cbct-ceph`, `pa-ceph`, `smile-design`, `canal-tracer`, `dental-film-ruler`, `cbct-panorama`, `implant-planner`, `canal-curvature`, `bone-level`, `mandible-indices`, `surfannotate`, `cryo-em`, and `study-deidentify`).
- Updated dependencies [e17486b]
  - @neurodesk/deface@1.7.20261224
  - @neurodesk/study-deidentify@0.3.20261224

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
