---
"@neurodesk/webapp-components": patch
"@neurodesk/analysis-workspace": patch
"@neurodesk/dwi2trx": patch
"asl-perfusion": patch
"b1-b0-mapping": patch
"bison": patch
"cartilage-t1rho": patch
"dce-mri": patch
"dermoscope": patch
"dermvit": patch
"dsc-mri": patch
"dwi2trx": patch
"expression-map": patch
"interval-tools": patch
"lst-ai": patch
"mt-mri": patch
"musclemap": patch
"myelin-water": patch
"pet-kinetics": patch
"pet-suvr": patch
"photo-followup": patch
"seedseg": patch
"skin-chromophore": patch
"t1-mapping": patch
"t2-mapping": patch
"tumor-kinetics": patch
---

Fix shared file reading, page-drop routing, and progress-bar edge cases across webapps:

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
