//! Shared pure-Rust GIfTI 1.0 reader and writer for Neurodesk imaging crates
//! (`hippunfold-core`, `samsrf-core`).
//!
//! Reads every standard encoding (`ASCII`, `Base64Binary`, `GZipBase64Binary` with both zlib and
//! gzip framing; `ExternalFileBinary` is refused), `NIFTI_TYPE_FLOAT32`, `INT32`, `INT16`, and
//! `UINT8`, both endians, `RowMajorOrder` and `ColumnMajorOrder`, optional outer `.gii.gz` gzip
//! compression, `<MetaData>`, and `<LabelTable>`.

use std::borrow::Cow;
use std::collections::BTreeMap;

use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, STANDARD as BASE64};
use base64::engine::DecodePaddingMode;
use base64::Engine;

/// Maximum uncompressed GIfTI XML document size (256 MiB) for bounded `.gii.gz` inflation.
pub const MAX_GIFTI_XML_BYTES: usize = 256 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DataType {
    Float32,
    Int32,
    Int16,
    Uint8,
}

impl DataType {
    pub const fn byte_width(self) -> usize {
        match self {
            Self::Float32 | Self::Int32 => 4,
            Self::Int16 => 2,
            Self::Uint8 => 1,
        }
    }
}

/// One decoded `<DataArray>`. For 2-D and higher arrays, `data` is resolved to column-major
/// order (MATLAB / SPM / SamSrf convention).
#[derive(Debug, Clone, PartialEq)]
pub struct DataArray {
    pub intent: String,
    pub data_type: DataType,
    pub dims: Vec<usize>,
    pub data: Vec<f64>,
}

/// A `<Label>` entry inside `<LabelTable>`.
#[derive(Clone, Debug, PartialEq)]
pub struct LabelEntry {
    pub key: i32,
    pub name: String,
    pub rgba: [f32; 4],
}

/// Parsed GIfTI document containing all `<DataArray>` blocks plus document metadata and label table.
#[derive(Debug, Clone, PartialEq)]
pub struct Gifti {
    pub arrays: Vec<DataArray>,
    pub metadata: BTreeMap<String, String>,
    pub labels: Vec<LabelEntry>,
}

/// A triangulated surface mesh (`NIFTI_INTENT_POINTSET` + `NIFTI_INTENT_TRIANGLE`).
#[derive(Clone, Debug, PartialEq)]
pub struct SurfaceMesh {
    /// Vertex coordinates (`N x 3`) in mm.
    pub points: Vec<[f64; 3]>,
    /// Triangle vertex indices (`F x 3`).
    pub faces: Vec<[usize; 3]>,
    pub metadata: BTreeMap<String, String>,
}

/// Scalar per-vertex metric map (`.shape.gii` / `.func.gii`).
#[derive(Clone, Debug, PartialEq)]
pub struct MetricGifti {
    pub values: Vec<f32>,
    pub metadata: BTreeMap<String, String>,
}

/// Discrete per-vertex label map (`.label.gii`) with its `<LabelTable>`.
#[derive(Clone, Debug, PartialEq)]
pub struct LabelGifti {
    pub values: Vec<i32>,
    pub labels: Vec<LabelEntry>,
    pub metadata: BTreeMap<String, String>,
}

/// A `<DataArray>` before decoding: its raw attribute bytes and `<Data>` payload slice.
#[derive(Clone, Copy, Debug)]
pub struct RawArray<'a> {
    pub attributes: &'a [u8],
    pub data: &'a [u8],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Encoding {
    Ascii,
    Base64,
    GzipBase64,
}

/// Parsed attributes of a single `<DataArray>` element.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ArrayHeader {
    pub intent: String,
    pub data_type: DataType,
    pub dims: Vec<usize>,
    pub encoding: Encoding,
    pub big_endian: bool,
    pub row_major: bool,
}

