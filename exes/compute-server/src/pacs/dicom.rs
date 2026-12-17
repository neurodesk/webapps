//! Pure-Rust DICOM Part 10 parser, metadata extractor and UID allocator for
//! the PACS gateway. Supports Explicit and Implicit VR Little Endian datasets,
//! defined and undefined-length sequences, duplicate-tag detection, file-meta
//! consistency checks, single-frame bounds checks, private-tag detection and
//! recursive allowlist validation.

use std::collections::{BTreeMap, BTreeSet};

use rand::RngCore;
use serde::{Deserialize, Serialize};

/// Transfer syntax UID for Implicit VR Little Endian.
pub const TS_IMPLICIT_VR_LE: &str = "1.2.840.10008.1.2";
/// Transfer syntax UID for Explicit VR Little Endian.
pub const TS_EXPLICIT_VR_LE: &str = "1.2.840.10008.1.2.1";
/// Classic MR Image Storage SOP Class UID.
pub const SOP_MR_IMAGE_STORAGE: &str = "1.2.840.10008.5.1.4.1.1.4";
/// Segmentation Storage SOP Class UID (PS3.3 §A.51).
pub const SOP_SEG_STORAGE: &str = "1.2.840.10008.5.1.4.1.1.66.4";
/// Enhanced SR Storage SOP Class UID.
pub const SOP_ENHANCED_SR_STORAGE: &str = "1.2.840.10008.5.1.4.1.1.88.22";
/// Comprehensive SR Storage SOP Class UID (TID 1500 default).
pub const SOP_COMPREHENSIVE_SR_STORAGE: &str = "1.2.840.10008.5.1.4.1.1.88.33";

/// Canonical parsed value inside a DICOM sequence item (invariant to Explicit/Implicit VR
/// and defined/undefined sequence-length encoding).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum DicomVal {
    Leaf(Vec<u8>),
    Seq(Vec<DicomItem>),
}

/// Canonical parsed DICOM sequence item mapping `(group, elem)` -> value.
pub type DicomItem = BTreeMap<(u16, u16), DicomVal>;

const VR_LONG: [[u8; 2]; 12] = [
    *b"OB", *b"OD", *b"OF", *b"OL", *b"OV", *b"OW", *b"SQ", *b"SV", *b"UC", *b"UN", *b"UR", *b"UT",
];

/// Standard DICOM Sequence (VR = SQ) tags that must be parsed recursively even
/// in Implicit VR Little Endian (where VR bytes are absent on the wire).
fn is_standard_sq_tag(g: u16, e: u16) -> bool {
    matches!(
        (g, e),
        (0x0008, 0x1110) // ReferencedStudySequence
            | (0x0008, 0x1111) // ReferencedPerformedProcedureStepSequence
            | (0x0008, 0x1115) // ReferencedSeriesSequence
            | (0x0008, 0x1120) // ReferencedPatientSequence
            | (0x0008, 0x1140) // ReferencedImageSequence
            | (0x0008, 0x114A) // ReferencedInstanceSequence
            | (0x0008, 0x1199) // ReferencedSOPSequence
            | (0x0008, 0x2112) // SourceImageSequence
            | (0x0008, 0x2218) // AnatomicRegionSequence
            | (0x0008, 0x9124) // DerivationImageSequence
            | (0x0008, 0x9215) // DerivationCodeSequence
            | (0x0010, 0x0024) // IssuerOfPatientIDQualifiersSequence
            | (0x0010, 0x1002) // OtherPatientIDsSequence
            | (0x0020, 0x9111) // FrameContentSequence
            | (0x0020, 0x9113) // PlanePositionSequence
            | (0x0020, 0x9116) // PlaneOrientationSequence
            | (0x0020, 0x9221) // DimensionOrganizationSequence
            | (0x0020, 0x9222) // DimensionIndexSequence
            | (0x0028, 0x9110) // PixelMeasuresSequence
            | (0x0040, 0x0275) // RequestAttributesSequence
            | (0x0040, 0x08EA) // MeasurementUnitsCodeSequence
            | (0x0040, 0xA043) // ConceptNameCodeSequence
            | (0x0040, 0xA168) // ConceptCodeSequence
            | (0x0040, 0xA170) // PurposeOfReferenceCodeSequence
            | (0x0040, 0xA300) // MeasuredValueSequence
            | (0x0040, 0xA372) // PerformedProcedureCodeSequence
            | (0x0040, 0xA375) // CurrentRequestedProcedureEvidenceSequence
            | (0x0040, 0xA504) // ContentTemplateSequence
            | (0x0040, 0xA730) // ContentSequence
            | (0x0062, 0x0002) // SegmentSequence
            | (0x0062, 0x0003) // SegmentedPropertyCategoryCodeSequence
            | (0x0062, 0x000A) // SegmentIdentificationSequence
            | (0x0062, 0x000F) // SegmentedPropertyTypeCodeSequence
            | (0x5200, 0x9229) // SharedFunctionalGroupsSequence
            | (0x5200, 0x9230) // PerFrameFunctionalGroupsSequence
    )
}

/// Frame geometry extracted from a DICOM object.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FrameGeometry {
    pub number: u32,
    pub rows: u16,
    pub columns: u16,
    pub pixel_spacing: Option<[f64; 2]>,
    pub image_position_patient: Option<[f64; 3]>,
    pub image_orientation_patient: Option<[f64; 6]>,
}

/// Original patient/study attributes preserved for derivation verification.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OriginalAttributes {
    pub patient_name: String,
    pub patient_birth_date: String,
    pub patient_sex: String,
    pub accession_number: String,
}

/// Extracted metadata from one DICOM Part 10 instance.
#[derive(Debug, Clone, Default)]
pub struct ParsedDicom {
    pub transfer_syntax_uid: String,
    pub sop_class_uid: String,
    pub sop_instance_uid: String,
    pub study_instance_uid: String,
    pub series_instance_uid: String,
    pub frame_of_reference_uid: String,
    pub patient_id: String,
    pub issuer_of_patient_id: String,
    pub original_attributes: OriginalAttributes,
    pub study_date: String,
    pub content_date: String,
    pub content_time: String,
    pub study_description: String,
    pub series_description: String,
    pub series_number: Option<i32>,
    pub instance_number: Option<i32>,
    pub modality: String,
    pub specific_character_set: String,
    pub manufacturer: String,
    pub institution_name: String,
    pub station_name: String,
    pub software_versions: String,
    pub image_type: Vec<String>,
    pub derivation_description: String,
    pub rows: u16,
    pub columns: u16,
    pub samples_per_pixel: u16,
    pub photometric_interpretation: String,
    pub bits_allocated: u16,
    pub bits_stored: Option<u16>,
    pub high_bit: Option<u16>,
    pub pixel_representation: u16,
    pub number_of_frames: u32,
    pub slice_thickness: Option<f64>,
    pub spacing_between_slices: Option<f64>,
    pub pixel_spacing: Option<[f64; 2]>,
    pub image_position_patient: Option<[f64; 3]>,
    pub image_orientation_patient: Option<[f64; 6]>,
    pub rescale_intercept: Option<f64>,
    pub rescale_slope: Option<f64>,
    pub rescale_type: String,
    pub source_image_sop_uids: Vec<String>,
    /// Full structural item contents for `SourceImageSequence (0008,2112)` (each item maps
    /// `(group, elem)` -> padding-trimmed bytes, preserving multiplicity and all attributes
    /// while remaining invariant to transfer syntax / sequence-length encoding).
    pub source_image_items: Vec<BTreeMap<(u16, u16), Vec<u8>>>,
    /// Canonical parsed sequence trees for every top-level SQ tag (transfer-syntax invariant).
    pub sequences: BTreeMap<(u16, u16), Vec<DicomItem>>,
    pub segmentation_type: String,
    pub content_label: String,
    pub completion_flag: String,
    pub verification_flag: String,
    pub value_type: String,
    pub continuity_of_content: String,
    pub has_private_tags: bool,
    pub has_pixel_data: bool,
    pub pixel_data_offset: Option<usize>,
    pub pixel_data_bytes: usize,
    pub top_level_tags: BTreeSet<(u16, u16)>,
    /// All `(parent_seq_tag, child_tag)` pairs observed inside sequences.
    pub nested_tags: BTreeSet<((u16, u16), (u16, u16))>,
    /// Numeric attributes that were present with non-finite or malformed values.
    pub invalid_numeric_tags: BTreeSet<&'static str>,
    /// Raw bytes for every top-level dataset element (`group >= 0x0008`, excluding `PixelData`)
    /// so read-back comparison catches any added, removed, or altered attribute or sequence.
    pub dataset_elements: BTreeMap<(u16, u16), Vec<u8>>,
}

impl ParsedDicom {
    /// Builds the per-frame geometry entries for a validated classic single-frame object.
    pub fn frames(&self) -> Vec<FrameGeometry> {
        // Classic single-frame MR is enforced by `parse_dicom` (number_of_frames == 1).
        vec![FrameGeometry {
            number: 1,
            rows: self.rows,
            columns: self.columns,
            pixel_spacing: self.pixel_spacing,
            image_position_patient: self.image_position_patient,
            image_orientation_patient: self.image_orientation_patient,
        }]
    }
}

/// Allocates a globally unique DICOM UID under the `2.25.` UUID root.
pub fn new_dicom_uid() -> String {
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let value = u128::from_be_bytes(bytes);
    format!("2.25.{value}")
}

/// Checks basic DICOM UID syntax (digits and dots, 1..=64 chars, no leading/trailing/double dots).
pub fn is_valid_uid(uid: &str) -> bool {
    !uid.is_empty()
        && uid.len() <= 64
        && !uid.starts_with('.')
        && !uid.ends_with('.')
        && !uid.contains("..")
        && uid.bytes().all(|b| b.is_ascii_digit() || b == b'.')
}

fn u16le(b: &[u8], o: usize) -> u16 {
    u16::from_le_bytes([b[o], b[o + 1]])
}

fn u32le(b: &[u8], o: usize) -> u32 {
    u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]])
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DicomCharset {
    Ascii,
    Latin1,
    Utf8,
}

fn parse_specific_charset(b: &[u8]) -> Result<DicomCharset, String> {
    let raw = std::str::from_utf8(b)
        .map_err(|_| "invalid bytes in SpecificCharacterSet (0008,0005)".to_string())?;
    let trimmed = raw.trim_matches(|c: char| c == '\0' || c == ' ');
    if trimmed.is_empty() {
        return Ok(DicomCharset::Ascii);
    }
    let terms: Vec<&str> = trimmed.split('\\').map(|s| s.trim()).collect();
    if terms.len() > 1 {
        return Err("unsupported multi-valued SpecificCharacterSet".into());
    }
    match terms[0] {
        "" | "ISO_IR 6" | "ISO 2022 IR 6" => Ok(DicomCharset::Ascii),
        "ISO_IR 100" => Ok(DicomCharset::Latin1),
        "ISO_IR 192" => Ok(DicomCharset::Utf8),
        _ => Err("unsupported SpecificCharacterSet".into()),
    }
}

fn decode_text(b: &[u8], charset: DicomCharset) -> Result<String, String> {
    if b.contains(&0x1B) {
        return Err("unsupported ISO 2022 escape sequence in DICOM text".to_string());
    }
    let decoded = match charset {
        DicomCharset::Ascii => {
            if b.iter().any(|&byte| byte >= 0x80) {
                return Err("non-ASCII byte in ASCII SpecificCharacterSet".to_string());
            }
            std::str::from_utf8(b)
                .map_err(|_| "invalid ASCII DICOM text".to_string())?
                .to_string()
        }
        DicomCharset::Latin1 => b.iter().map(|&byte| byte as char).collect(),
        DicomCharset::Utf8 => std::str::from_utf8(b)
            .map_err(|_| "invalid UTF-8 bytes in ISO_IR 192 DICOM text".to_string())?
            .to_string(),
    };
    Ok(decoded
        .trim_matches(|c: char| c == '\0' || c == ' ')
        .to_string())
}

fn ascii_trim(b: &[u8]) -> String {
    // Used for ASCII-only VRs (UID, CS, DA, DS, IS, etc.).
    let decoded = match std::str::from_utf8(b) {
        Ok(s) => s.to_string(),
        Err(_) => b.iter().map(|&byte| byte as char).collect(),
    };
    decoded
        .trim_matches(|c: char| c == '\0' || c == ' ')
        .to_string()
}

type ElementHeader = (u16, u16, [u8; 2], u32);

fn read_elem_header(
    b: &[u8],
    pos: &mut usize,
    implicit: bool,
) -> Result<Option<ElementHeader>, String> {
    if *pos >= b.len() {
        return Ok(None);
    }
    if b.len().saturating_sub(*pos) < 8 {
        return Err("truncated DICOM element header".into());
    }
    let group = u16le(b, *pos);
    let elem = u16le(b, *pos + 2);
    *pos += 4;
    if group == 0xFFFE && matches!(elem, 0xE000 | 0xE00D | 0xE0DD) {
        let len = u32le(b, *pos);
        *pos += 4;
        return Ok(Some((group, elem, *b"  ", len)));
    }
    if implicit && group != 0x0002 {
        let len = u32le(b, *pos);
        *pos += 4;
        Ok(Some((group, elem, *b"UN", len)))
    } else {
        let vr = [b[*pos], b[*pos + 1]];
        *pos += 2;
        if VR_LONG.contains(&vr) {
            if b.len().saturating_sub(*pos) < 6 {
                return Err("truncated long-VR DICOM header".into());
            }
            *pos += 2;
            let len = u32le(b, *pos);
            *pos += 4;
            Ok(Some((group, elem, vr, len)))
        } else {
            let len = u16le(b, *pos) as u32;
            *pos += 2;
            Ok(Some((group, elem, vr, len)))
        }
    }
}

