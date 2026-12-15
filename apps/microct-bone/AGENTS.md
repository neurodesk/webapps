# Micro-CT Bone — Scoped Agent Instructions

## Scientific invariants

- All 3D micro-CT bone morphometry lives in `packages/microct-bone/src/` and runs offline in the browser Web Worker via `@neurodesk/analysis-workspace`.
- Physical voxel spacing `(dx, dy, dz)` is read directly as column norms of the mm-scaled NIfTI affine returned by `@neurodesk/webapp-components/file-io/nifti-volume` (which already applies `xyzt_units` meter/mm/µm scaling — never scale by `xyzt_units` a second time). Sheared/non-orthogonal affines (`|cos θ| > 1e-4`) are rejected.
- Optional VOI masks are loaded independently with `volume(inputs.mask[0])` and validated by 8-corner physical displacement (`checkGridAlignment`, tolerance `0.5 * minSpacing` mm) rather than `requireGrid`'s coarse `1e-4 mm` scalar check.
- `maskInput` carries `data-neurodesk-input="mask"` so page-wide NIfTI drops always target the primary `imageInput` slot.
- `computeLocalThicknessMm` uses exact `Float64Array` anisotropic 3D EDT (Felzenszwalb & Huttenlocher 2012), lossless 26-neighbor triangle-inequality pruning, post-EDT work-budget gating (`DEFAULT_MAX_PAINT_VISITS = 8_000_000_000`), and strict open-ball inclusion (`d² < r²`).
- Bone surface area uses replicate-padded Lorensen & Cline Marching Cubes weighted by in-VOI corner fraction (eliminating `((n-1)/n)²` boundary shrinkage).
- 3D connectivity uses the exact 256-entry 26-foreground/6-background Euler LUT and Odgaard & Gundersen (1993) inclusion-exclusion edge correction (`χ_edge = χ_raw - 1/2 Σ χ_f + 1/4 Σ χ_e - 1/8 Σ χ_c`) on rectangular box VOIs.
- Cortical mode requires a closed medullary cavity `>= 5% * Ct.Ar` (preventing small pores in breached rings from being misclassified as marrow), flags multi-bone slices, fills closed intracortical pores before computing 3D `Ct.Th`, and includes rectangular-pixel self-inertia in `Imax`, `Imin`, and `J`.

## Reference validation

Run `python3 packages/microct-bone/validation/verify_reference.py` after any numerical change to verify exact parity against SciPy and cross-implementation agreement on the pinned Zenodo `10.5281/zenodo.11061947` Xradia trabecular dataset.
