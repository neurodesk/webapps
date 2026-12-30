# photo-followup

## 0.1.20261230

### Patch Changes

- f1c3e8e: Fix visit ordering, tabular CSV handling, multi-echo DICOM stacking, and cell-tracking edge cases across analysis-workspace apps:

  - Stack multi-echo and multi-contrast DICOM series into 4D volumes and prefill timing parameters on 4D scan fields (including uniform echo spacing and VFA mode), report echo splits clearly on 3D fields, and refuse ambiguous mixed magnitude-and-phase DICOM series so users separate magnitude and phase before loading.
  - Support semicolon-delimited CSVs, European decimal-comma tables, unquoted tab headers, multi-line quoted headers, and R `write.csv` blank row-name headers, and stop prefixing signed numbers with apostrophes in exported CSVs.
  - Order visits numerically (including negative and decimal numbers), by date/time (ISO and unambiguous day/month-first), by numbered/duration labels, by clinical stage (pre/post, before/after), or by merged within-subject order instead of alphabetical collation; skip and count missing cohort measurements; prefer the most complete non-index metric column; report `baseline_visit` and late-starting subjects; and report sample SD (n − 1) in Cohort Explorer.
  - Preserve within-lesion visit order and date/stage order in Photo Follow-up and report the chosen baseline visit.
  - Order Orthodontic Progress visit files by date, sequence number, duration, or clinical stage (before/after, pre/post), warn when falling back to alphabetical order, show the first and last filenames in the table header, and allow keyboard-accessible reordering before running.
  - Accept multi-page 2D+T label TIFF stacks in Cell Tracker, warn when `slices=N` pages are read as time, refuse multi-channel or 4D (Z+T) TIFF hyperstacks (split to a single-channel 2D+T label stack or select/project one Z-slice before tracking), recognise calendar dates and clock times in frame filenames when checking for missing frames and adjusting calibrated speeds, warn when masks hold disconnected binary regions, and display minimum file count guidance.

- d37c324: Fix shared file reading, page-drop routing, and progress-bar edge cases across webapps:

  - Decode big-endian 16/32-bit horizontal-predictor (predictor 2) and float floating-point-predictor (predictor 3) TIFFs accurately instead of corrupting pixels.
  - Convert 8-bit YCbCr and 4-ink CMYK (`InkSet` 1) TIFF pages (including JPEG-compressed H&E slides) to RGB planes in `openTiffPlanes`, keep CIELab and custom/multi-ink separated TIFFs as raw sample planes, and refuse non-JPEG chroma-subsampled YCbCr cleanly.
  - Scale `writeTiffStack` X/YResolution denominators by powers of ten so sub-nanometre electron microscopy pixel sizes round-trip without uint32 overflow while keeping normal TIFF output byte-identical.
  - Report unsupported 1-bit bilevel TIFF masks as 1-bit rather than 0-bit.
  - Read JPEG EXIF orientation so portrait/rotated phone photos load upright instead of failing with a header dimension mismatch.
  - Treat unspecified NIfTI spatial units (`xyzt_units = 0`, nibabel/MATLAB default) as millimetres with a report warning, accept single-slice 3D/2D NIfTI volumes and NaN background voxels in quantitative apps, and report truncated `.nii.gz` files clearly instead of "Failed to fetch" or "Invalid image size".
  - Show truncated NIfTI load errors in MuscleMap and SeedSeg and keep Run disabled until a valid image loads.
  - Route multi-contrast page drops by BIDS/clinical contrast filename (`data-contrast`) in BISON and LST-AI, and accept two dropped files together in Interval Tools and Expression Map.
  - Stop indeterminate footer progress animations when a load fails or ends without `end()`.
  - Accept transposed `N × 3` bvec tables, comma-separated gradient files, and `NaN` directions on `b0` volumes in the shared diffusion gradient parsers and DWI2TRX.

- 8f21232: Publish Example Data Wave 2 bundles to Hugging Face (`neurodeskorg/webapps@6f80d6d7790bc000afe0b6e59d165cd7d8b60730`), wire 69 real-measured example bundles across 65 webapps with 207 offline attribution files (`README.md`, verbatim `LICENSE`, `NOTICE.txt`), clear `plasmid-verify` from `registry/upload-only.json`, mirror 12 formerly online-only dental publisher examples into the offline asset lock, and update example hydration, concurrency guards, and disclosures across 15 apps (`cbct-qa`, `ceph-3d`, `cbct-ceph`, `pa-ceph`, `smile-design`, `canal-tracer`, `dental-film-ruler`, `cbct-panorama`, `implant-planner`, `canal-curvature`, `bone-level`, `mandible-indices`, `surfannotate`, `cryo-em`, and `study-deidentify`).
- Updated dependencies [c1ece03]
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
- Updated dependencies [f1c3e8e]
- Updated dependencies [29cc3dd]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [98538ea]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [8605d6c]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [85025fb]
- Updated dependencies [85025fb]
- Updated dependencies [916684e]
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
  - @neurodesk/analysis-workspace@0.1.3
  - @neurodesk/webapp-components@0.30.0

## 0.1.20261213

### Minor Changes

- Add Photo Follow-up. Compare calibrated wound and lesion areas across visits. Includes Dermoscopy · paired captures, downloadable results and run settings.

### Patch Changes

- Describe expected measurements and limitations for public cases. Open result tables in local Data Science tools and pass ROI inputs to Radiomics.
- Updated dependencies
  - @neurodesk/analysis-workspace@0.1.2