fn skip_undefined_pixel_data(b: &[u8], pos: &mut usize) -> Result<usize, String> {
    let mut total = 0usize;
    while *pos < b.len() {
        if b.len().saturating_sub(*pos) < 8 {
            return Err("truncated encapsulated pixel data".into());
        }
        let g = u16le(b, *pos);
        let e = u16le(b, *pos + 2);
        let len = u32le(b, *pos + 4);
        *pos += 8;
        if g == 0xFFFE && e == 0xE0DD {
            return Ok(total);
        }
        if g == 0xFFFE && e == 0xE000 {
            let len = len as usize;
            if len > b.len().saturating_sub(*pos) {
                return Err("truncated pixel data fragment".into());
            }
            total = total.saturating_add(len);
            *pos += len;
        } else {
            return Err("unexpected tag inside encapsulated pixel data".into());
        }
    }
    Err("unterminated encapsulated pixel data".into())
}

/// Heuristic: in Implicit VR Little Endian, an unknown defined-length element
/// whose bytes start with a Sequence Item tag `(FFFE,E000)` with a valid item
/// length may be a non-dictionary SQ hiding nested attributes.
fn looks_like_implicit_sequence(val: &[u8]) -> bool {
    if val.len() < 8 {
        return false;
    }
    let g = u16le(val, 0);
    let e = u16le(val, 2);
    if g != 0xFFFE || e != 0xE000 {
        return false;
    }
    let item_len = u32le(val, 4);
    item_len == 0xFFFF_FFFF || (item_len as usize) <= val.len().saturating_sub(8)
}

#[allow(clippy::too_many_arguments)]
fn parse_sequence(
    b: &[u8],
    pos: &mut usize,
    parent_tag: (u16, u16),
    seq_len: u32,
    implicit: bool,
    capture_source_uids: bool,
    out: &mut ParsedDicom,
    depth: usize,
) -> Result<Vec<DicomItem>, String> {
    if depth > 16 {
        return Err("DICOM sequence nesting exceeds limit".into());
    }
    let end = if seq_len == 0xFFFF_FFFF {
        b.len()
    } else {
        let l = seq_len as usize;
        if l > b.len().saturating_sub(*pos) {
            return Err("truncated DICOM sequence".into());
        }
        *pos + l
    };
    let mut parsed_items: Vec<DicomItem> = Vec::new();
    while *pos < end {
        let Some((g, e, _, item_len)) = read_elem_header(b, pos, true)? else {
            break;
        };
        if g == 0xFFFE && e == 0xE0DD {
            return Ok(parsed_items);
        }
        if g != 0xFFFE || e != 0xE000 {
            return Err("expected sequence item tag (FFFE,E000)".into());
        }
        let undefined_item = item_len == 0xFFFF_FFFF;
        let item_end = if undefined_item {
            end
        } else {
            let l = item_len as usize;
            if l > end.saturating_sub(*pos) {
                return Err("truncated sequence item".into());
            }
            *pos + l
        };
        let mut item_seen_tags: BTreeSet<(u16, u16)> = BTreeSet::new();
        let mut item_fields: BTreeMap<(u16, u16), Vec<u8>> = BTreeMap::new();
        let mut item_tree: DicomItem = BTreeMap::new();
        let mut saw_item_delim = false;
        while *pos < item_end {
            let Some((ig, ie, ivr, ilen)) = read_elem_header(b, pos, implicit)? else {
                break;
            };
            if ig == 0xFFFE && ie == 0xE00D {
                if undefined_item {
                    saw_item_delim = true;
                    break;
                }
                return Err(
                    "unexpected Item Delimitation Item inside defined-length sequence item".into(),
                );
            }
            if !item_seen_tags.insert((ig, ie)) {
                return Err(format!(
                    "duplicate DICOM tag ({ig:04x},{ie:04x}) inside sequence"
                ));
            }
            out.nested_tags.insert((parent_tag, (ig, ie)));
            if ig % 2 == 1 {
                out.has_private_tags = true;
            }
            let is_nested_sq = &ivr == b"SQ"
                || ilen == 0xFFFF_FFFF
                || (implicit
                    && (is_standard_sq_tag(ig, ie)
                        || (ilen as usize <= item_end.saturating_sub(*pos)
                            && looks_like_implicit_sequence(&b[*pos..*pos + ilen as usize]))));
            if is_nested_sq {
                let nested_start = *pos;
                let child_implicit = implicit || (&ivr == b"UN" && ilen == 0xFFFF_FFFF);
                let sub_items = parse_sequence(
                    b,
                    pos,
                    (ig, ie),
                    ilen,
                    child_implicit,
                    false,
                    out,
                    depth + 1,
                )?;
                if capture_source_uids {
                    item_fields.insert((ig, ie), b[nested_start..*pos].to_vec());
                }
                item_tree.insert((ig, ie), DicomVal::Seq(sub_items));
                continue;
            }
            let l = ilen as usize;
            if l > item_end.saturating_sub(*pos) {
                return Err("truncated element inside DICOM sequence".into());
            }
            let val = &b[*pos..*pos + l];
            if capture_source_uids {
                if ig == 0x0008 && ie == 0x1155 {
                    let uid = ascii_trim(val);
                    if !uid.is_empty() {
                        out.source_image_sop_uids.push(uid);
                    }
                }
                item_fields.insert((ig, ie), trim_dicom_padding(val).to_vec());
            }
            item_tree.insert((ig, ie), DicomVal::Leaf(val.to_vec()));
            *pos += l;
        }
        if undefined_item && !saw_item_delim {
            return Err("unterminated undefined-length DICOM sequence item".into());
        }
        if capture_source_uids {
            out.source_image_items.push(item_fields);
        }
        parsed_items.push(item_tree);
    }
    if seq_len == 0xFFFF_FFFF {
        return Err("unterminated undefined-length DICOM sequence".into());
    }
    Ok(parsed_items)
}

