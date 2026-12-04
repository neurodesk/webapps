# PETPVC webapp

Browser port of [UCL/PETPVC](https://github.com/UCL/PETPVC) v1.2.12 (`Apache-2.0`) providing Iterative Yang (`IY`), Region-Based Voxel-wise (`RBV`), Geometric Transfer Matrix (`GTM`), and mask-free Richardson-Lucy (`RL`) partial volume correction via `@neurodesk/petpvc`.

## Invariants

- **Exact ITK v5.4.8 PSF kernel & numerical safety:** `@neurodesk/petpvc` ports ITK `GaussianOperator` (up to 65 symmetric taps, `MaximumError = 0.01`, `Z → Y → X` separable passes in `Float64Array`, `ZeroFluxNeumann` clamping) and refuses `FWHM / spacing > 29` voxels where ITK truncates the kernel. In `IY` and `RBV`, voxels where `|blurredPseudoPet| <= 0.1 * FLT_EPSILON` are set to `0` (counting `zeroDenominatorVoxels`) instead of upstream ITK's `FLT_MAX` overflow, and Float32 pseudo-PET/output overflow fails closed before NIfTI encoding.
- **Strict input & geometry validation:** 4D dynamic PET volumes are explicitly refused. 3D masks must contain signed 16-bit integer labels (`pvc_make4d` semantics); singleton 4D masks `(X, Y, Z, 1)` are refused; 4D masks (`R >= 2`) must lie in `[0, 1]`, contain no empty channels, and sum to `<= 1 + 1e-3` per voxel. PET and mask must have orthogonal affines matching `pixdim` (`<= 1e-3 mm`) and match in dimensions, spacing (`<= 1e-3 mm`), and physical world position across all 8 volume corners (`<= 1e-2 mm`).
- **Cross-subject isolation & atomic loading:** The parcellation picker uses `kind: "mask"` so page-wide PET drops never route into the mask slot. Replacing an already-loaded PET clears any previous subject's mask (with `restoreWithUndo: true` so Undo restores both PET and mask), and example loading validates both files atomically before committing state.
- **Native parity oracle:** `packages/petpvc/validation/verify_native.mjs` verifies all 4 methods across Suites 1–5 (synthetic) and Suite 6 (CC0 human HRRT PET example) against `vnmd/petpvc_1.2.12@sha256:e114030fa493d9fa14b10919bbc3f6fed9fe664510b7bf59439faa59fcf3131c` (`ITK 5.4.8`, `ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS=1`).
- **UI styling:** Uses only `@neurodesk/webapp-components/styles/imaging-workspace.css` with no app-specific CSS overrides.
