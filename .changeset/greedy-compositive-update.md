---
"greedy": minor
"@neurodesk/greedy": minor
---

Add C++ Greedy's default deformable update to greedy-rs. Without `-sv`, the CLI now composes each smoothed, normalized update into the displacement field (`u ← g + u∘(id + g)`), as Greedy does; `-sv` keeps the stationary-velocity registration that greedy-rs ran before for every deformable call. The browser API adds `RegistrationChannels.register_compositive`, next to the unchanged `register_svf`. In compositive mode the inverse warp is solved per voxel, as Greedy's `-iw` does. Scripts that relied on greedy-rs running SVF without `-sv` must now pass `-sv`.
