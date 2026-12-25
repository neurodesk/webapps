---
"lcmodel": patch
"@neurodesk/lcmodel": patch
"qsmbly": patch
"easy-mp2rage": patch
"@neurodesk/easy-mp2rage": patch
"phantomkit": patch
"@neurodesk/phantomkit": patch
"pipeline-builder": patch
---

Fix edge-case handling across MR-spectroscopy, QSMbly, Easy MP2RAGE, PhantomKit, and Pipeline Builder:

- **MR-spectroscopy (`lcmodel`)**: Preserve metabolite names and ratios when LCModel marks prior-outlier rows with `+` or `-` (displaying the flag in the table, CSV notes, and printable report); pair water references whose filenames include text after `ref`/`act` tokens and warn when a spectrum loaded as a metabolite scan is dominated by unsuppressed water; show specific loader reasons in the status bar for missing companion files (SDAT/SPAR) and truncated Siemens TWIX files.
- **QSMbly (`qsmbly`)**: Sort magnitude and phase buckets by sidecar `EchoTime` (and refuse mismatched echo ordering before running) so non-echo-sorted filenames reconstruct with the right echo times; display the first sentence of run failures in the status bar and open the technical console on failure.
- **Easy MP2RAGE (`easy-mp2rage`)**: Read standard BIDS MP2RAGE sidecar fields (`RepetitionTimePreparation`, `RepetitionTimeExcitation`, and `NumberShots`) and label any parameters that remain at preset defaults; normalize float-scaled UNI images (`-0.5` to `0.5`) before B1-corrected T1 mapping and reject out-of-range UNI inputs; validate MP2RAGE and SA2RAGE timing units (seconds, not milliseconds) and ordering (`0 < TI1 < TI2 < TR`) before running WebAssembly.
- **PhantomKit (`phantomkit`)**: Compute and report template alignment similarity (foreground Dice, correlation `r`, and normalized mutual information) after registration or regridding, warning visibly in the status bar, report, and exported JSON/HTML when alignment is low.
- **Pipeline Builder (`pipeline-builder`)**: Flag circular step dependencies, self-referencing steps, undeclared step inputs/parameters, and malformed step `condition` expressions as validation errors before export.
