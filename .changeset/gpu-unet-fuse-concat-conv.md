---
"@neurodesk/runtime-support": patch
"@neurodesk/synthseg": patch
"synthseg": patch
---

Fuse single-consumer `Concat` operations directly into their following blocked WebGPU `Conv3D` pass in `@neurodesk/runtime-support/gpu-unet` by binding the second tensor at `@binding(4)` and splitting channel reads inside `gather()`. On full-volume SynthSeg (`192×224×160`), this eliminates all four decoder `Concat` passes and the 1,890 MiB `unet_merge_8` buffer—cutting peak transient GPU activation memory by 1,260 MiB (from 3,780 MiB to 2,520 MiB) to prevent `kIOGPUCommandBufferCallbackErrorTimeout` on 7 GB Apple Silicon runners—while keeping every FMA and output byte bit-identical.
