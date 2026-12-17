---
"greedy": minor
"@neurodesk/greedy": minor
---

Add C++ Greedy's default deformable update (no `-sv`) to greedy-rs as an option of the browser API: `RegistrationChannels.register_compositive` composes each smoothed, normalized update into the displacement field (`u ← g + u∘(id + g)`) and solves the inverse warp per voxel, as Greedy's `-iw` does. `register_svf` and the CLI are unchanged: they still run the stationary-velocity registration.

With the NCC metric, the moving mask (`-mm`) now follows C++ Greedy 1.3: a sample is outside the mask only when all 8 trilinear mask corners are zero, coarse mask levels are thresholded at 0.5, and under an initial transform the mask is resliced with nearest neighbour. NMI and SSD runs are unchanged.
