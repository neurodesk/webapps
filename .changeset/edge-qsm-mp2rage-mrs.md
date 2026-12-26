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

Handle edge-case inputs and clearer warnings across MR-spectroscopy, QSMbly, Easy MP2RAGE, PhantomKit, and Pipeline Builder:

- **MR-spectroscopy (`lcmodel`)**: Keep metabolite names and ratios on LCModel prior-outlier rows (`+`/`-`), pair infix and hyphen/dot water references (`P-act`/`P-ref`, `P.act`/`P.ref`, `SVS-ref.nii.gz`), warn when an unsuppressed water scan is loaded as a metabolite spectrum, and show specific loader errors for missing companion files or truncated TWIX files.
- **QSMbly (`qsmbly`)**: Order multi-echo magnitude and phase files by sidecar `EchoTime` when complete, check annotated echoes before running, let removing JSON sidecars clear wrong echo times without discarding manual order, and show validation and run errors in the status bar.
- **Easy MP2RAGE (`easy-mp2rage`)**: Read BIDS MP2RAGE sidecar fields (applying slice partial Fourier to scalar `NumberShots` and ignoring B1/SA2RAGE sidecars), note preset or assumed parameters, normalize `-0.5..0.5` and lightly overshooting resampled UNI inputs while refusing out-of-range UNI or millisecond timing parameters.
- **PhantomKit (`phantomkit`)**: Report template alignment quality (foreground Dice, correlation, and NMI), warn in the status bar, report, and exports when alignment is poor, and retry transient HTTP errors when downloading pinned phantom templates.
- **Pipeline Builder (`pipeline-builder`)**: Catch step cycles, self-references, and undeclared workflow inputs in step conditions before export while warning on unknown step parameters or unrecognized condition syntax.
