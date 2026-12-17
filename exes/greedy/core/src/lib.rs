#![deny(unsafe_code)]

mod affine;
mod gaussian;
mod grid;
mod interp;
mod ncc;
mod nifti;
mod nmi;
mod par;
mod pyramid;
mod reslice;
mod svf;

pub use affine::{
    AffineMetric, AffineOptions, AffineStart, DEFAULT_JITTER as DEFAULT_AFFINE_JITTER,
    image_centers, matrix as affine_matrix, ncc_score_gradient_affine, nmi_score_gradient_affine,
    optimize as optimize_affine, optimize_rigid, parameters as affine_parameters,
    register as register_affine, register_masked as register_affine_masked,
    register_multichannel as register_affine_multichannel, register_rigid, register_rigid_masked,
    register_rigid_multichannel, score as score_affine, ssd_score_gradient,
};
pub use gaussian::smooth as gaussian_smooth;
pub use grid::{Grid, Mat4};
pub use nifti::{
    DEFAULT_WARP_PRECISION, NiftiImage, NiftiSeries, ScalarType, VectorField, decode_image,
    decode_series, decode_vector_field, encode_image, encode_series, encode_series_header,
    encode_vector_field, encode_vector_field_with_precision, write_scalars,
};
pub use nmi::{BINS, bin_image};
pub use par::set_threads;
pub use pyramid::{FACTORS as PYRAMID_FACTORS, build as build_pyramid, downsample_grid, resample};
pub use reslice::{
    Interpolation, Transform, grids_match, read_matrix, reslice, reslice_with_background,
    reslice_with_interpolation,
};
pub use svf::{
    DeformableUpdate, SvfMetric, SvfWarps, UNRESTRICTED, invert_warp,
    register_deformable_multichannel, register_nmi_svf, register_nmi_svf_masked, register_svf,
    register_svf_multichannel, register_svf_multichannel_optional_inverse,
    register_svf_multichannel_restricted, register_svf_with_inverse,
};

use std::{error::Error as StdError, fmt};

/// One weighted fixed/moving image pair for multichannel registration (`-w W -i FIXED MOVING`).
#[derive(Clone, Debug)]
pub struct Channel {
    pub fixed: NiftiImage,
    pub moving: NiftiImage,
    pub weight: f64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error(pub String);

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl StdError for Error {}

pub type Result<T> = std::result::Result<T, Error>;
