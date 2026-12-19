# Lung CT Densitometry Verification and Container Parity

`packages/lung-ct-densitometry/validation/verify_reference.py` validates the pure-JavaScript `@neurodesk/lung-ct-densitometry` engine directly against two pinned reference oracles across both shipped preclinical mouse micro-CT examples (`M01_002h` and `M02_002h`), an unshipped full `512 × 512 × 200` clinical human chest CT (`coronacases_003`, Zenodo `3757476`), and synthetic boundary/small-sample stress cases.

## Pinned Reference Oracles

1. **Harvard/BWH Chest Imaging Platform (`acil-bwh/ChestImagingPlatform`, commit `c73ca30a5f6d4e22ee2b812c7d38622190b03a0a`)** executed live via `ParenchymaPhenotypes.execute(...)` inside `python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016` (`numpy==2.5.5`, `scipy==1.18.1`, `pandas==2.3.3`, `future==1.0.0`, with a 1-line runtime `pd.DataFrame.append = pd.DataFrame._append` shim and zero modifications to CIP math). Each ROI is passed as a single binary mask encoded as CIP label `1` (`WholeLung`) with exact `int16`/`float64` CT arrays and exact NIfTI header spacing across all **22 enumerated CIP fields**: `LAA950`, `LAA925`, `LAA910`, `LAA905`, `LAA900`, `LAA875`, `LAA856`, `HAA700`, `HAA600`, `HAA500`, `HAA250`, `Perc10`, `Perc15`, `HUMean`, `HUStd`, `HUSkewness`, `HUKurtosis`, `HUMedian`, `HUMin`, `HUMax`, `Volume`, and `Mass`.
2. **`SimpleITK==2.5.3` + `scipy.ndimage`** inside `python@sha256:5b5fe805...`: independent C++/ITK `LabelIntensityStatisticsImageFilter` physical volume and mean check, plus a mirrored `scipy.ndimage` morphological segmentation parity check (confirming bit-exact JS implementation of the threshold/connected-component algorithm; anatomical overlap is evaluated separately against the Malimban et al. expert mask).

## Verified Parity Gates

| Gate | Benchmark | Regions / Voxels | Max Diff vs Live CIP (22 Fields) | SimpleITK / SciPy Check | JS Runtime |
|---|---|---:|---:|---|---:|
| Gate 1 | Shipped Example 1 (`M01_002h` mouse micro-CT, `140 µm`, bilateral mask) | Whole (`134,931`), ROI 1 (`84,918`), ROI 2 (`50,013`) | `3.13e-13` abs (`1.32e-13` rel) | Exact volume & mean (`< 1e-9`) | `131 ms` |
| Gate 2 | Shipped Example 2 (`M02_002h` mouse micro-CT, `140 µm`, preliminary auto-seg) | `132,544` / `1,871,694` vox | `1.24e-12` abs (`1.22e-14` rel) | **`0`** mismatched voxels vs `scipy.ndimage` (`Dice = 1.0000000`) | `191 ms` |
| Gate 3 | Validation-only Clinical Chest CT (`coronacases_003`, `512 × 512 × 200`, `xyzt_units` corrected to `mm`) | Whole (`4,309,956`), ROI 1 (`1,884,150`), ROI 2 (`2,425,806`) | `2.47e-09` abs (`1.23e-11` rel, `Mass`) | Exact volume & mean (`< 1e-4 mm³`); raw `xyzt_units=0` rejected | `1.55 s` |
| Gate 4 | Boundary, Schneider 4-branch discontinuity & small-sample (`n=2, 3`, float64) stress suite | 4 cases | `1.42e-14` abs (`4.62e-16` rel) | Exact SciPy `n=2, 3` skew/kurtosis | `< 1 ms` |

## Paired Automatic-vs-Manual Segmentation Endpoint Audit

Threshold-based automatic lung segmentation (`HU <= -200` with slice-wise exterior-air flood-fill, 3D connected components, and 2D hole filling) recovers high spatial overlap (`Dice > 0.92`) but systematically excludes pleural-attached dense tissue above `autoUpperHu` and retains central airways. Every auto-segmented run therefore sets `preliminaryThresholdMask: true` and emits an explicit warning recommending an anatomical lung mask for consolidated or fibrotic non-aerated quantification:

| Dataset | Overlap (Dice) | MLD Auto vs Manual | Non-Aerated Auto vs Manual | Clinical Indices (Auto vs Manual) |
|---|---:|---:|---:|---|
| Mouse `M02_002h` (`-860/-435/-121 HU`) | `0.9256` | `-384.7` vs `-365.7 HU` | `0.70%` vs `4.98%` (`>= -121 HU`) | Normo-aerated `33.19%` vs `31.86%` |
| Human `coronacases_003` (`-900/-500/-100 HU`) | `0.9324` | `-693.1` vs `-634.9 HU` | `2.91%` vs `9.12%` (`>= -100 HU`) | `LAA-950` `5.66%` vs `4.70%`; `HAA-600` `27.24%` vs `33.27%` |

## Offline Regression Fixture

`packages/lung-ct-densitometry/test/fixtures/lung-ct-oracle-reference.json` freezes the verified CIP and SimpleITK oracle reference values (no CIP source code vendored) and is validated offline by `packages/lung-ct-densitometry/test/oracle-fixture.test.mjs`.
