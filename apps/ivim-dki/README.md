# IVIM & DKI

Browser-based Diffusion Kurtosis Imaging (DKI) and Intravoxel Incoherent Motion (IVIM) quantification for 4D diffusion-weighted MRI (`NIfTI` + `.bval` / `.bvec`), running locally in a Web Worker with zero server uploads.

## Capabilities

- **Diffusion Kurtosis Imaging (DKI):**
  - 21-parameter linear log-signal fit via two-step Veraart weighted least squares (`wls`, default) or ordinary least squares (`ols`), dropping non-positive signal rows per voxel without flooring.
  - Produces `MD`, `AD`, `RD`, `FA`, `MK`, `AK`, `RK`, `MKT` (Hansen tensor-trace mean kurtosis), `S0`, signal-space `R²`, and `valid_mask` NIfTI volumes, plus regional summary metrics and shell-averaged normalized signal decay CSV tables.
- **Intravoxel Incoherent Motion (IVIM):**
  - Bi-exponential signal-space perfusion-diffusion fit $S(b) = S_0 [(1 - f) e^{-bD} + f e^{-bD^*}]$ using segmented-initialized multi-start bounded NLLS (`segmented-nlls`, default) or two-stage segmented fitting (`segmented`).
  - Produces `f (%)`, `D`, `D*`, `f·D*`, `S0`, `R²`, and `valid_mask` NIfTI volumes, plus regional summary metrics (reporting `D*`-identifiable voxel counts separately) and b-value decay curves.

## Verification

- Package unit tests (offline): `pnpm --filter @neurodesk/ivim-dki test`
- Independent NumPy/SciPy reference verification (3 suites: quadrature oracle, OpenNeuro `ds005134` DKI, OSIPI TF2.4 3T abdomen IVIM): `python3 packages/ivim-dki/validation/verify_reference.py`
- App unit, lint, build & Playwright browser e2e: `pnpm --filter ivim-dki test && pnpm --filter ivim-dki lint && pnpm --filter ivim-dki build && pnpm --filter ivim-dki test:e2e`
