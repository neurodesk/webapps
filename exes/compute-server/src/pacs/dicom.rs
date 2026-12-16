//! Pure-Rust DICOM Part 10 parser, metadata extractor and UID allocator for
//! the PACS gateway. Supports Explicit and Implicit VR Little Endian datasets,
//! defined and undefined-length sequences, private-tag detection and allowlist
//! checks.

use std::collections::BTreeSet;

use rand::RngCore;
use serde::{Deserialize, Serialize};

/// Transfer syntax UID for Implicit VR Little Endian.
pub const TS_IMPLICIT_VR_LE: &str = "1.2.840.10008.1.2";
/// Transfer syntax UID for Explicit VR Little Endian.
pub const TS_EXPLICIT_VR_LE: &str = "1.2.840.10008.1.2.1";
/// Classic MR Image Storage SOP Class UID.
pub const SOP_MR_IMAGE_STORAGE: &str = "1.2.840.10008.5.1.4.1.1.4";

const VR_LONG: [[u8; 2]; 12] = [
    *b"OB", *b"OD", *b"OF", *b"OL", *b"OV", *b"OW", *b"SQ", *b"SV", *b"UC", *b"UN", *b"UR", *b"UT",
];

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
    pub study_description: String,
    pub series_description: String,
    pub series_number: Option<i32>,
    pub instance_number: Option<i32>,
    pub modality: String,
    pub image_type: Vec<String>,
    pub derivation_description: String,
    pub rows: u16,
    pub columns: u16,
    pub number_of_frames: u32,
    pub pixel_spacing: Option<[f64; 2]>,
    pub image_position_patient: Option<[f64; 3]>,
    pub image_orientation_patient: Option<[f64; 6]>,
    pub rescale_intercept: Option<f64>,
    pub rescale_slope: Option<f64>,
    pub rescale_type: String,
    pub source_image_sop_uids: Vec<String>,
    pub has_private_tags: bool,
    pub has_pixel_data: bool,
    pub top_level_tags: BTreeSet<(u16, u16)>,
}

impl ParsedDicom {
    /// Builds the per-frame geometry entries for a classic single-frame object.
    pub fn frames(&self) -> Vec<FrameGeometry> {
        let count = self.number_of_frames.max(1);
        (1..=count)
            .map(|number| FrameGeometry {
                number,
                rows: self.rows,
                columns: self.columns,
                pixel_spacing: self.pixel_spacing,
                image_position_patient: self.image_position_patient,
                image_orientation_patient: self.image_orientation_patient,
            })
            .collect()
    }
}

