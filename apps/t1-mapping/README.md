# T1 Mapping

Browser-based quantitative MRI longitudinal relaxation time ($T_1$, ms) and relaxation rate ($R_1$, $\mathrm{s}^{-1}$) mapping for 4D NIfTI / DICOM MRI series, running completely locally in a Web Worker with zero server uploads.

## Supported Models

- **MOLLI Look-Locker (`molli`):** Barral et al. (2010) RD-NLS exhaustive polarity-split 1D variable projection for $S(TI) = |A - B e^{-TI/T_1^*}|$ followed by Messroghli / Deichmann–Haase Look-Locker correction $T_1 = T_1^*(B/A - 1)$ with independent $T_1^*$ search and $T_1$ output bounds.
- **Inversion Recovery (`ir`):** Barral RD-NLS for magnitude (polarity-restored) or signed real inversion-recovery data $S(TI) = |a + b e^{-TI/T_1}|$, exporting $T_1$, $R_1$, recovery amplitude $a$, amplitude ratio $-b/a$, signal fit $R^2$, and `valid_mask`.
- **Variable Flip Angle SPGR (`vfa`):** Raw-signal variable-projection NLLS or DESPOT1 linear regression (Fram et al. 1987; Deoni et al. 2003) with optional co-registered 3D `B1+` flip-angle correction (supporting both relative `1 = nominal` and BIDS percentage `100 = nominal` units).

## Verification

- Package unit tests (offline): `pnpm --filter @neurodesk/t1-mapping test`
- Independent Python/NumPy/SciPy reference verifier (3 suites: synthetic VFA/IR/MOLLI, real 3T Philips renal MOLLI, real 3D human brain VFA SPGR): `python3 packages/t1-mapping/validation/verify_reference.py`
- App tests, lint, build & Playwright e2e: `pnpm --filter t1-mapping test && pnpm --filter t1-mapping lint && pnpm --filter t1-mapping build && pnpm --filter t1-mapping test:e2e`
