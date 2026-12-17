//! Private PACS gateway configuration (`--pacs-config`).
//!
//! Destination URLs, AE titles, credentials and adapter details stay private to
//! the gateway and are never returned to browsers.

use std::collections::BTreeSet;
use std::io;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::dicom::{
    SOP_COMPREHENSIVE_SR_STORAGE, SOP_ENHANCED_SR_STORAGE, SOP_MR_IMAGE_STORAGE, SOP_SEG_STORAGE,
    TS_EXPLICIT_VR_LE, TS_IMPLICIT_VR_LE,
};

/// Allowed PACS operations for a destination or grant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PacsOperation {
    Search,
    Retrieve,
    Store,
}

impl PacsOperation {
    pub fn as_str(self) -> &'static str {
        match self {
            PacsOperation::Search => "search",
            PacsOperation::Retrieve => "retrieve",
            PacsOperation::Store => "store",
        }
    }
}

/// Supported verification methods advertised by a node profile.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VerificationMethod {
    Query,
    ReadBack,
    Commitment,
}

/// Retrieval method used by an Orthanc gateway adapter.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RetrieveMethod {
    CMove,
    CGet,
}

fn default_retrieve_method() -> RetrieveMethod {
    RetrieveMethod::CMove
}

/// Private adapter backend for one destination node.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum AdapterConfig {
    /// Gateway-managed private Orthanc instance talking DIMSE to a configured modality.
    Orthanc {
        /// Private HTTP base URL of the gateway's own Orthanc administration API.
        #[serde(rename = "baseUrl")]
        base_url: String,
        #[serde(default)]
        username: Option<String>,
        #[serde(default)]
        password: Option<String>,
        /// Name of the remote PACS modality configured in the gateway's Orthanc.
        modality: String,
        #[serde(rename = "retrieveMethod", default = "default_retrieve_method")]
        retrieve_method: RetrieveMethod,
        /// Target AET for C-MOVE (defaults to the gateway Orthanc's own AET).
        #[serde(rename = "moveTargetAet", default)]
        move_target_aet: Option<String>,
    },
    /// Gateway-side DICOMweb client (QIDO-RS, WADO-RS, STOW-RS).
    DicomWeb {
        #[serde(rename = "qidoUrl")]
        qido_url: String,
        #[serde(rename = "wadoUrl")]
        wado_url: String,
        #[serde(rename = "stowUrl")]
        stow_url: String,
        #[serde(default)]
        username: Option<String>,
        #[serde(default)]
        password: Option<String>,
        #[serde(rename = "bearerToken", default)]
        bearer_token: Option<String>,
    },
    /// Deterministic in-memory test backend (used in conformance & unit tests).
    Memory {
        #[serde(default)]
        name: Option<String>,
    },
}

fn default_accepted_sop_classes() -> Vec<String> {
    vec![SOP_MR_IMAGE_STORAGE.to_string()]
}

fn default_accepted_transfer_syntaxes() -> Vec<String> {
    vec![TS_EXPLICIT_VR_LE.to_string(), TS_IMPLICIT_VR_LE.to_string()]
}

fn default_pixel_tolerance() -> f64 {
    1e-3
}

fn default_geometry_tolerance_mm() -> f64 {
    1e-3
}

/// Product and version record for a qualified PACS archive or clinical viewer.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProductRecord {
    pub name: String,
    pub version: String,
}

/// Immutable DICOM attributes that a destination profile may NEVER allowlist
/// for silent coercion because altering them compromises patient identity,
/// study/series linkage, modality, geometry, scaling/units, derivation
/// provenance, or pixels.
pub const IMMUTABLE_READBACK_ATTRIBUTES: &[&str] = &[
    "SOPClassUID",
    "SOPInstanceUID",
    "SeriesInstanceUID",
    "StudyInstanceUID",
    "PatientID",
    "IssuerOfPatientID",
    "Modality",
    "FrameOfReferenceUID",
    "Rows",
    "Columns",
    "SamplesPerPixel",
    "PhotometricInterpretation",
    "BitsAllocated",
    "BitsStored",
    "HighBit",
    "PixelRepresentation",
    "PixelSpacing",
    "ImagePositionPatient",
    "ImageOrientationPatient",
    "SliceThickness",
    "SpacingBetweenSlices",
    "RescaleSlope",
    "RescaleIntercept",
    "RescaleType",
    "ImageType",
    "SourceImageSequence",
    "PixelData",
    "NumberOfFrames",
    "SegmentationType",
    "SegmentSequence",
    "SharedFunctionalGroupsSequence",
    "PerFrameFunctionalGroupsSequence",
    "DimensionOrganizationSequence",
    "DimensionIndexSequence",
    "ReferencedSeriesSequence",
    "CompletionFlag",
    "VerificationFlag",
    "ConceptNameCodeSequence",
    "CurrentRequestedProcedureEvidenceSequence",
    "ContentSequence",
    "ValueType",
    "ContinuityOfContent",
    "ContentTemplateSequence",
];

