# @neurodesk/ants-denoise

## 0.5.20261225

### Patch Changes

- `ants-denoise --report` writes the same envelope as the other scanner command lines (`schemaVersion`, `app`, `operation` and `ok`), so scanner wrappers can check which tool wrote the report.

## 0.3.20261220

### Minor Changes

- 31cb98c: Add `@neurodesk/ants-denoise/slabs`: `denoiseInSlabs` runs DenoiseImage on several workers by cutting a 3D NIfTI-1 image into z-slabs with a halo beyond the filter's reach, matching a single call byte-for-byte on axis-aligned dyadic grids and within float32 resampling rounding on oblique grids or non-dyadic spacings/origins (the module itself runs one ITK thread, as the pinned ITK-Wasm toolchain builds ITK without threads).

## 0.2.0

### Minor Changes

- bd5f3a8: Add `@neurodesk/ants-denoise`: ANTs `DenoiseImage` (adaptive non-local means, ITKAdaptiveDenoising) in its own WebAssembly module, with `createDenoiser` and the pinned Node loader `loadDenoise`. It runs one ITK thread, accepts an optional mask and returns float32 NIfTI.

### Patch Changes

- Keep repeated denoising calls stable by restoring the WebAssembly stack, and fix the pinned kernel rebuild. Reject invalid image geometry, accept DICOM series through the shared converter for T1 and FLAIR, and declare label maps and compressed outputs accurately. Keep both complete model workflows in the normal browser test tier. Public model publication remains required before the app can ship working examples.
