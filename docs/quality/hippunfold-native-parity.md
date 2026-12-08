# HippUnfold Native Parity Validation

Validation of the browser-native HippUnfold v2.4.1 implementation (`@neurodesk/hippunfold`, `@neurodesk/niftyreg`, `exes/hippunfold` Rust/WASM, and `apps/hippunfold`) against upstream [`khanlab/hippunfold`](https://github.com/khanlab/hippunfold) v2.4.1 (`817119d8`, container digest `sha256:05c1936826ce545866f1d1c1b89cff779d001b5730e9cca858a78205b9ab7a9d`).

- **Test subject:** OpenNeuro `ds002168` `sub-1425` (CC0-1.0), 1 mm isotropic T1w (`sub-1425_T1w.nii.gz`) and T2w (`sub-1425_T2w.nii.gz`).
- **Pinned runtime assets:** Immutable Hugging Face commits `301fd1a9934cfbd1bebd688d956fdcff2a59dc1b` (models, templates, 2D metric slices, examples) and `f5576dfff369435d7df490c56b30eace9b09cf43` (gzipped GIFTI atlases and rigid transform via HF Xet CDN).
- **Reproducible parity test:** `packages/hippunfold/test/reference/parity.test.js` (`pnpm --filter @neurodesk/hippunfold run test:reference`).

## 1. ONNX Model Export & 5-Fold nnU-Net v1 Parity

All 15 checkpoints (3 models × 5 folds) were exported via `packages/hippunfold/scripts/export_model.py` using exact depth-to-space rewriting for all 5 `ConvTranspose3d` layers (including anisotropic `[1, 2, 1]`) and float16 weight quantization (`≥ 1024` elements):

- **File size:** `61,219,332` bytes (`58.4 MiB`) per fold (down from ~117 MiB fp32)
- **`ConvTranspose` rewrite error:** `max_diff = 0.0` on all 15 folds
- **PyTorch vs fp32 ONNX error:** `max_diff = 4.7e-5` to `1.9e-4` (mean `2.3e-6` to `6.5e-6`)
- **fp16 vs fp32 argmax agreement:** `99.996%` to `99.998%` across all 15 folds

### End-to-End Inference Parity vs Upstream PyTorch 1.10 (`nnUNet_predict --disable_tta`)

| Model | Hemi | 5-Fold Ensemble FG Dice | 5-Fold Ensemble GM (Label 1) Dice | Best Single Fold | Best Single Fold FG / GM Dice | Gate (`≥ 0.999` 5-fold) |
| --- | --- | ---: | ---: | ---: | ---: | :---: |
| **T1w** (`Task101_hcp1200_T1w`) | L | **0.999965** | **0.999940** | Fold 2 | 0.9691 / 0.9563 | PASS |
| **T1w** (`Task101_hcp1200_T1w`) | R | **0.999928** | **0.999925** | Fold 2 | 0.9716 / 0.9575 | PASS |
| **T2w** (`Task102_hcp1200_T2w`) | R | **0.999517** | **0.999369** | Fold 3 | 0.9787 / 0.9625 | PASS |
| **SynthSeg v0.2** (`Task203_synthseg`) | R | **0.999813** | **0.999852** | Fold 1 | 0.9160 / 0.8709 | PASS |

Notes:
- T1w was validated on both hemispheres (`L` & `R`); T2w and SynthSeg v0.2 were validated on the right hemisphere (`R`).
- Left-hemisphere inference confirmed **no flip** before nnU-Net (`fg = 0.999965`), because `corobl_ref_L.nii.gz` already places left hippocampus in canonical coronal-oblique coordinates.
- Default single-fold fast browser mode (`DEFAULT_FOLD_BY_MODEL`: `t1w: 2`, `t2w: 3`, `synthseg: 1`, empirically ranked on `sub-1425`) trades a small Dice drop for a 5× speedup and 58.4 MiB download; the full 5-fold upstream ensemble is selectable in Advanced settings.

## 2. Registration, Shape Injection & LayNii Laminar Parity (`sub-1425_T1w`)

| Stage | Metric | Measured (L / R) | Parity Gate | Status |
| --- | --- | --- | --- | :---: |
| Stage 2 (`@neurodesk/niftyreg` `reg_aladin` WASM) | Max hippocampal bbox corner displacement | **0.1048 mm** | `< 0.15 mm` | PASS |
| Stage 3 (`transforms.js` RAS ↔ ITK LPS + CoronalOblique) | Max 4×4 matrix diff vs upstream `xfm.txt` | **< 1e-6** | `< 1e-5` | PASS |
| Stage 5 (`hippunfold-core` SSD Greedy shape injection) | Foreground Dice vs upstream `desc-postproc_dseg` | **0.9863 / 0.9861** | `≥ 0.98` | PASS |
| Stage 6 (`prep-laynii` + `@neurodesk/laynii` v2.10.0 vs v2.7.0) | Rim exact voxel match | **100.000% (0 diff)** | Exact | PASS |
| Stage 6 (`LN2_LAYERS` equidistant IO coordinates) | GM MAE / max abs diff / Pearson `r` | **0.000000 / 0.000000 / 1.000000** | `< 1e-4` | PASS |

## 3. Native Surfaces, Intrinsic Coordinates, Morphometry & Subfields (`sub-1425_T1w`)

### Native Surface Point-to-Triangle Accuracy (`space-corobl`)

| Surface | Hemi-L Mean / HD95 | Hemi-R Mean / HD95 | Gate (`≤ 0.10 / ≤ 0.30 mm`) | Status |
| --- | ---: | ---: | :---: | :---: |
| `inner` | **0.0450 / 0.1657 mm** | **0.0429 / 0.1874 mm** | `≤ 0.10 / ≤ 0.30` | PASS |
| `midthickness` | **0.0171 / 0.0415 mm** | **0.0161 / 0.0302 mm** | `≤ 0.10 / ≤ 0.30` | PASS |
| `outer` | **0.0428 / 0.1327 mm** | **0.0500 / 0.1593 mm** | `≤ 0.10 / ≤ 0.30` | PASS |

### Laplace–Beltrami Intrinsic Coordinates (AP / PD)

| Coordinate | Hemi-L MAE / p95 / `r` | Hemi-R MAE / p95 / `r` | Gate (`≤ 0.01 / ≤ 0.03`) | Status |
| --- | ---: | ---: | :---: | :---: |
| **AP** | **0.0038 / 0.0083 / 0.9999** | **0.0077 / 0.0159 / 0.9998** | `≤ 0.01 / ≤ 0.03` | PASS |
| **PD** | **0.0058 / 0.0151 / 0.9997** | **0.0090 / 0.0192 / 0.9996** | `≤ 0.01 / ≤ 0.03` | PASS |

### Resampled `den-8k` Morphometry & Subfields (`multihist7sgi`)

| Metric / Subfield | Hemi-L | Hemi-R | Notes |
| --- | --- | --- | --- |
| `den-8k` thickness (`MAE`, `r`) | `0.120 mm`, **`r = 0.9640`** | `0.147 mm`, **`r = 0.9486`** | Soft-tanh normalized `5*tanh(X/5)` |
| `den-8k` curvature (`MAE`, `r`) | `0.043`, `r = 0.8352` | `0.041`, **`r = 0.9070`** | Taubin/Rusinkiewicz normal-projection curvature |
| `den-8k` gyrification sGI (`MAE`, `r`) | `0.012`, **`r = 0.9433`** | `0.008`, **`r = 0.9891`** | Boundary-pinned heat-smoothed area ratio |
| `den-8k` midthickness vertex-to-vertex | **`0.296 mm`** | `0.442 mm` | Includes 2D ANTs SyN MI metric differences between native curvature/sGI and upstream Workbench |
| Subfields (`Sub / CA1 / CA4 / DG / SRLM / Cyst` Dice) | `0.979 / 0.975 / 0.956 / 0.962 / 1.000 / 1.000` | `0.967 / 0.970 / 0.960 / 0.972 / 1.000 / 1.000` | All FG Dice = **`1.0000`** |
| Subfields (`CA2 / CA3` Dice, narrow transition bands) | `0.755 / 0.835` | `0.819 / 0.856` | Volume diff L: `+1.1% / -0.5%` |
| `space-crop` `volumes.tsv` (`hippunfold-cli volumes`) | **`< 0.01 mm³`** max diff | **`< 0.01 mm³`** max diff | Exact voxel-volume parity with upstream `qc.smk` on `space-cropT1w` |

Note: Opt-in dentate gyrus reconstruction (`includeDentate: false` by default to keep browser memory bounded) exports all seven native/unfolded surfaces and morphometry maps in the BIDS ZIP, result list, and WebMCP artifacts (covered by `apps/hippunfold/test/outputs.test.js`), and isolates template fetch, crop, or meshing failures into `qc.partial` warnings without aborting hippocampal outputs.

## 4. Browser Bundle & Download Sizes

- `hippunfold_wasm_bg.wasm`: `680 KB` (`258 KB` gzip)
- `niftyreg.wasm`: `1.80 MB` (`481 KB` gzip)
- `laynii.wasm`: `291 KB` (`105 KB` gzip)
- `n4-bias.wasm`: `8.44 MB` (`2.48 MB` gzip)
- `ants2d.wasm`: `11.36 MB` (`3.22 MB` gzip)
- `hmc-registration.wasm`: `15.22 MB` (`3.86 MB` gzip)
- `ort-wasm-simd-threaded.asyncify.wasm`: `25.75 MB` (`6.37 MB` gzip)
- Per-run model download: `58.4 MiB` (1-fold fast default) or `292 MiB` (5-fold ensemble), persisted via `@neurodesk/webapp-components/worker` `fetchModel` content-addressed Cache Storage (`neurodesk-verified-assets-v1`) on HTTP(S) origins.