/// Complete set of non-immutable DICOM attributes that a destination profile
/// may explicitly allowlist in `allowedCoercions`. Any other attribute name is
/// rejected at config load so typos or unmonitored tags cannot pass silently.
pub const COERCIBLE_READBACK_ATTRIBUTES: &[&str] = &[
    "PatientName",
    "PatientBirthDate",
    "PatientSex",
    "AccessionNumber",
    "SpecificCharacterSet",
    "StudyDate",
    "StudyTime",
    "StudyDescription",
    "ReferringPhysicianName",
    "SeriesDate",
    "SeriesTime",
    "SeriesDescription",
    "SeriesNumber",
    "InstanceNumber",
    "Manufacturer",
    "ManufacturerModelName",
    "InstitutionName",
    "StationName",
    "SoftwareVersions",
    "DerivationDescription",
    "WindowCenter",
    "WindowWidth",
    "TransferSyntaxUID",
    "PrivateTags",
];

/// Private configuration of one PACS destination profile.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PacsNodeConfig {
    pub id: String,
    pub profile_revision: String,
    /// Stable destination archive identity (independent of `profile_revision`).
    pub destination_identity: String,
    #[serde(default)]
    pub destination_product: Option<ProductRecord>,
    #[serde(default)]
    pub viewer_product: Option<ProductRecord>,
    pub operations: Vec<PacsOperation>,
    #[serde(default)]
    pub output_families: Vec<String>,
    #[serde(default)]
    pub verification: Vec<VerificationMethod>,
    #[serde(default = "default_accepted_sop_classes")]
    pub accepted_sop_classes: Vec<String>,
    #[serde(default = "default_accepted_transfer_syntaxes")]
    pub accepted_transfer_syntaxes: Vec<String>,
    #[serde(default)]
    pub duplicate_policy: String,
    #[serde(default)]
    pub coercion_policy: String,
    /// Explicit list of non-immutable DICOM attribute names permitted to be
    /// coerced by this destination during read-back verification.
    #[serde(default)]
    pub allowed_coercions: Vec<String>,
    /// Maximum allowed physical pixel delta (in scaled units, e.g. ms) during read-back.
    #[serde(default = "default_pixel_tolerance")]
    pub pixel_tolerance: f64,
    /// Maximum allowed geometric position/spacing delta in millimetres during read-back.
    #[serde(default = "default_geometry_tolerance_mm")]
    pub geometry_tolerance_mm: f64,
    pub adapter: AdapterConfig,
}

/// Site-wide storage, search and retention limits independent of compute jobs.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PacsLimits {
    pub owner_bytes: u64,
    pub installation_bytes: u64,
    pub max_instances: usize,
    pub retention_seconds: u64,
    pub search_seconds: u64,
    #[serde(default = "default_max_search_results")]
    pub max_search_results: usize,
    pub receiver_spool_bytes: u64,
}

fn default_max_search_results() -> usize {
    50
}

/// Explicit audit policy required before enabling PACS discovery.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditPolicy {
    pub enabled: bool,
    pub retention_days: u64,
    #[serde(default)]
    pub include_protected_identifiers: bool,
}

/// Explicit cleanup and duplicate-prevention policy required before enabling PACS discovery.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupPolicy {
    pub enabled: bool,
    pub duplicate_prevention_seconds: u64,
    /// If false, send is disabled because protected delivery records cannot be retained.
    #[serde(default = "default_true")]
    pub allow_protected_delivery_records: bool,
}

fn default_true() -> bool {
    true
}

/// Top-level JSON structure of `--pacs-config`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PacsConfig {
    pub limits: PacsLimits,
    pub audit: AuditPolicy,
    pub cleanup: CleanupPolicy,
    pub nodes: Vec<PacsNodeConfig>,
}

impl PacsConfig {
    /// Loads and validates a PACS configuration file.
    pub fn load(path: &Path) -> io::Result<Self> {
        let bytes = std::fs::read(path)?;
        let config: Self = serde_json::from_slice(&bytes)
            .map_err(|error| io::Error::other(format!("invalid PACS config: {error}")))?;
        config.validate()?;
        Ok(config)
    }

