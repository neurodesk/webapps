---
"@neurodesk/lcmodel": minor
"lcmodel": minor
---

Add AG Henning `MR_spectroS` 12-step preprocessing (including metabolite-cycled MRS) and ProFit-1D–style `mAIC` spline baseline smoothness selection to MR-spectroscopy:

- Rust port of `MR_spectroS` (`exes/fida/src/ops/mr_spectros.rs`) covering tail truncation (250 ms), pre-coil-combination FID frequency/phase alignment, metabolite-cycled `MC-Rescale` and `MC-Recon` (including NIfTI-MRS `DIM_METCYCLE`), transient summation, per-coil Klose eddy-current correction, SVD coil combination, NAA spectral alignment, 3-pass HSVD water suppression, `ReverseMC` with 4th HSVD pass, final 200 ms truncation, and ProFit-1D–compatible `BRUKER= T` `.RAW` export.
- Read-only LCModel conditional spline baseline effective dimension (`ED`) and modified AIC (`mAIC`, Borbath et al. 2021) diagnostics in `exes/lcmodel` without altering Fortran-ported solver parity, paired with an opt-in `baselineSelection: "maic"` `dkntmn` sweep in `@neurodesk/lcmodel`.
- Opt-in controls in `/mr-spectroscopy` (`Preprocessing` pipeline selector, detector phase-cycling toggle, and `Fitting settings` baseline selection), matching CLI flags (`--preprocessing-pipeline`, `--mc-undo-phase-cycling`, `--baseline-selection`), WebMCP contract parameters/artifacts, HTML report provenance, and citations (Borbath et al. 2021; Giapitzakis et al. 2018).
