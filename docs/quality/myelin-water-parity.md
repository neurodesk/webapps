# Myelin Water Imaging (`apps/myelin-water`) parity verification

This document records numerical parity between the browser engine `@neurodesk/myelin-water` (`packages/myelin-water`) and its pinned containerized reference oracles.

## Reference oracles

1. **Primary oracle (`DECAES.jl v0.7.1`):**
   - Container: `vnmd/julia_1.13.2@sha256:b499e5183bbf947a3da66bc8e9673a091991e235fc1ec576bdbb61b904c6e9b5`
   - Julia `1.13.2`, `DECAES v0.7.1` (tree hash `06126669ec4bac5f4c2d719ad5d2e3ddb5b5fa57`, single-threaded `nthreads = 1`)
2. **Qualitative cross-check (`qMRLab v3.0.0`, `mwf.m`):**
   - Container: `vnmd/qmrlab_3.0.0@sha256:72b64db7b881267681699c99fd8c342b56d7d38b918ebcfb996b7e9c2ea1551a`

Verifier script: [packages/myelin-water/validation/verify_reference.py](../../packages/myelin-water/validation/verify_reference.py).  
Frozen offline unit fixtures: [packages/myelin-water/test/fixtures/decaes-v0.7.1.json](../../packages/myelin-water/test/fixtures/decaes-v0.7.1.json).

## Pinned datasets (`neurodeskorg/webapps` commit `f92d72ea4aba3cb3774dfa84cfda5f88996dd798`)

- **Example 1 (`calipr-3t-brain-mese`):** `calipr_3t_brain_mese.nii.gz` (`722,316` bytes, SHA-256 `d6f9b2d905ce004819b37126ff9dff4c512e9c54b46e541b8c9857c09b0e5676`), 2-slice 3D slab `80 × 80 × 2 × 56` (`3.0 × 3.0 × 1.0 mm`, $\Delta\text{TE} = 6.0\text{ ms}$, $\text{TR} = 1252\text{ ms}$) from Zenodo `8049179` (Dvorak et al. 2023 *Science Advances*, CC BY 4.0). Not skull-stripped; default 10% first-echo threshold yields `5,080` voxels.
- **Example 2 (`qmrlab-32echo-mwf`):** `qmrlab_32echo_mwf.nii.gz` (`481,871` bytes, SHA-256 `e36ce0010b586447cc3ddb000af0bdbb45c4569b38ecef846ce7fa7f971b668e`) + `qmrlab_32echo_mask.nii.gz` (`259` bytes, SHA-256 `303fdb74c8982f9399c37643b509064ddb9e4b83f5158250e1db7aa823b1a1fb`), `64 × 64 × 1 × 32` ($\Delta\text{TE} = 10.0\text{ ms}$, nominal `1.0 mm` identity sform, `2,540` masked voxels) from qMRLab OSF `bes6f` v3 (parent node `tmdfu`, CC BY 4.0). Software demo slice, not a physiological healthy myelin reference.

## Measured parity against `DECAES.jl v0.7.1`

### 1. EPG decay curves (108 combinations: ETL 32 & 56, $\alpha \in \{30^\circ, 90^\circ, 145^\circ, 180^\circ, 198^\circ, 225^\circ\}$, $\beta \in \{120^\circ, 150^\circ, 180^\circ\}$, $T_2 \in \{15, 75, 500\}\text{ ms}$)

- **Max absolute error:** `2.609e-15` (gate `< 1e-13`).

### 2. Full-volume voxelwise parity across all 6 regimes