/// Allocates a globally unique DICOM UID under the `2.25.` UUID root.
pub fn new_dicom_uid() -> String {
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    // Set RFC 4122 version 4 and variant bits for canonical UUID entropy.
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

fn ascii_trim(b: &[u8]) -> String {
    String::from_utf8_lossy(b)
        .trim_matches(|c: char| c == '\0' || c == ' ')
        .to_string()
}

fn parse_ds_vec(b: &[u8]) -> Vec<f64> {
    ascii_trim(b)
        .split('\\')
        .filter_map(|part| part.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite())
        .collect()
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
    // Item/Sequence delimiters never carry a VR.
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

fn skip_undefined_pixel_data(b: &[u8], pos: &mut usize) -> Result<(), String> {
    while *pos < b.len() {
        if b.len().saturating_sub(*pos) < 8 {
            return Err("truncated encapsulated pixel data".into());
        }
        let g = u16le(b, *pos);
        let e = u16le(b, *pos + 2);
        let len = u32le(b, *pos + 4);
        *pos += 8;
        if g == 0xFFFE && e == 0xE0DD {
            return Ok(());
        }
        if g == 0xFFFE && e == 0xE000 {
            let len = len as usize;
            if len > b.len().saturating_sub(*pos) {
                return Err("truncated pixel data fragment".into());
            }
            *pos += len;
        } else {
            return Err("unexpected tag inside encapsulated pixel data".into());
        }
    }
    Err("unterminated encapsulated pixel data".into())
}

fn parse_sequence(
    b: &[u8],
    pos: &mut usize,
    seq_len: u32,
    implicit: bool,
    capture_source_uids: bool,
    out: &mut ParsedDicom,
    depth: usize,
) -> Result<(), String> {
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
    while *pos < end {
        let Some((g, e, _, item_len)) = read_elem_header(b, pos, true)? else {
            break;
        };
        if g == 0xFFFE && e == 0xE0DD {
            return Ok(());
        }
        if g != 0xFFFE || e != 0xE000 {
            return Err("expected sequence item tag (FFFE,E000)".into());
        }
        let item_end = if item_len == 0xFFFF_FFFF {
            end
        } else {
            let l = item_len as usize;
            if l > end.saturating_sub(*pos) {
                return Err("truncated sequence item".into());
            }
            *pos + l
        };
        while *pos < item_end {
            let Some((ig, ie, ivr, ilen)) = read_elem_header(b, pos, implicit)? else {
                break;
            };
            if ig == 0xFFFE && ie == 0xE00D {
                break;
            }
            if ig % 2 == 1 {
                out.has_private_tags = true;
            }
            if &ivr == b"SQ" || ilen == 0xFFFF_FFFF {
                parse_sequence(b, pos, ilen, implicit, false, out, depth + 1)?;
                continue;
            }
            let l = ilen as usize;
            if l > item_end.saturating_sub(*pos) {
                return Err("truncated element inside DICOM sequence".into());
            }
            let val = &b[*pos..*pos + l];
            if capture_source_uids && ig == 0x0008 && ie == 0x1155 {
                let uid = ascii_trim(val);
                if !uid.is_empty() {
                    out.source_image_sop_uids.push(uid);
                }
            }
            *pos += l;
        }
    }
    Ok(())
}

/// Parses a DICOM Part 10 byte buffer and extracts gateway metadata.
pub fn parse_dicom(bytes: &[u8]) -> Result<ParsedDicom, String> {
    if bytes.len() < 132 || &bytes[128..132] != b"DICM" {
        return Err("missing DICOM Part 10 preamble/DICM magic".into());
    }
    let mut pos = 132usize;
    let mut out = ParsedDicom {
        number_of_frames: 1,
        ..Default::default()
    };
    let mut implicit = false;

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
        if len == 0xFFFF_FFFF {
            return Err("undefined length in DICOM file meta group".into());
        }
        let l = len as usize;
        if l > bytes.len().saturating_sub(pos) {
            return Err("truncated DICOM file meta element".into());
        }
        if e == 0x0010 {
            out.transfer_syntax_uid = ascii_trim(&bytes[pos..pos + l]);
            if out.transfer_syntax_uid == TS_IMPLICIT_VR_LE {
                implicit = true;
            }
        }
        pos += l;
    }

    if out.transfer_syntax_uid.is_empty() {
        out.transfer_syntax_uid = TS_EXPLICIT_VR_LE.to_string();
    }

    // Main dataset.
    while pos < bytes.len() {
        let Some((g, e, vr, len)) = read_elem_header(bytes, &mut pos, implicit)? else {
            break;
        };
        if g == 0xFFFE {
            continue;
        }
        out.top_level_tags.insert((g, e));
        if g % 2 == 1 {
            out.has_private_tags = true;
        }
        if (g, e) == (0x7FE0, 0x0010) {
            out.has_pixel_data = true;
            if len == 0xFFFF_FFFF {
                skip_undefined_pixel_data(bytes, &mut pos)?;
            } else {
                let l = len as usize;
                if l > bytes.len().saturating_sub(pos) {
                    return Err("truncated DICOM pixel data".into());
                }
                pos += l;
            }
            continue;
        }
        let is_known_seq = (g, e) == (0x0008, 0x2112) || (g, e) == (0x0008, 0x1140);
        if &vr == b"SQ" || len == 0xFFFF_FFFF || (implicit && is_known_seq) {
            parse_sequence(
                bytes,
                &mut pos,
                len,
                implicit,
                (g, e) == (0x0008, 0x2112),
                &mut out,
                0,
            )?;
            continue;
        }
        let l = len as usize;
        if l > bytes.len().saturating_sub(pos) {
            return Err(format!("truncated DICOM element ({g:04x},{e:04x})"));
        }
        let v = &bytes[pos..pos + l];
        match (g, e) {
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
            (0x0008, 0x0050) => out.original_attributes.accession_number = ascii_trim(v),
            (0x0008, 0x0060) => out.modality = ascii_trim(v),
            (0x0008, 0x1030) => out.study_description = ascii_trim(v),
            (0x0008, 0x103E) => out.series_description = ascii_trim(v),
            (0x0008, 0x2111) => out.derivation_description = ascii_trim(v),
            (0x0010, 0x0010) => out.original_attributes.patient_name = ascii_trim(v),
            (0x0010, 0x0020) => out.patient_id = ascii_trim(v),
            (0x0010, 0x0021) => out.issuer_of_patient_id = ascii_trim(v),
            (0x0010, 0x0030) => out.original_attributes.patient_birth_date = ascii_trim(v),
            (0x0010, 0x0040) => out.original_attributes.patient_sex = ascii_trim(v),
            (0x0020, 0x000D) => out.study_instance_uid = ascii_trim(v),
            (0x0020, 0x000E) => out.series_instance_uid = ascii_trim(v),
            (0x0020, 0x0011) => out.series_number = ascii_trim(v).parse().ok(),
            (0x0020, 0x0013) => out.instance_number = ascii_trim(v).parse().ok(),
            (0x0020, 0x0032) => {
                let vals = parse_ds_vec(v);
                if vals.len() == 3 {
                    out.image_position_patient = Some([vals[0], vals[1], vals[2]]);
                }
            }
            (0x0020, 0x0037) => {
                let vals = parse_ds_vec(v);
                if vals.len() == 6 {
                    out.image_orientation_patient =
                        Some([vals[0], vals[1], vals[2], vals[3], vals[4], vals[5]]);
                }
            }
            (0x0020, 0x0052) => out.frame_of_reference_uid = ascii_trim(v),
            (0x0028, 0x0008) => {
                if let Ok(n) = ascii_trim(v).parse::<u32>() {
                    if n >= 1 {
                        out.number_of_frames = n;
                    }
                }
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
            (0x0028, 0x0030) => {
                let vals = parse_ds_vec(v);
                if vals.len() == 2 {
                    out.pixel_spacing = Some([vals[0], vals[1]]);
                }
            }
            (0x0028, 0x1052) => out.rescale_intercept = ascii_trim(v).parse().ok(),
            (0x0028, 0x1053) => out.rescale_slope = ascii_trim(v).parse().ok(),
            (0x0028, 0x1054) => out.rescale_type = ascii_trim(v),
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
    Ok(out)
}

/// Top-level DICOM tags allowlisted for derived MR export objects.
pub fn is_allowed_derived_mr_tag(tag: (u16, u16)) -> bool {
    matches!(
        tag,
        (0x0008, 0x0005) // SpecificCharacterSet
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

#[cfg(test)]
pub mod test_fixtures {
    use super::*;

    fn push_elem(buf: &mut Vec<u8>, g: u16, e: u16, vr: &[u8; 2], data: &[u8]) {
        buf.extend_from_slice(&g.to_le_bytes());
        buf.extend_from_slice(&e.to_le_bytes());
        buf.extend_from_slice(vr);
        let pad = if data.len() % 2 == 1 { 1 } else { 0 };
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
    fn parses_synthetic_mr_and_detects_private_tags() {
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
        assert_eq!(parsed.image_position_patient, Some([0.0, 0.0, 2.5]));
        assert!(!parsed.has_private_tags);
        assert!(parsed.has_pixel_data);
        assert!(parsed
            .top_level_tags
            .iter()
            .all(|t| is_allowed_derived_mr_tag(*t)));

        let priv_bytes = build_synthetic_mr(&SyntheticMrSpec {
            patient_id: "PAT001",
            issuer: "HOSP",
            patient_name: "DOE^JANE",
            study_uid: "1.2.826.0.1.3680043.10.1.1",
            series_uid: "1.2.826.0.1.3680043.10.1.2",
            sop_uid: "1.2.826.0.1.3680043.10.1.4",
            frame_of_ref: "1.2.826.0.1.3680043.10.1.99",
            instance_number: 1,
            z_mm: 2.5,
            source_sop_uid: None,
            include_private_tag: true,
        });
        let parsed_priv = parse_dicom(&priv_bytes).unwrap();
        assert!(parsed_priv.has_private_tags);
    }
}