/// Parses a DICOM Part 10 byte buffer and extracts gateway metadata.
pub fn parse_dicom(bytes: &[u8]) -> Result<ParsedDicom, String> {
    if bytes.len() < 132 || &bytes[128..132] != b"DICM" {
        return Err("missing DICOM Part 10 preamble/DICM magic".into());
    }
    let mut pos = 132usize;
    let mut out = ParsedDicom {
        number_of_frames: 1,
        samples_per_pixel: 1,
        bits_allocated: 16,
        ..Default::default()
    };
    let mut implicit = false;
    let mut meta_sop_class: Option<String> = None;
    let mut meta_sop_instance: Option<String> = None;

    // Group 0002 (File Meta Information) is always Explicit VR Little Endian.
    while pos < bytes.len() {
        let save = pos;
        let Some((g, e, _vr, len)) = read_elem_header(bytes, &mut pos, false)? else {
            break;
        };
        if g != 0x0002 {
            pos = save;
            break;
        }
        if !out.top_level_tags.insert((g, e)) {
            return Err(format!("duplicate DICOM file meta tag ({g:04x},{e:04x})"));
        }
        if len == 0xFFFF_FFFF {
            return Err("undefined length in DICOM file meta group".into());
        }
        let l = len as usize;
        if l > bytes.len().saturating_sub(pos) {
            return Err("truncated DICOM file meta element".into());
        }
        match e {
            0x0002 => meta_sop_class = Some(ascii_trim(&bytes[pos..pos + l])),
            0x0003 => meta_sop_instance = Some(ascii_trim(&bytes[pos..pos + l])),
            0x0010 => {
                out.transfer_syntax_uid = ascii_trim(&bytes[pos..pos + l]);
                if out.transfer_syntax_uid == TS_IMPLICIT_VR_LE {
                    implicit = true;
                }
            }
            _ => {}
        }
        pos += l;
    }

    if out.transfer_syntax_uid.is_empty() {
        out.transfer_syntax_uid = TS_EXPLICIT_VR_LE.to_string();
    }

    let mut charset = DicomCharset::Ascii;

    // Main dataset.
    while pos < bytes.len() {
        let Some((g, e, vr, len)) = read_elem_header(bytes, &mut pos, implicit)? else {
            break;
        };
        if g == 0xFFFE {
            continue;
        }
        if !out.top_level_tags.insert((g, e)) {
            return Err(format!("duplicate DICOM tag ({g:04x},{e:04x}) in dataset"));
        }
        if g % 2 == 1 {
            out.has_private_tags = true;
        }
        if (g, e) == (0x7FE0, 0x0010) {
            out.has_pixel_data = true;
            if len == 0xFFFF_FFFF {
                out.pixel_data_bytes = skip_undefined_pixel_data(bytes, &mut pos)?;
            } else {
                let l = len as usize;
                if l > bytes.len().saturating_sub(pos) {
                    return Err("truncated DICOM pixel data".into());
                }
                out.pixel_data_offset = Some(pos);
                out.pixel_data_bytes = l;
                pos += l;
            }
            continue;
        }
        let is_seq = &vr == b"SQ"
            || len == 0xFFFF_FFFF
            || (implicit
                && (is_standard_sq_tag(g, e)
                    || (len as usize <= bytes.len().saturating_sub(pos)
                        && looks_like_implicit_sequence(&bytes[pos..pos + len as usize]))));
        if is_seq {
            let seq_start = pos;
            let seq_implicit = implicit || (&vr == b"UN" && len == 0xFFFF_FFFF);
            let seq_items = parse_sequence(
                bytes,
                &mut pos,
                (g, e),
                len,
                seq_implicit,
                (g, e) == (0x0008, 0x2112),
                &mut out,
                0,
            )?;
            if g >= 0x0008 {
                out.dataset_elements
                    .insert((g, e), bytes[seq_start..pos].to_vec());
                out.sequences.insert((g, e), seq_items);
            }
            continue;
        }
        let l = len as usize;
        if l > bytes.len().saturating_sub(pos) {
            return Err(format!("truncated DICOM element ({g:04x},{e:04x})"));
        }
        let v = &bytes[pos..pos + l];
        if g >= 0x0008 {
            out.dataset_elements.insert((g, e), v.to_vec());
        }
        let parse_strict_f64 = |raw: &[u8]| -> Option<Result<f64, ()>> {
            let s = ascii_trim(raw);
            if s.is_empty() {
                return Some(Err(()));
            }
            match s.parse::<f64>() {
                Ok(num) if num.is_finite() => Some(Ok(num)),
                _ => Some(Err(())),
            }
        };
        let parse_strict_vec = |raw: &[u8], expected: usize| -> Option<Result<Vec<f64>, ()>> {
            let s = ascii_trim(raw);
            if s.is_empty() {
                return Some(Err(()));
            }
            let parts: Vec<&str> = s.split('\\').collect();
            if parts.len() != expected {
                return Some(Err(()));
            }
            let mut vals = Vec::with_capacity(expected);
            for part in parts {
                match part.trim().parse::<f64>() {
                    Ok(num) if num.is_finite() => vals.push(num),
                    _ => return Some(Err(())),
                }
            }
            Some(Ok(vals))
        };
        match (g, e) {
            (0x0008, 0x0005) => {
                charset = parse_specific_charset(v)?;
                out.specific_character_set = ascii_trim(v);
            }
            (0x0008, 0x0008) => {
                out.image_type = ascii_trim(v)
                    .split('\\')
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect();
            }
            (0x0008, 0x0016) => out.sop_class_uid = ascii_trim(v),
            (0x0008, 0x0018) => out.sop_instance_uid = ascii_trim(v),
            (0x0008, 0x0020) => out.study_date = ascii_trim(v),
            (0x0008, 0x0023) => out.content_date = ascii_trim(v),
            (0x0008, 0x0033) => out.content_time = ascii_trim(v),
            (0x0008, 0x0050) => out.original_attributes.accession_number = decode_text(v, charset)?,
            (0x0008, 0x0060) => out.modality = ascii_trim(v),
            (0x0008, 0x0070) => out.manufacturer = decode_text(v, charset)?,
            (0x0008, 0x0080) => out.institution_name = decode_text(v, charset)?,
            (0x0008, 0x1010) => out.station_name = decode_text(v, charset)?,
            (0x0008, 0x1030) => out.study_description = decode_text(v, charset)?,
            (0x0008, 0x103E) => out.series_description = decode_text(v, charset)?,
            (0x0008, 0x2111) => out.derivation_description = decode_text(v, charset)?,
            (0x0010, 0x0010) => out.original_attributes.patient_name = decode_text(v, charset)?,
            (0x0010, 0x0020) => out.patient_id = decode_text(v, charset)?,
            (0x0010, 0x0021) => out.issuer_of_patient_id = decode_text(v, charset)?,
            (0x0010, 0x0030) => out.original_attributes.patient_birth_date = ascii_trim(v),
            (0x0010, 0x0040) => out.original_attributes.patient_sex = ascii_trim(v),
            (0x0018, 0x0050) => match parse_strict_f64(v) {
                Some(Ok(n)) => out.slice_thickness = Some(n),
                Some(Err(())) => {
                    out.invalid_numeric_tags.insert("SliceThickness");
                }
                None => {}
            },
            (0x0018, 0x0088) => match parse_strict_f64(v) {
                Some(Ok(n)) => out.spacing_between_slices = Some(n),
                Some(Err(())) => {
                    out.invalid_numeric_tags.insert("SpacingBetweenSlices");
                }
                None => {}
            },
            (0x0018, 0x1020) => out.software_versions = decode_text(v, charset)?,
            (0x0020, 0x000D) => out.study_instance_uid = ascii_trim(v),
            (0x0020, 0x000E) => out.series_instance_uid = ascii_trim(v),
            (0x0020, 0x0011) => out.series_number = ascii_trim(v).parse().ok(),
            (0x0020, 0x0013) => out.instance_number = ascii_trim(v).parse().ok(),
            (0x0020, 0x0032) => match parse_strict_vec(v, 3) {
                Some(Ok(vals)) => out.image_position_patient = Some([vals[0], vals[1], vals[2]]),
                Some(Err(())) => {
                    out.invalid_numeric_tags.insert("ImagePositionPatient");
                }
                None => {}
            },
            (0x0020, 0x0037) => match parse_strict_vec(v, 6) {
                Some(Ok(vals)) => {
                    out.image_orientation_patient =
                        Some([vals[0], vals[1], vals[2], vals[3], vals[4], vals[5]]);
                }
                Some(Err(())) => {
                    out.invalid_numeric_tags.insert("ImageOrientationPatient");
                }
                None => {}
            },
            (0x0020, 0x0052) => out.frame_of_reference_uid = ascii_trim(v),
            (0x0028, 0x0002) => {
                if v.len() >= 2 {
                    out.samples_per_pixel = u16le(v, 0);
                }
            }
            (0x0028, 0x0004) => out.photometric_interpretation = ascii_trim(v),
            (0x0028, 0x0008) => {
                let n = ascii_trim(v)
                    .parse::<u32>()
                    .map_err(|_| "invalid NumberOfFrames (0028,0008)".to_string())?;
                if n == 0 {
                    return Err("invalid NumberOfFrames (0028,0008): must be >= 1".into());
                }
                out.number_of_frames = n;
            }
            (0x0028, 0x0010) => {
                if v.len() >= 2 {
                    out.rows = u16le(v, 0);
                }
            }
            (0x0028, 0x0011) => {
                if v.len() >= 2 {
                    out.columns = u16le(v, 0);
                }
            }
            (0x0028, 0x0030) => match parse_strict_vec(v, 2) {
                Some(Ok(vals)) => out.pixel_spacing = Some([vals[0], vals[1]]),
                Some(Err(())) => {
                    out.invalid_numeric_tags.insert("PixelSpacing");
                }
                None => {}
            },
            (0x0028, 0x0100) => {
                if v.len() >= 2 {
                    out.bits_allocated = u16le(v, 0);
                }
            }
            (0x0028, 0x0101) => {
                if v.len() >= 2 {
                    out.bits_stored = Some(u16le(v, 0));
                }
            }
            (0x0028, 0x0102) => {
                if v.len() >= 2 {
                    out.high_bit = Some(u16le(v, 0));
                }
            }
            (0x0028, 0x0103) => {
                if v.len() >= 2 {
                    out.pixel_representation = u16le(v, 0);
                }
            }
            (0x0028, 0x1052) => match parse_strict_f64(v) {
                Some(Ok(n)) => out.rescale_intercept = Some(n),
                Some(Err(())) => {
                    out.invalid_numeric_tags.insert("RescaleIntercept");
                }
                None => {}
            },
            (0x0028, 0x1053) => match parse_strict_f64(v) {
                Some(Ok(n)) => out.rescale_slope = Some(n),
                Some(Err(())) => {
                    out.invalid_numeric_tags.insert("RescaleSlope");
                }
                None => {}
            },
            (0x0028, 0x1054) => out.rescale_type = ascii_trim(v),
            (0x0040, 0xA040) => out.value_type = ascii_trim(v),
            (0x0040, 0xA050) => out.continuity_of_content = ascii_trim(v),
            (0x0040, 0xA491) => out.completion_flag = ascii_trim(v),
            (0x0040, 0xA493) => out.verification_flag = ascii_trim(v),
            (0x0062, 0x0001) => out.segmentation_type = ascii_trim(v),
            (0x0070, 0x0080) => out.content_label = ascii_trim(v),
            _ => {}
        }
        pos += l;
    }

    if !is_valid_uid(&out.sop_instance_uid) {
        return Err("missing or invalid SOPInstanceUID (0008,0018)".into());
    }
    if !is_valid_uid(&out.series_instance_uid) {
        return Err("missing or invalid SeriesInstanceUID (0020,000E)".into());
    }
    if !is_valid_uid(&out.study_instance_uid) {
        return Err("missing or invalid StudyInstanceUID (0020,000D)".into());
    }
    if !is_valid_uid(&out.sop_class_uid) {
        return Err("missing or invalid SOPClassUID (0008,0016)".into());
    }
    if let Some(ref m_sop) = meta_sop_instance {
        if m_sop != &out.sop_instance_uid {
            return Err(
                "MediaStorageSOPInstanceUID (0002,0003) does not match SOPInstanceUID (0008,0018)"
                    .into(),
            );
        }
    }
    if let Some(ref m_cls) = meta_sop_class {
        if m_cls != &out.sop_class_uid {
            return Err(
                "MediaStorageSOPClassUID (0002,0002) does not match SOPClassUID (0008,0016)".into(),
            );
        }
    }

    let is_sr = out.sop_class_uid == SOP_COMPREHENSIVE_SR_STORAGE
        || out.sop_class_uid == SOP_ENHANCED_SR_STORAGE;
    let is_seg = out.sop_class_uid == SOP_SEG_STORAGE;

    if is_sr {
        if out.has_pixel_data {
            return Err("structured report DICOM must not contain PixelData".into());
        }
        return Ok(out);
    }

    if is_seg {
        if !out.has_pixel_data {
            return Err("DICOM SEG is missing PixelData (7FE0,0010)".into());
        }
        if out.rows == 0 || out.columns == 0 || out.samples_per_pixel != 1 {
            return Err("invalid DICOM SEG dimensions or SamplesPerPixel".into());
        }
        if out.segmentation_type != "BINARY" {
            return Err(format!(
                "unsupported SegmentationType '{}' (only BINARY is supported)",
                out.segmentation_type
            ));
        }
        if out.bits_allocated != 1
            || out.bits_stored != Some(1)
            || out.high_bit != Some(0)
            || out.pixel_representation != 0
        {
            return Err(
                "BINARY DICOM SEG requires BitsAllocated=1, BitsStored=1, HighBit=0, PixelRepresentation=0"
                    .into(),
            );
        }
        if out.transfer_syntax_uid == TS_EXPLICIT_VR_LE
            || out.transfer_syntax_uid == TS_IMPLICIT_VR_LE
        {
            let total_bits = (out.rows as usize)
                .checked_mul(out.columns as usize)
                .and_then(|v| v.checked_mul(out.number_of_frames as usize))
                .ok_or_else(|| "DICOM SEG pixel dimensions overflow".to_string())?;
            let min_bytes = total_bits.div_ceil(8);
            let max_bytes = min_bytes + (min_bytes % 2);
            if out.pixel_data_bytes < min_bytes || out.pixel_data_bytes > max_bytes {
                return Err(format!(
                    "DICOM SEG pixel data byte count ({}) does not match {}x{}x{} 1-bit frames",
                    out.pixel_data_bytes, out.number_of_frames, out.rows, out.columns
                ));
            }
            if let Some(offset) = out.pixel_data_offset {
                let raw = &bytes[offset..offset + out.pixel_data_bytes];
                let trailing_bits = min_bytes * 8 - total_bits;
                if trailing_bits > 0 {
                    let mask = 0xFFu8 << (8 - trailing_bits);
                    if (raw[min_bytes - 1] & mask) != 0 {
                        return Err("DICOM SEG pixel data has non-zero unused padding bits".into());
                    }
                }
                if out.pixel_data_bytes == min_bytes + 1 && raw[min_bytes] != 0 {
                    return Err(
                        "DICOM SEG pixel data has non-zero even-length trailing pad byte".into(),
                    );
                }
            }
        }
        return Ok(out);
    }

    if out.number_of_frames != 1 {
        return Err(format!(
            "unsupported multiframe DICOM (NumberOfFrames={}; only classic single-frame is supported)",
            out.number_of_frames
        ));
    }
    // Validate uncompressed pixel data byte count against declared dimensions.
    if out.has_pixel_data
        && (out.transfer_syntax_uid == TS_EXPLICIT_VR_LE
            || out.transfer_syntax_uid == TS_IMPLICIT_VR_LE)
    {
        if out.rows == 0
            || out.columns == 0
            || out.samples_per_pixel == 0
            || out.bits_allocated == 0
        {
            return Err("invalid image pixel dimensions or bits allocated".into());
        }
        let bytes_per_sample = (out.bits_allocated as usize).div_ceil(8);
        let expected = (out.rows as usize)
            .checked_mul(out.columns as usize)
            .and_then(|v| v.checked_mul(out.samples_per_pixel as usize))
            .and_then(|v| v.checked_mul(bytes_per_sample))
            .ok_or_else(|| "image pixel dimensions overflow".to_string())?;
        let max_expected = expected + (expected % 2);
        if out.pixel_data_bytes < expected {
            return Err(format!(
                "pixel data truncated ({} bytes < expected {} bytes)",
                out.pixel_data_bytes, expected
            ));
        }
        if out.pixel_data_bytes > max_expected {
            return Err(format!(
                "pixel data has unexpected trailing bytes ({} bytes > expected {} bytes)",
                out.pixel_data_bytes, max_expected
            ));
        }
    }
    Ok(out)
}

/// Top-level DICOM tags allowlisted for derived MR export objects (including standard Part 10 file meta).
pub fn is_allowed_derived_mr_tag(tag: (u16, u16)) -> bool {
    matches!(
        tag,
        (0x0002, 0x0000) // FileMetaInformationGroupLength
            | (0x0002, 0x0001) // FileMetaInformationVersion
            | (0x0002, 0x0002) // MediaStorageSOPClassUID
            | (0x0002, 0x0003) // MediaStorageSOPInstanceUID
            | (0x0002, 0x0010) // TransferSyntaxUID
            | (0x0002, 0x0012) // ImplementationClassUID
            | (0x0002, 0x0013) // ImplementationVersionName
            | (0x0002, 0x0016) // SourceApplicationEntityTitle
            | (0x0008, 0x0005) // SpecificCharacterSet
            | (0x0008, 0x0008) // ImageType
            | (0x0008, 0x0016) // SOPClassUID
            | (0x0008, 0x0018) // SOPInstanceUID
            | (0x0008, 0x0020) // StudyDate
            | (0x0008, 0x0021) // SeriesDate
            | (0x0008, 0x0022) // AcquisitionDate
            | (0x0008, 0x0023) // ContentDate
            | (0x0008, 0x0030) // StudyTime
            | (0x0008, 0x0031) // SeriesTime
            | (0x0008, 0x0032) // AcquisitionTime
            | (0x0008, 0x0033) // ContentTime
            | (0x0008, 0x0050) // AccessionNumber
            | (0x0008, 0x0060) // Modality
            | (0x0008, 0x0070) // Manufacturer
            | (0x0008, 0x0090) // ReferringPhysicianName
            | (0x0008, 0x1030) // StudyDescription
            | (0x0008, 0x103E) // SeriesDescription
            | (0x0008, 0x1090) // ManufacturerModelName
            | (0x0008, 0x2111) // DerivationDescription
            | (0x0008, 0x2112) // SourceImageSequence
            | (0x0010, 0x0010) // PatientName
            | (0x0010, 0x0020) // PatientID
            | (0x0010, 0x0021) // IssuerOfPatientID
            | (0x0010, 0x0030) // PatientBirthDate
            | (0x0010, 0x0040) // PatientSex
            | (0x0018, 0x0020) // ScanningSequence
            | (0x0018, 0x0021) // SequenceVariant
            | (0x0018, 0x0022) // ScanOptions
            | (0x0018, 0x0023) // MRAcquisitionType
            | (0x0018, 0x0050) // SliceThickness
            | (0x0018, 0x0080) // RepetitionTime
            | (0x0018, 0x0081) // EchoTime
            | (0x0018, 0x0082) // InversionTime
            | (0x0018, 0x0088) // SpacingBetweenSlices
            | (0x0018, 0x0091) // EchoTrainLength
            | (0x0018, 0x1020) // SoftwareVersions
            | (0x0018, 0x1314) // FlipAngle
            | (0x0018, 0x5100) // PatientPosition
            | (0x0020, 0x000D) // StudyInstanceUID
            | (0x0020, 0x000E) // SeriesInstanceUID
            | (0x0020, 0x0010) // StudyID
            | (0x0020, 0x0011) // SeriesNumber
            | (0x0020, 0x0012) // AcquisitionNumber
            | (0x0020, 0x0013) // InstanceNumber
            | (0x0020, 0x0032) // ImagePositionPatient
            | (0x0020, 0x0037) // ImageOrientationPatient
            | (0x0020, 0x0052) // FrameOfReferenceUID
            | (0x0020, 0x1040) // PositionReferenceIndicator
            | (0x0020, 0x1041) // SliceLocation
            | (0x0028, 0x0002) // SamplesPerPixel
            | (0x0028, 0x0004) // PhotometricInterpretation
            | (0x0028, 0x0010) // Rows
            | (0x0028, 0x0011) // Columns
            | (0x0028, 0x0030) // PixelSpacing
            | (0x0028, 0x0100) // BitsAllocated
            | (0x0028, 0x0101) // BitsStored
            | (0x0028, 0x0102) // HighBit
            | (0x0028, 0x0103) // PixelRepresentation
            | (0x0028, 0x1050) // WindowCenter
            | (0x0028, 0x1051) // WindowWidth
            | (0x0028, 0x1052) // RescaleIntercept
            | (0x0028, 0x1053) // RescaleSlope
            | (0x0028, 0x1054) // RescaleType
            | (0x7FE0, 0x0010) // PixelData
    )
}

