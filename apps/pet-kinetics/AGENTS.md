# PET Kinetics — Scoped Rules

- Keep all kinetic modelling mathematics in `packages/pet-kinetics/` (`@neurodesk/pet-kinetics`) so it stays pure, DOM-free, and testable offline (`pnpm --filter @neurodesk/pet-kinetics test`).
- Any change to basis construction, exponential convolution, numerical integration, or model fitting must re-run `python3 packages/pet-kinetics/validation/verify_reference.py` and keep agreement with `docs/quality/pet-kinetics-parity.md`.
- Keep `pet` before `labels` in `automation.json` and `index.html` so page drops target the dynamic PET input first.
- Do not silently clip physiological outliers in exported NIfTI maps: invalid voxels write `0` across maps and `0` in `valid.nii`, while valid voxels keep unclipped float32 estimates.
- Never extrapolate missing frame timing or accept non-contiguous frame schedules (`start_s` must start at `0` with contiguous `duration_s`).
- `examples.json` points to pinned CC0 `ds001421` assets prepared by `packages/pet-kinetics/validation/prepare_example.py`; keep `test-utils/analysis-workflows.mjs` reference numbers synchronized with verified outputs.