impl ArrayHeader {
    pub fn parse(text: &[u8]) -> Result<Self, String> {
        let pairs = parse_attributes(text)?;
        let get = |name: &str| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| *value)
        };
        let require = |name: &str| get(name).ok_or_else(|| format!("missing attribute {name}"));
        let data_type = match require("DataType")? {
            "NIFTI_TYPE_FLOAT32" => DataType::Float32,
            "NIFTI_TYPE_INT32" => DataType::Int32,
            "NIFTI_TYPE_INT16" => DataType::Int16,
            "NIFTI_TYPE_UINT8" => DataType::Uint8,
            other => return Err(format!("unsupported DataType {other}")),
        };
        let encoding =
            match require("Encoding")? {
                "ASCII" => Encoding::Ascii,
                "Base64Binary" => Encoding::Base64,
                "GZipBase64Binary" => Encoding::GzipBase64,
                "ExternalFileBinary" => return Err(
                    "ExternalFileBinary data is not supported; save the data inside the GIFTI file"
                        .to_string(),
                ),
                other => return Err(format!("unknown Encoding {other}")),
            };
        let big_endian = match get("Endian").unwrap_or("LittleEndian") {
            "LittleEndian" => false,
            "BigEndian" => true,
            other => return Err(format!("unknown Endian {other}")),
        };
        let row_major = match get("ArrayIndexingOrder").unwrap_or("RowMajorOrder") {
            "RowMajorOrder" => true,
            "ColumnMajorOrder" => false,
            other => return Err(format!("unknown ArrayIndexingOrder {other}")),
        };
        let dimensionality: usize = parse_count(require("Dimensionality")?, "Dimensionality")?;
        if dimensionality == 0 {
            return Err("Dimensionality is 0".to_string());
        }
        let dims = (0..dimensionality)
            .map(|axis| {
                let name = format!("Dim{axis}");
                parse_count(require(&name)?, &name)
            })
            .collect::<Result<Vec<usize>, String>>()?;
        let intent = get("Intent").unwrap_or("NIFTI_INTENT_NONE").to_string();
        Ok(Self {
            intent,
            data_type,
            dims,
            encoding,
            big_endian,
            row_major,
        })
    }

    pub fn count(&self) -> usize {
        self.dims.iter().product()
    }

    /// Decodes `<Data>` payload bytes into `f64` values in column-major order.
    pub fn decode_f64(&self, text: &[u8]) -> Result<Vec<f64>, String> {
        let text = strip_cdata_bytes(text);
        let values = match self.encoding {
            Encoding::Ascii => ascii_values(text)?,
            Encoding::Base64 => self.binary_values(&base64_bytes(text)?)?,
            Encoding::GzipBase64 => {
                let limit = self
                    .count()
                    .checked_mul(self.data_type.byte_width())
                    .ok_or_else(|| "GIFTI DataArray byte length overflow".to_string())?;
                self.binary_values(&inflate(&base64_bytes(text)?, limit)?)?
            }
        };
        if values.len() != self.count() {
            return Err(format!(
                "{} values for dimensions {:?}",
                values.len(),
                self.dims
            ));
        }
        if self.row_major && self.dims.len() > 1 {
            return Ok(row_to_column_major(&values, &self.dims));
        }
        Ok(values)
    }

    fn binary_values(&self, bytes: &[u8]) -> Result<Vec<f64>, String> {
        let width = self.data_type.byte_width();
        let expected = self
            .count()
            .checked_mul(width)
            .ok_or_else(|| "GIFTI DataArray byte length overflow".to_string())?;
        if bytes.len() != expected {
            return Err(format!(
                "{} data bytes for dimensions {:?} of {width}-byte values",
                bytes.len(),
                self.dims
            ));
        }
        Ok(match self.data_type {
            DataType::Float32 => bytes
                .as_chunks::<4>()
                .0
                .iter()
                .map(|&arr| {
                    let word = if self.big_endian {
                        u32::from_be_bytes(arr)
                    } else {
                        u32::from_le_bytes(arr)
                    };
                    f32::from_bits(word) as f64
                })
                .collect(),
            DataType::Int32 => bytes
                .as_chunks::<4>()
                .0
                .iter()
                .map(|&arr| {
                    let v = if self.big_endian {
                        i32::from_be_bytes(arr)
                    } else {
                        i32::from_le_bytes(arr)
                    };
                    v as f64
                })
                .collect(),
            DataType::Int16 => bytes
                .as_chunks::<2>()
                .0
                .iter()
                .map(|&arr| {
                    let v = if self.big_endian {
                        i16::from_be_bytes(arr)
                    } else {
                        i16::from_le_bytes(arr)
                    };
                    v as f64
                })
                .collect(),
            DataType::Uint8 => bytes.iter().map(|&byte| byte as f64).collect(),
        })
    }
}

/// Decompresses an optional outer `.gii.gz` gzip wrapper (bounded to `MAX_GIFTI_XML_BYTES`),
/// or borrows plain XML bytes after checking the same limit.
pub fn maybe_gunzip_xml(bytes: &[u8]) -> Result<Cow<'_, [u8]>, String> {
    if bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b {
        inflate(bytes, MAX_GIFTI_XML_BYTES).map(Cow::Owned)
    } else {
        if bytes.len() > MAX_GIFTI_XML_BYTES {
            return Err(format!(
                "GIFTI input exceeds safety limit ({MAX_GIFTI_XML_BYTES} bytes)"
            ));
        }
        Ok(Cow::Borrowed(bytes))
    }
}