| Regime | Valid voxels (JS / DECAES) | Empty-pool mismatch (`sgm` / `mgm`) | MWF median (ref / JS, %) | MWF med $\|\Delta\|$ / p95 / p99 (pp) | MWF outliers (`> 0.5 pp`) | MWF Pearson $r$ | IE-gmT2 med $\|\Delta\|$ (ms) | $\alpha$ med $\|\Delta\|$ (°) | JS runtime (s) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| CALIPR EPG opt-$\alpha$ + $\chi^2=1.02$ | `5,080 / 5,080` (`0` mismatch) | `0 / 0` | `8.085 / 8.085` | `0.0003 / 0.0026 / 0.0058` | `2 / 5,080` | `1.000000` | `0.0004` | `0.0033` | `4.89` |
| CALIPR EPG opt-$\alpha$ + $\chi^2=1.02$ + sigmoid 5 ms | `5,080 / 5,080` (`0` mismatch) | `0 / 0` | `7.792 / 7.791` | `0.0003 / 0.0022 / 0.0051` | `2 / 5,080` | `1.000000` | `0.0004` | `0.0033` | `4.94` |
| CALIPR EPG opt-$\alpha$ + L-curve ($\tau=10$) | `5,080 / 5,080` (`0` mismatch) | `0 / 0` | `7.928 / 7.929` | `0.0002 / 0.0021 / 0.0082` | `8 / 5,080` | `0.999998` | `0.0002` | `0.0033` | `6.03` |
| qMRLab EPG opt-$\alpha$ + $\chi^2=1.02$ | `2,540 / 2,540` (`0` mismatch) | `0 / 0` | `25.603 / 25.604` | `0.0011 / 0.0044 / 0.0096` | `0 / 2,540` | `1.000000` | `0.0014` | `0.0030` | `1.71` |
| qMRLab EPG fixed $180^\circ$ + $\chi^2=1.02$ | `2,540 / 2,540` (`0` mismatch) | `0 / 0` | `20.655 / 20.655` | `0.0000 / 0.0000 / 0.0000` | `0 / 2,540` | `1.000000` | `0.0000` | `0.0000` | `0.76` |
| qMRLab EPG opt-$\alpha$ + L-curve ($\tau=10$) | `2,540 / 2,540` (`0` mismatch) | `0 / 1` | `24.406 / 24.406` | `0.0008 / 0.0029 / 0.0061` | `0 / 2,540` | `1.000000` | `0.0007` | `0.0030` | `2.13` |

### 3. Documented differences from `DECAES.jl v0.7.1`

- **Flip-angle optimization search:** `@neurodesk/myelin-water` evaluates 15 coarse nodes across `[minRefAngleDeg, 180°]`, refines basins within 15% of the best loss via discrete golden-section search on a precomputed 181-angle table (`0.5°` spacing), and performs one 3-point parabolic off-grid polish verified against exact EPG. DECAES uses a cubic-Hermite surrogate search over `nRefAngles = 500` with cubic/Newton refinement. This accounts for the ~`0.003°` median (`0.058°` p99) flip-angle difference and the 2–8 outlier voxels (`> 0.5 pp` MWF) out of 5,080 in CALIPR.
- **Default foreground threshold:** The webapp defaults to `maskThresholdPct = 10%` of the first-echo maximum when no ROI mask is supplied; DECAES CLI defaults to `Threshold = 0`.
- **Exact noise-free $\chi^2$ guard:** `@neurodesk/myelin-water` treats `resSqMin <= Number.EPSILON * bNormSq` as an exact fit (`mu = 0, chi2 = 1`), preventing roundoff-induced `mu ~ 1e-11` artifacts on noise-free synthetic data while keeping `valid_mask = 1` even when `SNR = Infinity`.
- **$\chi^2$ unreachable-target early exit:** When `chi2Factor * resSqMin >= ||b||^2` (no finite $\mu > 0$ can satisfy the target), `@neurodesk/myelin-water` returns the unregularized fit (`mu = 0`) with `unbracketed = true` rather than returning a heavily regularized bracket endpoint.
- **Gram-space dual fast path:** When a precomputed full Gram matrix `Gfull` is available (on-grid angle search and fixed-angle/exponential solves), `NNLSGramWorkspace` evaluates inactive duals via the normal equations `c - G_P x_P` and computes the exact residual `b - A_P x_P` once on convergence (falling back to Householder QR whenever Cholesky pivots fail conditioning guards); DECAES's `NNLSGram` evaluates inactive duals from the explicit residual every iteration.

*(Note: in `b1map` mode, passing $\alpha = 180 \cdot B_1$ unclamped for $B_1 > 1$ matches DECAES v0.7.1 directly, verified to `~1e-12` at $\alpha = 198^\circ$ for both $\beta = 180^\circ$ and $\beta = 120^\circ$.)*

### 4. Qualitative cross-check against `qMRLab v3.0.0` (`mwf.m`)

`qMRLab`'s `mwf.m` uses a pure-exponential 120-bin grid on `[15, 400]` ms with an augmented $\chi^2 \in [2, 2.5]$ objective and no EPG stimulated-echo correction. On a deterministic 5×5 stride subset of Example 2 (`n = 101` masked voxels), `qMRLab mwf.m` reports `T2IEW median = 87.86 ms` (closely tracking `@neurodesk/myelin-water`'s pure-exponential isolation at `87.58 ms`, compared with `84.99 ms` after EPG stimulated-echo correction at $\alpha \approx 153.9^\circ$).