/// Tags allowlisted inside `SourceImageSequence (0008,2112)` items for derivedMR exports.
pub fn is_allowed_derived_mr_nested_tag(parent: (u16, u16), child: (u16, u16)) -> bool {
    parent == (0x0008, 0x2112)
        && matches!(
            child,
            (0x0008, 0x1150) // ReferencedSOPClassUID
                | (0x0008, 0x1155) // ReferencedSOPInstanceUID
                | (0x0008, 0x1160) // ReferencedFrameNumber
        )
}

/// Top-level DICOM tags allowlisted for source-frame BINARY DICOM SEG exports.
pub fn is_allowed_seg_tag(tag: (u16, u16)) -> bool {
    matches!(
        tag,
        (0x0002, 0x0000)
            | (0x0002, 0x0001)
            | (0x0002, 0x0002)
            | (0x0002, 0x0003)
            | (0x0002, 0x0010)
            | (0x0002, 0x0012)
            | (0x0002, 0x0013)
            | (0x0002, 0x0016)
            | (0x0008, 0x0005)
            | (0x0008, 0x0008)
            | (0x0008, 0x0016)
            | (0x0008, 0x0018)
            | (0x0008, 0x0020)
            | (0x0008, 0x0021)
            | (0x0008, 0x0023)
            | (0x0008, 0x0030)
            | (0x0008, 0x0031)
            | (0x0008, 0x0033)
            | (0x0008, 0x0050)
            | (0x0008, 0x0060)
            | (0x0008, 0x0070)
            | (0x0008, 0x0090)
            | (0x0008, 0x1030)
            | (0x0008, 0x103E)
            | (0x0008, 0x1090)
            | (0x0008, 0x1115)
            | (0x0010, 0x0010)
            | (0x0010, 0x0020)
            | (0x0010, 0x0021)
            | (0x0010, 0x0030)
            | (0x0010, 0x0040)
            | (0x0018, 0x1000)
            | (0x0018, 0x1020)
            | (0x0020, 0x000D)
            | (0x0020, 0x000E)
            | (0x0020, 0x0010)
            | (0x0020, 0x0011)
            | (0x0020, 0x0013)
            | (0x0020, 0x0052)
            | (0x0020, 0x1040)
            | (0x0020, 0x9221)
            | (0x0020, 0x9222)
            | (0x0028, 0x0002)
            | (0x0028, 0x0004)
            | (0x0028, 0x0008)
            | (0x0028, 0x0010)
            | (0x0028, 0x0011)
            | (0x0028, 0x0100)
            | (0x0028, 0x0101)
            | (0x0028, 0x0102)
            | (0x0028, 0x0103)
            | (0x0028, 0x2110)
            | (0x0062, 0x0001)
            | (0x0062, 0x0002)
            | (0x0070, 0x0080)
            | (0x0070, 0x0081)
            | (0x0070, 0x0084)
            | (0x5200, 0x9229)
            | (0x5200, 0x9230)
            | (0x7FE0, 0x0010)
    )
}

fn is_code_seq_child(child: (u16, u16)) -> bool {
    matches!(
        child,
        (0x0008, 0x0100) | (0x0008, 0x0102) | (0x0008, 0x0104)
    )
}

/// Nested `(parent_seq_tag, child_tag)` allowlist for DICOM SEG exports.
pub fn is_allowed_seg_nested_tag(parent: (u16, u16), child: (u16, u16)) -> bool {
    match parent {
        (0x0008, 0x1115) => matches!(child, (0x0008, 0x114A) | (0x0020, 0x000E)),
        (0x0008, 0x114A) => matches!(child, (0x0008, 0x1150) | (0x0008, 0x1155)),
        (0x0020, 0x9221) => child == (0x0020, 0x9164),
        (0x0020, 0x9222) => {
            matches!(
                child,
                (0x0020, 0x9164) | (0x0020, 0x9165) | (0x0020, 0x9167)
            )
        }
        (0x0062, 0x0002) => matches!(
            child,
            (0x0008, 0x2218)
                | (0x0062, 0x0003)
                | (0x0062, 0x0004)
                | (0x0062, 0x0005)
                | (0x0062, 0x0006)
                | (0x0062, 0x0008)
                | (0x0062, 0x0009)
                | (0x0062, 0x000D)
                | (0x0062, 0x000F)
                | (0x0062, 0x0020)
                | (0x0062, 0x0021)
        ),
        (0x0062, 0x0003)
        | (0x0062, 0x000F)
        | (0x0008, 0x2218)
        | (0x0008, 0x9215)
        | (0x0040, 0xA170) => is_code_seq_child(child),
        (0x5200, 0x9229) => matches!(child, (0x0020, 0x9116) | (0x0028, 0x9110)),
        (0x5200, 0x9230) => matches!(
            child,
            (0x0008, 0x9124) | (0x0020, 0x9111) | (0x0020, 0x9113) | (0x0062, 0x000A)
        ),
        (0x0020, 0x9116) => child == (0x0020, 0x0037),
        (0x0028, 0x9110) => {
            matches!(
                child,
                (0x0018, 0x0050) | (0x0018, 0x0088) | (0x0028, 0x0030)
            )
        }
        (0x0020, 0x9111) => {
            matches!(
                child,
                (0x0020, 0x9056) | (0x0020, 0x9057) | (0x0020, 0x9157)
            )
        }
        (0x0020, 0x9113) => child == (0x0020, 0x0032),
        (0x0062, 0x000A) => child == (0x0062, 0x000B),
        (0x0008, 0x9124) => {
            matches!(
                child,
                (0x0008, 0x2111) | (0x0008, 0x2112) | (0x0008, 0x9215)
            )
        }
        (0x0008, 0x2112) => matches!(
            child,
            (0x0008, 0x1150)
                | (0x0008, 0x1155)
                | (0x0008, 0x1160)
                | (0x0028, 0x135A)
                | (0x0040, 0xA170)
        ),
        _ => false,
    }
}

/// Top-level DICOM tags allowlisted for TID 1500 Measurement Report DICOM SR exports.
pub fn is_allowed_sr_tag(tag: (u16, u16)) -> bool {
    matches!(
        tag,
        (0x0002, 0x0000)
            | (0x0002, 0x0001)
            | (0x0002, 0x0002)
            | (0x0002, 0x0003)
            | (0x0002, 0x0010)
            | (0x0002, 0x0012)
            | (0x0002, 0x0013)
            | (0x0002, 0x0016)
            | (0x0008, 0x0005)
            | (0x0008, 0x0016)
            | (0x0008, 0x0018)
            | (0x0008, 0x0020)
            | (0x0008, 0x0021)
            | (0x0008, 0x0023)
            | (0x0008, 0x0030)
            | (0x0008, 0x0031)
            | (0x0008, 0x0033)
            | (0x0008, 0x0050)
            | (0x0008, 0x0060)
            | (0x0008, 0x0070)
            | (0x0008, 0x0090)
            | (0x0008, 0x1030)
            | (0x0008, 0x103E)
            | (0x0008, 0x1090)
            | (0x0008, 0x1111)
            | (0x0010, 0x0010)
            | (0x0010, 0x0020)
            | (0x0010, 0x0021)
            | (0x0010, 0x0030)
            | (0x0010, 0x0040)
            | (0x0018, 0x1000)
            | (0x0018, 0x1020)
            | (0x0020, 0x000D)
            | (0x0020, 0x000E)
            | (0x0020, 0x0010)
            | (0x0020, 0x0011)
            | (0x0020, 0x0013)
            | (0x0040, 0xA040)
            | (0x0040, 0xA043)
            | (0x0040, 0xA050)
            | (0x0040, 0xA372)
            | (0x0040, 0xA375)
            | (0x0040, 0xA491)
            | (0x0040, 0xA493)
            | (0x0040, 0xA504)
            | (0x0040, 0xA730)
    )
}

/// Nested `(parent_seq_tag, child_tag)` allowlist for DICOM SR exports.
pub fn is_allowed_sr_nested_tag(parent: (u16, u16), child: (u16, u16)) -> bool {
    match parent {
        (0x0008, 0x1111) => matches!(child, (0x0008, 0x1150) | (0x0008, 0x1155)),
        (0x0040, 0xA043) | (0x0040, 0xA168) | (0x0040, 0x08EA) | (0x0040, 0xA372) => {
            is_code_seq_child(child)
        }
        (0x0040, 0xA504) => matches!(child, (0x0008, 0x0105) | (0x0040, 0xDB00)),
        (0x0040, 0xA375) => matches!(child, (0x0008, 0x1115) | (0x0020, 0x000D)),
        (0x0008, 0x1115) => matches!(child, (0x0008, 0x1199) | (0x0020, 0x000E)),
        (0x0008, 0x1199) => matches!(
            child,
            (0x0008, 0x1150) | (0x0008, 0x1155) | (0x0008, 0x1160) | (0x0062, 0x000B)
        ),
        (0x0040, 0xA300) => matches!(
            child,
            (0x0040, 0x08EA) | (0x0040, 0xA161) | (0x0040, 0xA30A)
        ),
        (0x0040, 0xA730) => matches!(
            child,
            (0x0008, 0x1199)
                | (0x0040, 0xA010)
                | (0x0040, 0xA040)
                | (0x0040, 0xA043)
                | (0x0040, 0xA050)
                | (0x0040, 0xA123)
                | (0x0040, 0xA124)
                | (0x0040, 0xA160)
                | (0x0040, 0xA168)
                | (0x0040, 0xA300)
                | (0x0040, 0xA730)
        ),
        _ => false,
    }
}

/// Decodes 1-bit packed BINARY DICOM SEG frames into a flat vector of 0/1 values
/// (`NumberOfFrames * Rows * Columns`).
pub fn decode_binary_seg_bits(bytes: &[u8], parsed: &ParsedDicom) -> Result<Vec<u8>, String> {
    if parsed.sop_class_uid != SOP_SEG_STORAGE || parsed.segmentation_type != "BINARY" {
        return Err("DICOM object is not a BINARY Segmentation Storage instance".into());
    }
    if parsed.transfer_syntax_uid != TS_EXPLICIT_VR_LE
        && parsed.transfer_syntax_uid != TS_IMPLICIT_VR_LE
    {
        return Err("unsupported transfer syntax for SEG binary pixel decode".into());
    }
    let offset = parsed
        .pixel_data_offset
        .ok_or_else(|| "compressed or undefined-length SEG PixelData unsupported".to_string())?;
    let total_bits = (parsed.rows as usize)
        .checked_mul(parsed.columns as usize)
        .and_then(|v| v.checked_mul(parsed.number_of_frames as usize))
        .ok_or_else(|| "SEG pixel count overflow".to_string())?;
    let min_bytes = total_bits.div_ceil(8);
    if offset + min_bytes > bytes.len() || min_bytes > parsed.pixel_data_bytes {
        return Err("SEG pixel data truncated during decode".into());
    }
    let raw = &bytes[offset..offset + min_bytes];
    let mut out = Vec::with_capacity(total_bits);
    for bit_idx in 0..total_bits {
        out.push((raw[bit_idx >> 3] >> (bit_idx & 7)) & 1);
    }
    Ok(out)
}

/// Helper: extract trimmed ASCII string leaf from a parsed `DicomItem`.
pub fn item_ascii(item: &DicomItem, tag: (u16, u16)) -> Option<String> {
    match item.get(&tag) {
        Some(DicomVal::Leaf(b)) => Some(ascii_trim(b)),
        _ => None,
    }
}

/// Helper: extract `u16` LE leaf from a parsed `DicomItem`.
pub fn item_u16(item: &DicomItem, tag: (u16, u16)) -> Option<u16> {
    match item.get(&tag) {
        Some(DicomVal::Leaf(b)) if b.len() >= 2 => Some(u16le(b, 0)),
        _ => None,
    }
}

