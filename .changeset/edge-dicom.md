---
"@neurodesk/mri2vid": patch
"@neurodesk/runtime-support": patch
"@neurodesk/study-deidentify": patch
"dcm2niix": patch
"dicomview": patch
"study-deidentify": patch
"reproin": patch
"dicompare": patch
"@neurodesk/dicompare": patch
---

Improve DICOM conversion, inspection, comparison and de-identification across challenging scanner exports:

- Support Explicit VR Big Endian (`1.2.840.10008.1.2.2`) DICOM headers, numeric VRs and pixel decoding (including normalizing uncompressed 8-bit `OW` payloads before dcm2niix WASM conversion without mutating input files) in the shared DICOM reader, runtime client, DICOM View and dcm2niix.
- Skip stray non-DICOM or non-MR secondary capture files in dcm2niix when valid MRI series are present, flag truncated DICOM headers as unreadable while keeping complete non-image DICOM objects (such as DICOMDIR/SR) as non-DICOM, warn on both the status bar and series row when input files cannot be read (reporting how many files converted), and surface missing or unequal slice spacing warnings and resampled `_Eq` companions in dcm2niix and DICOM View.
- Escape unescaped control characters (such as ISO 2022 escape sequences) in dcm2niix JSON sidecars, decode Japanese, Korean, Chinese (including ISO 2022 IR 58) and Thai DICOM character sets in Study De-identify, and map WebAssembly decoder traps to a clear user-facing error message.
- Keep standard anatomical scan-type suggestions in dcm2niix while avoiding accidental `t1`/`t2` matches on words like `REST1`/`TEST1` and excluding 4D runs from anatomical `T1w`/`T2w`/`FLAIR` export.
- Accept rescaled int16-to-float32 defacing output (such as Philips MRI) in Study De-identify, export plain gantry-tilted CT `_Tilt` volumes while preserving base sidecar metadata when dcm2niix omits a `_Tilt` JSON and refusing interpolated `_Tilt_Eq`/`_Eq` volumes as unequal slice spacing, drop `_ROI` overlays, record omitted overlays and tilt-corrected volumes in the report, avoid false residual collisions when an institution field repeats the manufacturer or dcm2niix's `"None"` placeholder, and name the colliding standard field when a residual identifier blocks export.
- Keep the BIDS `sub-`/`ses-` layout when "Anonymize" is enabled in ReproIn while rewriting `Unknown/` stems before `sub-`/`ses-` labels, replacing subject/session labels with typed or neutral labels across paths, tables, `IntendedFor`, text files and logs, stripping provenance identifiers (>= 4 chars) from free-text BIDS entity values with collision disambiguation and companion consistency (warning on shorter patient IDs instead of corrupting valid labels), clearing NIfTI header text fields and extensions, filtering scan sidecars through a strict technical allowlist, scrubbing `participants.tsv`, `scans.tsv` and internal provenance, redacting UIDs and input filenames from both normal and failure logs, noting that Study Description folder names are kept, reporting unreadable sidecars, and warning when no `sub-*` folder is produced.
- Extract shared functional group metadata from Enhanced MR DICOMs in dicompare (both web worker and `@neurodesk/dicompare` CLI) so Siemens XA, Canon and Philips Enhanced acquisitions evaluate acquisition parameters instead of reporting them as missing.
