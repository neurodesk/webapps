# Myelin Water Imaging

Browser-based multi-echo $T_2$ myelin water imaging (MWI) webapp implementing Extended Phase Graph (EPG) stimulated-echo correction, Tikhonov-regularized NNLS ($\chi^2$ and L-curve), and $T_2$ spectrum partitioning matched to `DECAES.jl v0.7.1`.

## Development

```bash
pnpm --filter @neurodesk/myelin-water test
pnpm --filter myelin-water test
pnpm --filter myelin-water build
pnpm --filter myelin-water test:e2e
```

## Reference Verification

See [docs/quality/myelin-water-parity.md](../../docs/quality/myelin-water-parity.md) and `packages/myelin-water/validation/verify_reference.py`.
