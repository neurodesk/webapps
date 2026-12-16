//! Opt-in paired PACS gateway module (Stage 1 of #988).
//!
//! See `docs/architecture/pacs-transfer-protocol.md` for the wire contract.

pub mod adapter;
pub mod config;
pub mod dicom;
pub mod operator;
pub mod store;