/// Inflates zlib (RFC 1950) or gzip (RFC 1952, detected by `1f 8b` magic) data with an upper
/// bound of `limit` decompressed bytes.
pub fn inflate(bytes: &[u8], limit: usize) -> Result<Vec<u8>, String> {
    let inflated = if bytes.starts_with(&[0x1f, 0x8b]) {
        miniz_oxide::inflate::decompress_to_vec_with_limit(gzip_body(bytes)?, limit)
    } else {
        miniz_oxide::inflate::decompress_to_vec_zlib_with_limit(bytes, limit)
    };
    inflated.map_err(|error| format!("compressed data does not inflate: {error}"))
}

fn gzip_body(bytes: &[u8]) -> Result<&[u8], String> {
    const FHCRC: u8 = 0x02;
    const FEXTRA: u8 = 0x04;
    const FNAME: u8 = 0x08;
    const FCOMMENT: u8 = 0x10;
    let truncated = || "gzip header is truncated".to_string();
    if bytes.len() < 10 || bytes[2] != 8 {
        return Err("gzip data does not use deflate".to_string());
    }
    let flags = bytes[3];
    let mut position = 10;
    if flags & FEXTRA != 0 {
        let length = bytes.get(position..position + 2).ok_or_else(truncated)?;
        position += 2 + u16::from_le_bytes([length[0], length[1]]) as usize;
    }
    for flag in [FNAME, FCOMMENT] {
        if flags & flag != 0 {
            let nul = bytes
                .get(position..)
                .and_then(|rest| rest.iter().position(|byte| *byte == 0))
                .ok_or_else(truncated)?;
            position += nul + 1;
        }
    }
    if flags & FHCRC != 0 {
        position += 2;
    }
    bytes.get(position..).ok_or_else(truncated)
}

/// Finds every `<DataArray>`'s attribute slice and `<Data>` text without decoding payloads.
/// Properly skips XML comments, CDATA sections, processing instructions, and declarations.
pub fn scan(bytes: &[u8]) -> Result<Vec<RawArray<'_>>, String> {
    let mut arrays = Vec::new();
    let mut open: Option<(&[u8], &[u8])> = None;
    let mut position = 0;
    while let Some(start) = find_bytes(bytes, position, b"<") {
        if let Some(next) = skip_markup(bytes, start)? {
            position = next;
            continue;
        }
        let end = tag_end(bytes, start)?;
        let inner = &bytes[start + 1..end - 1];
        let closing = usize::from(inner.starts_with(b"/"));
        let name_length = inner[closing..]
            .iter()
            .position(|byte| byte.is_ascii_whitespace() || *byte == b'/')
            .map_or(inner.len(), |length| length + closing);
        let name = &inner[..name_length];
        let self_closing = inner.ends_with(b"/");
        position = end;
        match name {
            b"DataArray" => {
                let attributes = &inner[name_length..inner.len() - usize::from(self_closing)];
                if self_closing {
                    arrays.push(RawArray {
                        attributes,
                        data: &[],
                    });
                } else {
                    open = Some((attributes, &[]));
                }
            }
            b"Data" => {
                let Some((attributes, _)) = open else {
                    return Err(format!("<Data> at byte {start} is outside a DataArray"));
                };
                if self_closing {
                    open = Some((attributes, &[]));
                    continue;
                }
                let close = data_end(bytes, end)?;
                open = Some((attributes, &bytes[end..close]));
                position = close;
            }
            b"/DataArray" => {
                let (attributes, data) = open
                    .take()
                    .ok_or_else(|| format!("</DataArray> at byte {start} closes nothing"))?;
                arrays.push(RawArray { attributes, data });
            }
            _ => {}
        }
    }
    if open.is_some() {
        return Err("a DataArray is never closed".to_string());
    }
    Ok(arrays)
}

/// Parses a complete GIfTI document (`.gii` or `.gii.gz`).
pub fn read(bytes: &[u8]) -> Result<Gifti, String> {
    let xml_bytes = maybe_gunzip_xml(bytes)?;
    let raw_arrays = scan(&xml_bytes)?;
    let arrays = raw_arrays
        .iter()
        .enumerate()
        .map(|(index, raw)| {
            let header = ArrayHeader::parse(raw.attributes)
                .map_err(|e| format!("DataArray {index}: {e}"))?;
            let data = header
                .decode_f64(raw.data)
                .map_err(|e| format!("DataArray {index}: {e}"))?;
            Ok(DataArray {
                intent: header.intent,
                data_type: header.data_type,
                dims: header.dims,
                data,
            })
        })
        .collect::<Result<Vec<DataArray>, String>>()?;
    let (metadata, labels) = match std::str::from_utf8(&xml_bytes) {
        Ok(xml) => (parse_metadata(xml), parse_label_table(xml)),
        Err(_) => (BTreeMap::new(), Vec::new()),
    };
    Ok(Gifti {
        arrays,
        metadata,
        labels,
    })
}

