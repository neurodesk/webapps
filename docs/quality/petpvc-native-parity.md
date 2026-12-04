# PETPVC Native Parity Verification

Verification of the `@neurodesk/petpvc` pure-JavaScript browser engine against native [UCL/PETPVC](https://github.com/UCL/PETPVC) v1.2.12 (`Apache-2.0`).

## Native Oracle

- **Container image:** `vnmd/petpvc_1.2.12@sha256:e114030fa493d9fa14b10919bbc3f6fed9fe664510b7bf59439faa59fcf3131c` (`vnmd/petpvc_1.2.12:20261124`)
- **Upstream commit:** `8a62640dacc91cc4438829f897b5fa6c5b5e9aaa` (`v1.2.12`)
- **ITK version in oracle:** `5.4.8`
- **Determinism:** `ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS=1`
- **Reproducible harness (all 6 suites):** `node packages/petpvc/validation/verify_native.mjs`

## Parity Results

| Suite | Scope | Method(s) | Max Relative Error vs Native | Browser Time |
| :--- | :--- | :--- | ---: | ---: |
| Suite 1 | Anisotropic `2×2×4 mm` edge impulse (`FWHM 4×5×6 mm`) | `pvc_simulate` (Gaussian PSF) | `8.05e-8` | `< 5 ms` |
| Suite 2 | Wide 16-voxel & 65-tap (`30 mm @ 1 mm`) ITK kernel | `pvc_simulate` (65-tap Bessel cap) | `0.00e+0` | `< 10 ms` |
| Suite 3 | Edge-touching ROI (`D_i != sum(M_i)`) | `GTM`, `RBV` | `0.00e+0` | `< 10 ms` |
| Suite 4 | Overlapping 4D fuzzy mask + negative PET voxel | `GTM`, `RBV`, `IY` (iter 1, 2, 10) | `<= 2.39e-7` | `< 20 ms` |
| Suite 5 | Known-truth 3D discrete phantom (`pvc_make4d` + `pvc_diy`) | `GTM`, `RBV`, `IY`, `RL` | `<= 2.71e-7` | `< 20 ms` |
| Suite 6 | CC0 human brain HRRT `[11C]SB207145` PET (`78×94×85`, `2.0 mm`, `2.5 mm` FWHM) | `GTM`, `RBV`, `IY`, `RL` | `GTM 3.97e-6`, `RBV 2.78e-7`, `IY 1.48e-7`, `RL 1.79e-7` | `213–531 ms` |

## Deliberate Safety Departures from Upstream PETPVC

1. **Zero-denominator guard in `IY` and `RBV`:** ITK `DivideImageFilter` returns `FLT_MAX` (`3.4e38`) when `|denom| <= 0.1 * FLT_EPSILON` (`1.192e-8`), producing `+Inf` voxels in `RBV` and cascading `NaN` across `IY` iterations when a 4D mask omits background. `@neurodesk/petpvc` writes `0` at that exact threshold and reports `zeroDenominatorVoxels` in warnings and provenance.
2. **Float32 numerical-range overflow refusal:** Upstream ITK can narrow extreme GTM/IY coefficients to `±Inf`/`NaN` in Float32 pseudo-PET synthesis and write `NaN` NIfTIs. `@neurodesk/petpvc` validates coefficients and output voxels for finiteness before encoding and fails with a clear numerical-range error.
3. **4D dynamic PET refusal:** Upstream `petpvc` silently reads frame 0 of a 4D dynamic PET NIfTI; `@neurodesk/petpvc` refuses 4D PET explicitly so users average dynamic frames intentionally.
4. **Strict geometry, spacing, and orthogonality checks:** Refuses PET/mask dimension mismatches, voxel spacing mismatches (`> 1e-3 mm`), physical corner displacement across all 8 volume corners (`> 1e-2 mm`; upstream overwrites mask direction with PET direction), sheared/non-orthogonal affines (axis cosine `> 1e-3`), and NIfTI `pixdim` vs affine column-norm disagreements (`> 1e-3 mm`, ensuring ITK and browser apply the exact same voxel-space PSF). Also refuses `FWHM / spacing > 29` voxels where ITK's 65-tap kernel truncates.
5. **Strict 3D and 4D mask invariants:** Refuses fractional 3D labels (upstream `pvc_make4d` silently truncates to signed `short`), refuses singleton 4D masks `(X, Y, Z, 1)` explicitly, clamps tiny float-rounding overshoot in `[-1e-3, 0)` and `(1, 1.001]` on 4D masks to `[0, 1]`, refuses 4D voxels whose membership sum exceeds `1 + 1e-3` (upstream allows arbitrary overlapping ROIs), and enforces exact 64-bit integer label precision beyond `±2^53−1`.
6. **SVD rank and condition-number guard:** Upstream uses `vnl_matrix_inverse<float>` (SVD pseudoinverse with zero singular values dropped and no condition-number refusal); `@neurodesk/petpvc` checks rank deficiency at machine precision and refuses matrices with condition number `> 1e6` (configurable).
