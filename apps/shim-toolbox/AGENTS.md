# Shimming Toolbox (`apps/shim-toolbox`, `packages/shim-toolbox`)

## Invariants

- **License (`GPL-3.0-only`):**
  - Ported from Shimming Toolbox v1.5.0 (`shimming-toolbox/shimming-toolbox`, GNU GPL v3). Both `packages/shim-toolbox` and `apps/shim-toolbox` carry `GPL-3.0-only`, `LICENSE`, and `NOTICE`, and are linked in `LINKED_PACKAGES` (`scripts/lib/app-versions.mjs`).
- **Spherical Harmonic Basis & Coordinate Conventions (`packages/shim-toolbox/src/spherical-harmonics.js`):**
  - Ported from Shimming Toolbox v1.5.0 (`spherical_harmonics.py`, `spher_harm_basis.py`, `coil.py`, `conversion.py`) with `GYROMAGNETIC_RATIO = 42.577478517832555e6` Hz/T and unit-shim scaling (`1 µT/m`, `1 µT/m²`, `1 µT/m³`, order-0 `-1 Hz/Hz` sign convention so `shimmed = unshimmed + coil @ coef`).
  - Manufacturer coordinate conventions: `SIEMENS: LAI`, `PHILIPS: RPI` (with X/Y swap and mT scaling), `GE: LPI` (with 9×5 2nd-order cross-term matrix), `GENERIC: RAS`, and Siemens 4-channel 3rd-order convention (`Z3, Z2X, Z2Y, Z(X2-Y2)`).
  - BIDS sidecar metadata (`TablePosition`, `PatientPosition`, `ImagingFrequency`, `ShimSetting`) is read when supplied; otherwise spherical harmonics default to isocenter `[0, 0, 0]` mm (disclosed in report and JSON provenance).
- **Geometry & Optimizers (`packages/shim-toolbox/src/geometry.js`, `optimizers.js`, `sequencer.js`):**
  - Effective masks are resampled into target geometry prior to slice grouping; thin fieldmaps smaller than the dilation kernel are edge-extended during optimization; soft masks use 3D Euclidean distance transform dilation; non-finite fieldmap voxels are excluded from ROI optimization and evaluation.
  - `lin_lsq` uses thin Householder QR + Stark–Parker active-set BVLS (rejecting finite `coef_sum_max`); `pseudo_inverse` uses thin QR + Jacobi SVD with original-row rank threshold; `quad_prog` uses an exact Goldfarb–Idnani dual active-set QP solver (matching `quadprog.solve_qp`) with per-component KKT verification. All three optimizers match v1.5.0 bound-width L2 regularization.
  - Custom coil profile resampling uses trilinear interpolation (upstream uses quadratic spline interpolation), and dynamic oblique single-slice masks avoid upstream's float-epsilon `inv(A) @ A` neighbor-slice spill via exact `gridsMatch`.
- **UI & Design System (`apps/shim-toolbox/`):**
  - Zero app-local CSS; all controls, NiiVue viewer (`blue2red` diverging colormap), side-by-side comparison, slice-by-slice SVG report plots, console, and status footer come from `@neurodesk/webapp-components`.
  - Processing runs in a Web Worker (`src/worker.js`) with cancellation via `footer#status` cancel `×`.