/// Reads a triangulated GIfTI surface (`NIFTI_INTENT_POINTSET` + `NIFTI_INTENT_TRIANGLE`).
pub fn read_surface(bytes: &[u8]) -> Result<SurfaceMesh, String> {
    let gifti = read(bytes)?;
    let points_arr = gifti
        .arrays
        .iter()
        .find(|a| a.intent == "NIFTI_INTENT_POINTSET")
        .ok_or_else(|| "GIFTI surface missing POINTSET".to_string())?;
    let faces_arr = gifti
        .arrays
        .iter()
        .find(|a| a.intent == "NIFTI_INTENT_TRIANGLE")
        .ok_or_else(|| "GIFTI surface missing TRIANGLE".to_string())?;
    let points = columns3(points_arr, "NIFTI_INTENT_POINTSET")?;
    let raw_faces = columns3(faces_arr, "NIFTI_INTENT_TRIANGLE")?;
    let n_pts = points.len();
    let mut faces = Vec::with_capacity(raw_faces.len());
    for (fi, tri) in raw_faces.into_iter().enumerate() {
        let mut idx = [0usize; 3];
        for (slot, val) in idx.iter_mut().zip(tri) {
            if val < 0.0 || val.fract() != 0.0 || !val.is_finite() {
                return Err(format!(
                    "GIFTI TRIANGLE face {fi} contains invalid vertex index: {tri:?}"
                ));
            }
            let u = val as usize;
            if u >= n_pts {
                return Err(format!(
                    "GIFTI TRIANGLE face {fi} references out-of-range vertex {u} (n_points={n_pts})"
                ));
            }
            *slot = u;
        }
        faces.push(idx);
    }
    Ok(SurfaceMesh {
        points,
        faces,
        metadata: gifti.metadata,
    })
}

/// Reads a per-vertex float32 scalar metric (`.shape.gii` / `.func.gii`).
pub fn read_metric(bytes: &[u8]) -> Result<MetricGifti, String> {
    let gifti = read(bytes)?;
    let first = gifti
        .arrays
        .into_iter()
        .next()
        .ok_or_else(|| "GIFTI metric has no DataArray".to_string())?;
    Ok(MetricGifti {
        values: first.data.into_iter().map(|v| v as f32).collect(),
        metadata: gifti.metadata,
    })
}

/// Reads a per-vertex integer label file (`.label.gii`) with its `<LabelTable>`.
pub fn read_label(bytes: &[u8]) -> Result<LabelGifti, String> {
    let gifti = read(bytes)?;
    let first = gifti
        .arrays
        .into_iter()
        .next()
        .ok_or_else(|| "GIFTI label has no DataArray".to_string())?;
    if !matches!(
        first.data_type,
        DataType::Int32 | DataType::Int16 | DataType::Uint8
    ) {
        return Err(format!(
            "Unsupported GIFTI integer datatype {:?}",
            first.data_type
        ));
    }
    Ok(LabelGifti {
        values: first.data.into_iter().map(|v| v as i32).collect(),
        labels: gifti.labels,
        metadata: gifti.metadata,
    })
}

/// Extracts rows of an `n x 3` column-major [`DataArray`].
pub fn columns3(array: &DataArray, intent: &str) -> Result<Vec<[f64; 3]>, String> {
    if array.dims.len() != 2 || array.dims[1] != 3 {
        return Err(format!(
            "{intent} array must be n x 3, not {:?}",
            array.dims
        ));
    }
    let rows = array.dims[0];
    Ok((0..rows)
        .map(|row| {
            [
                array.data[row],
                array.data[row + rows],
                array.data[row + 2 * rows],
            ]
        })
        .collect())
}

