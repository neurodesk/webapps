---
"@neurodesk/samsrf": minor
"samsrf": minor
---

Add an interactive SamSrf inspection workspace (`Inspect` view tab and sidebar disclosure) backed by `@neurodesk/samsrf/inspect`:

- Inspect observed vs. predicted BOLD time series (forward pRF with canonical, subject, custom, or fitted HRF, CSS, and downsampling; CF target vs. peak seed `Vx` with ROI-scoped global-signal correction; RC peak-pixel OLS replay), 2D pRF / CF seed spatial profiles, cross-vertex summary scatters, two-result map comparisons (with circular error for polar angle and physical-unit checks), and CSV time-series export.
- Load saved SamSrf results (`_maps.zip`, standalone `_lossless.bin`, or loose scalar GIfTI maps with optional `_provenance.json` / `_model.json`) directly without re-running an analysis, and attach matching runs/apertures (or CF seed/template) afterwards to unlock time-series replay.
- Pick vertices directly on the 3D cortical surface with click-without-drag depth picking and a synchronized vertex marker layer.
