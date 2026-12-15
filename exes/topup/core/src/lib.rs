// topup-rs: a Rust port of FSL topup (FMRIB Software Library 6.0.7.20), by Jesper Andersson and
// the FMRIB Image Analysis Group. Copyright (C) 2007-2014 University of Oxford.
// Distributed under the FSL licence, solely for non-commercial use; see LICENCE.FSL. The sources
// each module was translated from are listed in its header and in NOTICE.

pub mod config;
pub mod cost;
pub mod field;
pub mod imgops;
pub mod nifti;
pub mod nonlin;
pub mod par;
pub mod rigid;
pub mod run;
pub mod scan;
pub mod spline1d;
pub mod splinterp;
pub mod volume;

pub use config::{Config, B02B0};
pub use run::{parse_acqparams, run, Acq, Outputs};
