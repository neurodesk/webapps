# T1 Mapping Numerical Verification

Independent verification of `@neurodesk/t1-mapping` (`packages/t1-mapping`) against `scipy.optimize.least_squares` and exact closed-form NumPy SPGR across synthetic edge regimes and two real CC BY 4.0 3D multi-slice human MRI acquisitions.

## Summary of Results

1. **Suite 1 — Synthetic multi-angle VFA (with `B1+` inhomogeneity, 90° and 120° angles), 9-TI magnitude & signed Inversion Recovery (including all-pre-null CSF in both signed and magnitude modes), and 8-TI MOLLI Look-Locker vs SciPy `least_squares`:**
   - All six regimes agree to **`≤ 1.89 × 10⁻⁸`** relative error in $T_1$ and $T_1^*$.
2. **Suite 2 — Real CC BY 4.0 Philips 3T human renal MOLLI (`Zenodo 5846750`, `144 × 144 × 3 × 8`, 8 TIs `118–4118 ms`):**
   - Full 3-slice volume (`60,270` masked voxels, `53,992` fitted, `37,670` valid at `minR2 = 0.9`) runs in **`6.95 s`** in Node with exhaustive refinement across all 8 distinct TI polarity splits.
   - Whole-mask medians: `T1 = 1241.60 ms`, `T1* = 1101.35 ms`, `R1 = 0.8054 s⁻¹`, `B/A = 2.1052`, `fit R² = 0.9649`.
   - Direct Float64 comparison across 150 strided valid voxels + 50 strided rejected foreground voxels against independent exhaustive-split `scipy.optimize.least_squares`: median relative SSE diff **`1.33 × 10⁻¹⁵`** (`p95 = 7.41 × 10⁻¹⁵`), median relative `|ΔT1|` **`6.90 × 10⁻¹⁰`** (`max = 1.28 × 10⁻⁷`), **`0` acceptance/rejection disagreements**.
3. **Suite 3 — Real CC BY 4.0 Siemens Prisma_fit 3T human brain VFA SPGR + `TB1EPI` transmit `B1+` map (`OSF k4bs5 / ds-mpm`, `200 × 210 × 3 × 2`, `0.8 mm` iso, `TR = 25 ms`, `TE = 2.3 ms`, `FA = 6°, 21°`, `b1Units = "percent"`):**
   - Full 3-slice hemisphere slab (`102,259` masked voxels, `93,690` valid) runs in **`0.38 s`** in Node (`foreground B1+ median = 95.10%`, `median T1 = 1213.52 ms`, `IQR = 638.45 ms`, `R1 = 0.8240 s⁻¹`).
   - Direct Float64 comparison across 250 voxels against independent `B1+`-corrected closed-form NumPy SPGR: max relative `|ΔT1| = 1.21 × 10⁻¹³`, max relative `|ΔM0| = 7.02 × 10⁻¹⁴`.

## Reproduction

```bash
python3 packages/t1-mapping/validation/verify_reference.py
```

### Verbatim Verification Output

```text
=== Suite 1: Synthetic VFA, IR (Magnitude & Signed), and MOLLI vs SciPy ===
  VFA 5-angle + B1+ (90/120deg): rel |dT1| = 1.89e-08
  IR 9-TI magnitude            : rel |dT1| = 3.79e-09
  IR 9-TI signed all-neg CSF   : rel |dT1| = 8.94e-10
  IR 9-TI magnitude pre-null   : rel |dT1| = 8.94e-10
  MOLLI 8-TI magnitude         : rel |dT1*| = 1.22e-09 | rel |dT1| = 1.74e-10

=== Suite 2: Real CC BY 4.0 Philips 3T Human Renal MOLLI (Zenodo 5846750) ===
JS Node runtime: 6.95s | shape=(144,144,3,8) | eligible=60270, fitted=53992, valid=37670
  Whole-mask medians: T1=1241.60 ms, T1*=1101.35 ms, R1=0.8054 s-1, B/A=2.1052, fitR2=0.9649
  JS Float64 vs exhaustive SciPy (150 valid + 50 rejected): median |rel SSE|=1.33e-15 (p95=7.41e-15) | median |rel dT1|=6.90e-10 (max=1.28e-07) | rej disagreements=0
  Reference voxels: bg=10 | v1=33703 (T1=1105.633057, T1*=968.635620, R2=0.992524) | v2=34798 (T1=1494.197144, T1*=1454.140015, R2=0.980823)

=== Suite 3: Real CC BY 4.0 Siemens Prisma 3T Human Brain VFA SPGR + TB1+ (OSF k4bs5 ds-mpm) ===
JS Node runtime: 0.38s | shape=(200,210,3,2) | eligible=102259, valid=93690 | B1+_med=95.10% | T1_med=1213.52 ms (IQR=638.45), R1_med=0.8240 s-1
  JS Float64 vs B1+-corrected NumPy SPGR (250 voxels): max rel |dT1|=1.21e-13, max rel |dM0|=7.02e-14

ALL T1 MAPPING REFERENCE VERIFICATION CHECKS PASSED.
```
