# rsHRF Browser Validation Against Reference Container

This document records the quantitative validation of the browser-native `rshrf` webapp (`apps/rshrf/src/rshrf-core.js`, `apps/rshrf/src/pipeline.js`) against the official Neurodesk `rsHRF` 1.8.0 container (`BIDS-Apps/rsHRF`).

## Reference Container & Environment

- **Container**: `/cvmfs/neurodesk.ardc.edu.au/containers/rshrf_1.8.0_20261023/rshrf_1.8.0_20261023.simg` (`rsHRF` v1.8.0, Python 3.11, SciPy, NumPy, PyWavelets, NiBabel)
- **Webapp engine**: Pure JS (`apps/rshrf/src/rshrf-core.js` + `apps/rshrf/src/pipeline.js`), running identically in Node tests and browser Web Workers.

## Real-Data Test Datasets

1. **Human resting-state 4D BOLD fMRI**: OpenNeuro `ds000030` (`sub-10159_task-rest_bold.nii.gz`, UCLA Consortium for Neuropsychiatric Phenomics LA5c Study, PDDL), `64 × 64 × 34 × 152` volumes, `3 × 3 × 4 mm`, `TR = 2.0 s`.
   - Whole-brain intensity mask (`> 25%` of 98th percentile): **38,662 active brain voxels** (`5,876,624` voxel-timepoints).
   - 3-slice central brain slab for iterative Wiener comparison: **5,454 active brain voxels** (`829,008` voxel-timepoints).
2. **Real resting-state ROI time-series**: 12 regional `3 × 3 × 3` voxel-mean time courses (`152 × 12`, `TR = 2.0 s`) extracted across the brain mask of `sub-10159_task-rest_bold.nii.gz`.
3. **Bundled demonstration scan**: `motor-bold.nii.gz` (`51 × 68 × 46 × 100`, CC0, Chris Rorden) + `multi-echo-mask.nii.gz` (`60,121` active voxels, `TR = 2.0 s`). Note: this bundled example is a motor-task multi-echo BOLD acquisition used to demonstrate the 4D workflow; resting-state validation uses `ds000030` above.

## Reference Commands

```bash
# Whole-brain 4D resting-state BOLD (canon2dd, Fourier Wiener)
apptainer exec --bind "$TMPDIR/rshrf-work:$TMPDIR/rshrf-work" \
  /cvmfs/neurodesk.ardc.edu.au/containers/rshrf_1.8.0_20261023/rshrf_1.8.0_20261023.simg \
  rsHRF "$TMPDIR/rshrf-work/sub-10159_task-rest_bold.nii.gz" "$TMPDIR/rshrf-work/ref_4d_canon2dd" \
  --no-bids -m "$TMPDIR/rshrf-work/rest_brain_mask.nii.gz" --TR 2.0 --estimation canon2dd --n_jobs 4

# 4D resting-state slab with iterative wavelet-noise Wiener deconvolution
apptainer exec --bind "$TMPDIR/rshrf-work:$TMPDIR/rshrf-work" \
  /cvmfs/neurodesk.ardc.edu.au/containers/rshrf_1.8.0_20261023/rshrf_1.8.0_20261023.simg \
  rsHRF "$TMPDIR/rshrf-work/sub-10159_task-rest_bold.nii.gz" "$TMPDIR/rshrf-work/ref_4d_wiener" \
  --no-bids -m "$TMPDIR/rshrf-work/rest_slab_mask.nii.gz" --TR 2.0 --estimation canon2dd --wiener --n_jobs 4

# Real ROI time-series across all six estimation models + iterative Wiener
for est in canon2dd gamma sFIR FIR fourier hanning; do
  apptainer exec --bind "$TMPDIR/rshrf-work:$TMPDIR/rshrf-work" \
    /cvmfs/neurodesk.ardc.edu.au/containers/rshrf_1.8.0_20261023/rshrf_1.8.0_20261023.simg \
    rsHRF "$TMPDIR/rshrf-work/rest_rois.txt" "$TMPDIR/rshrf-work/ref_roi_${est}" \
    --no-bids --TR 2.0 --estimation "$est" --n_jobs 2
done
```

## Quantitative Parity Results

### 4D Resting-State BOLD fMRI (`ds000030` `sub-10159`)