/// Writes one per-vertex float32 map as SPM's `gifti/save` writes for `samsrf_export_giis`
/// (`GZipBase64Binary` zlib level 6, `RowMajorOrder`, little-endian). A NaN is encoded as
/// MATLAB's single NaN (`0xFFC00000`).
pub fn write_map(values: &[f64]) -> Vec<u8> {
    let single = |value: f64| {
        if value.is_nan() {
            f32::from_bits(0xFFC0_0000)
        } else {
            value as f32
        }
    };
    let raw: Vec<u8> = values
        .iter()
        .flat_map(|value| single(*value).to_le_bytes())
        .collect();
    let compressed = miniz_oxide::deflate::compress_to_vec_zlib(&raw, 6);
    let encoded = BASE64.encode(compressed);
    let count = values.len();
    let mut xml = String::with_capacity(encoded.len() + 1024);
    xml.push_str("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    xml.push_str(
        "<!DOCTYPE GIFTI SYSTEM \"http://www.nitrc.org/frs/download.php/115/gifti.dtd\">\n",
    );
    xml.push_str("<GIFTI Version=\"1.0\"  NumberOfDataArrays=\"1\">\n");
    xml.push_str("   <MetaData/>\n");
    xml.push_str("   <LabelTable/>\n");
    xml.push_str("   <DataArray Intent=\"NIFTI_INTENT_NONE\"\n");
    xml.push_str("              DataType=\"NIFTI_TYPE_FLOAT32\"\n");
    xml.push_str("              ArrayIndexingOrder=\"RowMajorOrder\"\n");
    xml.push_str("              Dimensionality=\"1\"\n");
    xml.push_str(&format!("              Dim0=\"{count}\"\n"));
    xml.push_str("              Encoding=\"GZipBase64Binary\"\n");
    xml.push_str("              Endian=\"LittleEndian\"\n");
    xml.push_str("              ExternalFileName=\"\"\n");
    xml.push_str("              ExternalFileOffset=\"\">\n");
    xml.push_str("      <MetaData/>\n");
    xml.push_str("      <Data>");
    xml.push_str(&encoded);
    xml.push_str("</Data>\n");
    xml.push_str("   </DataArray>\n");
    xml.push_str("</GIFTI>\n");
    xml.into_bytes()
}

/// Writes a GIfTI `.surf.gii` surface mesh (`GZipBase64Binary` zlib, LittleEndian, RowMajorOrder).
pub fn write_surface(mesh: &SurfaceMesh) -> Result<Vec<u8>, String> {
    let n_pts = mesh.points.len();
    let n_tri = mesh.faces.len();
    let mut pts_raw = Vec::with_capacity(n_pts * 12);
    for p in &mesh.points {
        pts_raw.extend_from_slice(&(p[0] as f32).to_le_bytes());
        pts_raw.extend_from_slice(&(p[1] as f32).to_le_bytes());
        pts_raw.extend_from_slice(&(p[2] as f32).to_le_bytes());
    }
    let mut tri_raw = Vec::with_capacity(n_tri * 12);
    for f in &mesh.faces {
        tri_raw.extend_from_slice(&(f[0] as i32).to_le_bytes());
        tri_raw.extend_from_slice(&(f[1] as i32).to_le_bytes());
        tri_raw.extend_from_slice(&(f[2] as i32).to_le_bytes());
    }
    let pts_b64 = encode_zlib_base64(&pts_raw);
    let tri_b64 = encode_zlib_base64(&tri_raw);
    let meta_xml = format_meta(&mesh.metadata);

    let xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE GIFTI SYSTEM "http://www.nitrc.org/frs/download.php/115/gifti.dtd">
<GIFTI Version="1.0" NumberOfDataArrays="2">
{meta_xml}
<LabelTable/>
<DataArray Intent="NIFTI_INTENT_POINTSET" DataType="NIFTI_TYPE_FLOAT32" ArrayIndexingOrder="RowMajorOrder" Dimensionality="2" Dim0="{n_pts}" Dim1="3" Encoding="GZipBase64Binary" Endian="LittleEndian" ExternalFileName="" ExternalFileOffset="0">
{meta_xml}
<CoordinateSystemTransformMatrix>
<DataSpace><![CDATA[NIFTI_XFORM_UNKNOWN]]></DataSpace>
<TransformedSpace><![CDATA[NIFTI_XFORM_UNKNOWN]]></TransformedSpace>
<MatrixData>1.000000 0.000000 0.000000 0.000000 0.000000 1.000000 0.000000 0.000000 0.000000 0.000000 1.000000 0.000000 0.000000 0.000000 0.000000 1.000000</MatrixData>
</CoordinateSystemTransformMatrix>
<Data>{pts_b64}</Data>
</DataArray>
<DataArray Intent="NIFTI_INTENT_TRIANGLE" DataType="NIFTI_TYPE_INT32" ArrayIndexingOrder="RowMajorOrder" Dimensionality="2" Dim0="{n_tri}" Dim1="3" Encoding="GZipBase64Binary" Endian="LittleEndian" ExternalFileName="" ExternalFileOffset="0">
<MetaData/>
<Data>{tri_b64}</Data>
</DataArray>
</GIFTI>
"#
    );
    Ok(xml.into_bytes())
}

