//! Pure-Rust QIBA MSK quantitative knee cartilage analysis library and CLI.
//!
//! Consolidated from the parity-verified `neurodesk/pride` `pride-qiba` crate so both
//! Philips PRIDE and GE SIGNAWorks (and standalone command-line users) execute one single
//! cross-platform scientific implementation with zero numerical drift.

pub mod align;
pub mod compartments;
pub mod fit;
pub mod geometry;
pub mod onnx;
pub mod report;

use thiserror::Error;

/// Typed error surface for `neurodesk-qiba-msk`.
#[derive(Debug, Error)]
pub enum QibaError {
    /// ONNX model loading, preflight validation, or inference error.
    #[error("ONNX segmentation error: {detail}")]
    Onnx { detail: String },

    /// Missing or contradictory anatomical knee laterality (`left` vs `right`).
    #[error("knee laterality error: {reason}")]
    Laterality { reason: String },

    /// Invalid relaxation fitting configuration or input timing array.
    #[error("invalid relaxation fit configuration: {reason}")]
    InvalidFitConfig { reason: String },

    /// Input arrays have mismatched 3D or 4D dimensions.
    #[error("volume dimension mismatch: {reason}")]
    DimensionMismatch { reason: String },

    /// DESS and MAPSS stacks do not share the same FrameOfReferenceUID.
    #[error(
        "FrameOfReferenceUID mismatch between DESS ('{dess}') and MAPSS ('{mapss}'); cannot use for-identity alignment"
    )]
    FrameOfReferenceMismatch { dess: String, mapss: String },

    /// Invalid alignment geometry or spacing.
    #[error("invalid alignment geometry: {reason}")]
    InvalidAlignment { reason: String },

    /// Invalid QC report input parameters.
    #[error("invalid QC report input: {reason}")]
    InvalidReport { reason: String },
}

/// Convenience result alias for `neurodesk-qiba-msk`.
pub type Result<T> = std::result::Result<T, QibaError>;
