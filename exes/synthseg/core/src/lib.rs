//! SynthSeg 2.0 pre/post-processing and NIfTI-1 I/O shared between the native CLI (`exes/synthseg`)
//! and browser WebAssembly (`packages/synthseg/wasm`).

pub mod nifti;
pub mod post;
pub mod volume;
