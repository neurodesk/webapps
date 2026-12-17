# PET Kinetics Numerical Verification

This document records the verification of `@neurodesk/pet-kinetics` (`packages/pet-kinetics/`) using `packages/pet-kinetics/validation/verify_reference.py` with default basis bounds `theta3 ∈ [0.002, 1.0] min⁻¹` (`M = 200`, `minR2 = 0.5`).

## Verification suites

| Suite | Reference method | Target data | Result |
| --- | --- | --- | --- |
| 1. Independent continuous-grid SRTM | 20,001-point fine-grid trapezoidal convolution + continuous `scipy.optimize.least_squares` | Synthetic 38-frame TACs (`BP_ND = 0.5, 2.0, 4.0`, `R1 = 1.15`, `k2 = 0.22`) and all 6 real `ds001421` target ROIs | Synthetic max rel diff `0.230%`; real ROI max rel diff `0.804%` (`BP_ND`) / `0.153%` (`R1`) |
| 2. Analytical PatlakRef (JS engine) | Closed-form irreversible-trapping TAC (`Ki_ref = 0.025 /min`, `V0 = 0.90`, `t* = 20 min`, Float32 input) | Synthetic 38-frame dynamic volume through `@neurodesk/pet-kinetics` | `Ki_ref` err `1.28e-10`; `V0` err `2.15e-8` |
| 3. Full-volume JS vs Python transcription check | Vectorized Python/NumPy transcription of all 4 models | OpenNeuro `ds001421` v1.4.1 `sub-01` `[11C]SB207145` (4 mm, `39 × 47 × 43 × 38`, all 7 ROIs and all `18,076` atlas voxels, label `6` = cerebellar grey matter cortex) | `0` valid-mask mismatches across `18,076` voxels on all 5 configs; ROI max diff `≤ 3.44e-14`; all-voxel Float32 max diff `0.00e+00` |

## Suite 3 summary (`ds001421` `sub-01` baseline, ref = label `6`, auto `k2' = 0.067771 /min`)

| Configuration | Wall time (Node) | Valid voxels (boundary hits) | Mask diffs | Striatum (label 3) | Cerebral cortex (label 1) | ROI max diff | All-voxel Float32 diff |
| --- | --- | --- | --- | --- | --- | --- | --- |
| SRTM | ~217 ms | 16,390 / 18,076 (661) | 0 | `BP_ND = 2.6315`, `R1 = 0.9465` | `BP_ND = 0.5823`, `R1 = 0.9205` | `1.14e-14` | `0.00e+00` |
| SRTM2 (auto `k2'`) | ~214 ms | 15,974 / 18,076 (0) | 0 | `BP_ND = 2.5085`, `R1 = 0.9215` | `BP_ND = 0.5864`, `R1 = 0.9385` | `3.44e-14` | `0.00e+00` |
| LoganRef (auto `k2'`, `t* = 30 min`) | ~67 ms | 18,076 / 18,076 (0) | 0 | `BP_ND = 2.6261` (`DVR = 3.6261`) | `BP_ND = 0.5515` (`DVR = 1.5515`) | `1.33e-15` | `0.00e+00` |
| LoganRef (`k2' = none`, `t* = 30 min`) | ~47 ms | 18,076 / 18,076 (0) | 0 | `BP_ND = 2.3060` (`DVR = 3.3060`) | `BP_ND = 0.5547` (`DVR = 1.5547`) | `6.66e-16` | `0.00e+00` |
| PatlakRef (`t* = 30 min`, reversible tracer demo) | ~37 ms | 2,086 / 18,076 (0) | 0 | `Ki_ref = 0.01182 /min` | `Ki_ref = -0.000114 /min` (`low_r2`) | `3.33e-16` | `0.00e+00` |

## Deliberate safety invariants

1. **Contiguous timing from `t = 0` with strictly increasing midpoints**: `parseFrameTiming` rejects gaps, overlaps, non-positive durations, decreasing midpoints, and schedules that do not begin at `t = 0` rather than silently extrapolating missing early frames.
2. **Framed-midpoint integration**: Cumulative TAC integrals use the Turku PET Centre framed-midpoint rule (`I_i = sum_{j<i} C_j * dt_j + 0.5 * C_i * dt_i`).
3. **Unidentifiable rate guard and boundary reporting**: Proportional TACs (`C_T = c · C_R`) report `BP_ND = 0`, `R1 = c`, and `k2 = k2' = theta3 = null` so arbitrary floating-point tie-breaks never contaminate global `k2'` calibration. Basis boundary hits remain valid in parametric maps (avoiding bias in reference and high-binding regions), are counted in `boundaryHitVoxels`, and are excluded from auto `k2'` calibration.
4. **Unclipped parametric exports**: Out-of-range (`|BP_ND| > 20`), physiologically infeasible (`R1 <= 0` or `k2 <= 0`), low-activity, or low-`R²` voxels are flagged with `0` in `valid.nii` and written as `0` in parametric maps instead of silently clipped.
5. **Reproducing verification**:
   ```bash
   python3 packages/pet-kinetics/validation/verify_reference.py
   ```
