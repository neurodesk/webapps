---
"@neurodesk/runtime-support": patch
"@neurodesk/synthseg": patch
"synthseg": patch
---

Fuse single-consumer `Concat` operations directly into their following blocked WebGPU `Conv3D` pass in `@neurodesk/runtime-support/gpu-unet` by binding the second tensor at `@binding(4)` and splitting channel reads inside `gather()`. On the full-volume SynthSeg graph (`192×224×160`), this eliminates all four decoder `Concat` passes and the 1,890 MiB `unet_merge_8` activation—cutting peak transient GPU activation allocations from 3,780 MiB to 2,520 MiB to reduce the risk of Metal command-buffer timeouts under memory pressure—while preserving channel and FMA order (and matching materialized GPU outputs bit-for-bit on the tested WebGPU adapters).
