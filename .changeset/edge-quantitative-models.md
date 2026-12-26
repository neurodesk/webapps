---
"@neurodesk/analysis-workspace": patch
"tumor-kinetics": patch
"@neurodesk/tumor-kinetics": patch
"dce-mri": patch
"@neurodesk/dce-mri": patch
"dsc-mri": patch
"@neurodesk/dsc-mri": patch
"asl-perfusion": patch
"@neurodesk/asl-perfusion": patch
"t2-mapping": patch
"@neurodesk/t2-mapping": patch
"myelin-water": patch
"@neurodesk/myelin-water": patch
"b1-b0-mapping": patch
"@neurodesk/b1-b0-mapping": patch
"pet-kinetics": patch
"@neurodesk/pet-kinetics": patch
"cest-mri": patch
"@neurodesk/cest-mri": patch
"dixon-fat": patch
"@neurodesk/dixon-fat": patch
"r2star-iron": patch
"@neurodesk/r2star-iron": patch
"pc-flow": patch
"@neurodesk/pc-flow": patch
---

Harden quantitative MRI, perfusion, PET kinetics, and longitudinal tumor response apps against edge-case inputs and unit mix-ups:

- **Tumor Kinetics**: Detect unequivocal progression of baseline non-target lesions (using largest fragment length, summed baseline comparison for merged components, mixed target/non-target coalescence nadir adjustment, and RECIST 1.1 §4.3.4 criteria distinguishing non-measurable-only disease from mixed measurable/non-measurable disease where substantial overall burden increase is also required; warning for reader review on diameter or substantial through-plane volume growth below the automatic PD threshold), and classify new measurable lesions after a tumour-free or non-measurable baseline as PD instead of NE.
- **DCE-MRI**: Accept small negative pre-contrast CSV AIF noise (clipped to 0 with a note; refuse majority-negative or inverted AIFs) and warn when dynamic scan durations look like minutes rather than seconds.
- **PET Kinetics**: Warn when dynamic PET scan durations look like minutes rather than seconds.
- **ASL Perfusion**: Warn when post-label delay, labelling duration, or blood T1 look like seconds rather than milliseconds, when majority-negative CBF suggests exchanged Control and Label images, or when default timings are left unchanged.
- **T2 Mapping**: Exclude unbounded T2 fits above the ceiling (default 10× the last echo time), report median and IQR alongside mean, warn on echo times that look like seconds, and leave echo times empty until supplied or loaded from an example.
- **Myelin Water, DSC-MRI, and B1+/B0 Mapping**: Leave required acquisition timings unset in UI and agent schemas for Myelin Water and DSC-MRI (and report assumed defaults in CLI provenance), share a companion guard that keeps companions only when the re-picked primary has matching filename and identical bytes (size + SHA-256), gates Run until companion validation finishes, clears stale companions (including paired images) and DSC-MRI header TR on different files with Undo restoration of companion slots and acquisition settings, validates explicit phase-unit ranges (including rejecting radian-range data under Siemens modes) in B1+/B0 Mapping, and reports the 32M-sample limit with a cropping hint on oversized volumes.
- **Dixon Fat**: Reject multi-echo times entered in seconds (< 0.1 ms max TE) while preserving bone UTE echo trains.
- **R2* Iron**: Reject multi-echo times entered in seconds (< 0.1 ms max TE), withhold liver iron summaries per region when more than half of that region saturates the R2* upper bound (preserving valid regions and valid-voxel counts while omitting empty LIC maps), report the 32M-sample limit with a cropping hint, and accept `xyzt_units=0` NIfTI headers in the browser app assuming millimetres with a warning.
- **PC-Flow**: Warn when `cm/s` encoding receives values inside ±π at high VENC, accept `x×y×frames` (3D and 4D×1) ROI masks as dynamic 2D frames in both app and CLI with consistent in-plane corner-displacement alignment checks (reporting frame-count mismatches clearly), and accept `xyzt_units=0` headers in the browser app assuming millimetres with a warning.
- **CEST-MRI**: Reject saturation frequency offsets entered in Hz rather than ppm before separating M0 frames (without letting repeated M0 references trigger false positives), and accept `xyzt_units=0` NIfTI headers in the browser app assuming millimetres with a warning.
