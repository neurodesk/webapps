# DSC-MRI Brain Perfusion (`apps/dsc-mri`)

Client-side quantitative Dynamic Susceptibility Contrast (DSC) MRI perfusion mapping in the browser:

- Automatic motion-outlier-rejected pre-bolus baseline and signal-to-$\Delta R_2^*(t)$ conversion.
- Eroded, noise-floor-guarded, baseline-CV-filtered automatic arterial input function (AIF) extraction, or custom 3D AIF ROI mask.
- Boxerman–Schmainda–Weisskoff (2006) one-sided WBNE reference blood-brain barrier leakage correction (`BSW`, applied strictly to `rCBV` and `K2` without confounding flow deconvolution).
- Delay-insensitive block-circulant `oSVD` / `cSVD` (Wu et al. 2003) and causal `sSVD` (Østergaard et al. 1996) deconvolution yielding `rCBV`, slab-normalized `rCBV_norm`, `rCBF`, Central Volume Principle `MTT`, `Tmax`, `TTP`, and `K2`.

Run locally with `pnpm --filter dsc-mri dev` or verify dual-container reference parity with `python3 packages/dsc-mri/validation/verify_reference.py`.
