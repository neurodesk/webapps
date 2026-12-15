# IVIM & DKI Numerical Verification

Independent verification of `@neurodesk/ivim-dki` (`packages/ivim-dki`) against converged 2D Gauss-Legendre spherical/circular quadrature and independent Python/NumPy/SciPy (`scipy.optimize.least_squares(method="trf")`) reference implementations on both synthetic stress regimes and two public human MRI datasets.

## Summary of Results

1. **Suite 1 — DKI kurtosis invariants (`MK`, `AK`, `RK`) vs converged 2D Gauss-Legendre spherical/circular quadrature:**
   - Exact analytic azimuthal integration with 40-point cubic-mapped polar Gauss-Legendre quadrature (`MK`) and cancellation-free symmetric closed-form `RK` achieve relative error **`≤ 2.01 × 10⁻¹⁴`** across oblique triaxial, steep 20:1 anisotropic, prolate ($\Delta\lambda = 10^{-4}$ and $10^{-12}$), oblate ($\Delta\lambda = 10^{-4}$ and $10^{-12}$), and isotropic spectra.
   - Degenerate principal-axis spectra ($(\lambda_1 - \lambda_2)/\lambda_1 < 10^{-4}$) omit `AK` and `RK` (`null` in solver, `0` in NIfTI maps, excluded from regional medians) while preserving `MK` and `MKT`.
2. **Suite 2 — Real CC0 multi-shell human brain DKI (`OpenNeuro ds005134` sub-01, `67 × 92 × 10 × 137`, 2 mm isotropic):**
   - Full-slab two-step Veraart WLS fit runs in **`11.19 s`** in Node (`49,335` eligible voxels, `49,147` valid, `4,606` voxels with dropped non-positive rows, `0` degenerate-axis voxels).
   - Across 250 sampled voxels in direct **Float64** comparison against the independent NumPy/quadrature reference, maximum absolute discrepancies are **`MD = 3.91 × 10⁻¹⁴`**, **`FA = 1.34 × 10⁻¹⁴`**, **`MK = 6.41 × 10⁻¹⁴`**, **`AK = 7.32 × 10⁻¹⁴`**, **`RK = 1.15 × 10⁻¹³`**, **`MKT = 2.26 × 10⁻¹⁴`**, and **`R² = 4.11 × 10⁻¹⁵`** (with Float32 NIfTI export matching Float64 within Float32 ULP).
   - Whole-mask medians: `MD = 1.0234 × 10⁻³ mm²/s`, `FA = 0.2918`, `MK = 0.7537`, `AK = 0.7571`, `RK = 0.7120`, `MKT = 0.7929`, `R² = 0.9435`.
3. **Suite 3 — Real CC BY 4.0 Philips 3T human abdomen IVIM (`OSIPI TF2.4 / Zenodo 22959607`, `144 × 144 × 4 × 104`, 12 unique b-values 0–600 s/mm²):**
   - Exact sufficient-statistic b-value grouping (`tol = 0`) fits the 3-ROI mask (`952` voxels) in **`0.40 s`** and the full 4-slice auto-mask (`22,931` voxels) in **`9.50 s`**, strictly enforcing $D^* \in [\max(2D, D + 2), D^*_{\max}]$ across all voxels (`0` voxels exceeding `300`, `0` non-identifiable nonzero `D*` voxels).
   - Against multi-start `scipy.optimize.least_squares(..., method="trf")` on the identical coupled feasible set across 191 strided ROI voxels: median relative SSE difference **`6.64 × 10⁻⁸`** (`p95 = 2.88 × 10⁻⁷`); on the 119 strictly interior solutions, median `|Δf| = 1.06 × 10⁻⁵%` and median `|ΔD| = 3.55 × 10⁻⁷ × 10⁻³ mm²/s`.

## Reproduction

```bash
python3 packages/ivim-dki/validation/verify_reference.py
```

### Verbatim Verification Output

```text
=== Suite 1: DKI Invariants vs Converged 2D Spherical/Circular Quadrature ===
  oblique_triaxial    : MK rel=3.04e-15 | AK rel=3.10e-16 | RK rel=2.75e-16 | degenAxis=False
  oblique_steep_20x   : MK rel=2.01e-14 | AK rel=1.01e-15 | RK rel=1.76e-15 | degenAxis=False
  prolate_gap_1e-4    : MK rel=3.01e-15 | AK rel=2.85e-15 | RK rel=3.20e-16 | degenAxis=False
  prolate_gap_1e-12   : MK rel=7.16e-16 | AK rel=0.00e+00 | RK rel=1.60e-16 | degenAxis=False
  oblate_gap_1e-4     : MK rel=3.84e-15 | AK=omitted | RK=omitted | degenAxis=True
  oblate_gap_1e-12    : MK rel=3.07e-15 | AK=omitted | RK=omitted | degenAxis=True
  isotropic_gap_1e-12 : MK rel=3.69e-16 | AK=omitted | RK=omitted | degenAxis=True

=== Suite 2: Real CC0 Multi-Shell Brain DKI (OpenNeuro ds005134 sub-01) ===
JS Node runtime: 11.19s | shape=(67,92,10,137) | eligible=49335, fitted=49147, valid=49147, droppedRowVox=4606, degenAxisVox=0
  Whole-mask medians: MD=1.0234, FA=0.2918, MK=0.7537, AK=0.7571, RK=0.7120, MKT=0.7929, R2=0.9435
  JS Float64 vs NumPy/Quadrature max diff across 250 voxels: MD=3.91e-14, FA=1.34e-14, MK=6.41e-14, AK=7.32e-14, RK=1.15e-13, MKT=2.26e-14, R2=4.11e-15
  Reference voxels: bg=0 | wm=32009 (MD=0.981850, FA=0.641067, MK=0.934151) | gm=31182 (MD=1.196844, FA=0.242607, MK=0.843387)

=== Suite 3: Real CC BY 4.0 Philips 3T Abdomen IVIM (OSIPI TF2.4 / Zenodo 22959607) ===
JS Node runtime: ROI mask (952 vox) = 0.40s | Auto mask (22931 vox) = 9.50s
  ROI 1: eligible=419, valid=419, D*_ident=231 | f_med=13.57%, D_med=1.1196, R2_med=0.7410
  ROI 2: eligible=442, valid=442, D*_ident=317 | f_med=5.83%, D_med=0.7323, R2_med=0.9006
  ROI 3: eligible=91, valid=91, D*_ident=69 | f_med=26.01%, D_med=1.3587, R2_med=0.5122
  JS vs SciPy trf (191 ROI voxels): median |rel SSE diff|=6.64e-08 (p95=2.88e-07) | interior (119 vox): median |df|=1.057e-05%, median |dD|=3.547e-07e-3 mm2/s

ALL IVIM & DKI REFERENCE VERIFICATION CHECKS PASSED.
```
