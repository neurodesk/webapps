# CEST-MRI Analysis (`apps/cest-mri` & `packages/cest-mri`)

## Scientific & numerical invariants

1. **Exact Reinsch cubic smoothing spline (`csaps`)**: `packages/cest-mri/src/spline.js` solves $(p R + (1-p) Q^T Q) u = p Q^T Z$ with natural boundary conditions ($u_0 = u_{n-1} = 0$) and banded Cholesky factored once per volume. Keep `1e-13` parity with pinned Python `csaps==1.3.3` on uniform, non-uniform, and $p=1$ grids.
2. **Sign conventions**:
   - $B_0$-shifted evaluation: $Z_{\text{corr}}(\Delta\omega) = f(\Delta\omega + \Delta B_0)$, where $\Delta B_0$ is the water minimum position in ppm.
   - $\mathrm{MTR}_{\mathrm{asym}}(\Delta\omega) = 100 \cdot [Z_{\text{corr}}(-\Delta\omega) - Z_{\text{corr}}(+\Delta\omega)]$ (`%`).
   - $\mathrm{MTR}_{\mathrm{Rex}}(\Delta\omega) = 100 \cdot [1/Z_{\text{corr}}(+\Delta\omega) - 1/Z_{\text{corr}}(-\Delta\omega)]$ (`%`), guarded by $Z_{\text{corr}}(\pm\Delta\omega) \ge 0.02$.
3. **Domain coverage & metric-specific validity**: Never silently extrapolate shifted target queries outside $[\omega_{\min}, \omega_{\max}]$. Track `validVoxels` and `rexValidVoxels` separately so a near-zero $Z$ denominator excludes `MTRrex` without discarding a valid `MTRasym`.
4. **Multi-pool Lorentzian `b0Method` semantics**:
   - `external` holds $\Delta B_0$ strictly fixed to the supplied 3D `b0Map` (ppm) per voxel.
   - `none` holds $\Delta B_0 = 0$ strictly fixed.
   - `smoothing_spline` / `lorentzian_water` seed $\Delta B_0$ and jointly refine it inside $[-\Delta B_{0,\max}, +\Delta B_{0,\max}]$.
5. **Offset hygiene & `M0` threshold**: Default `m0OffsetMinPpm = 200` so `±100 ppm` semisolid MT anchors are never merged into `M0`. Duplicate saturation offsets within `1e-4 ppm` are merged and averaged voxelwise before spline construction.
6. **Input pairing & `pageDrop` Undo**: Auxiliary `b0Map` and `mask` inputs carry `kind="mask"`; report `nd-files` for all roles including primary `image`; clear stale companions on manual `image` replacement with `{ restoreWithUndo: true }`. Keep `b0Map` statically optional in `automation.json` and enforce the conditional `b0Method === "external"` requirement in both `inputRequirements` and `analyze.js`.
7. **Licensing**: `@neurodesk/cest-mri` is pure MIT written from published equations. Run GPL-3.0 `CEST_EVAL` and unlicensed `pulseq-cest-library` only as external live verification oracles, never vendoring their source or data into fixtures.
