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

Fix neuro preparation and diffusion edge cases across NiiMath, Degibbs, SYNcro, HMC, NODDI, ME-ICA, DWI Correct, SDC, and fastprep:

- **NiiMath:** Always run commands against the loaded source volume even when "Show result as overlay" is unticked, and stage the input under a distinct filename so commands missing an operand fail instead of operating on the input image itself.
- **SYNcro:** Clear the previous patient's optional lesion map, pathological scan, and "Primary is CT" flag when replacing or clearing the moving scan.
- **HMC:** Rotate FSL b-vectors using the image's unit direction cosines with an x-axis flip when `det(affine) > 0`, and renormalise rotated diffusion directions to unit length so RAS-stored and anisotropic series get accurate b-vectors.
- **NODDI:** Cluster sorted diffusion b-values within 50 s/mm² instead of rounding to multiples of 100 so single-shell acquisitions jittered around multiples of 50 (such as 745/750/755) are recognised as one shell and disable NODDI.
- **ME-ICA:** Clear the previous brain mask when loading a new set of echoes, display any active mask in the input summary, and interpret sidecar `EchoTime` values >= 1 s as milliseconds with a warning instead of multiplying them by 1000.
- **Degibbs:** Treat isolated or background non-finite voxels as 0 during 2D FFT ringing removal (with a warning and sidecar note) instead of spreading NaNs across entire slices, and refuse all-non-finite volumes.
- **DWI Correct:** Report ignored extra images (such as a slightly tilted reverse-PE b0) with their grid-offset reason in the sidebar, log, and status, and warn when post-correction within-shell alignment indicates residual volume misalignment.
- **SDC:** Report the orientation offset and maximum corner displacement when two reverse-PE images share matrix dimensions but have different affines.
- **fastprep:** Allow BIDS anatomical images whose suffix has no required sidecar keys (such as `T1w`) to run without a JSON sidecar while still requiring sidecars for BOLD and fieldmap images.
