# Magnetization Transfer MRI verification

`@neurodesk/mt-mri` (`packages/mt-mri/src/mtsat.js`) implements closed-form Magnetization Transfer Saturation (**MTsat**), dual-flip-angle apparent longitudinal relaxation (**T1** / **R1**), transmit $B_1^+$ correction (**Helms 2015/2021** and **Lipp 2023**), and conventional **MTR**.

## Reference oracles

1. **Live Neurodesk container:** `vnmd/qmrlab_3.0.0@sha256:72b64db7b881267681699c99fd8c342b56d7d38b918ebcfb996b7e9c2ea1551a` running Octave + qMRLab v3.0.0 (`mt_sat` / `MTSAT_exec.m` and `mt_ratio` / `mt_ratio.m`).
2. **hMRI-toolbox commit `2b7e548d8bf0bfebd17e7ef50a68d4f64f16f04f`:** `hmri_calc_R1.m`, `hmri_calc_A.m`, `hmri_calc_MTsat.m`, and `hmri_correct_MTsat.m` (Edwards et al. 2026 `2·tan(b·α/2)` default and Helms/Lipp $B_1^+$ residual corrections).

Reproduce all checks locally (verifying pinned SHA-256 digests against `apps/mt-mri/examples.json`, non-empty voxel coverage, and 100% finite overlap) with:

```bash
python3 packages/mt-mri/validation/verify_reference.py --data-dir "$TMPDIR/mt-mri-prep/upload"
```

In the tables below, **Max rel diff** is defined as $\max_i |x_i - r_i| / \max(1, |r_i|)$ so single-precision (`Float32`) rounding on extreme background-edge outlier voxels is distinguished from absolute precision across tissue voxels (also reported via **Median abs**, **p99 abs**, and **Max abs**).

## Measured parity on pinned real brain datasets

### Example 1: 3T human brain MTsat (`qmrlab-ds-mtsat`, `128 × 128 × 96`, `1.5 mm` isotropic, no $B_1^+$)

- Protocol: MTw `6° / 28 ms`, PDw `6° / 28 ms`, T1w `20° / 18 ms`.
- **Auto-foreground medians (`tangent`):** `MTsat = 2.60 p.u.`, `T1 = 1.082 s`, `R1 = 0.924 s⁻¹`, `MTR = 46.6%` (`886,334` valid MTsat voxels; `886,808` valid T1 voxels).
- **Protocol note:** The three `ds-mtsat` NIfTIs on OSF (`k4bs5`) are SHA-256 identical to qMRLab's `mt_sat` demo (`osf.io/c5wdb` v4), whose `FitResults.mat` confirms `T1w = [20°, 18 ms]` (producing physiological 3T WM `T1 ≈ 0.99 s`, GM `T1 ≈ 1.67 s`). The OSF BIDS sidecar `sub-01_acq-T1w_MTS.json` contains a typo (`RepetitionTimeExcitation: 28`, matching the OSF `ref_T1map` / `ref_MTsat` derivatives which yield unphysical WM `T1 ≈ 1.80 s`, GM `T1 ≈ 3.37 s`); this example uses the verified `18 ms` TR.

| Comparison | Voxels | Median abs diff | p99 abs diff | Max abs diff | Max rel diff | Pearson $r$ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `small_angle` MTsat vs live `vnmd/qmrlab_3.0.0` | 885,634 | `0.0` p.u. | `0.0` p.u. | `7.63e-13` p.u. | `7.63e-13` | `1.000000` |
| `small_angle` T1 vs live `vnmd/qmrlab_3.0.0` | 885,634 | `0.0` s | `0.0` s | `0.0` s | `0.0` | `1.000000` |
| MTR vs live `vnmd/qmrlab_3.0.0` | 899,674 | `0.0` % | `0.0` % | `0.0` % | `0.0` | `1.000000` |
| `tangent` MTsat vs `hMRI-toolbox` `2b7e548` | 886,334 | `4.82e-8` p.u. | `1.80e-6` p.u. | `3.04e-3` p.u. | `5.95e-8` | `1.000000` |
| `tangent` T1 vs `hMRI-toolbox` `2b7e548` | 886,808 | `1.76e-8` s | `2.09e-7` s | `1.06e-4` s | `5.94e-8` | `1.000000` |

