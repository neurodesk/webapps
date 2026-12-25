# B1+ & B0 Field Mapping (`apps/b1-b0-mapping`, `packages/b1-b0-mapping`)

## Invariants

- **NIfTI Geometry & Precision (`apps/b1-b0-mapping/src/analyze.js`):**
  - Reads 2D, 3D, and 4D NIfTI-1 and NIfTI-2 volumes in `Float64Array` via `parseNiftiVolumeHeader` (`@neurodesk/webapp-components/file-io/nifti-volume`) + `decodeNiftiBuffer`, applying `scl_slope`/`scl_inter` once and enforcing coded spatial units (`xyzt_units` 1–3), non-fallback non-singular affines, strict single-file `vox_offset` (`>= 352` NIfTI-1 / `>= 544` NIfTI-2), active `dim[1..ndim] >= 1`, and `1e-4` grid agreement (`requireGrid`).
  - Rejects sheared affines for separable physical-mm Gaussian smoothing and rejects non-finite or negative magnitudes in AFI/DAM modes.
- **Quantitative Numerics (`packages/b1-b0-mapping/src/`):**
  - **AFI (`b1_afi`) & DAM (`b1_dam`):** Match `vnmd/qmrlab_3.0.0` (`b1_afi.fit()` and the `b1_dam` formula in double precision) to `<= 1e-13` on all valid in-domain voxels while flagging out-of-domain voxels (`S1 <= 0`, `S2 <= 0`, `|cos α| > 1`, or `|S2/(2·S1)| > 1` -> `validity_mask = 2`, `usable_mask = 0`) instead of clamping or returning complex `abs(acos)`.
  - **Bloch–Siegert (`b1_bloch_siegert`):** Requires explicit `bsPhaseInput` (`pair` or `difference`), explicit `bsPolarity` (negative signed shifts are excluded, never `Math.abs()`), positive sequence-specific `bsConstantRadPerUt2`, and disallows raw zero-mean `laplacian` unwrapping.
  - **Dual-Echo B0 (`b0_dual_echo`):** Sign convention $\Delta f_0 = (\phi(\text{TE}_2) - \phi(\text{TE}_1)) / (2\pi \Delta\text{TE}_{\text{s}})$, $\Delta\text{ppm} = \Delta f_0 / (42.577478518 \cdot B_0)$. Default `laplacian_congruent` performs bounding-box-verbatim 3D discrete Laplacian unwrapping with deterministic `+π` tie handling, circular-mean-anchored median DC alignment, and $2\pi$-congruent snapping (preserving DC offsets; warns when `> 5%` of residuals sit near `±π` and recommends `sunwrap`). `sunwrap` implements 8-neighbor 2D / 26-neighbor 3D Maier et al. (2015) magnitude-sorted multi-clustering, leaving skipped zero-magnitude voxels as `NaN` (`validity_mask = 2`, `usable_mask = 0`).
  - **Masked 3D Gaussian Smoothing (`smooth.js`):** Separable peak-normalized convolution with explicit zeroing of invalid/NaN numerator entries and `radius = min(ceil(4 * sigma), axisLen - 1)` matching `scipy.ndimage.gaussian_filter(..., mode="constant", cval=0.0, radius=ceil(4 * sigma))` to `<= 1e-12` even on tiny spacings (`10 µm`) and small grids (`2×2×2`).
- **Outputs & Downstream Compatibility:**
  - Always exports a binary `usable_mask.nii` (`0/1`) separately from categorical `validity_mask.nii` (`0/1/2`) so downstream nonzero-mask readers never treat out-of-domain code `2` as valid tissue.
  - Relative B1+ (`b1_relative.nii`) matches `t1-mapping`, `mt-mri`, and `myelin-water`; `b0_ppm.nii` + `usable_mask.nii` match `cest-mri`.
- **UI & Undo:**
  - Secondary/magnitude/mask slots use `kind="mask"`; keep companions only when the re-picked `primary` is byte-identical (same size and SHA-256), and replacing an already-loaded `primary` with a different file clears stale companions (including paired `secondary` images) with `restoreWithUndo` and a status/log notice while reporting direct drops on all roles (including `primary`) to `pageDrop`.
  - Version string in `apps/b1-b0-mapping/src/config.js` is imported from `../package.json`.
