---
"@neurodesk/ants-denoise": minor
---

Add `@neurodesk/ants-denoise/slabs`: `denoiseInSlabs` runs DenoiseImage on several workers by cutting a 3D NIfTI-1 image into z-slabs with a halo beyond the filter's reach, matching a single call byte-for-byte on axis-aligned dyadic grids and within float32 resampling rounding on oblique grids or non-dyadic spacings/origins (the module itself runs one ITK thread, as the pinned ITK-Wasm toolchain builds ITK without threads).
