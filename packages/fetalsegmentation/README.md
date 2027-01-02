# @neurodesk/fetalsegmentation

Browser-native JavaScript core for SVRTK BOUNTI 3D fetal brain extraction, 19-label anatomical tissue parcellation, and volumetry of 3D reconstructed T2w fetal brain MRI.

Ported from [SVRTK/auto-proc-svrtk](https://github.com/SVRTK/auto-proc-svrtk) (King's College London, GPL-3.0-only) and [SVRTK/MIRTK](https://github.com/SVRTK/SVRTK) (Apache-2.0).

## Pipeline

1. **Standard-space preprocessing (`src/preprocess.js`)**: NaN/negative sanitization, foreground thresholding (`0.005`) and cropping, resampling into SVRTK standard LAS `0.6 mm` space (`brain-ref-space.nii.gz`).
2. **Stage 1 — Fetal brain extraction (BET)**: `prepare-for-monai` isotropic `128³` cubic resampling, `svrtk-bet-attunet-1lab.onnx` inference, 26-connected largest component extraction, MIRTK boundary-preserving dilation (4 iterations) + erosion (2 iterations), masking and tight cropping.
3. **Stage 2 — BOUNTI 19-label brain tissue parcellation**: `prepare-for-monai` isotropic `256³` scale resampling + tight foreground cropping, Gaussian-weighted 160³ sliding-window AttentionUNet ONNX inference (standard 21–38w GA or early 16–21w GA models, single pass or 2-pass L/R flip TTA), and MIRTK `-labels` resampling back to the exact original input geometry and affine.
4. **Volumetry & reporting (`src/volumetry.js`, `src/labels.js`)**: Per-label voxel counts, volumes in `mm³` and `mL`, intensity statistics (mean/SD), composite anatomical region volumes, optional gestational-age normative percentiles (20–40 weeks GA, including 3rd and 4th ventricles; accepts 16–40w GA), and CSV/JSON export.

## Tests

- Offline unit tests (no network required): `pnpm --filter @neurodesk/fetalsegmentation test`
- Real-data container parity test: `pnpm --filter @neurodesk/fetalsegmentation test:reference`
