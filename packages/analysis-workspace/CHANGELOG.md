# @neurodesk/analysis-workspace

## 0.1.3

### Patch Changes

- c1ece03: Show which result is open when switching views from the toolbar or the output list. Give ASL Perfusion and T2 Mapping summary tables distinct names from their maps. Keep units and visit identifiers together in narrow tables.
- f1c3e8e: Fix visit ordering, tabular CSV handling, multi-echo DICOM stacking, and cell-tracking edge cases across analysis-workspace apps:

  - Stack multi-echo and multi-contrast DICOM series into 4D volumes and prefill timing parameters on 4D scan fields (including uniform echo spacing and VFA mode), report echo splits clearly on 3D fields, and refuse ambiguous mixed magnitude-and-phase DICOM series so users separate magnitude and phase before loading.
  - Support semicolon-delimited CSVs, European decimal-comma tables, unquoted tab headers, multi-line quoted headers, and R `write.csv` blank row-name headers, and stop prefixing signed numbers with apostrophes in exported CSVs.
  - Order visits numerically (including negative and decimal numbers), by date/time (ISO and unambiguous day/month-first), by numbered/duration labels, by clinical stage (pre/post, before/after), or by merged within-subject order instead of alphabetical collation; skip and count missing cohort measurements; prefer the most complete non-index metric column; report `baseline_visit` and late-starting subjects; and report sample SD (n − 1) in Cohort Explorer.
  - Preserve within-lesion visit order and date/stage order in Photo Follow-up and report the chosen baseline visit.
  - Order Orthodontic Progress visit files by date, sequence number, duration, or clinical stage (before/after, pre/post), warn when falling back to alphabetical order, show the first and last filenames in the table header, and allow keyboard-accessible reordering before running.
  - Accept multi-page 2D+T label TIFF stacks in Cell Tracker, warn when `slices=N` pages are read as time, refuse multi-channel or 4D (Z+T) TIFF hyperstacks (split to a single-channel 2D+T label stack or select/project one Z-slice before tracking), recognise calendar dates and clock times in frame filenames when checking for missing frames and adjusting calibrated speeds, warn when masks hold disconnected binary regions, and display minimum file count guidance.

- 29cc3dd: Harden quantitative MRI, perfusion, PET kinetics, and longitudinal tumor response apps against edge-case inputs and unit mix-ups:

  - **Tumor Kinetics**: Detect unequivocal progression of baseline non-target lesions (using largest fragment length, summed baseline comparison for merged components, mixed target/non-target coalescence nadir adjustment, and RECIST 1.1 §4.3.4 criteria distinguishing non-measurable-only disease from mixed measurable/non-measurable disease where substantial overall burden increase is also required; warning for reader review on diameter or substantial through-plane volume growth below the automatic PD threshold), and classify new measurable lesions after a tumour-free or non-measurable baseline as PD instead of NE.
  - **DCE-MRI**: Accept small negative pre-contrast CSV AIF noise (clipped to 0 with a note; refuse majority-negative or inverted AIFs) and warn when dynamic scan durations look like minutes rather than seconds.
  - **PET Kinetics**: Warn when dynamic PET scan durations look like minutes rather than seconds.
  - **ASL Perfusion**: Warn when post-label delay, labelling duration, or blood T1 look like seconds rather than milliseconds, when majority-negative CBF suggests exchanged Control and Label images, or when default timings are left unchanged.
  - **T2 Mapping**: Exclude unbounded T2 fits above the ceiling (default 10× the last echo time), report median and IQR alongside mean, warn on echo times that look like seconds, and leave echo times empty until supplied or loaded from an example.
  - **Myelin Water, DSC-MRI, and B1+/B0 Mapping**: Leave required acquisition timings unset in UI and agent schemas for Myelin Water and DSC-MRI (and report assumed defaults in CLI provenance), share a companion guard that keeps companions only when the re-picked primary has matching filename and identical bytes (size + SHA-256), gates Run until companion validation finishes, clears stale companions (including paired images) and DSC-MRI header TR on different files with Undo restoration of companion slots and acquisition settings, validates explicit phase-unit ranges (including rejecting radian-range data under Siemens modes) in B1+/B0 Mapping, and reports the 32M-sample limit with a cropping hint on oversized volumes.
  - **Dixon Fat**: Reject multi-echo times entered in seconds (< 0.1 ms max TE) while preserving bone UTE echo trains.
  - **R2\* Iron**: Reject multi-echo times entered in seconds (< 0.1 ms max TE), withhold liver iron summaries per region when more than half of that region saturates the R2\* upper bound (preserving valid regions and valid-voxel counts while omitting empty LIC maps), report the 32M-sample limit with a cropping hint, and accept `xyzt_units=0` NIfTI headers in the browser app assuming millimetres with a warning.
  - **PC-Flow**: Warn when `cm/s` encoding receives values inside ±π at high VENC, accept `x×y×frames` (3D and 4D×1) ROI masks as dynamic 2D frames in both app and CLI with consistent in-plane corner-displacement alignment checks (reporting frame-count mismatches clearly), and accept `xyzt_units=0` headers in the browser app assuming millimetres with a warning.
  - **CEST-MRI**: Reject saturation frequency offsets entered in Hz rather than ppm before separating M0 frames (without letting repeated M0 references trigger false positives), and accept `xyzt_units=0` NIfTI headers in the browser app assuming millimetres with a warning.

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

