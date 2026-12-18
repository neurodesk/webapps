# Lung CT Densitometry — Scoped Instructions

- `packages/lung-ct-densitometry` is pure JavaScript with zero network access in `test` (`pnpm test:packages`).
- Maintain exact parity with Harvard/BWH Chest Imaging Platform `ParenchymaPhenotypes` (`c73ca30a`): strict `<` for LAA, strict `>` for HAA, linear-interpolated `Perc10`/`Perc15`/`Median`, population SD (`ddof=0`), SciPy-compatible unbiased skewness/excess kurtosis (including `n=2, 3` rules), and Schneider et al. (2000) 4-branch lung mass density (including the `-1000 HU` lower clamp and exact branch discontinuities at `-98`, `18`, and `100 HU`).
- Published 4-compartment aeration presets:
  - `clinical_gattinoni`: `-900 / -500 / -100 HU` (Gattinoni et al., *AJRCCM* 2001).
  - `preclinical_murine`: `-860 / -435 / -121 HU` (Mecozzi et al., *Scientific Reports* 2020;10:18735).
- Automatic lung segmentation (`segmentLungAuto`) runs only when no anatomical lung mask is supplied. It must determine `axialAxis` from normalized affine direction cosines (never raw spacing-weighted components), seed exterior air only from the 4 in-plane borders of each axial slice (never superior/inferior caps where the trachea exits), keep `autoLowerHu = -1050` default (avoiding `-1000 HU` clinical clipping), and always mark auto-segmented runs as preliminary (`preliminaryThresholdMask: true`) with an explicit dense-tissue/airway warning.
- Keep `mask` marked `kind="mask"` and synchronized with `image` across Clear, page drop, slot drop, and loaded-example Undo transactions.
- Never fabricate anatomical region names for arbitrary user mask labels; use `Whole Lung` and `ROI <id>`.
