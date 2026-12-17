//! Browser/CLI port of the histo2mri v0.1.1 registration pipeline (Steps 1A-1C: streamed
//! downsampling, patch matching, outlier filtering, global plane, robust TPS and the initial
//! curved sheet).
//!
//! Every function names the histo2mri function it reproduces. Numerics follow the reference
//! (float32 where PyTorch/NumPy compute in float32, float64 where they compute in float64) so
//! that discrete choices (scale, patch configuration, z centre, clean matches, inliers) are
//! identical and continuous outputs stay within the parity gates.

// Many functions mirror the reference signatures one to one.
#![allow(clippy::too_many_arguments)]

pub mod adam;
pub mod bspline;
pub mod canvas;
pub mod cleanslide;
pub mod cvops;
pub mod downsample;
pub mod error;
pub mod export;
pub mod f16;
pub mod features;
pub mod geometry;
pub mod linalg;
pub mod losses;
pub mod matching;
pub mod mriprep;
pub mod nifti;
pub mod npz;
pub mod outliers;
pub mod parity;
pub mod parity4;
pub mod pipeline;
pub mod plane;
pub mod preprocess;
pub mod refine;
pub mod rgauss;
pub mod rng;
pub mod rotate;
pub mod sha256;
pub mod sheet;
pub mod sheetops;
pub mod shortlist;
pub mod stats;
pub mod tiff;
pub mod torchops;
pub mod tps;

pub use error::{Error, Result};

/// The histo2mri release this port reproduces.
pub const REFERENCE_VERSION: &str = "0.1.1";
