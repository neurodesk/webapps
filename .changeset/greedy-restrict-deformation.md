---
"@neurodesk/greedy": patch
---

Add ANTs-style per-axis deformation restriction to stationary-velocity registration: `-restrict-deformation WxWxW` on the CLI, `RegistrationChannels.set_restrict_deformation` in WebAssembly and `restrictDeformation` in `registerMultichannelSvfGreedy`. The default leaves registrations unchanged.
