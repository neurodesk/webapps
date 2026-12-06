---
"@neurodesk/samsrf": minor
"samsrf": minor
---

Add end-to-end volumetric NIfTI support (4D `.nii`/`.nii.gz` runs and 3D NIfTI ROI masks) across `@neurodesk/samsrf` (library + CLI) and the SamSrf web application: streaming per-run double-precision preprocessing, 3D float32 NIfTI map export, lossless and provenance volume geometry round-trips, NiiVue multiplanar slice viewing with inverse-affine voxel picking and crosshair synchronisation, Inspect voxel `(i, j, k)` / world mm readouts, and typed volumetric automation operations (`prf-volume`, `rc-volume`).
