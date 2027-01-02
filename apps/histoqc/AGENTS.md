# HistoQC app instructions

- `apps/histoqc/src/core/` holds the pure, DOM-free HistoQC digital pathology quality-control engine (`color.js`, `mask-morphology.js`, `filters.js`, `artifacts.js`, `metrics.js`, `pipeline.js`). Keep all modules deterministic and free of DOM/Worker globals so Node unit and reference-container parity tests import them directly.
- Numerical definitions (`rgb2gray`, `rgb_to_yuv`, `separate_stains`, `laplace` 3×3 reflect, `gaussian` nearest truncate=4, `sobel`, `disk`, 4-connected `remove_small_objects` / `remove_small_holes`, zero-padded `convolve2d` box mean) match `histoqc_2.0.0_20261204` (`scikit-image 0.18.3`). Keep the reference-container parity tests in `apps/histoqc/test/parity.test.js` passing whenever altering any filter, threshold, or morphology primitive.
- `apps/histoqc/src/histoqc.css` must stay free of color literals and shared-shell overrides (design-system budget).
- Update `apps/histoqc/automation.json` and `apps/histoqc/test/offline.mjs` whenever output artifact names or parameter schemas change.
