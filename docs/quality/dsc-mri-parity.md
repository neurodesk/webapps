# DSC-MRI Brain Perfusion (`dsc-mri`) Reference Verification

`@neurodesk/dsc-mri` (`packages/dsc-mri`) is verified live against two pinned containerised open-source DSC-MRI reference oracles using `packages/dsc-mri/validation/verify_reference.py`:

- **Oracle A (Octave):** `FAIR-Unipd/dsc-mri-toolbox` (commit `9e1e8cc7349d00ed269072d1fc85cbdb9f754339`, MIT) running in GNU Octave 8.4 inside `vnmd/qmrlab_3.0.0@sha256:72b64db7b881267681699c99fd8c342b56d7d38b918ebcfb996b7e9c2ea1551a`.
- **Oracle B (Python):** `OSIPI/DCE-DSC-MRI_CodeCollection` (commit `78cc4c7b8ec09d01ff209724ce0a49fcde6c175f`, Apache-2.0) + `osipy==0.1.4` (Apache-2.0) + independent NumPy `linalg.lstsq` inside `python@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016`.

## Measured Kernel Parity on Real 3T Clinical Glioblastoma Slabs (UPENN-GBM, CC BY 4.0)

**Verification scope:** The live container checks below verify the numerical kernels ($\Delta R_2^*$, trapezoidal `rCBV`, Central Volume Principle `MTT`, 2-column BSW regression, and `oSVD`/`cSVD`/`sSVD` deconvolution) on shared AIF, $\Delta R_2^*$, and WBNE reference curves across strided 600-voxel subsets (`27,000` curve samples per scan) from both pinned TCIA `UPENN-GBM` 3-slice slabs (HF commit `b2afe58e559fca2c8e1eab824ec696e39961b683`). Automatic AIF extraction, motion-outlier baseline filtering, and one-sided WBNE selection are validated separately via unit tests and anatomical overlay inspection.

| Quantity | Reference Oracle | `UPENN-GBM-00006` (max rel / max abs) | `UPENN-GBM-00007` (max rel / max abs) | Pearson $r$ |
| --- | --- | --- | --- | --- |
| $\Delta R_2^*(t)$ (Float64) | `OSIPI/LCB_BNI_USA/dsc.py` | `3.98e-16` / `1.42e-14` | `3.19e-16` / `7.11e-15` | `1.000000` |
| Uncorrected `rCBV` (Float64) | Octave `DSC_mri_cbv` | `2.49e-14` / `2.84e-13` | `7.66e-15` / `1.14e-13` | `1.000000` |
| Uncorrected `rCBV` (Float64) | `osipy 0.1.4 compute_cbv` ($\times 100/\rho$) | `2.82e-14` / `2.27e-13` | `4.16e-15` / `1.14e-13` | `1.000000` |
| `MTT` (Float64) | `osipy 0.1.4 compute_mtt` | `2.82e-14` / `1.78e-14` | `3.95e-15` / `1.42e-14` | `1.000000` |
| BSW $K_1$ (Float64) | NumPy `linalg.lstsq` | `2.80e-13` / `7.99e-15` | `1.05e-13` / `2.66e-15` | `1.000000` |
| BSW $K_2$ (Float64) | NumPy `linalg.lstsq` | `6.98e-14` / `3.47e-17` | `3.49e-13` / `3.47e-17` | `1.000000` |
| Corrected `rCBV` (Float64) | NumPy `lstsq` + `trapz` | `1.46e-14` / `3.41e-13` | `3.24e-14` / `1.42e-13` | `1.000000` |
| Corrected `rCBV` (Float32 NIfTI) | NumPy `lstsq` + `trapz` | `5.90e-08` / `1.34e-05` | `5.35e-08` / `7.35e-06` | `1.000000` |
| `oSVD` (`OI = 0.065`) `rCBF` (Float64) | Octave `DSC_mri_oSVD / TR` | `8.04e-14` / `1.86e-11` | `4.68e-14` / `1.71e-11` | `1.000000` |
| `oSVD` (`OI = 0.065`) `rCBF` (Float32) | Octave `DSC_mri_oSVD / TR` | `5.54e-08` / `8.41e-05` | `5.66e-08` / `9.24e-05` | `1.000000` |
| `oSVD` (`OI = 0.035`) `rCBF` (Float64) | Octave `DSC_mri_oSVD / TR` | `1.76e-13` / `1.52e-11` | `1.04e-13` / `1.66e-11` | `1.000000` |
| `cSVD` (`0.15`) `rCBF` (Float64) | Octave `DSC_mri_cSVD` (pos-max) | `2.13e-14` / `1.39e-11` | `2.12e-14` / `1.68e-11` | `1.000000` |
| `sSVD` (`0.20`) `rCBF` (Float64) | Octave `DSC_mri_SVD` (pos-max) | `6.21e-14` / `2.91e-11` | `1.94e-13` / `7.96e-12` | `1.000000` |