- 98538ea: Show loaded input data immediately in the viewer upon selecting an example or loading files (3D/4D NIfTI slice preview with optional label overlay, 2D image preview, and table preview in `@neurodesk/analysis-workspace`; DC-removed raw trace preview in `eeg-explorer`) before running analysis.
- 8605d6c: B1 and B0 mapping require scan-specific flip angles, timing and field strength for the selected method. DCE requires verified RF excitation spacing and flip angle for SPGR conversion. Matching sidecars can supply these values.

  MTsat and variable flip angle T1 mapping now read flip angles and repetition times from matching JSON files or ask for them. Both recognize BIDS excitation repetition times. Replacing a B1+ map or mask keeps the scan and discards the old companion. Browser automation can load split DICOM echoes and their timings. The workspace explains when NIfTI-2 scans cannot be previewed.

  Command-line readers warn when they assume millimetres for uncoded spatial units. ASL, T2 and PET SUVR tables and CSVs identify population standard deviations. Tumor Kinetics uses its usual thresholds for missing optional settings and respects an explicit zero diameter.

- c35b57d: Explain damaged or oversized gzip inputs and handle rotated PNG images. BISON and CALMaR load the shared reader in their denoising and report workers. Page drops in registration workflows now replace scans without filling optional fields. Region statistics skip missing intensities, and saved warnings omit filenames even when the message was cut short.
- 85025fb: Send original image and label pairs to Radiomics and open measurement tables in Table Profile or Histogram.
- 916684e: Add `inputRequirements` mode-aware slot gating and affine-checked mask overlay preview to `@neurodesk/analysis-workspace`.
- 0f1fb3e: Open a selected result directly in another app on the same site. The result picker lists apps that accept the file format, leaves original inputs out and keeps individual downloads available. Table transfers preserve the original cell text while downloaded CSV files keep their spreadsheet protection.
- 7e6a226: Fix shared workspace input previews, table/chart readability, contrast formatting, NIfTI display scaling, and publisher example caching:

  - Preserve the primary scan and example parameters only when clearing an optional companion input (while still resetting sample files and settings on personal uploads or clearing required inputs), keep the live input preview visible while an analysis is running, and add an "Input preview" choice to the result selector after completion without invalidating downloads.
  - Lazily load TIFF decoding to render `.tif`/`.tiff` single-page, multi-page, and multi-file stacks before running without bundling `geotiff` into non-TIFF apps; pick the first non-empty frame for 4D integer label-map previews instead of averaging across time; choose noise-thresholded mid-volume slices in `bestNonEmptySlice()`; compute robust 1st–99th percentile `displayMin`/`displayMax` and non-empty initial slices in `imageResult()`.
  - Plot strictly monotonic numeric line labels at true numeric x-coordinates, deduplicate repeated x-axis tick labels in grouped bar charts, and right-align numeric `<th>` column headers alongside numeric `<td>` cells.
  - Widen `.nd-contrast-input` so 5+ character W/L values do not clip, allow wide `.nd-report-stack` tables to use full viewer width and scroll cleanly while keeping prose/lists/grids capped at 760px, allow `.nd-stat-card` values to wrap without overflow, and increase horizontal padding (`--nd-space-xs` to `--nd-space-sm`) and word wrapping (`overflow-wrap: break-word` inside `.nd-table-scroll`) on shared `.nd-data-table` cells across all apps.
  - Normalize `-0` to `0` in `formatIntensity()`, add opt-in `calMax: "robust"` (98th non-zero percentile) in `NiftiUtils` for `dwicorrect`'s preview volume while keeping exact raw-max default `cal_max` for byte-reproducible reference baselines, and speed up and cache verified `publisherExample` extractions (including `halleBoneFraction`).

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
- Updated dependencies [95a7309]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [17a5895]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [85025fb]
- Updated dependencies [b1a3f1f]
- Updated dependencies [781ac80]
- Updated dependencies [1ba1091]
- Updated dependencies [0f1fb3e]
- Updated dependencies [c3fccea]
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
- Updated dependencies [f086c1c]
- Updated dependencies [0252eb4]
- Updated dependencies [f65d3fe]
- Updated dependencies [2911aaa]
- Updated dependencies [340dd99]
- Updated dependencies [c3f08e0]
- Updated dependencies [33d2ee0]
  - @neurodesk/webapp-components@0.30.0
  - @neurodesk/registration@0.2.0

## 0.1.2

### Patch Changes

- Apply the sample acquisition settings in interactive and automated runs, then restore user settings when replacing the example.

## 0.1.1

### Patch Changes

- Share input validation, local worker execution, reports, slice previews and downloads across quantitative analysis apps.
