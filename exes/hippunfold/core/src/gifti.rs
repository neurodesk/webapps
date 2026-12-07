use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use std::collections::BTreeMap;
use std::io::{Read, Write};

#[derive(Clone, Debug)]
pub struct SurfaceMesh {
    /// Vertex coordinates (N x 3) in mm.
    pub points: Vec<[f64; 3]>,
    /// Triangle vertex indices (F x 3).
    pub faces: Vec<[usize; 3]>,
    pub metadata: BTreeMap<String, String>,
}

#[derive(Clone, Debug)]
pub struct GiftiLabelEntry {
    pub key: i32,
    pub name: String,
    pub rgba: [f32; 4],
}

#[derive(Clone, Debug)]
pub struct LabelGifti {
    pub values: Vec<i32>,
    pub labels: Vec<GiftiLabelEntry>,
    pub metadata: BTreeMap<String, String>,
}

#[derive(Clone, Debug)]
pub struct MetricGifti {
    pub values: Vec<f32>,
    pub metadata: BTreeMap<String, String>,
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn encode_gzip_base64(raw: &[u8]) -> Result<String, String> {
    let mut enc = ZlibEncoder::new(Vec::new(), Compression::fast());
    enc.write_all(raw)
        .map_err(|e| format!("GIFTI zlib encode failed: {e}"))?;
    let compressed = enc
        .finish()
        .map_err(|e| format!("GIFTI zlib finish failed: {e}"))?;
    Ok(BASE64.encode(compressed))
}

fn decode_data_payload(encoding: &str, payload: &str) -> Result<Vec<u8>, String> {
    let clean: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
    match encoding {
        "GZipBase64Binary" => {
            let compressed = BASE64
                .decode(&clean)
                .map_err(|e| format!("GIFTI base64 decode failed: {e}"))?;
            // GIFTI GZipBase64Binary uses zlib (RFC 1950) in nibabel/wb_command, occasionally gzip (RFC 1952).
            if compressed.len() >= 2 && compressed[0] == 0x1f && compressed[1] == 0x8b {
                let mut dec = flate2::read::GzDecoder::new(&compressed[..]);
                let mut out = Vec::new();
                dec.read_to_end(&mut out)
                    .map_err(|e| format!("GIFTI gzip decode failed: {e}"))?;
                Ok(out)
            } else {
                let mut dec = ZlibDecoder::new(&compressed[..]);
                let mut out = Vec::new();
                dec.read_to_end(&mut out)
                    .map_err(|e| format!("GIFTI zlib decode failed: {e}"))?;
                Ok(out)
            }
        }
        "Base64Binary" => BASE64
            .decode(&clean)
            .map_err(|e| format!("GIFTI base64 decode failed: {e}")),
        other => Err(format!("Unsupported GIFTI encoding: {other}")),
    }
}

fn format_meta(meta: &BTreeMap<String, String>) -> String {
    if meta.is_empty() {
        return "<MetaData/>".to_string();
    }
    let mut s = String::from("<MetaData>\n");
    for (k, v) in meta {
        s.push_str(&format!(
            "  <MD><Name><![CDATA[{}]]></Name><Value><![CDATA[{}]]></Value></MD>\n",
            k, v
        ));
    }
    s.push_str("</MetaData>");
    s
}

/// Write a GIFTI `.surf.gii` surface mesh (GZipBase64Binary, LittleEndian, RowMajorOrder).
pub fn write_surface_gifti(mesh: &SurfaceMesh) -> Result<Vec<u8>, String> {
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
    let pts_b64 = encode_gzip_base64(&pts_raw)?;
    let tri_b64 = encode_gzip_base64(&tri_raw)?;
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

/// Write a GIFTI `.shape.gii` scalar metric file.
pub fn write_metric_gifti(metric: &MetricGifti) -> Result<Vec<u8>, String> {
    let n = metric.values.len();
    let mut raw = Vec::with_capacity(n * 4);
    for &v in &metric.values {
        raw.extend_from_slice(&v.to_le_bytes());
    }
    let b64 = encode_gzip_base64(&raw)?;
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

/// Write a GIFTI `.label.gii` discrete label file with embedded LabelTable.
pub fn write_label_gifti(label: &LabelGifti) -> Result<Vec<u8>, String> {
    let n = label.values.len();
    let mut raw = Vec::with_capacity(n * 4);
    for &v in &label.values {
        raw.extend_from_slice(&v.to_le_bytes());
    }
    let b64 = encode_gzip_base64(&raw)?;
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

fn extract_attr(tag: &str, name: &str) -> Option<String> {
    let pat = format!("{name}=\"");
    let idx = tag.find(&pat)?;
    let rest = &tag[idx + pat.len()..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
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

fn strip_cdata(s: &str) -> String {
    let t = s.trim();
    if let Some(rest) = t.strip_prefix("<![CDATA[") {
        if let Some(inner) = rest.strip_suffix("]]>") {
            return inner.to_string();
        }
    }
    t.to_string()
}

fn parse_metadata(xml: &str) -> BTreeMap<String, String> {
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
            map.insert(strip_cdata(n), strip_cdata(v));
        }
        cursor = &rest[end + 5..];
    }
    map
}

type RawDataArray = (String, String, String, bool, Vec<u8>);

fn parse_data_arrays(xml: &str) -> Result<Vec<RawDataArray>, String> {
    let mut out = Vec::new();
    let mut cursor = xml;
    while let Some(pos) = cursor.find("<DataArray") {
        let rest = &cursor[pos..];
        let end_tag = rest
            .find("</DataArray>")
            .ok_or_else(|| "Unclosed <DataArray> in GIFTI".to_string())?;
        let block = &rest[..end_tag + 12];
        let gt = block
            .find('>')
            .ok_or_else(|| "Malformed <DataArray> start tag".to_string())?;
        let header = &block[..gt + 1];
        let intent = extract_attr(header, "Intent").unwrap_or_default();
        let dtype = extract_attr(header, "DataType").unwrap_or_default();
        let encoding = extract_attr(header, "Encoding").unwrap_or_else(|| "GZipBase64Binary".to_string());
        let endian = extract_attr(header, "Endian").unwrap_or_else(|| "LittleEndian".to_string());
        let column_major =
            extract_attr(header, "ArrayIndexingOrder").as_deref() == Some("ColumnMajorOrder");
        let (_, body) = extract_tag_body(block, "Data")
            .ok_or_else(|| "Missing <Data> inside GIFTI <DataArray>".to_string())?;
        let raw = decode_data_payload(&encoding, body)?;
        out.push((intent, dtype, endian, column_major, raw));
        cursor = &rest[end_tag + 12..];
    }
    Ok(out)
}

fn bytes_to_f32(raw: &[u8], little: bool) -> Vec<f32> {
    raw.as_chunks::<4>()
        .0
        .iter()
        .map(|&arr| {
            if little {
                f32::from_le_bytes(arr)
            } else {
                f32::from_be_bytes(arr)
            }
        })
        .collect()
}

fn bytes_to_i32(raw: &[u8], dtype: &str, little: bool) -> Result<Vec<i32>, String> {
    match dtype {
        "NIFTI_TYPE_INT32" => Ok(raw
            .as_chunks::<4>()
            .0
            .iter()
            .map(|&arr| {
                if little {
                    i32::from_le_bytes(arr)
                } else {
                    i32::from_be_bytes(arr)
                }
            })
            .collect()),
        "NIFTI_TYPE_UINT8" => Ok(raw.iter().map(|&b| b as i32).collect()),
        "NIFTI_TYPE_INT16" => Ok(raw
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&arr| {
                if little {
                    i16::from_le_bytes(arr) as i32
                } else {
                    i16::from_be_bytes(arr) as i32
                }
            })
            .collect()),
        other => Err(format!("Unsupported GIFTI integer datatype {other}")),
    }
}

const MAX_GIFTI_XML_BYTES: usize = 256 * 1024 * 1024;

fn maybe_gunzip_xml(bytes: &[u8]) -> Result<String, String> {
    if bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b {
        let dec = flate2::read::GzDecoder::new(bytes);
        let mut limited = dec.take((MAX_GIFTI_XML_BYTES + 1) as u64);
        let mut out = String::new();
        limited
            .read_to_string(&mut out)
            .map_err(|e| format!("Invalid gzipped GIFTI: {e}"))?;
        if out.len() > MAX_GIFTI_XML_BYTES {
            return Err(format!(
                "Decompressed GIFTI exceeds safety limit ({MAX_GIFTI_XML_BYTES} bytes)"
            ));
        }
        Ok(out)
    } else {
        if bytes.len() > MAX_GIFTI_XML_BYTES {
            return Err(format!(
                "GIFTI input exceeds safety limit ({MAX_GIFTI_XML_BYTES} bytes)"
            ));
        }
        std::str::from_utf8(bytes)
            .map(|s| s.to_string())
            .map_err(|e| format!("Invalid UTF-8 GIFTI: {e}"))
    }
}

pub fn read_surface_gifti(bytes: &[u8]) -> Result<SurfaceMesh, String> {
    let xml_owned = maybe_gunzip_xml(bytes)?;
    let xml = xml_owned.as_str();
    let meta = parse_metadata(xml);
    let arrays = parse_data_arrays(xml)?;
    let mut points: Option<Vec<[f64; 3]>> = None;
    let mut faces: Option<Vec<[usize; 3]>> = None;
    for (intent, dtype, endian, column_major, raw) in arrays {
        let le = endian != "BigEndian";
        if intent == "NIFTI_INTENT_POINTSET" {
            let floats = bytes_to_f32(&raw, le);
            if !floats.len().is_multiple_of(3) {
                return Err(format!(
                    "GIFTI POINTSET length {} is not divisible by 3",
                    floats.len()
                ));
            }
            let n_pts = floats.len() / 3;
            let pts = if column_major {
                (0..n_pts)
                    .map(|i| {
                        [
                            floats[i] as f64,
                            floats[n_pts + i] as f64,
                            floats[2 * n_pts + i] as f64,
                        ]
                    })
                    .collect()
            } else {
                floats
                    .as_chunks::<3>()
                    .0
                    .iter()
                    .map(|c| [c[0] as f64, c[1] as f64, c[2] as f64])
                    .collect()
            };
            points = Some(pts);
        } else if intent == "NIFTI_INTENT_TRIANGLE" {
            let ints = bytes_to_i32(&raw, &dtype, le)?;
            if !ints.len().is_multiple_of(3) {
                return Err(format!(
                    "GIFTI TRIANGLE length {} is not divisible by 3",
                    ints.len()
                ));
            }
            let n_tri = ints.len() / 3;
            let mut tris = Vec::with_capacity(n_tri);
            if column_major {
                for i in 0..n_tri {
                    let c = [ints[i], ints[n_tri + i], ints[2 * n_tri + i]];
                    if c[0] < 0 || c[1] < 0 || c[2] < 0 {
                        return Err(format!("GIFTI TRIANGLE contains negative vertex index: {c:?}"));
                    }
                    tris.push([c[0] as usize, c[1] as usize, c[2] as usize]);
                }
            } else {
                for c in ints.as_chunks::<3>().0 {
                    if c[0] < 0 || c[1] < 0 || c[2] < 0 {
                        return Err(format!("GIFTI TRIANGLE contains negative vertex index: {c:?}"));
                    }
                    tris.push([c[0] as usize, c[1] as usize, c[2] as usize]);
                }
            }
            faces = Some(tris);
        }
    }
    let points = points.ok_or_else(|| "GIFTI surface missing POINTSET".to_string())?;
    let faces = faces.ok_or_else(|| "GIFTI surface missing TRIANGLE".to_string())?;
    let n_pts = points.len();
    for (fi, f) in faces.iter().enumerate() {
        if f[0] >= n_pts || f[1] >= n_pts || f[2] >= n_pts {
            return Err(format!(
                "GIFTI TRIANGLE face {fi} references out-of-range vertex {f:?} (n_points={n_pts})"
            ));
        }
    }
    Ok(SurfaceMesh {
        points,
        faces,
        metadata: meta,
    })
}

pub fn read_metric_gifti(bytes: &[u8]) -> Result<MetricGifti, String> {
    let xml_owned = maybe_gunzip_xml(bytes)?;
    let xml = xml_owned.as_str();
    let meta = parse_metadata(xml);
    let arrays = parse_data_arrays(xml)?;
    let (_, _, endian, _, raw) = arrays
        .into_iter()
        .next()
        .ok_or_else(|| "GIFTI metric has no DataArray".to_string())?;
    let le = endian != "BigEndian";
    Ok(MetricGifti {
        values: bytes_to_f32(&raw, le),
        metadata: meta,
    })
}

pub fn read_label_gifti(bytes: &[u8]) -> Result<LabelGifti, String> {
    let xml_owned = maybe_gunzip_xml(bytes)?;
    let xml = xml_owned.as_str();
    let meta = parse_metadata(xml);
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
                let key = extract_attr(tag, "Key")
                    .and_then(|s| s.parse::<i32>().ok())
                    .unwrap_or(0);
                let r = extract_attr(tag, "Red")
                    .and_then(|s| s.parse::<f32>().ok())
                    .unwrap_or(0.0);
                let g = extract_attr(tag, "Green")
                    .and_then(|s| s.parse::<f32>().ok())
                    .unwrap_or(0.0);
                let b = extract_attr(tag, "Blue")
                    .and_then(|s| s.parse::<f32>().ok())
                    .unwrap_or(0.0);
                let a = extract_attr(tag, "Alpha")
                    .and_then(|s| s.parse::<f32>().ok())
                    .unwrap_or(1.0);
                labels.push(GiftiLabelEntry {
                    key,
                    name: strip_cdata(body),
                    rgba: [r, g, b, a],
                });
            }
            cursor = &rest[end + 8..];
        }
    }
    let arrays = parse_data_arrays(xml)?;
    let (_, dtype, endian, _, raw) = arrays
        .into_iter()
        .next()
        .ok_or_else(|| "GIFTI label has no DataArray".to_string())?;
    let le = endian != "BigEndian";
    Ok(LabelGifti {
        values: bytes_to_i32(&raw, &dtype, le)?,
        labels,
        metadata: meta,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gifti_surface_and_label_round_trip() {
        let mut meta = BTreeMap::new();
        meta.insert("AnatomicalStructurePrimary".to_string(), "HippocampusLeft".to_string());
        let mesh = SurfaceMesh {
            points: vec![[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]],
            faces: vec![[0, 1, 2]],
            metadata: meta.clone(),
        };
        let bytes = write_surface_gifti(&mesh).unwrap();
        let read = read_surface_gifti(&bytes).unwrap();
        assert_eq!(read.points.len(), 3);
        assert_eq!(read.faces, vec![[0, 1, 2]]);
        assert_eq!(
            read.metadata.get("AnatomicalStructurePrimary").map(String::as_str),
            Some("HippocampusLeft")
        );

        let lbl = LabelGifti {
            values: vec![0, 1, 2],
            labels: vec![
                GiftiLabelEntry { key: 0, name: "BG".into(), rgba: [0.0, 0.0, 0.0, 0.0] },
                GiftiLabelEntry { key: 1, name: "Sub".into(), rgba: [1.0, 0.0, 0.0, 1.0] },
            ],
            metadata: meta,
        };
        let lbytes = write_label_gifti(&lbl).unwrap();
        let lread = read_label_gifti(&lbytes).unwrap();
        assert_eq!(lread.values, vec![0, 1, 2]);
        assert_eq!(lread.labels.len(), 2);
        assert_eq!(lread.labels[1].name, "Sub");
    }
}
