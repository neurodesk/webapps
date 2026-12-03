---
"@neurodesk/webapp-components": minor
"n4": minor
"ants": minor
"stardist": minor
"niimath": minor
"vesselboost": patch
---

Add shared collapsible image contrast (window/level) controls to `nd-viewer-toolbar` via `<nd-contrast-control>` and `createNiivueContrastAdapter` (supporting NiiVue 1.0, NiiVue 0.x, and multi-panel grids), with `Min/Max` and `W/L` modes, an outlier-safe dual-thumb slider with middle-bar Level panning, `Auto` (calibrated per-frame 2nd–98th percentile order statistics), and `Reset` (preserving initial header/app and asymmetric or partial negative-overlay bounds). Harden `computeAutoWindow` (also used by VesselBoost) to skip non-finite values and use deterministic reservoir-sampled sorted order statistics immune to extreme outliers and 3D/4D grid-stride aliasing, and enable the shared contrast controls in N4, ANTs, StarDist, and NiiMath.
