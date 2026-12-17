# Dixon Fat — Scoped Rules

- Keep all multipeak spectrum, phase scaling, VARPRO/ICM/Gauss-Newton solvers, and Dixon pair mathematics in `packages/dixon-fat/` (`@neurodesk/dixon-fat`) so they stay pure, DOM-free, and offline-tested (`pnpm --filter @neurodesk/dixon-fat test`).
- Any change to fat spectrum coefficients, shared-phase VARPRO, coarse-to-fine ICM, magnitude branch refinement, or phase auto-detection must re-run `python3 packages/dixon-fat/validation/verify_reference.py` and keep `docs/quality/dixon-fat-parity.md` synchronized.
- Keep `image` as the first input in `automation.json` and `index.html`, and keep all optional file roles lowercase kebab-case (`phase`, `fat`, `mask`).
- Never label T1-weighted acquisitions (such as the bundled `FA = 20°` segmented 3D TurboFLASH knee example) or pre-reconstructed vendor Water/Fat pairs as T1-unbiased PDFF; keep honest Signal Fat Fraction (%) framing and ship full CC BY 4.0 attribution (`README.md`) in the offline inventory.