| Output | Scope | Pearson $r$ | MAE | RMSE | Max Abs Diff |
| --- | --- | ---: | ---: | ---: | ---: |
| Height (`canon2dd`) | 38,662 voxels | `1.00000000` | `2.029e-8` | `2.508e-8` | `1.132e-7` |
| Time-to-Peak (`canon2dd`) | 38,662 voxels | `1.00000000` | `1.348e-7` | `1.464e-7` | `1.589e-7` |
| FWHM (`canon2dd`) | 38,662 voxels | `1.00000000` | `1.472e-7` | `1.530e-7` | `3.179e-7` |
| Pseudo-event count | 38,662 voxels | `1.00000000` | `0.000e+0` | `0.000e+0` | `0.000e+0` |
| Deconvolved 4D BOLD (Fourier Wiener) | 5,876,624 samples | `1.00000000` | `5.400e-15` | `1.232e-11` | `2.980e-8` |
| Deconvolved 4D BOLD (`--wiener` iterative) | 829,008 samples | `1.00000000` | `3.160e-16` | `2.577e-13` | `2.328e-10` |

### Real Resting-State ROI Time-Series (`152 × 12`, TR = 2.0 s)

| Configuration | HRF Curve $r$ (MAE) | Height / T2P / FWHM $r$ | Event Count Max Diff | Deconvolved $r$ (MAE / RMSE) |
| --- | --- | --- | ---: | --- |
| `canon2dd` | `1.00000000` (`6.45e-9`) | `1.00000000` / `1.00000000` / `1.00000000` | `0` | `1.00000000` (`3.21e-9` / `4.85e-9`) |
| `gamma` | `1.00000000` (`7.81e-9`) | `1.00000000` / `1.00000000` / `1.00000000` | `0` | `1.00000000` (`3.27e-9` / `5.00e-9`) |
| `sFIR` | `1.00000000` (`2.07e-9`) | `1.00000000` / `1.00000000` / `1.00000000` | `0` | `1.00000000` (`1.28e-8` / `1.93e-8`) |
| `FIR` | `1.00000000` (`1.05e-8`) | `1.00000000` / `1.00000000` / `1.00000000` | `0` | `1.00000000` (`2.65e-9` / `4.10e-9`) |
| `fourier` | `1.00000000` (`7.76e-9`) | `1.00000000` / `1.00000000` / `1.00000000` | `0` | `1.00000000` (`3.04e-9` / `4.60e-9`) |
| `hanning` | `1.00000000` (`6.97e-9`) | `1.00000000` / `1.00000000` / `1.00000000` | `0` | `1.00000000` (`3.17e-9` / `4.79e-9`) |
| `canon2dd --wiener` | `1.00000000` (`6.45e-9`) | `1.00000000` / `1.00000000` / `1.00000000` | `0` | `1.00000000` (`1.67e-9` / `2.52e-9`) |

### Targeted Edge Cases (Regression-Locked in `apps/rshrf/test/golden-v180.json`)

- **Singular sFIR (AR(1) and AR(0))**: Unit impulse at sample 54 of 60 (`TR = 2.0 s`), preserving `X^T X + sMRI` via minimum-norm SVD fallback (`maxAbsDiff < 3.4e-8`).
- **Rank-deficient ordinary FIR (AR(0))**: Periodic impulses (`[2, 14, 26, 38, 50]` of 60), matching `scipy.linalg.lstsq` (`maxAbsDiff = 2.4e-8`).
- **Fourier basis lag selection (`TR = 2.0 s` and `TR = 0.8 s`)**: Exact lag and HRF parity using direct QR (`maxAbsDiff < 5.3e-8`).
- **Iterative Wiener half-integer smoothing (`task`, `TR = 0.8 s`)**: Matches NumPy ties-to-even rounding (`2.0 / 0.8 = 2.5 → 2`, `maxAbsDiff = 3.7e-9`).

## Known Behavioral Scope & Exceptions

- **Upstream attribution**: Ported from `BIDS-Apps/rsHRF` v1.8.0 (MIT License, Copyright (c) 2018 International Neuroinformatics Coordinating Facility).
- **In-place filtering parity**: In `rsHRF` v1.8.0 `fourD_rsHRF.py`, `rest_IdealFilter` mutates `bold_sig` in place, so the deconvolved input inherits the main passband filter. The browser engine mirrors this exact v1.8.0 behavior.
- **Zero-event Fourier deconvolution**: When a voxel/ROI has zero detected pseudo-events, `rsHRF`'s Fourier Wiener deconvolution divides by zero and produces `NaN`s; the browser engine returns finite zeros for the HRF and deconvolved trace so NIfTI viewers and summary statistics remain finite.
- **Fourier microtime (`T > 1`) subspace tie-breaking**: Adjacent Fourier onset lags `(T*k + 1, T*k + 2)` span the same trigonometric subspace on interior samples and yield mathematically identical residual variances to floating-point/GLS convergence noise (`~1e-16` to `~2e-12`). `kneePt` uses a `1e-11` relative tie tolerance in its `argmin` fallback to prefer the first tied lag consistently instead of flipping on rounding order.
- **Standalone batch execution**: Full BIDS-directory batch analysis and GIfTI surface inputs remain in the official `rshrf 1.8.0` Neurocontainer listed in the Standalone dialog.
