---
"@neurodesk/lcmodel": patch
"lcmodel": patch
---

Fix MRSI geometry, indexing, ingestion, alignment, quantification, and viewer issues (#1410):

- **`.coord` grids & parsing**: gate ROI/B0 overlays behind an explicit NIfTI grid reference (header-only NIfTI-1/2 reader accepting complex NIfTI-MRS cubes), apply one study-wide 0/1-based index base with an in-place override, support native LCModel `sl<slice>_<row>-<col>` and `r<row>_c<col>(_s<slice>)?` names, preserve Fortran `D` exponents and glued numbers, warn on unreadable or truncated `.coord` blocks, and split SVG curves cleanly around non-finite points.
- **Spectral axes, alignment & averaging**: place DC at the exact `fftshift` center `n / 2` in Rust and JS, honor DICOM `(0018,9053)` ChemicalShiftReference, phase-align `DIM_DYN` averages across Rust and JS (direct and bounded-memory slab streaming), align ROI mean spectra using B0 maps (with SNR-gated complex phase alignment), QUEST global shifts, or SNR-gated zero-mean cross-correlation without bridging `PPMGAP`, and keep fit/baseline traces coupled under Match peaks.
- **QUEST time-domain fitting**: tighten per-metabolite MAP priors in both refinement and Fisher CRLB, rank broad Subtract-QUEST HSVD poles by energy with a single amplitude refit, include background nuisance columns and smooth residual-variance scaling in CRLB, and use projected-gradient convergence checks.
- **Ingestion & viewer usability**: stack multi-slice/multi-coil DICOM MRSI series and reject multi-series folders clearly, locate Siemens CSA headers via private creator `"SIEMENS CSA HEADER"`, reject untagged 5D DMI cubes while supporting explicit `DIM_COIL` (time and frequency domain), stream slab-based spectral maps, report out-of-coverage B0 voxels, fix 3D NiiVue canvas sizing, clarify P98 and shared colour scales, warn when keeping a prior T1, explain the QUEST MRSI default, handle non-1H (2H/31P) `.nii` and `.nii.gz` nucleus/field metadata and unavailable Raw SNR cleanly, and guard tiny ppm ranges against infinite tick loops.
