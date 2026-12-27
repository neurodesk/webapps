---
"noddi": patch
"@neurodesk/noddi": patch
"hmc": patch
"@neurodesk/hmc": patch
"greedy": patch
"@neurodesk/greedy": patch
"disconnectome": patch
"@neurodesk/nii2tvx": patch
---

NODDI and tensor fitting now keep small variations in a diffusion shell together. Head motion correction rotates FSL directions independently of voxel size and keeps them at unit length.

Greedy warns when it uses the qform instead of a conflicting sform. The native Disconnectome mask reader accepts more NIfTI types and both byte orders, ignores non-finite background and thresholds probability maps above 0.5.
