---
"@neurodesk/mri2vid": patch
"@neurodesk/runtime-support": patch
"@neurodesk/study-deidentify": patch
"dcm2niix": patch
"dicomview": patch
"study-deidentify": patch
"reproin": patch
"dicompare": patch
---

Improve DICOM conversion, inspection, comparison and de-identification across challenging scanner exports:

- Support Explicit VR Big Endian (`1.2.840.10008.1.2.2`) DICOM files in the shared DICOM reader, DICOM View header table and dcm2niix converter.
- Skip stray non-DICOM, empty or non-MR secondary capture files in dcm2niix when valid MRI series are present, logging each skipped file in the technical console, and surface missing or unequal slice spacing warnings and resampled `_Eq` companions in dcm2niix and DICOM View.
- Escape unescaped control characters (such as ISO 2022 escape sequences) in dcm2niix JSON sidecars, decode Japanese/Korean/Chinese/Thai DICOM character sets in Study De-identify, and map WebAssembly decoder traps to a clear user-facing error message.
- Use token boundaries when suggesting BIDS scan types in dcm2niix and exclude 4D runs from anatomical `T1w`/`T2w`/`FLAIR` export.
- Accept rescaled int16-to-float32 defacing output (such as Philips MRI) in Study De-identify, handle `_Tilt` CT companions, drop `_ROI` overlays, report `_Eq` unequal slice spacing clearly, avoid false residual collisions when an institution field repeats the manufacturer or dcm2niix's `"None"` placeholder, and name the colliding standard field when a residual identifier blocks export.
- Keep the BIDS `sub-`/`ses-` layout when "Anonymize sidecars" is enabled in ReproIn by stripping identifying sidecar fields, participant demographics, scan timestamps and internal provenance after the post-pass, and warn in the status bar when no `sub-*` folder is produced.
- Extract shared functional group metadata from Enhanced MR DICOMs in dicompare so Siemens XA, Canon and Philips Enhanced acquisitions evaluate acquisition parameters instead of reporting them as missing.
