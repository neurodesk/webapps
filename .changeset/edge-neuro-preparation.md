---
"niimath": patch
"degibbs": patch
"@neurodesk/degibbs": patch
"syncro": patch
"hmc": patch
"@neurodesk/hmc": patch
"noddi": patch
"@neurodesk/noddi": patch
"me-ica": patch
"dwicorrect": patch
"@neurodesk/dwicorrect": patch
"sdc": patch
"@neurodesk/sdc": patch
"fastprep": patch
"@neurodesk/fastprep": patch
---

- **NiiMath:** Always run commands on the loaded source volume with overlay off, and fail with a missing-operand message instead of reusing the input image.
- **Degibbs:** Replace non-finite voxels with 0 during 2D FFT ringing removal (warning on non-finite voxels and any entirely non-finite frames in the status, log, and sidecar) and refuse images with no finite voxels.
- **SYNcro:** Clear the previous patient's lesion map, pathological scan, and CT flag when replacing or clearing the primary scan.
- **HMC:** Rotate FSL b-vectors with unit direction cosines, x-flip for `det(affine) > 0`, and unit renormalisation for RAS and anisotropic series.
- **NODDI:** Cluster b-values within 50 s/mm² so single-shell acquisitions jittered around multiples of 50 (e.g. 745/750/755) disable NODDI.
- **ME-ICA:** Clear the previous brain mask on new echoes, show active masks in the summary, and warn on millisecond or mixed-unit sidecar `EchoTime`.
- **DWI Correct:** Report ignored extra images with their grid-offset reason and warn on post-correction within-shell volume misalignment.
- **SDC:** Report orientation offset and corner displacement when reverse-PE images share matrix size but have different affines.
- **fastprep:** Allow BIDS anatomical images without a JSON sidecar while still requiring sidecars for `bold`, `phasediff`, and `epi`.
