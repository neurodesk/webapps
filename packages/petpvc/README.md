# `@neurodesk/petpvc`

Pure-JavaScript browser and Node port of **UCL/PETPVC v1.2.12** (`8a62640dacc91cc4438829f897b5fa6c5b5e9aaa`, `Apache-2.0`) for PET partial volume correction (`IY`, `RBV`, `GTM`, and `RL`).

## Scope & upstream fidelity

- **PSF convolution (`src/gaussian.js`):** Exact port of ITK v5.4.8 `GaussianOperator` (modified Bessel functions $e^{-t} I_n(t)$, `MaximumError = 0.01`, `MaximumKernelWidth = 32` half-kernel -> up to 65 symmetric taps, minimum radius 1) and `DiscreteGaussianImageFilter` (`Z → Y → X` separable passes in `Float64Array` with `ZeroFluxNeumann` clamping and a final `Float32Array` cast). Refuses `FWHM / spacing > 29` voxels where ITK silently truncates the PSF.
- **Methods (`src/methods.js`):**
  - **Iterative Yang (`IY`):** `FuzzyCorrectionFilter` + iterative non-negative regional mean estimation and Yang ratio updates against the original PET.
  - **Geometric Transfer Matrix (`GTM`):** Exact `GTMImageFilter` row normalization $D_i = \sum_x H(M_i)(x)$ for both $G_{ij}$ and $b_i$, solved via SVD pseudoinverse (no silent Tikhonov regularization).
  - **Region-Based Voxel-wise (`RBV`):** `GTM` solve followed by Yang voxel-wise correction.
  - **Richardson-Lucy (`RL`):** Mask-free non-negative deconvolution with upstream adaptive zero-threshold (`max(min(1e-4, max(blurred) * 1e-4), 0)`) and exact iteration count.
- **Documented safety departures from upstream ITK/PETPVC:**
  - Where ITK's `DivideImageFilter` returns `FLT_MAX` (`|denom| <= 0.1 * FLT_EPSILON`), which upstream multiplies by PET and can produce `+Inf`/`NaN`, `@neurodesk/petpvc` writes `0` and reports the affected voxel count.
  - Refuses 4D dynamic PET explicitly (upstream silently reads frame 0) and enforces strict 3D grid/affine alignment between PET and parcellation mask.