### Example 2: 3T human brain MPM + $B_1^+$ (`qmri-bids-ds-mpm-b1`, `112 × 140 × 24`, `1.6 × 1.6 × 0.8 mm`, BIDS percent $B_1^+$)

- Source: Callaghan et al. (2019, *Data in Brief*, `doi:10.1016/j.dib.2019.104132`) distributed via qMRI-BIDS `ds-mpm` (`doi:10.17605/OSF.IO/K4BS5`, CC BY 4.0).
- Protocol (matching the source NIfTI headers and BIDS sidecars): MTw `6° / 25 ms`, PDw `6° / 25 ms`, T1w `21° / 25 ms`, `TB1EPI` $B_1^+$ map in percentage units (`b1Units: "percent"`).
- **Auto-foreground medians (`tangent`, Helms `C = 0.4`):** `MTsat = 0.67 p.u.`, `T1 = 1.386 s` (WM ≈ 0.94 s, GM ≈ 1.37 s), `R1 = 0.722 s⁻¹`, `MTR = 23.1%` (`327,436` valid MTsat voxels; `329,198` valid T1 voxels).
- **Preparation:** `apps/mt-mri/scripts/prepare_example.py` rigidly coregisters raw echo-1 MTw and T1w to PDw (raising foreground correlation `PDw–MTw` from `0.454` to `0.577` and `PDw–T1w` from `0.602` to `0.862`), extracts a 24-slice canonical RAS slab (`1.6 × 1.6 × 0.8 mm`), and resamples `derivatives/hmri/sub-01/fmap/sub-01_TB1map.nii` with zero-aware normalized trilinear interpolation (`den >= 0.5`).

| Comparison | Voxels | Median abs diff | p99 abs diff | Max abs diff | Max rel diff | Pearson $r$ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `small_angle` T1 vs live `vnmd/qmrlab_3.0.0` | 327,409 | `5.96e-8` s | `4.77e-7` s | `1.22e-4` s | `2.38e-7` | `1.000000` |
| MTR vs live `vnmd/qmrlab_3.0.0` | 342,473 | `0.0` % | `0.0` % | `0.0` % | `0.0` | `1.000000` |
| `small_angle` + Helms ($C=0.4$) MTsat vs `hMRI` `2b7e548` | 327,409 | `1.57e-8` p.u. | `7.65e-7` p.u. | `0.223` p.u. | `1.19e-7` | `1.000000` |
| `tangent` + Helms ($C=0.4$) MTsat vs `hMRI` `2b7e548` | 327,436 | `1.58e-8` p.u. | `7.79e-7` p.u. | `0.923` p.u. | `1.20e-7` | `1.000000` |
| `tangent` + Helms ($C=0.4$) T1 vs `hMRI` `2b7e548` | 329,198 | `6.63e-8` s | `4.06e-7` s | `8.75e-5` s | `2.17e-7` | `1.000000` |
| `tangent` + Lipp ($C=1.2$) MTsat vs `hMRI` `2b7e548` | 327,436 | `1.70e-8` p.u. | `8.59e-7` p.u. | `0.648` p.u. | `7.22e-6` | `1.000000` |

### Documented divergence from qMRLab PR #497 when $B_1^+$ is supplied

In `vnmd/qmrlab_3.0.0` (`MTSAT_exec.m:41`), when `data.B1map` is present, qMRLab substitutes `B1`-scaled `R1` and `A` into the MTsat equation while keeping nominal `alpha_MT` (leaving a hybrid residual factor of `b^2` on the `-1` term and an unscaled `-alpha_MT^2/2` term), before multiplying by `(1 - C) / (1 - C * b)`. On `qmri-bids-ds-mpm-b1`, this produces a measured median absolute divergence of `0.061 p.u.` (`p99 = 3.84 p.u.`, `r = 0.99984`) relative to `hMRI-toolbox`. `@neurodesk/mt-mri` follows the exact physically consistent `hMRI-toolbox` (`2b7e548`) Helms and Lipp implementations for MTsat while maintaining exact `T1` and `MTR` parity with `vnmd/qmrlab_3.0.0`.
