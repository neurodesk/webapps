---
"@neurodesk/samsrf": minor
"samsrf": minor
---

Add customisable colour schemes, hemisphere-mirrored polar-angle colour wheels, and direct bilateral cortical surface support to SamSrf.

- **`@neurodesk/samsrf/bilateral`**: add pure bilateral assembly helpers (`combineMeshes`, `combineScalars`, `combineLabels`, `combinePreprocessed`, `splitMaps`, `pairHemisphereRuns`, `nvertLhFromFaces`, `BILATERAL_X_SHIFTS`) matching SamSrf's `samsrf_bilat_srf` convention.
- **Customisable colour schemes & legends (`apps/samsrf`)**: bundle all 13 upstream SamSrf `41ed1e96` colour tables (9 exact 256-row copies and 4 linearly resampled from 360 rows; defaulting to CVD-friendly `-romao`, `fire`, and `hawaii`), SurfAnnotate palettes (`ybgr`, `rygbp`, `rybc`, `rygbp-ecc`, `rybc-ecc`), and classic palettes; support loading custom RGB(A) tables (`.csv`, `.txt`, `.tsv`, `.lut`, `.cmap`), NiiVue `.json`/`.clut` colormaps, and `SamSrf_defaults.json` round-trip with `localStorage` persistence; add a live colour-scale legend strip with visual-field polar wheel(s) and scalar colour bar.
- **Hemisphere-mirrored polar wheel**: mirror right-hemisphere polar angles (`θ → 180° − θ`) per vertex so contralateral visual-field locations share identical colours in left, right, and bilateral views, with an optional toggle in the Colours section.
- **Bilateral surfaces & analyses**: pair `lh` and `rh` runs, `.label` ROIs, and display surfaces directly for `prf` and `rc` analyses (with bilateral toolbar cameras, side-by-side LH/RH polar wheels, split `lh_*`/`rh_*` GIfTI exports alongside `bi_*_lossless.bin`, and bilateral saved-result reload).
