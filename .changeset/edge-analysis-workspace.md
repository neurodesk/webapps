---
"@neurodesk/analysis-workspace": patch
"cohort-explorer": patch
"photo-followup": patch
"ortho-progress": patch
"cell-tracker": patch
---

Fix visit ordering, tabular CSV handling, multi-echo DICOM stacking, and cell-tracking edge cases across analysis-workspace apps:

- Stack multi-echo and multi-contrast DICOM series into 4D volumes and prefill timing parameters on 4D scan fields, while reporting echo splits clearly on 3D fields.
- Support semicolon-delimited CSVs, European decimal-comma tables, and R `write.csv` blank row-name headers, and stop prefixing signed numbers with apostrophes in exported CSVs.
- Order visits numerically (including negative and decimal numbers), by date (ISO and unambiguous day/month-first), or by file order instead of alphabetical collation; skip and count missing cohort measurements; avoid auto-selecting row-number columns; and report sample SD (n − 1) in Cohort Explorer.
- Preserve CSV row order and date order in Photo Follow-up and report the chosen baseline visit.
- Order Orthodontic Progress visit files by date, sequence number, or clinical stage (before/after, pre/post), show the first and last filenames in the table header, and allow reordering before running.
- Accept multi-page label TIFF stacks in Cell Tracker, detect missing frame numbers and adjust calibrated speeds across gaps, warn when inputs look like binary 0/255 masks, and display minimum file count guidance.
