---
"@neurodesk/greedy": patch
"@neurodesk/hippunfold": patch
"@neurodesk/histo2mri": patch
"@neurodesk/lcmodel": patch
"@neurodesk/samsrf": patch
"@neurodesk/synthseg": patch
"@neurodesk/synthsr": patch
---

Consolidate shared native Rust NIfTI, GIfTI, Metal U-Net, multi-shell GP, atomic publication, and WASM build infrastructure across `exes/`, eliminating cross-crate `#[path]` inclusions and shipping `packages/synthsr/src/synthsr.wasm` plus updated WASM builds.