/// Helper: extract `Vec<u16>` LE leaf (VR = US) from a parsed `DicomItem`.
pub fn item_u16_vec(item: &DicomItem, tag: (u16, u16)) -> Option<Vec<u16>> {
    match item.get(&tag) {
        Some(DicomVal::Leaf(b)) if !b.is_empty() && b.len().is_multiple_of(2) => {
            let mut out = Vec::with_capacity(b.len() / 2);
            for &chunk in b.as_chunks::<2>().0 {
                out.push(u16::from_le_bytes(chunk));
            }
            Some(out)
        }
        _ => None,
    }
}

/// Helper: extract `Vec<u32>` LE leaf (VR = UL) from a parsed `DicomItem`.
pub fn item_u32_vec(item: &DicomItem, tag: (u16, u16)) -> Option<Vec<u32>> {
    match item.get(&tag) {
        Some(DicomVal::Leaf(b)) if !b.is_empty() && b.len().is_multiple_of(4) => {
            let mut out = Vec::with_capacity(b.len() / 4);
            for &chunk in b.as_chunks::<4>().0 {
                out.push(u32::from_le_bytes(chunk));
            }
            Some(out)
        }
        _ => None,
    }
}

/// Helper: extract `f64` LE leaf (VR = FD) from a parsed `DicomItem`.
pub fn item_f64(item: &DicomItem, tag: (u16, u16)) -> Option<f64> {
    match item.get(&tag) {
        Some(DicomVal::Leaf(b)) if b.len() >= 8 => {
            let arr: [u8; 8] = b[0..8].try_into().ok()?;
            let v = f64::from_le_bytes(arr);
            if v.is_finite() {
                Some(v)
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Helper: extract DS float array from a parsed `DicomItem`.
pub fn item_ds_vec(item: &DicomItem, tag: (u16, u16), expected: usize) -> Option<Vec<f64>> {
    let s = item_ascii(item, tag)?;
    if s.is_empty() {
        return None;
    }
    let parts: Vec<&str> = s.split('\\').collect();
    if parts.len() != expected {
        return None;
    }
    let mut out = Vec::with_capacity(expected);
    for p in parts {
        let v = p.trim().parse::<f64>().ok()?;
        if !v.is_finite() {
            return None;
        }
        out.push(v);
    }
    Some(out)
}

/// Helper: extract child sequence slice from a parsed `DicomItem`.
pub fn item_seq(item: &DicomItem, tag: (u16, u16)) -> Option<&[DicomItem]> {
    match item.get(&tag) {
        Some(DicomVal::Seq(items)) => Some(items.as_slice()),
        _ => None,
    }
}

/// Decodes uncompressed 8-bit or 16-bit single-frame DICOM pixels into physical
/// scaled values (`raw * RescaleSlope + RescaleIntercept`), respecting
/// `BitsStored`, `HighBit`, and two's-complement `PixelRepresentation`.
pub fn decode_scaled_pixels(bytes: &[u8], parsed: &ParsedDicom) -> Result<Vec<f64>, String> {
    if !parsed.has_pixel_data {
        return Err("DICOM object has no PixelData".into());
    }
    if parsed.transfer_syntax_uid != TS_EXPLICIT_VR_LE
        && parsed.transfer_syntax_uid != TS_IMPLICIT_VR_LE
    {
        return Err(format!(
            "unsupported transfer syntax for read-back pixel decode: {}",
            parsed.transfer_syntax_uid
        ));
    }
    let offset = parsed.pixel_data_offset.ok_or_else(|| {
        "compressed or undefined-length PixelData not supported for read-back".to_string()
    })?;
    let bits_alloc = parsed.bits_allocated;
    if bits_alloc != 8 && bits_alloc != 16 {
        return Err(format!(
            "unsupported BitsAllocated={bits_alloc} for read-back pixel decode"
        ));
    }
    let bits_stored = parsed.bits_stored.unwrap_or(bits_alloc);
    if bits_stored == 0 || bits_stored > bits_alloc {
        return Err(format!(
            "invalid BitsStored={bits_stored} for BitsAllocated={bits_alloc}"
        ));
    }
    let high_bit = parsed.high_bit.unwrap_or(bits_stored - 1);
    if high_bit < bits_stored - 1 || high_bit >= bits_alloc {
        return Err(format!(
            "invalid HighBit={high_bit} for BitsStored={bits_stored}, BitsAllocated={bits_alloc}"
        ));
    }
    let count = (parsed.rows as usize)
        .checked_mul(parsed.columns as usize)
        .and_then(|v| v.checked_mul(parsed.samples_per_pixel as usize))
        .ok_or_else(|| "pixel count overflow".to_string())?;
    let bytes_per_sample = (bits_alloc as usize) / 8;
    let needed = count
        .checked_mul(bytes_per_sample)
        .ok_or_else(|| "pixel byte length overflow".to_string())?;
    if offset + needed > bytes.len() || needed > parsed.pixel_data_bytes {
        return Err("pixel data truncated during read-back decode".into());
    }
    let raw_slice = &bytes[offset..offset + needed];
    let shift = u32::from(high_bit + 1 - bits_stored);
    let mask = (1u32 << bits_stored) - 1;
    let sign_bit = 1u32 << (bits_stored - 1);
    let signed_mod = 1i32 << bits_stored;
    let signed = parsed.pixel_representation == 1;
    if parsed.invalid_numeric_tags.contains("RescaleSlope")
        || parsed.invalid_numeric_tags.contains("RescaleIntercept")
    {
        return Err("non-finite or invalid RescaleSlope/RescaleIntercept".into());
    }
    let slope = parsed.rescale_slope.unwrap_or(1.0);
    let intercept = parsed.rescale_intercept.unwrap_or(0.0);
    if !slope.is_finite() || !intercept.is_finite() {
        return Err("non-finite RescaleSlope or RescaleIntercept".into());
    }

    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let word = if bits_alloc == 16 {
            u32::from(u16le(raw_slice, i * 2))
        } else {
            u32::from(raw_slice[i])
        };
        let masked = (word >> shift) & mask;
        let sample = if signed && (masked & sign_bit) != 0 {
            f64::from((masked as i32) - signed_mod)
        } else {
            f64::from(masked)
        };
        let val = sample * slope + intercept;
        if !val.is_finite() {
            return Err("non-finite decoded physical pixel value".into());
        }
        out.push(val);
    }
    Ok(out)
}

/// Non-PHI difference entry recorded during read-back verification.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReadBackDifference {
    pub attribute: String,
    pub kind: String,
    pub detail: String,
}

/// Result of comparing a sealed local DICOM object against its read-back remote copy.
#[derive(Debug, Clone, Default)]
pub struct ReadBackComparison {
    pub verified: bool,
    pub max_pixel_delta: f64,
    pub max_geometry_delta_mm: f64,
    pub coercions: Vec<ReadBackDifference>,
    pub escalations: Vec<ReadBackDifference>,
}

/// Unitless direction-cosine tolerance (~0.006°) for `ImageOrientationPatient`.
pub const ORIENTATION_COSINE_TOLERANCE: f64 = 1e-4;
/// Absolute tolerance for `RescaleSlope` and `RescaleIntercept` equality (matches Node).
const RESCALE_PARAM_TOLERANCE: f64 = 1e-9;

fn coercible_tag_name(tag: (u16, u16)) -> Option<&'static str> {
    match tag {
        (0x0008, 0x0005) => Some("SpecificCharacterSet"),
        (0x0008, 0x0020) => Some("StudyDate"),
        (0x0008, 0x0021) => Some("SeriesDate"),
        (0x0008, 0x0030) => Some("StudyTime"),
        (0x0008, 0x0031) => Some("SeriesTime"),
        (0x0008, 0x0050) => Some("AccessionNumber"),
        (0x0008, 0x0070) => Some("Manufacturer"),
        (0x0008, 0x0080) => Some("InstitutionName"),
        (0x0008, 0x0090) => Some("ReferringPhysicianName"),
        (0x0008, 0x1010) => Some("StationName"),
        (0x0008, 0x1030) => Some("StudyDescription"),
        (0x0008, 0x103E) => Some("SeriesDescription"),
        (0x0008, 0x1090) => Some("ManufacturerModelName"),
        (0x0008, 0x2111) => Some("DerivationDescription"),
        (0x0010, 0x0010) => Some("PatientName"),
        (0x0010, 0x0030) => Some("PatientBirthDate"),
        (0x0010, 0x0040) => Some("PatientSex"),
        (0x0018, 0x1020) => Some("SoftwareVersions"),
        (0x0020, 0x0011) => Some("SeriesNumber"),
        (0x0020, 0x0013) => Some("InstanceNumber"),
        (0x0028, 0x1050) => Some("WindowCenter"),
        (0x0028, 0x1051) => Some("WindowWidth"),
        _ => None,
    }
}

fn immutable_tag_name(tag: (u16, u16)) -> Option<&'static str> {
    match tag {
        (0x0008, 0x0008) => Some("ImageType"),
        (0x0008, 0x0016) => Some("SOPClassUID"),
        (0x0008, 0x0018) => Some("SOPInstanceUID"),
        (0x0008, 0x0060) => Some("Modality"),
        (0x0008, 0x1115) => Some("ReferencedSeriesSequence"),
        (0x0008, 0x2112) => Some("SourceImageSequence"),
        (0x0010, 0x0020) => Some("PatientID"),
        (0x0010, 0x0021) => Some("IssuerOfPatientID"),
        (0x0018, 0x0050) => Some("SliceThickness"),
        (0x0018, 0x0088) => Some("SpacingBetweenSlices"),
        (0x0020, 0x000D) => Some("StudyInstanceUID"),
        (0x0020, 0x000E) => Some("SeriesInstanceUID"),
        (0x0020, 0x0032) => Some("ImagePositionPatient"),
        (0x0020, 0x0037) => Some("ImageOrientationPatient"),
        (0x0020, 0x0052) => Some("FrameOfReferenceUID"),
        (0x0020, 0x9221) => Some("DimensionOrganizationSequence"),
        (0x0020, 0x9222) => Some("DimensionIndexSequence"),
        (0x0028, 0x0002) => Some("SamplesPerPixel"),
        (0x0028, 0x0004) => Some("PhotometricInterpretation"),
        (0x0028, 0x0008) => Some("NumberOfFrames"),
        (0x0028, 0x0010) => Some("Rows"),
        (0x0028, 0x0011) => Some("Columns"),
        (0x0028, 0x0030) => Some("PixelSpacing"),
        (0x0028, 0x0100) => Some("BitsAllocated"),
        (0x0028, 0x0101) => Some("BitsStored"),
        (0x0028, 0x0102) => Some("HighBit"),
        (0x0028, 0x0103) => Some("PixelRepresentation"),
        (0x0028, 0x1052) => Some("RescaleIntercept"),
        (0x0028, 0x1053) => Some("RescaleSlope"),
        (0x0028, 0x1054) => Some("RescaleType"),
        (0x0040, 0xA040) => Some("ValueType"),
        (0x0040, 0xA043) => Some("ConceptNameCodeSequence"),
        (0x0040, 0xA050) => Some("ContinuityOfContent"),
        (0x0040, 0xA375) => Some("CurrentRequestedProcedureEvidenceSequence"),
        (0x0040, 0xA491) => Some("CompletionFlag"),
        (0x0040, 0xA493) => Some("VerificationFlag"),
        (0x0040, 0xA504) => Some("ContentTemplateSequence"),
        (0x0040, 0xA730) => Some("ContentSequence"),
        (0x0062, 0x0001) => Some("SegmentationType"),
        (0x0062, 0x0002) => Some("SegmentSequence"),
        (0x5200, 0x9229) => Some("SharedFunctionalGroupsSequence"),
        (0x5200, 0x9230) => Some("PerFrameFunctionalGroupsSequence"),
        _ => None,
    }
}

/// Compare two SR `ContentSequence` trees structurally while comparing `NumericValue (0040,A30A)`
/// and `FloatingPointValue (0040,A161)` numerically within `1e-9` (zero PHI echoed).
fn sr_items_equal(a: &[DicomItem], b: &[DicomItem]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    for (ia, ib) in a.iter().zip(b.iter()) {
        if ia.len() != ib.len() {
            return false;
        }
        for (tag, va) in ia {
            let Some(vb) = ib.get(tag) else {
                return false;
            };
            match (va, vb) {
                (DicomVal::Seq(sa), DicomVal::Seq(sb)) => {
                    if !sr_items_equal(sa, sb) {
                        return false;
                    }
                }
                (DicomVal::Leaf(ba), DicomVal::Leaf(bb)) => {
                    if *tag == (0x0040, 0xA30A) {
                        let Ok(na) = ascii_trim(ba).parse::<f64>() else {
                            return false;
                        };
                        let Ok(nb) = ascii_trim(bb).parse::<f64>() else {
                            return false;
                        };
                        if !na.is_finite() || !nb.is_finite() || (na - nb).abs() > 1e-9 {
                            return false;
                        }
                    } else if *tag == (0x0040, 0xA161) {
                        if ba.len() < 8 || bb.len() < 8 {
                            return false;
                        }
                        let na = f64::from_le_bytes(ba[0..8].try_into().unwrap());
                        let nb = f64::from_le_bytes(bb[0..8].try_into().unwrap());
                        if !na.is_finite() || !nb.is_finite() || (na - nb).abs() > 1e-9 {
                            return false;
                        }
                    } else if ba != bb {
                        return false;
                    }
                }
                _ => return false,
            }
        }
    }
    true
}

