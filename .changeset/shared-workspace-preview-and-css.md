---
"@neurodesk/analysis-workspace": patch
"@neurodesk/webapp-components": patch
"dwicorrect": patch
---

Fix shared workspace input previews, table/chart readability, contrast formatting, NIfTI display scaling, and publisher example caching:

- Preserve the primary scan and example parameters only when clearing an optional companion input (while still resetting sample files and settings on personal uploads or clearing required inputs), keep the live input preview visible while an analysis is running, and add an "Input preview" choice to the result selector after completion without invalidating downloads.
- Lazily load TIFF decoding to render `.tif`/`.tiff` single-page, multi-page, and multi-file stacks before running without bundling `geotiff` into non-TIFF apps; pick the first non-empty frame for 4D integer label-map previews instead of averaging across time; choose noise-thresholded mid-volume slices in `bestNonEmptySlice()`; compute robust 1st–99th percentile `displayMin`/`displayMax` and non-empty initial slices in `imageResult()`.
- Plot strictly monotonic numeric line labels at true numeric x-coordinates, deduplicate repeated x-axis tick labels in grouped bar charts, and right-align numeric `<th>` column headers alongside numeric `<td>` cells.
- Widen `.nd-contrast-input` so 5+ character W/L values do not clip, allow wide `.nd-report-stack` tables to use full viewer width and scroll cleanly while keeping prose/lists/grids capped at 760px, allow `.nd-stat-card` values to wrap without overflow, and increase horizontal padding (`--nd-space-xs` to `--nd-space-sm`) and word wrapping (`overflow-wrap: break-word` inside `.nd-table-scroll`) on shared `.nd-data-table` cells across all apps.
- Normalize `-0` to `0` in `formatIntensity()`, add opt-in `calMax: "robust"` (98th non-zero percentile) in `NiftiUtils` for `dwicorrect`'s preview volume while keeping exact raw-max default `cal_max` for byte-reproducible reference baselines, and speed up and cache verified `publisherExample` extractions (including `halleBoneFraction`).
