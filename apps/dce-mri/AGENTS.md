# DCE-MRI — Scoped Rules

- Keep all signal-conversion, AIF, and pharmacokinetic mathematics in `packages/dce-mri/` (`@neurodesk/dce-mri`) so it stays pure, DOM-free, and offline-tested (`pnpm --filter @neurodesk/dce-mri test`).
- Any change to Parker AIF quadrature, SPGR inversion, NNLS solvers, or iAUC integration must re-run `python3 packages/dce-mri/validation/verify_reference.py` and keep `docs/quality/dce-mri-parity.md` synchronized.
- Keep `dce` as the first input in `automation.json` and `index.html` so page drops target the 4D DCE series first, and keep optional file roles lowercase kebab-case (`mask`, `t10-map`).
- Never claim calibrated quantitative `Ktrans` on acquisitions whose SPGR RF excitation spacing and native `T10` are unverified; default the bundled `ProstateX-0000` example to dimensionless `relative` `iAUC` and ship full CC BY 3.0 attribution (`README.md`) in the offline inventory.