/// Compare two DICOM sequence items for SEG functional groups with geometric tolerances
/// on `PixelSpacing`, `SliceThickness`, `SpacingBetweenSlices`, `ImagePositionPatient`, and
/// `ImageOrientationPatient`.
fn seg_items_equal(
    a: &[DicomItem],
    b: &[DicomItem],
    geom_tol_mm: f64,
    max_geom_delta: &mut f64,
) -> bool {
    if a.len() != b.len() {
        return false;
    }
    for (ia, ib) in a.iter().zip(b.iter()) {
        if ia.len() != ib.len() {
            return false;
        }
        for (tag, va) in ia {
            let Some(vb) = ib.get(tag) else {
                return false;
            };
            match (va, vb) {
                (DicomVal::Seq(sa), DicomVal::Seq(sb)) => {
                    if !seg_items_equal(sa, sb, geom_tol_mm, max_geom_delta) {
                        return false;
                    }
                }
                (DicomVal::Leaf(ba), DicomVal::Leaf(bb)) => {
                    let check_vec =
                        |expected: usize, tol: f64, track_mm: bool, max_d: &mut f64| -> bool {
                            let Some(va_vec) = item_ds_vec(ia, *tag, expected) else {
                                return false;
                            };
                            let Some(vb_vec) = item_ds_vec(ib, *tag, expected) else {
                                return false;
                            };
                            for (x, y) in va_vec.iter().zip(vb_vec.iter()) {
                                let d = (x - y).abs();
                                if !d.is_finite() || d > tol {
                                    return false;
                                }
                                if track_mm && d > *max_d {
                                    *max_d = d;
                                }
                            }
                            true
                        };
                    match *tag {
                        (0x0020, 0x0032) => {
                            if !check_vec(3, geom_tol_mm, true, max_geom_delta) {
                                return false;
                            }
                        }
                        (0x0028, 0x0030) => {
                            if !check_vec(2, geom_tol_mm, true, max_geom_delta) {
                                return false;
                            }
                        }
                        (0x0018, 0x0050) | (0x0018, 0x0088) => {
                            if !check_vec(1, geom_tol_mm, true, max_geom_delta) {
                                return false;
                            }
                        }
                        (0x0020, 0x0037) => {
                            if !check_vec(6, ORIENTATION_COSINE_TOLERANCE, false, max_geom_delta) {
                                return false;
                            }
                        }
                        _ => {
                            if ba != bb {
                                return false;
                            }
                        }
                    }
                }
                _ => return false,
            }
        }
    }
    true
}

fn is_explicitly_checked_immutable_tag(tag: (u16, u16)) -> bool {
    immutable_tag_name(tag).is_some()
}

fn trim_dicom_padding(bytes: &[u8]) -> &[u8] {
    let mut start = 0;
    let mut end = bytes.len();
    while start < end && (bytes[start] == 0x20 || bytes[start] == 0x00) {
        start += 1;
    }
    while end > start && (bytes[end - 1] == 0x20 || bytes[end - 1] == 0x00) {
        end -= 1;
    }
    &bytes[start..end]
}