/// Writes a GIfTI `.shape.gii` scalar metric file.
pub fn write_metric(metric: &MetricGifti) -> Result<Vec<u8>, String> {
    let n = metric.values.len();
    let mut raw = Vec::with_capacity(n * 4);
    for &v in &metric.values {
        raw.extend_from_slice(&v.to_le_bytes());
    }
    let b64 = encode_zlib_base64(&raw);
    let meta_xml = format_meta(&metric.metadata);
    let xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE GIFTI SYSTEM "http://www.nitrc.org/frs/download.php/115/gifti.dtd">
<GIFTI Version="1.0" NumberOfDataArrays="1">
{meta_xml}
<LabelTable/>
<DataArray Intent="NIFTI_INTENT_SHAPE" DataType="NIFTI_TYPE_FLOAT32" ArrayIndexingOrder="RowMajorOrder" Dimensionality="1" Dim0="{n}" Encoding="GZipBase64Binary" Endian="LittleEndian" ExternalFileName="" ExternalFileOffset="0">
<MetaData/>
<Data>{b64}</Data>
</DataArray>
</GIFTI>
"#
    );
    Ok(xml.into_bytes())
}

/// Writes a GIfTI `.label.gii` discrete label file with embedded `<LabelTable>`.
pub fn write_label(label: &LabelGifti) -> Result<Vec<u8>, String> {
    let n = label.values.len();
    let mut raw = Vec::with_capacity(n * 4);
    for &v in &label.values {
        raw.extend_from_slice(&v.to_le_bytes());
    }
    let b64 = encode_zlib_base64(&raw);
    let meta_xml = format_meta(&label.metadata);
    let mut lt = String::from("<LabelTable>\n");
    for entry in &label.labels {
        lt.push_str(&format!(
            "  <Label Key=\"{}\" Red=\"{:.6}\" Green=\"{:.6}\" Blue=\"{:.6}\" Alpha=\"{:.6}\"><![CDATA[{}]]></Label>\n",
            entry.key,
            entry.rgba[0],
            entry.rgba[1],
            entry.rgba[2],
            entry.rgba[3],
            xml_escape(&entry.name)
        ));
    }
    lt.push_str("</LabelTable>");
    let xml = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE GIFTI SYSTEM "http://www.nitrc.org/frs/download.php/115/gifti.dtd">
<GIFTI Version="1.0" NumberOfDataArrays="1">
{meta_xml}
{lt}
<DataArray Intent="NIFTI_INTENT_LABEL" DataType="NIFTI_TYPE_INT32" ArrayIndexingOrder="RowMajorOrder" Dimensionality="1" Dim0="{n}" Encoding="GZipBase64Binary" Endian="LittleEndian" ExternalFileName="" ExternalFileOffset="0">
<MetaData/>
<Data>{b64}</Data>
</DataArray>
</GIFTI>
"#
    );
    Ok(xml.into_bytes())
}

/// Extracts `<MetaData><MD><Name>...</Name><Value>...</Value></MD></MetaData>` pairs from XML.
pub fn parse_metadata(xml: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    let mut cursor = xml;
    while let Some(pos) = cursor.find("<MD>") {
        let rest = &cursor[pos + 4..];
        let Some(end) = rest.find("</MD>") else {
            break;
        };
        let block = &rest[..end];
        if let (Some((_, n)), Some((_, v))) = (
            extract_tag_body(block, "Name"),
            extract_tag_body(block, "Value"),
        ) {
            map.insert(strip_cdata_str(n), strip_cdata_str(v));
        }
        cursor = &rest[end + 5..];
    }
    map
}

