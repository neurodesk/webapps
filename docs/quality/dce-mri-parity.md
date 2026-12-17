# DCE-MRI Numerical Verification

This document records the verification of `@neurodesk/dce-mri` (`packages/dce-mri/`) using `packages/dce-mri/validation/verify_reference.py`.

## Verification suites

| Suite | Reference method | Target data | Result |
| --- | --- | --- | --- |
| 1. Independent continuous-grid Parker AIF DRO | 20,001-point trapezoidal Parker (2006) convolution + continuous `scipy.optimize.least_squares` | 5 noise-free Extended Tofts cases (`Ktrans = 0.05..0.35 /min`, `ve = 0.15..0.50`, `vp = 0.001..0.05`, `t0 = 22.5 s`, `dt = 4 s`) in direct `concentration` mode | Regional curve fits (14-step golden-section refined): max rel error `Ktrans 0.002%`, `ve 0.001%`, max `vp` abs error `2.71e-7`. Voxelwise `M = 200` log-grid snapping adds ~`±1.4%` max `kep`/`ve` grid quantization (`~1%` max `Ktrans` across the 5 cases). |
| 2. End-to-end SPGR → Extended Tofts | Exact steady-state SPGR forward/inverse (`TR = 4 ms`, `FA = 14°`, `T10 = 1500 ms`, `r1 = 3.7`) | Float32 4D dynamic volume through `@neurodesk/dce-mri` | `< 0.5%` relative recovery error on `Ktrans` and `ve` |
| 3. Full-volume real `ProstateX-0000` check | Vectorized Python/NumPy transcription of relative `iAUC60` + calibrated-SPGR timing check of compartmental models | TCIA `ProstateX-0000` (CC BY 3.0, `96 × 104 × 16 × 45`, `140,856` foreground voxels, `skipFrames = 1`, `baselineFrames = 6`, `t0 = 27 s`) | `iAUC`: `108 ms`, `0` valid-mask mismatches, all-voxel Float32 diff `0.00e+00`, mean `iAUC = 0.100643`, peak `0.399551`, TTP `51.365 s` |

## Suite 3 summary (`ProstateX-0000` foreground, `140,856` voxels)

| Model | Mode | Wall time (Node) | Valid voxels (boundary hits) | Notes |
| --- | --- | --- | --- | --- |
| `iAUC` (`iaucWindowS = 60 s`) | `relative` | ~108 ms | 140,856 / 140,856 (0) | Default bundled example (`0` mask diffs, `0.00e+00` all-voxel Float32 diff vs Python) |
| `Patlak` (`27..100 s`) | `spgr` (`TR = 3 ms` illustrative) | ~211 ms | 23,451 / 140,856 (0) | Compartmental throughput & validity check |
| `Tofts` (`M = 200`, `ve ≤ 1`) | `spgr` (`TR = 3 ms` illustrative) | ~1.80 s | 40,625 / 140,856 (3,023) | Boundary hits count both `kep` grid edges and `ve = 1.0` |
| `ExtendedTofts` (`M = 200`, `ve ≤ 1`) | `spgr` (`TR = 3 ms` illustrative) | ~3.23 s | 41,463 / 140,856 (3,381) | Boundary hits count both `kep` grid edges and `ve = 1.0` |

## Deliberate safety invariants

1. **Relative mode restricted to `iAUC`**: Dimensionless relative enhancement (`ΔS/S0`) is rejected for `ExtendedTofts`, `Tofts`, and `Patlak` so uncalibrated dimensionless fits are never exported as physical `Ktrans (1/min)` or `vp` fraction maps.
2. **Fine-grid Parker AIF quadrature**: Evaluates Parker (2006) whole-blood AIF on an internal grid with `dt ≤ 0.2 s` and exact knots at `t0` and every MRI frame time (strict `t < t0 → 0`), eliminating pre-arrival leakage and coarse-sampling quadrature bias.
3. **Exact SPGR saturation & unit guards**: Rejects saturated voxels (`B(t) ≥ 1 - 1e-7` or `E(t) ≤ 1e-7`) as `saturated`, non-positive post-baseline samples as `low_signal`, and `T10` maps whose positive median is `< 20` (likely seconds instead of milliseconds).
4. **Zero-baseline direct concentration support**: `concentration` mode bypasses `S0 <= baselineFloor` and `T10` checks so noiseless pre-contrast zero concentration volumes fit cleanly with or without a mask.
5. **Physiological bounds & unidentifiable exchange**: Enforces `vp >= 0`, `Ktrans >= 0`, `ve = Ktrans / kep <= 1.0` in 2-variable NNLS. Purely vascular voxels (`Ktrans ≈ 0`) stay valid with `exchangeIdentifiable = false` (`kep = ve = null` in ROI tables, `0` in Float32 `ve`/`kep` maps).
6. **Interpolated iAUC endpoints**: Integrates tissue concentration and searches peak/TTP over `[bolusArrivalS, scanEnd]` including the interpolated `bolusArrivalS` endpoint.
7. **Reproducing verification**:
   ```bash
   python3 packages/dce-mri/validation/verify_reference.py
   ```