/// Compares a sealed local derived DICOM instance against bytes read back from
/// the destination archive. Immutable identity, modality, geometry, scaling/units,
/// references, and physical pixels are always enforced; every remaining dataset
/// element is checked against `allowed_coercions` without echoing PHI.
pub fn compare_read_back(
    sealed_bytes: &[u8],
    remote_bytes: &[u8],
    allowed_coercions: &[String],
    pixel_tol: f64,
    geom_tol_mm: f64,
) -> ReadBackComparison {
    let mut cmp = ReadBackComparison::default();
    let sealed = match parse_dicom(sealed_bytes) {
        Ok(p) => p,
        Err(e) => {
            cmp.escalations.push(ReadBackDifference {
                attribute: "LocalObject".into(),
                kind: "local-unparseable".into(),
                detail: e,
            });
            return cmp;
        }
    };
    let remote = match parse_dicom(remote_bytes) {
        Ok(p) => p,
        Err(_) => {
            cmp.escalations.push(ReadBackDifference {
                attribute: "RemoteObject".into(),
                kind: "remote-unparseable".into(),
                detail: "read-back DICOM object could not be parsed".into(),
            });
            return cmp;
        }
    };

    let mut escalate = |attr: &str, kind: &str, detail: String| {
        cmp.escalations.push(ReadBackDifference {
            attribute: attr.into(),
            kind: kind.into(),
            detail,
        });
    };

    for attr in sealed
        .invalid_numeric_tags
        .union(&remote.invalid_numeric_tags)
    {
        escalate(
            attr,
            "invalid-numeric-attribute",
            format!("{attr} contains non-finite or malformed numeric value"),
        );
    }

    // 0. Presence parity for every explicitly checked immutable tag (catches dropped
    //    required tags such as BitsAllocated/SamplesPerPixel/PixelRepresentation whose
    //    parser defaults would otherwise match).
    let immutable_tags: BTreeSet<(u16, u16)> = sealed
        .dataset_elements
        .keys()
        .chain(remote.dataset_elements.keys())
        .copied()
        .filter(|tag| is_explicitly_checked_immutable_tag(*tag))
        .collect();
    for tag in immutable_tags {
        let in_sealed = sealed.dataset_elements.contains_key(&tag);
        let in_remote = remote.dataset_elements.contains_key(&tag);
        if in_sealed != in_remote {
            let name = immutable_tag_name(tag).unwrap_or("ImmutableAttribute");
            escalate(
                name,
                "immutable-attribute-presence-mismatch",
                format!("{name} added or removed on read-back"),
            );
        }
    }

    // 1. Immutable identity, modality, pixel encoding and scaling (never coercible).
    if sealed.sop_class_uid != remote.sop_class_uid {
        escalate(
            "SOPClassUID",
            "identity-mismatch",
            "SOPClassUID differs on read-back".into(),
        );
    }
    if sealed.sop_instance_uid != remote.sop_instance_uid {
        escalate(
            "SOPInstanceUID",
            "identity-mismatch",
            "SOPInstanceUID differs on read-back".into(),
        );
    }
    if sealed.series_instance_uid != remote.series_instance_uid {
        escalate(
            "SeriesInstanceUID",
            "identity-mismatch",
            "SeriesInstanceUID differs on read-back".into(),
        );
    }
    if sealed.study_instance_uid != remote.study_instance_uid {
        escalate(
            "StudyInstanceUID",
            "identity-mismatch",
            "StudyInstanceUID differs on read-back".into(),
        );
    }
    if sealed.patient_id != remote.patient_id {
        escalate(
            "PatientID",
            "identity-mismatch",
            "PatientID differs on read-back".into(),
        );
    }
    if sealed.issuer_of_patient_id != remote.issuer_of_patient_id {
        escalate(
            "IssuerOfPatientID",
            "identity-mismatch",
            "IssuerOfPatientID differs on read-back".into(),
        );
    }
    if !sealed.modality.eq_ignore_ascii_case(&remote.modality) {
        escalate(
            "Modality",
            "identity-mismatch",
            "Modality differs on read-back".into(),
        );
    }

    let is_sr = sealed.sop_class_uid == SOP_COMPREHENSIVE_SR_STORAGE
        || sealed.sop_class_uid == SOP_ENHANCED_SR_STORAGE;
    let is_seg = sealed.sop_class_uid == SOP_SEG_STORAGE;

    if is_sr {
        // Structured Report read-back verification (TID 1500).
        if sealed.has_pixel_data || remote.has_pixel_data {
            escalate(
                "PixelData",
                "pixel-mismatch",
                "structured report must not contain PixelData".into(),
            );
        }
        if sealed.completion_flag != remote.completion_flag {
            escalate(
                "CompletionFlag",
                "sr-mismatch",
                "CompletionFlag differs on read-back".into(),
            );
        }
        if sealed.verification_flag != remote.verification_flag {
            escalate(
                "VerificationFlag",
                "sr-mismatch",
                "VerificationFlag differs on read-back".into(),
            );
        }
        if sealed.value_type != remote.value_type {
            escalate(
                "ValueType",
                "sr-mismatch",
                "ValueType differs on read-back".into(),
            );
        }
        if sealed.continuity_of_content != remote.continuity_of_content {
            escalate(
                "ContinuityOfContent",
                "sr-mismatch",
                "ContinuityOfContent differs on read-back".into(),
            );
        }
        for (tag, attr) in [
            ((0x0040, 0xA043), "ConceptNameCodeSequence"),
            ((0x0040, 0xA504), "ContentTemplateSequence"),
            (
                (0x0040, 0xA375),
                "CurrentRequestedProcedureEvidenceSequence",
            ),
        ] {
            if sealed.sequences.get(&tag) != remote.sequences.get(&tag) {
                escalate(attr, "sr-mismatch", format!("{attr} differs on read-back"));
            }
        }
        let s_content = sealed
            .sequences
            .get(&(0x0040, 0xA730))
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let r_content = remote
            .sequences
            .get(&(0x0040, 0xA730))
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        if !sr_items_equal(s_content, r_content) {
            escalate(
                "ContentSequence",
                "sr-mismatch",
                "ContentSequence coded measurements or tree structure differs on read-back".into(),
            );
        }
    } else if is_seg {
        // Multi-frame BINARY DICOM SEG read-back verification.
        if sealed.frame_of_reference_uid != remote.frame_of_reference_uid {
            escalate(
                "FrameOfReferenceUID",
                "geometry-mismatch",
                "FrameOfReferenceUID differs on read-back".into(),
            );
        }
        if sealed.rows != remote.rows
            || sealed.columns != remote.columns
            || sealed.samples_per_pixel != remote.samples_per_pixel
        {
            escalate(
                "ImageMatrix",
                "geometry-mismatch",
                format!(
                    "matrix {}x{}x{} vs {}x{}x{}",
                    sealed.rows,
                    sealed.columns,
                    sealed.samples_per_pixel,
                    remote.rows,
                    remote.columns,
                    remote.samples_per_pixel
                ),
            );
        }
        if sealed.number_of_frames != remote.number_of_frames {
            escalate(
                "NumberOfFrames",
                "geometry-mismatch",
                format!(
                    "NumberOfFrames {} vs {}",
                    sealed.number_of_frames, remote.number_of_frames
                ),
            );
        }
        if !sealed
            .photometric_interpretation
            .eq_ignore_ascii_case(&remote.photometric_interpretation)
        {
            escalate(
                "PhotometricInterpretation",
                "pixel-mismatch",
                "PhotometricInterpretation differs on read-back".into(),
            );
        }
        if sealed.bits_allocated != remote.bits_allocated
            || sealed.bits_stored != remote.bits_stored
            || sealed.high_bit != remote.high_bit
            || sealed.pixel_representation != remote.pixel_representation
        {
            escalate(
                "BitsAllocated",
                "pixel-mismatch",
                "SEG pixel encoding attributes differ on read-back".into(),
            );
        }
        if sealed.image_type != remote.image_type {
            escalate(
                "ImageType",
                "derivation-mismatch",
                "ImageType differs on read-back".into(),
            );
        }
        if sealed.segmentation_type != remote.segmentation_type {
            escalate(
                "SegmentationType",
                "seg-mismatch",
                "SegmentationType differs on read-back".into(),
            );
        }
        for (tag, attr) in [
            ((0x0062, 0x0002), "SegmentSequence"),
            ((0x0020, 0x9221), "DimensionOrganizationSequence"),
            ((0x0020, 0x9222), "DimensionIndexSequence"),
            ((0x0008, 0x1115), "ReferencedSeriesSequence"),
        ] {
            if sealed.sequences.get(&tag) != remote.sequences.get(&tag) {
                escalate(attr, "seg-mismatch", format!("{attr} differs on read-back"));
            }
        }
        let mut max_geom = cmp.max_geometry_delta_mm;
        for (tag, attr) in [
            ((0x5200, 0x9229), "SharedFunctionalGroupsSequence"),
            ((0x5200, 0x9230), "PerFrameFunctionalGroupsSequence"),
        ] {
            let sa = sealed.sequences.get(&tag).map(Vec::as_slice).unwrap_or(&[]);
            let rb = remote.sequences.get(&tag).map(Vec::as_slice).unwrap_or(&[]);
            if !seg_items_equal(sa, rb, geom_tol_mm, &mut max_geom) {
                escalate(
                    attr,
                    "geometry-mismatch",
                    format!("{attr} differs on read-back"),
                );
            }
        }
        cmp.max_geometry_delta_mm = max_geom;

        match (
            decode_binary_seg_bits(sealed_bytes, &sealed),
            decode_binary_seg_bits(remote_bytes, &remote),
        ) {
            (Ok(sb), Ok(rb)) => {
                if sb.len() != rb.len() {
                    cmp.max_pixel_delta = 1.0;
                    escalate(
                        "PixelData",
                        "pixel-mismatch",
                        format!("SEG mask bit count {} vs {}", sb.len(), rb.len()),
                    );
                } else {
                    let diff_bits = sb.iter().zip(rb.iter()).filter(|(a, b)| a != b).count();
                    if diff_bits > 0 {
                        cmp.max_pixel_delta = 1.0;
                        escalate(
                            "PixelData",
                            "pixel-mismatch",
                            format!("SEG binary mask differs in {diff_bits} voxel(s)"),
                        );
                    }
                }
            }
            _ => {
                escalate(
                    "PixelData",
                    "pixel-decode-error",
                    "read-back SEG binary pixel data could not be decoded".into(),
                );
            }
        }
    } else {
        if sealed.frame_of_reference_uid != remote.frame_of_reference_uid {
            escalate(
                "FrameOfReferenceUID",
                "geometry-mismatch",
                "FrameOfReferenceUID differs on read-back".into(),
            );
        }
        if sealed.rows != remote.rows
            || sealed.columns != remote.columns
            || sealed.samples_per_pixel != remote.samples_per_pixel
        {
            escalate(
                "ImageMatrix",
                "geometry-mismatch",
                format!(
                    "matrix {}x{}x{} vs {}x{}x{}",
                    sealed.rows,
                    sealed.columns,
                    sealed.samples_per_pixel,
                    remote.rows,
                    remote.columns,
                    remote.samples_per_pixel
                ),
            );
        }
        if !sealed
            .photometric_interpretation
            .eq_ignore_ascii_case(&remote.photometric_interpretation)
        {
            escalate(
                "PhotometricInterpretation",
                "pixel-mismatch",
                "PhotometricInterpretation differs on read-back".into(),
            );
        }
        if sealed.bits_allocated != remote.bits_allocated {
            escalate(
                "BitsAllocated",
                "pixel-mismatch",
                format!(
                    "BitsAllocated {} vs {}",
                    sealed.bits_allocated, remote.bits_allocated
                ),
            );
        }
        if sealed.bits_stored != remote.bits_stored {
            escalate(
                "BitsStored",
                "pixel-mismatch",
                "BitsStored differs on read-back".into(),
            );
        }
        if sealed.high_bit != remote.high_bit {
            escalate(
                "HighBit",
                "pixel-mismatch",
                "HighBit differs on read-back".into(),
            );
        }
        if sealed.pixel_representation != remote.pixel_representation {
            escalate(
                "PixelRepresentation",
                "pixel-mismatch",
                format!(
                    "PixelRepresentation {} vs {}",
                    sealed.pixel_representation, remote.pixel_representation
                ),
            );
        }
        if sealed.image_type != remote.image_type {
            escalate(
                "ImageType",
                "derivation-mismatch",
                "ImageType differs on read-back".into(),
            );
        }
        if !sealed
            .rescale_type
            .eq_ignore_ascii_case(&remote.rescale_type)
        {
            escalate(
                "RescaleType",
                "units-mismatch",
                "RescaleType differs on read-back".into(),
            );
        }
        let mut check_rescale_param = |attr: &str, a: Option<f64>, b: Option<f64>| {
            if sealed.invalid_numeric_tags.contains(attr)
                || remote.invalid_numeric_tags.contains(attr)
            {
                return;
            }
            match (a, b) {
                (Some(va), Some(vb)) => {
                    let d = (va - vb).abs();
                    if !d.is_finite() || d > RESCALE_PARAM_TOLERANCE {
                        escalate(
                            attr,
                            "units-mismatch",
                            format!("{attr} differs on read-back (delta {d:.6})"),
                        );
                    }
                }
                (None, None) => {}
                _ => escalate(
                    attr,
                    "units-mismatch",
                    format!("{attr} added or removed on read-back"),
                ),
            }
        };
        check_rescale_param("RescaleSlope", sealed.rescale_slope, remote.rescale_slope);
        check_rescale_param(
            "RescaleIntercept",
            sealed.rescale_intercept,
            remote.rescale_intercept,
        );

        // 2. Geometry in mm (`geom_tol_mm`) and orientation cosines (`ORIENTATION_COSINE_TOLERANCE`).
        let mut check_mm_vec = |attr: &str, a: Option<&[f64]>, b: Option<&[f64]>| {
            if sealed.invalid_numeric_tags.contains(attr)
                || remote.invalid_numeric_tags.contains(attr)
            {
                return;
            }
            match (a, b) {
                (Some(va), Some(vb)) if va.len() == vb.len() => {
                    let mut max_d = 0.0_f64;
                    let mut non_finite = false;
                    for (x, y) in va.iter().zip(vb.iter()) {
                        let d = (x - y).abs();
                        if !d.is_finite() {
                            non_finite = true;
                        } else if d > max_d {
                            max_d = d;
                        }
                    }
                    if max_d > cmp.max_geometry_delta_mm {
                        cmp.max_geometry_delta_mm = max_d;
                    }
                    if non_finite || max_d > geom_tol_mm {
                        escalate(
                            attr,
                            "geometry-mismatch",
                            format!("max delta {max_d:.6} exceeds tolerance {geom_tol_mm}"),
                        );
                    }
                }
                (None, None) => {}
                _ => escalate(
                    attr,
                    "geometry-mismatch",
                    format!("{attr} missing or altered on read-back"),
                ),
            }
        };
        check_mm_vec(
            "ImagePositionPatient",
            sealed.image_position_patient.as_ref().map(|v| v.as_slice()),
            remote.image_position_patient.as_ref().map(|v| v.as_slice()),
        );
        check_mm_vec(
            "PixelSpacing",
            sealed.pixel_spacing.as_ref().map(|v| v.as_slice()),
            remote.pixel_spacing.as_ref().map(|v| v.as_slice()),
        );
        if !sealed
            .invalid_numeric_tags
            .contains("ImageOrientationPatient")
            && !remote
                .invalid_numeric_tags
                .contains("ImageOrientationPatient")
        {
            match (
                sealed.image_orientation_patient,
                remote.image_orientation_patient,
            ) {
                (Some(va), Some(vb)) => {
                    let mut max_d = 0.0_f64;
                    let mut non_finite = false;
                    for (x, y) in va.iter().zip(vb.iter()) {
                        let d = (x - y).abs();
                        if !d.is_finite() {
                            non_finite = true;
                        } else if d > max_d {
                            max_d = d;
                        }
                    }
                    if non_finite || max_d > ORIENTATION_COSINE_TOLERANCE {
                        escalate(
                        "ImageOrientationPatient",
                        "geometry-mismatch",
                        format!(
                            "max direction-cosine delta {max_d:.6} exceeds tolerance {ORIENTATION_COSINE_TOLERANCE}"
                        ),
                    );
                    }
                }
                (None, None) => {}
                _ => escalate(
                    "ImageOrientationPatient",
                    "geometry-mismatch",
                    "ImageOrientationPatient missing or altered on read-back".into(),
                ),
            }
        }
        let mut check_mm_scalar = |attr: &str, a: Option<f64>, b: Option<f64>| {
            if sealed.invalid_numeric_tags.contains(attr)
                || remote.invalid_numeric_tags.contains(attr)
            {
                return;
            }
            match (a, b) {
                (Some(va), Some(vb)) => {
                    let d = (va - vb).abs();
                    if d.is_finite() && d > cmp.max_geometry_delta_mm {
                        cmp.max_geometry_delta_mm = d;
                    }
                    if !d.is_finite() || d > geom_tol_mm {
                        escalate(
                            attr,
                            "geometry-mismatch",
                            format!("delta {d:.6} exceeds tolerance {geom_tol_mm}"),
                        );
                    }
                }
                (None, None) => {}
                _ => escalate(
                    attr,
                    "geometry-mismatch",
                    format!("{attr} missing or altered on read-back"),
                ),
            }
        };
        check_mm_scalar(
            "SliceThickness",
            sealed.slice_thickness,
            remote.slice_thickness,
        );
        check_mm_scalar(
            "SpacingBetweenSlices",
            sealed.spacing_between_slices,
            remote.spacing_between_slices,
        );

        // 3. Full structural SourceImageSequence comparison (preserves item multiplicity
        //    and checks ReferencedSOPClassUID, ReferencedSOPInstanceUID, ReferencedFrameNumber,
        //    and any other nested item tags, while staying invariant to transfer syntax /
        //    defined-vs-undefined sequence length encoding).
        let mut sealed_items = sealed.source_image_items.clone();
        let mut remote_items = remote.source_image_items.clone();
        sealed_items.sort();
        remote_items.sort();
        if sealed_items != remote_items {
            escalate(
                "SourceImageSequence",
                "reference-mismatch",
                format!(
                    "source image sequence items differ (sealed {} vs read-back {})",
                    sealed_items.len(),
                    remote_items.len()
                ),
            );
        }

        // 4. Physical decoded pixel values within tolerance (explicitly rejecting NaN/Inf).
        match (
            decode_scaled_pixels(sealed_bytes, &sealed),
            decode_scaled_pixels(remote_bytes, &remote),
        ) {
            (Ok(sp), Ok(rp)) => {
                if sp.len() != rp.len() {
                    escalate(
                        "PixelData",
                        "pixel-mismatch",
                        format!("pixel count {} vs {}", sp.len(), rp.len()),
                    );
                } else {
                    let mut max_d = 0.0_f64;
                    let mut non_finite = false;
                    for (a, b) in sp.iter().zip(rp.iter()) {
                        let d = (a - b).abs();
                        if !d.is_finite() {
                            non_finite = true;
                        } else if d > max_d {
                            max_d = d;
                        }
                    }
                    cmp.max_pixel_delta = max_d;
                    if non_finite || !max_d.is_finite() || max_d > pixel_tol {
                        escalate(
                            "PixelData",
                            "pixel-mismatch",
                            format!(
                                "max physical pixel delta {max_d:.6} exceeds tolerance {pixel_tol}"
                            ),
                        );
                    }
                }
            }
            (Err(_), _) | (_, Err(_)) => {
                escalate(
                    "PixelData",
                    "pixel-decode-error",
                    "read-back pixel data could not be decoded".into(),
                );
            }
        }
    }

    // 5. All remaining dataset tags, TransferSyntaxUID, and private tags checked
    //    comprehensively against `allowed_coercions` (zero PHI / raw values echoed).
    let is_allowed = |attr: &str| {
        allowed_coercions
            .iter()
            .any(|a| a.trim().eq_ignore_ascii_case(attr))
    };
    let record_coercible = |cmp: &mut ReadBackComparison, attr: &str| {
        if is_allowed(attr) {
            cmp.coercions.push(ReadBackDifference {
                attribute: attr.into(),
                kind: "permitted-coercion".into(),
                detail: "attribute coerced within destination allowedCoercions policy".into(),
            });
        } else {
            cmp.escalations.push(ReadBackDifference {
                attribute: attr.into(),
                kind: "unexpected-coercion".into(),
                detail: "attribute altered outside destination allowedCoercions policy".into(),
            });
        }
    };

    if sealed.transfer_syntax_uid != remote.transfer_syntax_uid {
        record_coercible(&mut cmp, "TransferSyntaxUID");
    }

    let all_tags: BTreeSet<(u16, u16)> = sealed
        .dataset_elements
        .keys()
        .chain(remote.dataset_elements.keys())
        .copied()
        .collect();
    let mut private_tags_changed = false;
    for tag in all_tags {
        if is_explicitly_checked_immutable_tag(tag) {
            continue;
        }
        let s_val = sealed
            .dataset_elements
            .get(&tag)
            .map(|b| trim_dicom_padding(b));
        let r_val = remote
            .dataset_elements
            .get(&tag)
            .map(|b| trim_dicom_padding(b));
        if s_val == r_val {
            continue;
        }
        if let (Some(s_seq), Some(r_seq)) = (sealed.sequences.get(&tag), remote.sequences.get(&tag))
        {
            if s_seq == r_seq {
                continue;
            }
        }
        if tag.0 % 2 == 1 {
            private_tags_changed = true;
            continue;
        }
        if let Some(name) = coercible_tag_name(tag) {
            record_coercible(&mut cmp, name);
        } else {
            cmp.escalations.push(ReadBackDifference {
                attribute: format!("({:04X},{:04X})", tag.0, tag.1),
                kind: "unexpected-tag-change".into(),
                detail: "dataset attribute added, removed, or altered on read-back".into(),
            });
        }
    }
    if private_tags_changed || (remote.has_private_tags != sealed.has_private_tags) {
        record_coercible(&mut cmp, "PrivateTags");
    }

    cmp.verified = cmp.escalations.is_empty();
    cmp
}

#[cfg(test)]
pub mod test_fixtures {
    use super::*;

