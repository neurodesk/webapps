---
"@neurodesk/analysis-workspace": patch
"cohort-explorer": patch
"photo-followup": patch
"ortho-progress": patch
"cell-tracker": patch
---

Fix visit ordering, tabular CSV handling, multi-echo DICOM stacking, and cell-tracking edge cases across analysis-workspace apps:

- Stack multi-echo and multi-contrast DICOM series into 4D volumes and prefill timing parameters on 4D scan fields (including uniform echo spacing and VFA mode), report echo splits clearly on 3D fields, and refuse ambiguous mixed magnitude-and-phase DICOM series so users separate magnitude and phase before loading.
- Support semicolon-delimited CSVs, European decimal-comma tables, unquoted tab headers, multi-line quoted headers, and R `write.csv` blank row-name headers, and stop prefixing signed numbers with apostrophes in exported CSVs.
- Order visits numerically (including negative and decimal numbers), by date/time (ISO and unambiguous day/month-first), by numbered/duration labels, by clinical stage (pre/post, before/after), or by merged within-subject order instead of alphabetical collation; skip and count missing cohort measurements; prefer the most complete non-index metric column; report `baseline_visit` and late-starting subjects; and report sample SD (n − 1) in Cohort Explorer.
- Preserve within-lesion visit order and date/stage order in Photo Follow-up and report the chosen baseline visit.
- Order Orthodontic Progress visit files by date, sequence number, duration, or clinical stage (before/after, pre/post), warn when falling back to alphabetical order, show the first and last filenames in the table header, and allow keyboard-accessible reordering before running.
- Accept multi-page 2D+T label TIFF stacks in Cell Tracker, warn when `slices=N` pages are read as time, refuse multi-channel or 4D (Z+T) TIFF hyperstacks (split to a single-channel 2D+T label stack or select/project one Z-slice before tracking), recognise calendar dates and clock times in frame filenames when checking for missing frames and adjusting calibrated speeds, warn when masks hold disconnected binary regions, and display minimum file count guidance.