    /// Enforces required bounded limits, explicit audit/cleanup policies and unique node IDs.
    pub fn validate(&self) -> io::Result<()> {
        let refuse = |msg: &str| Err(io::Error::other(msg.to_string()));
        if !self.audit.enabled || self.audit.retention_days == 0 {
            return refuse("PACS config requires an enabled audit policy with retentionDays > 0");
        }
        if !self.cleanup.enabled {
            return refuse("PACS config requires an enabled cleanup policy");
        }
        if self.limits.owner_bytes == 0
            || self.limits.installation_bytes == 0
            || self.limits.owner_bytes > self.limits.installation_bytes
        {
            return refuse("PACS limits require 0 < ownerBytes <= installationBytes");
        }
        if self.limits.max_instances == 0
            || self.limits.retention_seconds == 0
            || self.limits.search_seconds == 0
            || self.limits.max_search_results == 0
        {
            return refuse("PACS limits maxInstances, retentionSeconds, searchSeconds and maxSearchResults must be > 0");
        }
        if self.limits.receiver_spool_bytes == 0 {
            return refuse("PACS limits require receiverSpoolBytes > 0 (inbound transfers disabled without a bounded receiver)");
        }
        let mut seen = BTreeSet::new();
        for node in &self.nodes {
            if node.id.is_empty()
                || !node
                    .id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            {
                return refuse("PACS node id must be non-empty alphanumeric/hyphen/underscore");
            }
            if !seen.insert(node.id.as_str()) {
                return refuse("PACS node ids must be unique");
            }
            if node.profile_revision.trim().is_empty()
                || node.destination_identity.trim().is_empty()
            {
                return refuse(
                    "PACS node requires non-empty profileRevision and destinationIdentity",
                );
            }
            if !self.cleanup.allow_protected_delivery_records
                && node.operations.contains(&PacsOperation::Store)
            {
                return refuse(
                    "PACS send cannot be enabled when cleanup.allowProtectedDeliveryRecords is false",
                );
            }
            if node.verification.contains(&VerificationMethod::ReadBack)
                && !node.operations.contains(&PacsOperation::Retrieve)
            {
                return refuse(
                    "PACS node verification 'readBack' requires 'retrieve' in operations",
                );
            }
            for family in &node.output_families {
                match family.as_str() {
                    "derivedMR" => {
                        if !node
                            .accepted_sop_classes
                            .iter()
                            .any(|s| s == SOP_MR_IMAGE_STORAGE)
                        {
                            return refuse(
                                "PACS node outputFamily 'derivedMR' requires MR Image Storage in acceptedSopClasses",
                            );
                        }
                    }
                    "seg" => {
                        if !node
                            .accepted_sop_classes
                            .iter()
                            .any(|s| s == SOP_SEG_STORAGE)
                        {
                            return refuse(
                                "PACS node outputFamily 'seg' requires Segmentation Storage (1.2.840.10008.5.1.4.1.1.66.4) in acceptedSopClasses",
                            );
                        }
                    }
                    "sr" => {
                        if !node.accepted_sop_classes.iter().any(|s| {
                            s == SOP_COMPREHENSIVE_SR_STORAGE || s == SOP_ENHANCED_SR_STORAGE
                        }) {
                            return refuse(
                                "PACS node outputFamily 'sr' requires Comprehensive SR or Enhanced SR in acceptedSopClasses",
                            );
                        }
                    }
                    _ => {
                        return refuse(
                            "unsupported PACS outputFamily (expected 'derivedMR', 'seg', or 'sr')",
                        );
                    }
                }
            }
            if let Some(prod) = &node.destination_product {
                if prod.name.trim().is_empty() || prod.version.trim().is_empty() {
                    return refuse(
                        "PACS node destinationProduct requires non-empty name and version",
                    );
                }
            }
            if let Some(prod) = &node.viewer_product {
                if prod.name.trim().is_empty() || prod.version.trim().is_empty() {
                    return refuse("PACS node viewerProduct requires non-empty name and version");
                }
            }
            if !node.pixel_tolerance.is_finite() || node.pixel_tolerance < 0.0 {
                return refuse("PACS node pixelTolerance must be finite and >= 0");
            }
            if !node.geometry_tolerance_mm.is_finite() || node.geometry_tolerance_mm < 0.0 {
                return refuse("PACS node geometryToleranceMm must be finite and >= 0");
            }
            if node.coercion_policy.trim().eq_ignore_ascii_case("none")
                && !node.allowed_coercions.is_empty()
            {
                return refuse(
                    "PACS node coercionPolicy 'none' cannot be combined with non-empty allowedCoercions",
                );
            }
            for attr in &node.allowed_coercions {
                let trimmed = attr.trim();
                if trimmed.is_empty() {
                    return refuse("PACS node allowedCoercions entries must be non-empty");
                }
                if IMMUTABLE_READBACK_ATTRIBUTES
                    .iter()
                    .any(|immut| immut.eq_ignore_ascii_case(trimmed))
                {
                    return Err(io::Error::other(format!(
                        "PACS node allowedCoercions cannot permit immutable attribute '{trimmed}'"
                    )));
                }
                if !COERCIBLE_READBACK_ATTRIBUTES
                    .iter()
                    .any(|known| known.eq_ignore_ascii_case(trimmed))
                {
                    return Err(io::Error::other(format!(
                        "PACS node allowedCoercions contains unsupported attribute '{trimmed}'"
                    )));
                }
            }
        }
        Ok(())
    }

    pub fn node(&self, id: &str) -> Option<&PacsNodeConfig> {
        self.nodes.iter().find(|n| n.id == id)
    }
}
