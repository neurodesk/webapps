---
"@neurodesk/samsrf": minor
"samsrf": minor
---

Improve out-of-the-box MATLAB SamSrf parity and workflow hardening: default forward pRF runs to the standard scaled exponential `2D Gaussian` grid (`gaussian`) while keeping `example-gaussian` selectable, add a **Use MATLAB fit settings** action in Advanced settings (`Data_Precision: "single"` for supported models and `Css_Convention: "samsrf"` when CSS is active, with immediate single-precision refusal validation and no-op preservation), prefer stored `nR^2` over raw `R^2` for `Seed_Fine_Fit` quality gating (`buildSeedMatrix`, `qualityRow: 'auto'`), viewer map thresholding (evaluated in float64 to stay consistent with Inspect), and inspector scatters/comparisons (matching MATLAB `samsrf_surf` and row-1 gating while keeping raw `R^2` for Peak R² and R²-vs-ceiling plots), and harden bilateral run preprocessing and provenance to use the paired sorted order returned by `pairHemisphereRuns`.