Full-volume JS execution time (19,348 and 16,443 brain voxels, `oSVD OI = 0.065` + BSW): **491 ms** (`UPENN-GBM-00006`) and **382 ms** (`UPENN-GBM-00007`).

## Documented Upstream Divergences & Scientific Design Choices

1. **`FAIR-Unipd/dsc-mri-toolbox` upstream quirks handled explicitly:**
   - `DSC_mri_oSVD.m:79` omits the `1/TR` scaling present in `DSC_mri_cSVD.m:84` and `DSC_mri_SVD.m:76`; `@neurodesk/dsc-mri` applies `1/TR` uniformly across all three SVD kernels.
   - `DSC_mri_cSVD.m:86` and `DSC_mri_SVD.m:78` take `max(abs(R))` (which picks negative ringing lobes on 19–30/600 noisy voxels), whereas `DSC_mri_oSVD.m:92` takes `max(R)`. `@neurodesk/dsc-mri` uses `max(0, max(R))` uniformly for physical non-negativity.
   - `DSC_mri_cbv_lc.m` relies on MATLAB-only `nanstd`/`nanmedian`/`nanmean` (absent in Octave 8.4), uses a two-sided tail exclusion (`|tail| <= 2σ`) that drops normal high-CBV recirculation voxels, and applies a Padova-specific `K2_CV < 100` gate. `@neurodesk/dsc-mri` uses Boxerman et al. (2006) one-sided WBNE reference selection (`tailMeanSig - S0 <= 1 SD`) with column-scaled QR regression and unconstrained bidirectional correction applied strictly to `rCBV` and `K2` (never confounding SVD flow deconvolution with transit-time differences).
2. **`osipy==0.1.4` upstream bugs NOT replicated:**
   - `osipy/dsc/deconvolution/svd.py:552` slices `A[:n, :n]` from the $2N \times 2N$ circulant matrix, collapsing `cSVD` into causal lower-triangular `sSVD`.
   - `osipy/dsc/deconvolution/svd.py:191` & `svd_fitters.py:301` pick the lowest first-difference OI below target (over-smoothing toward high cutoffs) rather than Wu et al. (2003)'s smallest threshold achieving second-difference $OI < OI_{\text{target}}$.
   - `osipy/dsc/leakage/correction.py:185-238` regresses $\Delta R_2^* - \overline{\Delta R_2^*}$ onto `[aif, cumsum(aif)*dt]` and subtracts both terms, erasing intravascular signal in high-CBV tissue.
   - `osipy/dsc/concentration/signal_to_conc.py:109` clamps `baseline_frames` to `n_timepoints // 4` when explicit `baseline_indices` are omitted.
3. **Default `oSVD` `oiThreshold = 0.065`, `5:5:95` grid, and MTT/BSW pairing:** Because Wu et al. (2003)'s $OI$ scales as $1/L$, `0.035` over-regularizes 45-frame `TR = 2 s` clinical scans (`median cutoff = 0.40`, `MTT = 12.8 s`), whereas `0.065` balances oscillation suppression and transit-time fidelity (`MTT = 9.1–9.8 s`, reflecting both SVD smoothing and BSW's known transit-time confound on non-enhancing tissue where `MTT = 60 · rCBV_corr / rCBF_raw` pairs BSW-corrected `rCBV` with raw-curve `rCBF`). Both `0.035` and `0.065` are verified against Octave `DSC_mri_oSVD.m`.
4. **Offline regression suite:** `packages/dsc-mri/test/fixtures/oracle-reference.json` freezes 24 representative clinical curves + Octave/NumPy outputs so `pnpm --filter @neurodesk/dsc-mri test` runs 100% offline.
