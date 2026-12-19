# Cartilage T1rho (`apps/cartilage-t1rho` & `packages/cartilage-t1rho`)

## Permanent Scientific & Engineering Invariants

1. **Multi-bracket variable projection & identifiability:**
   - Both `mono_nls` and `mono_offset_nls` must refine **all** local-minimum brackets across the log-spaced `T` grid plus the log-linear seed and both endpoints, using the shifted time basis `t - t0` to prevent exponential underflow at short `T` and large `t0`.
   - Require `>= 3` fitted time points for 2-parameter models (`mono_nls`, `mono_loglinear`) and `>= 4` for `mono_offset_nls`.
   - Reject flat/zero-variance, non-finite, zero-amplitude, and boundary-clamped voxels (`T <= minTimeMs*(1+1e-5)` or `T >= maxTimeMs*(1-1e-5)`) from valid ROI summaries; record their dispositions in `fit_status_map`.
2. **Spatial units & orthogonal EDT:**
   - `parseNiftiVolumeHeader` already converts `header.affine` from `m`/`µm` to `mm`; never multiply voxel spacing by a second unit factor in `apps/cartilage-t1rho/src/analyze.js`.
   - `computeLaminarZones` compares exact `Float64` squared physical distances (`dBoneSq < dSurfSq`) with a `1e-12` relative tie threshold (equidistant voxels go to Superficial `2`) and refuses sheared affines (`maxAffineShearCosine > 1e-3`).
3. **Personal-scan timing & companion-file Undo:**
   - Keep `timesMs` default empty (`""`) in `automation.json` and `index.html` so Run stays disabled until the user either loads an example or explicitly enters spin-lock / echo times.
   - Mark `maskInput` and `bone_maskInput` with `kind="mask"`, clear stale companions automatically when replacing or clearing `image`, and keep all three roles (`image`, `mask`, `bone_mask`) in one Undo transaction.
4. **Data licensing:**
   - Shipped examples in `examples.json` and offline assets must remain strictly CC BY 4.0 (Zenodo `10533668`, Pala & Paajanen et al. *MRM* 2024). Keep OAI `9049185` (Zenodo `13351169`) strictly validation-only in `packages/cartilage-t1rho/validation/verify_reference.py` — never upload OAI scans to Hugging Face or include real OAI voxel signals in committed repo fixtures.
