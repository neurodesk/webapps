# Dixon Fat

Browser-based multi-echo Dixon fat fraction, $R_2^*$, and off-resonance mapping for quantitative MRI, powered by `@neurodesk/dixon-fat`.

## Supported Modes

- **Multi-echo complex (`multi-echo-complex`)**: 4D monopolar multi-echo GRE magnitude + phase (≥4 echoes) using exact closed-form non-negative shared-phase variable projection, ISMRM 6-peak fat spectrum (Hu et al. 2012), coarse-to-fine 6-neighbor red-black ICM off-resonance regularization, bounded damped Gauss-Newton refinement, and optional signed phase-constrained endpoint bias reduction.
- **Multi-echo magnitude only (`multi-echo-mag`)**: 4D magnitude-only multi-echo GRE (≥4 echoes) with dual-branch refinement (`water-dominant`, `full-range` multipeak, or `fat-dominant`) and residual branch-gap diagnostics.
- **Dixon water / fat pair (`dixon-pair`)**: Pre-reconstructed 3D Water and Fat NIfTI pair producing Signal Fat Fraction (%), total signal, and validity mask.

## Development

```bash
pnpm --filter @neurodesk/dixon-fat test
pnpm --filter dixon-fat test
pnpm --filter dixon-fat build
pnpm --filter dixon-fat test:e2e
python3 packages/dixon-fat/validation/verify_reference.py
```