/// Extracts `<LabelTable><Label Key=...>...</Label></LabelTable>` entries from XML.
pub fn parse_label_table(xml: &str) -> Vec<LabelEntry> {
    let mut labels = Vec::new();
    if let Some((_, lt_body)) = extract_tag_body(xml, "LabelTable") {
        let mut cursor = lt_body;
        while let Some(pos) = cursor.find("<Label") {
            let rest = &cursor[pos..];
            let Some(end) = rest.find("</Label>") else {
                break;
            };
            let block = &rest[..end + 8];
            if let Some((tag, body)) = extract_tag_body(block, "Label") {
                let attrs = tag
                    .strip_prefix("<Label")
                    .and_then(|s| s.strip_suffix('>'))
                    .and_then(|s| parse_attributes(s.as_bytes()).ok())
                    .unwrap_or_default();
                let attr = |name: &str| attrs.iter().find(|(k, _)| *k == name).map(|(_, v)| *v);
                let key = attr("Key").and_then(|s| s.parse::<i32>().ok()).unwrap_or(0);
                let r = attr("Red")
                    .and_then(|s| s.parse::<f32>().ok())
                    .unwrap_or(0.0);
                let g = attr("Green")
                    .and_then(|s| s.parse::<f32>().ok())
                    .unwrap_or(0.0);
                let b = attr("Blue")
                    .and_then(|s| s.parse::<f32>().ok())
                    .unwrap_or(0.0);
                let a = attr("Alpha")
                    .and_then(|s| s.parse::<f32>().ok())
                    .unwrap_or(1.0);
                labels.push(LabelEntry {
                    key,
                    name: strip_cdata_str(body),
                    rgba: [r, g, b, a],
                });
            }
            cursor = &rest[end + 8..];
        }
    }
    labels
}

fn encode_zlib_base64(raw: &[u8]) -> String {
    BASE64.encode(miniz_oxide::deflate::compress_to_vec_zlib(raw, 1))
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn format_meta(meta: &BTreeMap<String, String>) -> String {
    if meta.is_empty() {
        return "<MetaData/>".to_string();
    }
    let mut s = String::from("<MetaData>\n");
    for (k, v) in meta {
        s.push_str(&format!(
            "  <MD><Name><![CDATA[{k}]]></Name><Value><![CDATA[{v}]]></Value></MD>\n"
        ));
    }
    s.push_str("</MetaData>");
    s
}

fn extract_tag_body<'a>(s: &'a str, tag: &str) -> Option<(&'a str, &'a str)> {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut search_from = 0usize;
    while let Some(rel) = s[search_from..].find(&open) {
        let start = search_from + rel;
        let after_name = &s[start + open.len()..];
        let next_ch = after_name.chars().next()?;
        if next_ch == '>' || next_ch.is_ascii_whitespace() {
            let gt = after_name.find('>')?;
            let body_start = start + open.len() + gt + 1;
            let end = s[body_start..].find(&close)?;
            return Some((&s[start..body_start], &s[body_start..body_start + end]));
        }
        search_from = start + open.len();
    }
    None
}

fn strip_cdata_str(s: &str) -> String {
    let t = s.trim();
    if let Some(rest) = t.strip_prefix("<![CDATA[") {
        if let Some(inner) = rest.strip_suffix("]]>") {
            return inner.to_string();
        }
    }
    t.to_string()
}

fn strip_cdata_bytes(text: &[u8]) -> &[u8] {
    let trimmed = text.trim_ascii();
    trimmed
        .strip_prefix(b"<![CDATA[")
        .and_then(|inner| inner.strip_suffix(b"]]>"))
        .unwrap_or(trimmed)
}

fn find_bytes(haystack: &[u8], from: usize, needle: &[u8]) -> Option<usize> {
    haystack
        .get(from..)?
        .windows(needle.len())
        .position(|window| window == needle)
        .map(|position| position + from)
}

fn tag_end(bytes: &[u8], start: usize) -> Result<usize, String> {
    let mut quote = None;
    for (offset, byte) in bytes[start..].iter().enumerate() {
        match (quote, *byte) {
            (None, b'"' | b'\'') => quote = Some(*byte),
            (Some(open), _) if *byte == open => quote = None,
            (None, b'>') => return Ok(start + offset + 1),
            _ => {}
        }
    }
    Err(format!("tag at byte {start} is never closed"))
}

fn skip_markup(bytes: &[u8], start: usize) -> Result<Option<usize>, String> {
    let rest = &bytes[start..];
    let terminator: &[u8] = if rest.starts_with(b"<!--") {
        b"-->"
    } else if rest.starts_with(b"<![CDATA[") {
        b"]]>"
    } else if rest.starts_with(b"<?") {
        b"?>"
    } else if rest.starts_with(b"<!") {
        b">"
    } else {
        return Ok(None);
    };
    let end = find_bytes(bytes, start + 2, terminator)
        .ok_or_else(|| format!("markup at byte {start} is never closed"))?;
    Ok(Some(end + terminator.len()))
}

fn data_end(bytes: &[u8], start: usize) -> Result<usize, String> {
    let mut position = start;
    loop {
        let lt = find_bytes(bytes, position, b"<")
            .ok_or_else(|| "<Data> is never closed".to_string())?;
        if bytes[lt..].starts_with(b"</Data") {
            return Ok(lt);
        }
        position = skip_markup(bytes, lt)?
            .ok_or_else(|| format!("unexpected tag inside <Data> at byte {lt}"))?;
    }
}

