---
"greedy": minor
"@neurodesk/greedy": minor
---

Add C++ Greedy's default deformable update (no `-sv`) to greedy-rs as an option of the browser API: `RegistrationChannels.register_compositive` composes each smoothed, normalized update into the displacement field (`u ← g + u∘(id + g)`) and solves the inverse warp per voxel, as Greedy's `-iw` does. `register_svf` and the CLI are unchanged: they still run the stationary-velocity registration.
