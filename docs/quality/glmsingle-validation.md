# GLMsingle Webapp — Real-Data Container Parity Validation

## Reference Container

- **Container:** `/cvmfs/neurodesk.ardc.edu.au/containers/glmsingle_1.2.0_20261112/glmsingle_1.2.0_20261112.simg`
- **Upstream package:** `cvnlab/GLMsingle` v1.2.0 (BSD-3-Clause, Copyright (c) 2021, Kendrick Kay) + `nrdg/fracridge` v2.0 (BSD-2-Clause, Copyright (c) 2016, Kendrick Kay and Ariel Rokem)

## Real Human Event-Related fMRI Benchmark

- **Dataset:** OpenNeuro `ds000102` (NYU Slow Event-Related Eriksen Flanker Task, Kelly et al. 2008, PDDL public domain), `sub-01` runs 1 and 2.
- **Volume geometry:** Central 3D axial slab (`44 × 52 × 8 = 18,304` voxels × `146` volumes per run, `3 × 3 × 4 mm`, `TR = 2.0 s`, `stimdur = 2.0 s`).
- **Design:** 2 runs × 24 trials/run = 48 single trials across 3 conditions (`congruent_correct`: 24 trials across 2 runs, `incongruent_correct`: 23 trials across 2 runs, `incongruent_incorrect`: 1 trial), 16.0 s end buffer per run.
- **Settings (matched identically):** `wantlibrary=1`, `wantglmdenoise=1`, `wantfracridge=1`, `n_pcs=10`, `pcstop=1.05`, `fracs=linspace(1.0, 0.05, 20)`, `wantautoscale=1`, `wantpercentbold=1`, `brainthresh=[99.0, 0.1]`, automatic `brainR2` / `pcR2cutoff` via 2-component GMM, `maxpolydeg = round((146*2/60)/2) = 2`.

## Quantitative Parity Results (All 18,304 Voxels × 48 Single Trials)

| Stage / Output | Metric | Result (Webapp JS vs `glmsingle_1.2.0`) |
| --- | --- | --- |
| Canonical HRF (`getcanonicalhrf`) | Pearson r / RMSE | `1.000000` / `2.28e-11` |
| 20-HRF library (`getcanonicalhrflibrary`) | Pearson r / max diff | `1.000000` / `2.98e-8` |
| Mean BOLD volume (`meanvol`) | Pearson r / RMSE | `1.000000` / `0.00e+0` |
| Type A `onoffR2` (18,304 voxels) | Pearson r / RMSE | `1.000000` / `1.38e-5` |
| Type A `betasmd` (18,304 voxels) | Pearson r / RMSE | `1.000000` / `2.21e-6` |
| GMM tail threshold (`brainR2`) | JS vs Python | `0.345420%` vs `0.345389%` |
| Type B `HRFindex` (20-HRF selection) | Exact match rate | **`18,304 / 18,304 (100.00%)`** |
| Type B `R2` (18,304 voxels) | Pearson r / RMSE | `1.000000` / `3.01e-5` |
| Type B `betasmd` (878,592 betas) | Pearson r / RMSE | `1.000000` / `9.42e-6` |
| GLMdenoise `noisepool` | Jaccard overlap | **`1.000000` (`9,846 / 9,846` voxels)** |
| GLMdenoise `pcvoxels` | Exact count match | **`6,922 / 6,922` voxels** |
| GLMdenoise `xvaltrend` (0..10 PCs) | Pearson r / RMSE | `1.000000` / `6.71e-4` |
| GLMdenoise selected `pcnum` | Exact match | **`5` vs `5`** |
| Type C `R2` (18,304 voxels) | Pearson r / RMSE | `1.000000` / `4.02e-5` |
| Type C `betasmd` (878,592 betas) | Pearson r / RMSE | `1.000000` / `1.81e-5` |
| Type D `FRACvalue` (18,304 voxels) | Exact match rate | **`18,304 / 18,304 (100.00%)`** (`RMSE = 0.00e+0`) |
| Type D `R2` (18,304 voxels) | Pearson r / RMSE | `1.000000` / `1.33e-5` |
| Type D `betasmd` (878,592 betas) | Pearson r / RMSE / max abs | `1.000000` / `1.51e-5` / `3.97e-4` |

## Documented Implementation Notes & Minor Deviations

The browser implementation matches `cvnlab/GLMsingle` v1.2.0 numerically across default multi-run and single-run workflows, including multi-run LSS per-run percent-BOLD scaling (`max diff ~2.5e-5`), with four intentional, documented edge-case improvements:

1. **`wantpercentbold=0` consistency across Types C and D:** In upstream v1.2.0, `wantpercentbold=0` disables percent-BOLD scaling for Types A and B while Types C and D still divide by `abs(meanvol) / 100`. The webapp applies `wantpercentbold=0` consistently across Types B, C, and D and updates beta output labels and chart axes from `% BOLD` to raw signal units.
2. **Reliability `d-metric` condition coverage:** Upstream `calcdmetric.py` iterates `for pin in range(max_stim)`, omitting the highest condition index. The webapp includes all active conditions with `>= 1` trial (`> 1` trial for within-condition standard deviation).
3. **Small noise pools and ROI time-series matrices:** When GLMdenoise is run with fewer noise-pool voxels/ROIs than `n_pcs`, extracting PCs at or beyond the pool's rank spans and removes the pool's signal (matching an upstream limitation). The webapp therefore defaults GLMdenoise to off for ROI matrices, caps evaluated PCs to `floor(nPool / 2)` (never exceeding the pool's rank), and emits a warning when the noise pool is small (`< 20` voxels/ROIs).
4. **Constant non-zero voxels and masked compaction:** Constant non-zero voxels guard cleanly against zero-variance division without NaN contamination, and supplying a 3D brain mask compacts processing and the 40M active-sample browser limit strictly to in-mask voxels before scattering NIfTI outputs back onto the native 3D/4D grid.

## Automated Regression Coverage

- `apps/glmsingle/test/golden-v120.json`: 64-voxel real `ds000102` 2-run sub-block paired with reference outputs generated directly by `glmsingle_1.2.0_20261112`.
- `apps/glmsingle/test/glmsingle.test.js`: Offline Node unit and parity tests covering HRF PCHIP resampling, polynomial projection, FracRidge SVD accuracy, GMM threshold, BIDS events/matrix parsing, single-run fallback, LSS mode, and exact Type A/B/C/D parity against `golden-v120.json`.
- `apps/glmsingle/test/offline.mjs`: Offline desktop Playwright check verifying 4D NIfTI upload, full GLMsingle execution, and downloaded NIfTI/TSV parity against `golden-v120.json`.
- `apps/glmsingle/e2e/smoke.spec.js`: Browser E2E suite covering boot, cross-origin isolation, shared app bar, real pinned Hugging Face `ds000102` example end-to-end execution + downloads, example failure/retry and cancellation, ROI matrix workflow with XSS-safe labels, and WebMCP `estimate-betas` + `estimate-roi` operations.
