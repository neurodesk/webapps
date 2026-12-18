---
"zarro": patch
---

Avoid streaming hidden 3D octree bricks while NVSlide 2D layout is active by mounting a 1-voxel geometry proxy until switching to a NiiVue layout, and coalesce concurrent Zarr chunk reads across distinct per-tile abort signals via ref-counted shared abort controllers.
