---
"tumor-kinetics": patch
"@neurodesk/tumor-kinetics": patch
"dce-mri": patch
"@neurodesk/dce-mri": patch
"dsc-mri": patch
"asl-perfusion": patch
"@neurodesk/asl-perfusion": patch
"t2-mapping": patch
"@neurodesk/t2-mapping": patch
"myelin-water": patch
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

- **Tumor Kinetics**: Detect unequivocal progression of baseline non-target lesions as PD with a warning, and classify new measurable lesions after a tumour-free or non-measurable baseline as PD instead of NE.
- **DCE-MRI**: Accept small negative pre-contrast CSV AIF noise (clipped to 0 with a note; warn on large negatives) and warn when dynamic scan durations look like minutes rather than seconds.
- **PET Kinetics**: Warn when dynamic PET scan durations look like minutes rather than seconds.
- **ASL Perfusion**: Warn when post-label delay, labelling duration, or blood T1 look like seconds rather than milliseconds, when majority-negative CBF suggests exchanged Control and Label images, or when default timings are left unchanged.
- **T2 Mapping**: Exclude unbounded T2 fits above 10× the last echo time, report median and IQR alongside mean, warn on echo times that look like seconds, and leave echo times empty until supplied or loaded from an example.
- **Myelin Water & DSC-MRI & B1+/B0 Mapping**: Leave required acquisition timings empty on fresh load in Myelin Water and DSC-MRI, preserve matching-grid companion masks/images (and user-entered TR in DSC-MRI) when re-picking the primary scan while announcing cleared mismatched companions, validate explicit phase-unit ranges in B1+/B0 Mapping, and report the 32M-sample limit with a cropping hint on oversized volumes.
- **Dixon Fat & R2* Iron**: Reject multi-echo times that look like seconds (< 0.5 ms max TE), withhold LIC summaries when more than half of voxels saturate the R2* upper bound, report the 32M-sample limit in R2* Iron, and accept `xyzt_units=0` NIfTI headers assuming millimetres with a warning.
- **PC-Flow**: Warn when `cm/s` encoding receives values inside ±π at high VENC, accept 3D `x×y×frames` ROI masks as dynamic 2D frames (and name the mask in slice-count refusals), and accept `xyzt_units=0` headers assuming millimetres with a warning.
- **CEST-MRI**: Reject saturation frequency offsets entered in Hz rather than ppm and accept `xyzt_units=0` NIfTI headers assuming millimetres with a warning.
