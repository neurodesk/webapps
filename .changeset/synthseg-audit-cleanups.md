---
"@neurodesk/synthseg": patch
"@neurodesk/synthsr": patch
"synthseg": patch
"synthsr": patch
---

Share NIfTI-1 header/affine helpers (`exes/nifti`), 3D volume resampling/Gaussian/RAS math, gzip framing, and native CLI shell helpers (`exes/synth-common`) across `exes/synthseg` and `exes/synthsr`, rebuild `packages/synthseg/src/synthseg.wasm`, drop the unused `metal-f16` feature and `exes/synthseg/scripts/{compare_seg,check_onnx}.py`, and fold SynthSeg's per-run posterior `is_finite` validation into `post::blur`'s parallel first axis pass.