    fn push_elem(buf: &mut Vec<u8>, g: u16, e: u16, vr: &[u8; 2], data: &[u8]) {
        buf.extend_from_slice(&g.to_le_bytes());
        buf.extend_from_slice(&e.to_le_bytes());
        buf.extend_from_slice(vr);
        let pad = usize::from(data.len() % 2 == 1);
        let pad_byte = if vr == b"UI" || vr == b"OB" || vr == b"OW" {
            0u8
        } else {
            b' '
        };
        let total = data.len() + pad;
        if VR_LONG.contains(vr) {
            buf.extend_from_slice(&0u16.to_le_bytes());
            buf.extend_from_slice(&(total as u32).to_le_bytes());
        } else {
            buf.extend_from_slice(&(total as u16).to_le_bytes());
        }
        buf.extend_from_slice(data);
        if pad == 1 {
            buf.push(pad_byte);
        }
    }

    pub struct SyntheticMrSpec<'a> {
        pub patient_id: &'a str,
        pub issuer: &'a str,
        pub patient_name: &'a str,
        pub study_uid: &'a str,
        pub series_uid: &'a str,
        pub sop_uid: &'a str,
        pub frame_of_ref: &'a str,
        pub instance_number: u32,
        pub z_mm: f64,
        pub source_sop_uid: Option<&'a str>,
        pub include_private_tag: bool,
    }

    /// Builds a valid minimal Explicit VR Little Endian classic MR DICOM file.
    pub fn build_synthetic_mr(spec: &SyntheticMrSpec<'_>) -> Vec<u8> {
        let mut meta = Vec::new();
        push_elem(&mut meta, 0x0002, 0x0001, b"OB", &[0x00, 0x01]);
        push_elem(
            &mut meta,
            0x0002,
            0x0002,
            b"UI",
            SOP_MR_IMAGE_STORAGE.as_bytes(),
        );
        push_elem(&mut meta, 0x0002, 0x0003, b"UI", spec.sop_uid.as_bytes());
        push_elem(
            &mut meta,
            0x0002,
            0x0010,
            b"UI",
            TS_EXPLICIT_VR_LE.as_bytes(),
        );
        push_elem(
            &mut meta,
            0x0002,
            0x0012,
            b"UI",
            b"1.2.826.0.1.3680043.10.1",
        );

        let mut out = vec![0u8; 128];
        out.extend_from_slice(b"DICM");
        push_elem(
            &mut out,
            0x0002,
            0x0000,
            b"UL",
            &(meta.len() as u32).to_le_bytes(),
        );
        out.extend_from_slice(&meta);

        push_elem(&mut out, 0x0008, 0x0008, b"CS", b"DERIVED\\PRIMARY");
        push_elem(
            &mut out,
            0x0008,
            0x0016,
            b"UI",
            SOP_MR_IMAGE_STORAGE.as_bytes(),
        );
        push_elem(&mut out, 0x0008, 0x0018, b"UI", spec.sop_uid.as_bytes());
        push_elem(&mut out, 0x0008, 0x0020, b"DA", b"20260101");
        push_elem(&mut out, 0x0008, 0x0050, b"SH", b"ACC001");
        push_elem(&mut out, 0x0008, 0x0060, b"CS", b"MR");
        push_elem(&mut out, 0x0008, 0x1030, b"LO", b"Brain Test Study");
        push_elem(&mut out, 0x0008, 0x103E, b"LO", b"UNI_Images");
        if let Some(src_uid) = spec.source_sop_uid {
            push_elem(&mut out, 0x0008, 0x2111, b"ST", b"Easy-MP2RAGE T1 map");
            let mut item_body = Vec::new();
            push_elem(
                &mut item_body,
                0x0008,
                0x1150,
                b"UI",
                SOP_MR_IMAGE_STORAGE.as_bytes(),
            );
            push_elem(&mut item_body, 0x0008, 0x1155, b"UI", src_uid.as_bytes());
            let mut seq = Vec::new();
            seq.extend_from_slice(&0xFFFEu16.to_le_bytes());
            seq.extend_from_slice(&0xE000u16.to_le_bytes());
            seq.extend_from_slice(&(item_body.len() as u32).to_le_bytes());
            seq.extend_from_slice(&item_body);
            push_elem(&mut out, 0x0008, 0x2112, b"SQ", &seq);
        }
        push_elem(
            &mut out,
            0x0010,
            0x0010,
            b"PN",
            spec.patient_name.as_bytes(),
        );
        push_elem(&mut out, 0x0010, 0x0020, b"LO", spec.patient_id.as_bytes());
        push_elem(&mut out, 0x0010, 0x0021, b"LO", spec.issuer.as_bytes());
        push_elem(&mut out, 0x0010, 0x0030, b"DA", b"19800101");
        push_elem(&mut out, 0x0010, 0x0040, b"CS", b"O");
        if spec.include_private_tag {
            push_elem(&mut out, 0x0019, 0x0010, b"LO", b"PRIVATE_CREATOR");
        }
        push_elem(&mut out, 0x0020, 0x000D, b"UI", spec.study_uid.as_bytes());
        push_elem(&mut out, 0x0020, 0x000E, b"UI", spec.series_uid.as_bytes());
        push_elem(&mut out, 0x0020, 0x0011, b"IS", b"1");
        push_elem(
            &mut out,
            0x0020,
            0x0013,
            b"IS",
            spec.instance_number.to_string().as_bytes(),
        );
        let ipp = format!("0\\0\\{:.3}", spec.z_mm);
        push_elem(&mut out, 0x0020, 0x0032, b"DS", ipp.as_bytes());
        push_elem(&mut out, 0x0020, 0x0037, b"DS", b"1\\0\\0\\0\\1\\0");
        push_elem(
            &mut out,
            0x0020,
            0x0052,
            b"UI",
            spec.frame_of_ref.as_bytes(),
        );
        push_elem(&mut out, 0x0028, 0x0002, b"US", &1u16.to_le_bytes());
        push_elem(&mut out, 0x0028, 0x0004, b"CS", b"MONOCHROME2");
        push_elem(&mut out, 0x0028, 0x0010, b"US", &4u16.to_le_bytes());
        push_elem(&mut out, 0x0028, 0x0011, b"US", &4u16.to_le_bytes());
        push_elem(&mut out, 0x0028, 0x0030, b"DS", b"1\\1");
        push_elem(&mut out, 0x0028, 0x0100, b"US", &16u16.to_le_bytes());
        push_elem(&mut out, 0x0028, 0x0101, b"US", &16u16.to_le_bytes());
        push_elem(&mut out, 0x0028, 0x0102, b"US", &15u16.to_le_bytes());
        push_elem(&mut out, 0x0028, 0x0103, b"US", &0u16.to_le_bytes());
        push_elem(&mut out, 0x0028, 0x1052, b"DS", b"0");
        push_elem(&mut out, 0x0028, 0x1053, b"DS", b"1");
        push_elem(&mut out, 0x0028, 0x1054, b"LO", b"ms");
        let pixels: Vec<u8> = (0u16..16)
            .flat_map(|v| (v + spec.instance_number as u16).to_le_bytes())
            .collect();
        push_elem(&mut out, 0x7FE0, 0x0010, b"OW", &pixels);
        out
    }

    #[test]
    fn parses_synthetic_mr_and_rejects_hostile_dicom_edge_cases() {
        let bytes = build_synthetic_mr(&SyntheticMrSpec {
            patient_id: "PAT001",
            issuer: "HOSP",
            patient_name: "DOE^JANE",
            study_uid: "1.2.826.0.1.3680043.10.1.1",
            series_uid: "1.2.826.0.1.3680043.10.1.2",
            sop_uid: "1.2.826.0.1.3680043.10.1.3",
            frame_of_ref: "1.2.826.0.1.3680043.10.1.99",
            instance_number: 1,
            z_mm: 2.5,
            source_sop_uid: Some("1.2.826.0.1.3680043.10.1.999"),
            include_private_tag: false,
        });
        let parsed = parse_dicom(&bytes).unwrap();
        assert_eq!(parsed.patient_id, "PAT001");
        assert_eq!(parsed.issuer_of_patient_id, "HOSP");
        assert_eq!(parsed.sop_instance_uid, "1.2.826.0.1.3680043.10.1.3");
        assert_eq!(
            parsed.source_image_sop_uids,
            vec!["1.2.826.0.1.3680043.10.1.999"]
        );
        assert!(parsed
            .top_level_tags
            .iter()
            .all(|t| is_allowed_derived_mr_tag(*t)));
        assert!(parsed
            .nested_tags
            .iter()
            .all(|(p, c)| is_allowed_derived_mr_nested_tag(*p, *c)));

        // Duplicate PatientID rejected.
        let mut dup = bytes.clone();
        push_elem(&mut dup, 0x0010, 0x0020, b"LO", b"PAT002");
        assert!(parse_dicom(&dup).is_err());

        // Huge NumberOfFrames rejected without OOM.
        let mut multiframe = bytes.clone();
        push_elem(&mut multiframe, 0x0028, 0x0008, b"IS", b"4294967295");
        assert!(parse_dicom(&multiframe).is_err());

        // EchoTrainLength (0018,0091) is allowlisted for derivedMR.
        assert!(is_allowed_derived_mr_tag((0x0018, 0x0091)));
    }

    #[test]
    fn enforces_specific_character_set_decoding_and_rejects_unsupported() {
        let make_with_cs = |cs: &[u8], name: &[u8]| -> Vec<u8> {
            let mut meta = Vec::new();
            push_elem(&mut meta, 0x0002, 0x0001, b"OB", &[0x00, 0x01]);
            push_elem(
                &mut meta,
                0x0002,
                0x0002,
                b"UI",
                SOP_MR_IMAGE_STORAGE.as_bytes(),
            );
            push_elem(&mut meta, 0x0002, 0x0003, b"UI", b"1.2.3.4");
            push_elem(
                &mut meta,
                0x0002,
                0x0010,
                b"UI",
                TS_EXPLICIT_VR_LE.as_bytes(),
            );
            let mut out = vec![0u8; 128];
            out.extend_from_slice(b"DICM");
            push_elem(
                &mut out,
                0x0002,
                0x0000,
                b"UL",
                &(meta.len() as u32).to_le_bytes(),
            );
            out.extend_from_slice(&meta);
            push_elem(&mut out, 0x0008, 0x0005, b"CS", cs);
            push_elem(
                &mut out,
                0x0008,
                0x0016,
                b"UI",
                SOP_MR_IMAGE_STORAGE.as_bytes(),
            );
            push_elem(&mut out, 0x0008, 0x0018, b"UI", b"1.2.3.4");
            push_elem(&mut out, 0x0010, 0x0010, b"PN", name);
            push_elem(&mut out, 0x0010, 0x0020, b"LO", b"PAT1");
            push_elem(&mut out, 0x0020, 0x000D, b"UI", b"1.2.3.1");
            push_elem(&mut out, 0x0020, 0x000E, b"UI", b"1.2.3.2");
            out
        };
        // ISO_IR 100 decodes C3 A9 as Latin-1 "Ã©", not UTF-8 "é".
        let l1 = parse_dicom(&make_with_cs(b"ISO_IR 100", &[0xC3, 0xA9])).unwrap();
        assert_eq!(l1.original_attributes.patient_name, "\u{00C3}\u{00A9}");
        // ISO_IR 192 decodes C3 A9 as UTF-8 "é".
        let u8 = parse_dicom(&make_with_cs(b"ISO_IR 192", &[0xC3, 0xA9])).unwrap();
        assert_eq!(u8.original_attributes.patient_name, "\u{00E9}");
        // Unsupported charsets rejected explicitly.
        assert!(parse_dicom(&make_with_cs(b"ISO_IR 144", &[0xB8, 0xD2])).is_err());
        assert!(parse_dicom(&make_with_cs(b"ISO 2022 IR 87", &[0x1B, 0x24, 0x42])).is_err());

        // Unterminated undefined-length sequence item rejected.
        let mut bad_seq = make_with_cs(b"ISO_IR 6", b"DOE^JANE");
        let mut raw_item = Vec::new();
        raw_item.extend_from_slice(&0xFFFEu16.to_le_bytes());
        raw_item.extend_from_slice(&0xE000u16.to_le_bytes());
        raw_item.extend_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
        push_elem(&mut bad_seq, 0x0008, 0x2112, b"SQ", &raw_item);
        assert!(parse_dicom(&bad_seq).is_err());

        // Unterminated undefined-length sequences (empty and with a complete item) rejected.
        let mut empty_undef_seq = make_with_cs(b"ISO_IR 6", b"DOE^JANE");
        empty_undef_seq.extend_from_slice(&0x0008u16.to_le_bytes());
        empty_undef_seq.extend_from_slice(&0x2112u16.to_le_bytes());
        empty_undef_seq.extend_from_slice(b"SQ");
        empty_undef_seq.extend_from_slice(&0u16.to_le_bytes());
        empty_undef_seq.extend_from_slice(&0xFFFF_FFFFu32.to_le_bytes());
        assert!(parse_dicom(&empty_undef_seq).is_err());

        let mut item_no_seq_delim = empty_undef_seq.clone();
        item_no_seq_delim.extend_from_slice(&0xFFFEu16.to_le_bytes());
        item_no_seq_delim.extend_from_slice(&0xE000u16.to_le_bytes());
        item_no_seq_delim.extend_from_slice(&0u32.to_le_bytes());
        assert!(parse_dicom(&item_no_seq_delim).is_err());
    }
}