fn parse_attributes(text: &[u8]) -> Result<Vec<(&str, &str)>, String> {
    let text =
        std::str::from_utf8(text).map_err(|_| "DataArray attributes are not UTF-8".to_string())?;
    let mut pairs = Vec::new();
    let mut rest = text.trim_start();
    while !rest.is_empty() {
        let equals = rest
            .find('=')
            .ok_or_else(|| format!("attribute without a value near {rest:.40}"))?;
        let name = rest[..equals].trim();
        let after = rest[equals + 1..].trim_start();
        let quote = after
            .chars()
            .next()
            .filter(|c| *c == '"' || *c == '\'')
            .ok_or_else(|| format!("attribute {name} has an unquoted value"))?;
        let close = after[1..]
            .find(quote)
            .ok_or_else(|| format!("attribute {name} is never closed"))?;
        pairs.push((name, &after[1..close + 1]));
        rest = after[close + 2..].trim_start();
    }
    Ok(pairs)
}

fn parse_count(text: &str, name: &str) -> Result<usize, String> {
    text.trim()
        .parse()
        .map_err(|_| format!("{name}=\"{text}\" is not a non-negative integer"))
}

fn ascii_values(text: &[u8]) -> Result<Vec<f64>, String> {
    let text = std::str::from_utf8(text).map_err(|_| "ASCII data is not UTF-8".to_string())?;
    text.split_ascii_whitespace()
        .map(|token| {
            token
                .parse::<f64>()
                .map_err(|_| format!("ASCII value {token:.40} is not a number"))
        })
        .collect()
}

fn base64_bytes(text: &[u8]) -> Result<Vec<u8>, String> {
    const ENGINE: GeneralPurpose = GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent),
    );
    let compact: Vec<u8> = text
        .iter()
        .copied()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect();
    ENGINE
        .decode(compact)
        .map_err(|error| format!("invalid base64 data: {error}"))
}

fn row_to_column_major(values: &[f64], dims: &[usize]) -> Vec<f64> {
    let mut column_major = vec![0.0; values.len()];
    let mut index = vec![0usize; dims.len()];
    for value in values {
        let mut target = 0;
        let mut stride = 1;
        for (axis, extent) in dims.iter().enumerate() {
            target += index[axis] * stride;
            stride *= extent;
        }
        column_major[target] = *value;
        for axis in (0..dims.len()).rev() {
            index[axis] += 1;
            if index[axis] < dims[axis] {
                break;
            }
            index[axis] = 0;
        }
    }
    column_major
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrips_surface_metric_label_and_samsrf_map() {
        let mut meta = BTreeMap::new();
        meta.insert(
            "AnatomicalStructurePrimary".into(),
            "HippocampusLeft".into(),
        );
        let mesh = SurfaceMesh {
            points: vec![[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]],
            faces: vec![[0, 1, 2]],
            metadata: meta.clone(),
        };
        let sbytes = write_surface(&mesh).unwrap();
        let sread = read_surface(&sbytes).unwrap();
        assert_eq!(sread, mesh);

        // Outer .gii.gz compression also reads back cleanly.
        let mut gz = vec![0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3];
        gz.extend(miniz_oxide::deflate::compress_to_vec(&sbytes, 6));
        gz.extend_from_slice(&[0; 8]);
        assert_eq!(read_surface(&gz).unwrap(), mesh);

        let metric = MetricGifti {
            values: vec![0.5, -1.25, 3.0],
            metadata: meta.clone(),
        };
        let mbytes = write_metric(&metric).unwrap();
        assert_eq!(read_metric(&mbytes).unwrap(), metric);

        let label = LabelGifti {
            values: vec![0, 1, 2],
            labels: vec![
                LabelEntry {
                    key: 0,
                    name: "BG".into(),
                    rgba: [0.0, 0.0, 0.0, 0.0],
                },
                LabelEntry {
                    key: 1,
                    name: "Sub".into(),
                    rgba: [1.0, 0.0, 0.0, 1.0],
                },
            ],
            metadata: meta,
        };
        let lbytes = write_label(&label).unwrap();
        assert_eq!(read_label(&lbytes).unwrap(), label);

        let map_bytes = write_map(&[1.0, f64::NAN, -2.5]);
        let g = read(&map_bytes).unwrap();
        assert_eq!(g.arrays.len(), 1);
        assert_eq!(g.arrays[0].data[0], 1.0);
        assert!(g.arrays[0].data[1].is_nan());
        assert_eq!(g.arrays[0].data[2], -2.5);
    }
}
