---
"synthseg": patch
---

Fuse single-consumer `Concat` skip connections into the following blocked FP32 `Conv3D` in the native Metal SynthSeg executor, allocate activation buffers per tensor lifetime instead of retaining resident slots across passes, and submit each layer in its own command buffer. This lowers peak full-volume Metal activation memory from 3.89 GiB to 2.46 GiB (largest single buffer 1.23 GiB, 0 bytes resident between passes) and enables full-volume `cpu,metal` parity verification in hosted macOS CI.
