# FRAP Kinetics Parity & Verification Evidence

Independent Python/NumPy/SciPy/`tifffile` reference parity for `@neurodesk/frap-kinetics`, reproduced offline inside pinned container `python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016` (`numpy==2.2.4`, `scipy==1.15.2`, `tifffile==2025.3.30`, `czifile==2019.7.2.1`) via `packages/frap-kinetics/validation/verify_reference.py`.

## Pinned Dataset Commit

- Hugging Face dataset repository: `neurodeskorg/webapps`, commit `2d8b90765d820008a247f052855220d45e520a6d`
- Example 1 (`live_cell_circle_frap.ome.tif`, `1,799,340 B`, SHA-256 `09252c9b4b335c30bbfdc9f9da09d4a043dd9c8238eee1465476e9b355ba9941`): 60-frame, `196×256` crop from `ahansenlab/FRAP-drift-correction-GUI` v1.0.0 (`Samples/Example_Movie.czi`, Zenodo `10.5281/zenodo.11089141`, CC BY 4.0 / MIT).
- Example 2 (`chromatin_grh_wt_frap.csv`, `15,535 B`, SHA-256 `1316dba04718f66542e97c09080f84f26a8db2e661a8f63ea37fed26dfec47c7`): lossless UTF-16→UTF-8 conversion of `20240605 ms1096G4,G80ts, 5xUAS grh wt FL JF646 FRAP 001.csv` (Harrison, Bray, Freund et al., Zenodo `10.5281/zenodo.19225325`, CC BY 4.0; independent single-trace reanalysis).

## Four-Gate Verification Summary

| Gate | Scope | Measured Discrepancy | Result |
| --- | --- | --- | --- |
| Gate 1 | Cephes `I0e`/`I1e` vs `scipy.special.i0e`/`i1e` (`200` pts, `1e-8..1e8`), Soumpasis analytic derivative, synthetic 1-exp/2-exp/Soumpasis recovery, flat-curve `none` rejection, real Histone-Halo control | `max |ΔI0e| = 0.00e+00`, `max |ΔI1e| = 0.00e+00`, `max |Δderiv| = 9.43e-10`; Histone selects `single_exp` (`t½ = 121.42 s`, `Mf = 10.26%`) while rejecting bound-hit `double_exp` and extrapolated `soumpasis` | PASS |
| Gate 2 | End-to-end Host Node vs independent Python/SciPy TRF across both examples × all 3 normalizations (`double`, `fullscale`, `single`) × all 3 models | `max trace |Δ| = 3.33e-16`, `max param rel |Δ| = 6.28e-08`; exact agreement on all 6 AICc winners | PASS |
| Gate 3 | `double` vs `fullscale` affine invariance, raw UTF-16 LE BOM vs UTF-8 CSV, `ms` unit scaling, auto-ROI `D` suppression | `utf16_diff = 0.00e+00`, `ms_diff = 8.53e-14`, `affine_diff = 2.33e-08`, `autoD_suppressed = true` | PASS |
| Gate 4 | Committed offline fixture (`packages/frap-kinetics/test/fixtures/frap-kinetics-oracle-reference.json`) vs live run | Tolerance-checked `< 1e-5` relative | PASS |

## Example Headline Numbers (Double Normalization)

- **Example 1 (`live_cell_circle_frap.ome.tif`, `bleachDelaySec = 0.2345 s`, Phair whole-cell Otsu `thr = 31.6914`):**
  - Bleach frame `5`, bleach depth `41.22%`, instantaneous gap ratio `0.9078`.
  - Selected model: **Soumpasis 2D diffusion** (`AICc = -472.62`, `R² = 0.9770`, `τ_D = 1.261 s`, `t½ = 1.128 s`, nominal apparent `D = 0.1445 µm²/s`, apparent `Mf = 111.2%` with explicit excess-recovery warning and suppressed immobile fraction).
- **Example 2 (`chromatin_grh_wt_frap.csv`, 360 time points, 326 s):**
  - Bleach frame `10`, bleach depth `88.03%`, acquisition photobleaching `13.75%`.
  - Selected model: **Double exponential** (`AICc = -3945.84`, `R² = 0.9957`, overall `t½ = 79.43 s`, fast `t½ = 12.88 s`, slow `t½ = 142.98 s`, `Mf = 26.28%`, `If = 73.72%`, `D = N/A`).
  - Under single normalization without reference correction, **Soumpasis** wins by AICc (`-4206.93` vs `-4199.99`).
