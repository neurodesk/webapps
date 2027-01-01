# @neurodesk/dicompare

## 0.15.20270101

## 0.15.20261230

### Patch Changes

- 0bc3260: Improve DICOM conversion, inspection, comparison and de-identification across challenging scanner exports:

  - Support Explicit VR Big Endian (`1.2.840.10008.1.2.2`) DICOM headers, numeric VRs and pixel decoding (including normalizing uncompressed 8-bit `OW` payloads before dcm2niix WASM conversion without mutating input files) in the shared DICOM reader, runtime client, DICOM View and dcm2niix.
  - Skip stray non-DICOM or non-MR secondary capture files in dcm2niix when valid MRI series are present, flag truncated DICOM headers as unreadable while keeping complete non-image DICOM objects (such as DICOMDIR/SR) as non-DICOM, warn on both the status bar and series row when input files cannot be read (reporting how many files converted), and surface missing or unequal slice spacing warnings and resampled `_Eq` companions in dcm2niix and DICOM View.
  - Escape unescaped control characters (such as ISO 2022 escape sequences) in dcm2niix JSON sidecars, decode Japanese, Korean, Chinese (including ISO 2022 IR 58) and Thai DICOM character sets in Study De-identify, and map WebAssembly decoder traps to a clear user-facing error message.
  - Keep standard anatomical scan-type suggestions in dcm2niix while avoiding accidental `t1`/`t2` matches on words like `REST1`/`TEST1` and excluding 4D runs from anatomical `T1w`/`T2w`/`FLAIR` export.
  - Accept rescaled int16-to-float32 defacing output (such as Philips MRI) in Study De-identify, export plain gantry-tilted CT `_Tilt` volumes while preserving base sidecar metadata when dcm2niix omits a `_Tilt` JSON and refusing interpolated `_Tilt_Eq`/`_Eq` volumes as unequal slice spacing, drop `_ROI` overlays, record omitted overlays and tilt-corrected volumes in the report, avoid false residual collisions when an institution field repeats the manufacturer or dcm2niix's `"None"` placeholder, and name the colliding standard field when a residual identifier blocks export.
  - Keep the BIDS `sub-`/`ses-` layout when "Anonymize" is enabled in ReproIn while rewriting `Unknown/` stems before `sub-`/`ses-` labels, replacing subject/session labels with typed or neutral labels across paths, tables, `IntendedFor`, text files and logs, stripping provenance identifiers (>= 4 chars) from free-text BIDS entity values with collision disambiguation and companion consistency (warning on shorter patient IDs instead of corrupting valid labels), clearing NIfTI header text fields and extensions, filtering scan sidecars through a strict technical allowlist, scrubbing `participants.tsv`, `scans.tsv` and internal provenance, redacting UIDs and input filenames from both normal and failure logs, noting that Study Description folder names are kept, reporting unreadable sidecars, and warning when no `sub-*` folder is produced.
  - Extract shared functional group metadata from Enhanced MR DICOMs in dicompare (both web worker and `@neurodesk/dicompare` CLI) so Siemens XA, Canon and Philips Enhanced acquisitions evaluate acquisition parameters instead of reporting them as missing.

## 0.15.20261216

## 0.15.20261124

## 0.15.20261120

## 0.15.20261119

## 0.15.20261113

## 0.15.20261111

## 0.15.20261110

## 0.15.20261109

## 0.15.20261108

## 0.15.20261106

### Patch Changes

- 0e92d6e: Restore the landing page at / and move the workspace to /workspace. A strip under the Neurodesk bar links Home, Workspace and the Schema Library and shows the dicompare-web release the deployment is synced to. Files handed over from another app still open in the workspace. The upstream sync now follows dicompare-web releases instead of main.
- 0e92d6e: Merge upstream astewartau/dicompare-web v0.15.5 (d3d0879..5dbbeea):

  - Fix spine and ABCD library schemas
  - Merge pull request #33 from astewartau/fix/spine-abcd-schemas
  - Serve the GitHub Pages build from /dicompare-web/
  - Merge pull request #35 from astewartau/fix/pages-subpath-base
  - chore: bump version to 0.15.5

## 0.15.20261104

## 0.15.20261103

## 0.15.20261031

## 0.15.20261027

## 0.15.20261024

## 0.15.20261022

## 0.15.20261020

## 0.15.20261019

## 0.15.20261018

## 0.15.20261017

### Patch Changes

- Report asynchronous UI failures through the status footer and technical log, retain awaited session loading, and allow failed thumbnail preparation to retry.

  Retain the command line's schema-generation Python after upstream moved web schema exports to JavaScript. Its generated schema and reference outputs are unchanged.

## 0.15.20261016

## 0.15.20261015

### Minor Changes

- 81ec8a2: Add the `dicompare` portable command line. It runs the web app's Pyodide build
  and pinned dicompare wheel in Node, offline, with the worker's own Python calls:
  `analyze`, `compare` (the compliance report) and `build-schema`, plus the app's
  schema library. Its reports match the web app's downloads.
