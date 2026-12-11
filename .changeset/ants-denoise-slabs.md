---
"@neurodesk/ants-denoise": minor
---

Add `@neurodesk/ants-denoise/slabs`: `denoiseInSlabs` runs DenoiseImage on several workers by cutting a 3D NIfTI-1 image into z-slabs with a halo beyond the filter's reach, and gives the same bytes as one call (the module itself runs one ITK thread, as the pinned ITK-Wasm toolchain builds ITK without threads).
