//! GIFTI reader and writer, backed by `neurodesk-gifti`.
//!
//! Reads every encoding (`ASCII`, `Base64Binary`, `GZipBase64Binary`, both zlib and gzip
//! framing; `ExternalFileBinary` is refused), `NIFTI_TYPE_FLOAT32`, `INT32` and `UINT8`,
//! both endians, any number of DataArrays, and `ColumnMajorOrder` or `RowMajorOrder` for
//! 2-D arrays. The writer produces what SPM's `gifti/save` writes for `samsrf_export_giis`:
//! one float32 DataArray, `GZipBase64Binary` (zlib), `RowMajorOrder`, little-endian.

use crate::error::{Error, Result};
use crate::surface::{Faces, Surface};
use crate::timeseries::RawRun;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DataType {
    Float32,
    Int32,
    Uint8,
}

/// One `<DataArray>`, decoded. `data` is f64 in the file's own element order after
/// resolving the indexing order to column-major for 2-D arrays (MATLAB's layout).
#[derive(Debug, Clone, PartialEq)]
pub struct DataArray {
    pub intent: String,
    pub data_type: DataType,
    pub dims: Vec<usize>,
    pub data: Vec<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Gifti {
    pub arrays: Vec<DataArray>,
}

fn format_error(message: impl Into<String>) -> Error {
    Error::format("GIFTI", message)
}

fn in_array(index: usize, error: Error) -> Error {
    match error {
        Error::Format { format, message } => Error::Format {
            format,
            message: format!("DataArray {index}: {message}"),
        },
        other => other,
    }
}

fn map_data_type(dt: neurodesk_gifti::DataType) -> Result<DataType> {
    match dt {
        neurodesk_gifti::DataType::Float32 => Ok(DataType::Float32),
        neurodesk_gifti::DataType::Int32 => Ok(DataType::Int32),
        neurodesk_gifti::DataType::Uint8 => Ok(DataType::Uint8),
        neurodesk_gifti::DataType::Int16 => Err(format_error("unsupported DataType NIFTI_TYPE_INT16")),
    }
}

/// Parses a whole GIFTI file.
pub fn read(bytes: &[u8]) -> Result<Gifti> {
    let raw_arrays = neurodesk_gifti::scan(bytes).map_err(format_error)?;
    let arrays = raw_arrays
        .iter()
        .enumerate()
        .map(|(index, raw)| {
            let header = neurodesk_gifti::ArrayHeader::parse(raw.attributes)
                .map_err(|e| in_array(index, format_error(e)))?;
            let data_type = map_data_type(header.data_type).map_err(|e| in_array(index, e))?;
            let data = header
                .decode_f64(raw.data)
                .map_err(|e| in_array(index, format_error(e)))?;
            Ok(DataArray {
                intent: header.intent,
                data_type,
                dims: header.dims,
                data,
            })
        })
        .collect::<Result<Vec<DataArray>>>()?;
    Ok(Gifti { arrays })
}

/// Reads a functional run: every DataArray is one volume over all vertices (the
/// `NIFTI_INTENT_TIME_SERIES` layout mri_vol2surf writes). Arrays are decoded one at a
/// time and scattered into the vertex-major `RawRun`, so the peak allocation is the run
/// plus one array.
///
/// A 2-D array counts as one volume per column (`vertices x volumes`), as SPM's
/// `gifti(...).cdata` presents it, so a run stored as one matrix reads the same.
pub fn read_run(bytes: &[u8]) -> Result<RawRun> {
    let raws = neurodesk_gifti::scan(bytes).map_err(format_error)?;
    let headers = raws
        .iter()
        .enumerate()
        .map(|(index, raw)| {
            let header = neurodesk_gifti::ArrayHeader::parse(raw.attributes)
                .map_err(|e| in_array(index, format_error(e)))?;
            map_data_type(header.data_type).map_err(|e| in_array(index, e))?;
            Ok(header)
        })
        .collect::<Result<Vec<neurodesk_gifti::ArrayHeader>>>()?;
    let Some(first) = headers.first() else {
        return Err(format_error("file has no DataArray"));
    };
    let vertices = first.dims[0];
    if vertices == 0 {
        return Err(format_error("DataArray 0 has no vertices"));
    }
    let mut volumes = 0;
    for (index, header) in headers.iter().enumerate() {
        if header.dims[0] != vertices {
            return Err(format_error(format!(
                "DataArray {index} has {} vertices but DataArray 0 has {vertices}",
                header.dims[0]
            )));
        }
        volumes += header.dims[1..].iter().product::<usize>();
    }
    let mut data = vec![0f32; vertices * volumes];
    let mut volume = 0;
    for (index, (raw, header)) in raws.iter().zip(&headers).enumerate() {
        let values = header
            .decode_f64(raw.data)
            .map_err(|e| in_array(index, format_error(e)))?;
        for column in values.chunks_exact(vertices) {
            for (vertex, value) in column.iter().enumerate() {
                data[vertex * volumes + volume] = *value as f32;
            }
            volume += 1;
        }
    }
    Ok(RawRun {
        volumes,
        vertices,
        data,
    })
}

/// Reads a mesh: the `NIFTI_INTENT_POINTSET` and `NIFTI_INTENT_TRIANGLE` arrays.
pub fn read_surface(bytes: &[u8]) -> Result<Surface> {
    let gifti = read(bytes)?;
    let find = |intent: &str| {
        gifti
            .arrays
            .iter()
            .find(|array| array.intent == intent)
            .ok_or_else(|| format_error(format!("surface has no {intent} DataArray")))
    };
    let points = find("NIFTI_INTENT_POINTSET")?;
    let triangles = find("NIFTI_INTENT_TRIANGLE")?;
    let vertices = columns3(points, "NIFTI_INTENT_POINTSET")?;
    let faces = columns3(triangles, "NIFTI_INTENT_TRIANGLE")?
        .into_iter()
        .map(|face| {
            let mut indices = [0u32; 3];
            for (slot, value) in indices.iter_mut().zip(face) {
                if value < 0.0 || value >= vertices.len() as f64 || value.fract() != 0.0 {
                    return Err(format_error(format!(
                        "triangle index {value} is not a vertex of a {}-vertex mesh",
                        vertices.len()
                    )));
                }
                *slot = value as u32;
            }
            Ok(indices)
        })
        .collect::<Result<Vec<[u32; 3]>>>()?;
    Ok(Surface {
        vertices,
        faces: Faces::Triangles(faces),
    })
}

/// Rows of an `n x 3` array stored column-major.
fn columns3(array: &DataArray, intent: &str) -> Result<Vec<[f64; 3]>> {
    if array.dims.len() != 2 || array.dims[1] != 3 {
        return Err(format_error(format!(
            "{intent} array must be n x 3, not {:?}",
            array.dims
        )));
    }
    let rows = array.dims[0];
    Ok((0..rows)
        .map(|row| [array.data[row], array.data[row + rows], array.data[row + 2 * rows]])
        .collect())
}

/// Writes one per-vertex map as `samsrf_export_giis` does (float32, zlib-compressed
/// base64, `RowMajorOrder`). A NaN is written as MATLAB's single NaN, `0xFFC00000`
/// (`mapset::MATLAB_NAN` in single), which a float cast need not preserve.
pub fn write_map(values: &[f64]) -> Vec<u8> {
    neurodesk_gifti::write_map(values)
}

/// Inflates zlib or gzip framing (detected by the gzip magic `1f 8b`), refusing output
/// longer than `limit` bytes.
pub(crate) fn inflate(bytes: &[u8], limit: usize) -> std::result::Result<Vec<u8>, String> {
    neurodesk_gifti::inflate(bytes, limit)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;

    fn document(arrays: &[String]) -> Vec<u8> {
        let mut xml = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE GIFTI SYSTEM \"gifti.dtd\">\n");
        xml.push_str(&format!("<GIFTI Version=\"1.0\" NumberOfDataArrays=\"{}\">\n", arrays.len()));
        xml.push_str("<MetaData><MD><Name><![CDATA[note]]></Name><Value><![CDATA[<Data>not data</Data>]]></Value></MD></MetaData>\n");
        xml.push_str("<!-- <DataArray> in a comment is not an array -->\n<LabelTable/>\n");
        for array in arrays {
            xml.push_str(array);
        }
        xml.push_str("</GIFTI>\n");
        xml.into_bytes()
    }

    fn array(attributes: &str, data: &str) -> String {
        format!("<DataArray {attributes}>\n<MetaData/>\n<Data>{data}</Data>\n</DataArray>\n")
    }

    fn float32_bytes(values: &[f32], big: bool) -> Vec<u8> {
        values
            .iter()
            .flat_map(|value| if big { value.to_be_bytes() } else { value.to_le_bytes() })
            .collect()
    }

    fn gzip(bytes: &[u8]) -> Vec<u8> {
        let mut framed = vec![0x1f, 0x8b, 8, 0x08, 0, 0, 0, 0, 0, 3];
        framed.extend_from_slice(b"name.raw\0");
        framed.extend(miniz_oxide::deflate::compress_to_vec(bytes, 6));
        framed.extend_from_slice(&[0; 8]);
        framed
    }

    #[test]
    fn surface_from_ascii_triangles_and_big_endian_base64_points() {
        let points = [0.5f32, -1.25, 3.0, 10.0, 20.0, 30.0, 7.0, 8.0, 9.0];
        let encoded = STANDARD.encode(float32_bytes(&points, true));
        let wrapped = format!("\n  {}\n  {}\n", &encoded[..10], &encoded[10..]);
        let bytes = document(&[
            array(
                "Encoding='Base64Binary' Endian=\"BigEndian\" Dim1=\"3\" Dim0=\"3\" Dimensionality=\"2\"\n ArrayIndexingOrder=\"RowMajorOrder\" DataType=\"NIFTI_TYPE_FLOAT32\" Intent=\"NIFTI_INTENT_POINTSET\"",
                &wrapped,
            ),
            array(
                "Intent=\"NIFTI_INTENT_TRIANGLE\" DataType=\"NIFTI_TYPE_INT32\" ArrayIndexingOrder=\"ColumnMajorOrder\" Dimensionality=\"2\" Dim0=\"2\" Dim1=\"3\" Encoding=\"ASCII\" Endian=\"LittleEndian\"",
                "0 2\n1 1\n2 0",
            ),
        ]);
        let surface = read_surface(&bytes).expect("valid surface");
        assert_eq!(surface.vertices, vec![[0.5, -1.25, 3.0], [10.0, 20.0, 30.0], [7.0, 8.0, 9.0]]);
        assert_eq!(surface.faces, Faces::Triangles(vec![[0, 1, 2], [2, 1, 0]]));
        let gifti = read(&bytes).expect("valid GIFTI");
        assert_eq!(gifti.arrays[0].dims, [3, 3]);
        assert_eq!(gifti.arrays[0].data[..3], [0.5, 10.0, 7.0]);
        assert_eq!(gifti.arrays[1].data_type, DataType::Int32);
    }

    #[test]
    fn run_scatters_volumes_vertex_major_from_zlib_gzip_and_matrix_arrays() {
        let attributes = "Intent=\"NIFTI_INTENT_TIME_SERIES\" DataType=\"NIFTI_TYPE_FLOAT32\" Dimensionality=\"1\" Dim0=\"4\" Encoding=\"GZipBase64Binary\" Endian=\"LittleEndian\"";
        let volume = |t: f32| [t, t + 0.25, t + 0.5, -t];
        let zlib = STANDARD.encode(miniz_oxide::deflate::compress_to_vec_zlib(&float32_bytes(&volume(1.0), false), 6));
        let gzipped = STANDARD.encode(gzip(&float32_bytes(&volume(2.0), false)));
        let cdata = format!("<![CDATA[{}]]>", STANDARD.encode(miniz_oxide::deflate::compress_to_vec_zlib(&float32_bytes(&volume(3.0), false), 6)));
        let bytes = document(&[array(attributes, &zlib), array(attributes, &gzipped), array(attributes, &cdata)]);
        let run = read_run(&bytes).expect("valid run");
        assert_eq!((run.volumes, run.vertices), (3, 4));
        assert_eq!(run.course(0), [1.0, 2.0, 3.0]);
        assert_eq!(run.course(1), [1.25, 2.25, 3.25]);
        assert_eq!(run.course(3), [-1.0, -2.0, -3.0]);

        let matrix: Vec<f32> = [volume(1.0), volume(2.0), volume(3.0)].concat();
        let column_major = array(
            "DataType=\"NIFTI_TYPE_FLOAT32\" Dimensionality=\"2\" Dim0=\"4\" Dim1=\"3\" ArrayIndexingOrder=\"ColumnMajorOrder\" Encoding=\"Base64Binary\"",
            &STANDARD.encode(float32_bytes(&matrix, false)),
        );
        assert_eq!(read_run(&document(&[column_major])).expect("valid matrix run"), run);
    }

    #[test]
    fn refuses_mismatched_external_and_truncated_arrays() {
        let one = "DataType=\"NIFTI_TYPE_UINT8\" Dimensionality=\"1\" Dim0=\"2\" Encoding=\"ASCII\"";
        let two = "DataType=\"NIFTI_TYPE_UINT8\" Dimensionality=\"1\" Dim0=\"3\" Encoding=\"ASCII\"";
        let mismatched = read_run(&document(&[array(one, "1 2"), array(two, "1 2 3")]));
        assert!(matches!(mismatched, Err(Error::Format { message, .. }) if message.contains("DataArray 1 has 3 vertices")));
        let short = read(&document(&[array(two, "1 2")]));
        assert!(matches!(short, Err(Error::Format { message, .. }) if message.contains("2 values")));
        let external = "DataType=\"NIFTI_TYPE_UINT8\" Dimensionality=\"1\" Dim0=\"2\" Encoding=\"ExternalFileBinary\"";
        let refused = read(&document(&[array(external, "")]));
        assert!(matches!(refused, Err(Error::Format { message, .. }) if message.contains("ExternalFileBinary")));
        let bytes = document(&[array(one, "1 2")]);
        assert!(read(&bytes[..bytes.len() - 30]).is_err());
        assert!(read_run(&document(&[])).is_err());
    }

    #[test]
    fn written_map_reads_back_as_float32() {
        let values = [0.1, -2.5, 1e-40, 123456.789, 0.0];
        let bytes = write_map(&values);
        let text = String::from_utf8(bytes.clone()).expect("UTF-8 XML");
        assert!(text.starts_with("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE GIFTI SYSTEM"));
        assert!(text.contains("<GIFTI Version=\"1.0\"  NumberOfDataArrays=\"1\">"));
        let gifti = read(&bytes).expect("written map parses");
        assert_eq!(gifti.arrays.len(), 1);
        let array = &gifti.arrays[0];
        assert_eq!((array.intent.as_str(), array.data_type, array.dims.as_slice()), ("NIFTI_INTENT_NONE", DataType::Float32, &[5][..]));
        let expected: Vec<f64> = values.iter().map(|value| *value as f32 as f64).collect();
        assert_eq!(array.data, expected);
    }

    fn example(path: &str) -> Option<Vec<u8>> {
        let Ok(directory) = std::env::var("SAMSRF_EXAMPLE_DIR") else {
            println!("skipped: SAMSRF_EXAMPLE_DIR unset");
            return None;
        };
        Some(std::fs::read(std::path::Path::new(&directory).join(path)).expect("example file"))
    }

    /// `nibabel.load` on X001 `func/lh_uBars1.gii`: `img.darrays[t].data[v]` as f32 bits.
    #[test]
    fn example_run_matches_nibabel() {
        let Some(bytes) = example("func/lh_uBars1.gii") else { return };
        let run = read_run(&bytes).expect("lh_uBars1.gii reads");
        assert_eq!((run.volumes, run.vertices), (250, 134260));
        let samples = [
            (0, 0, 0x4541b6c1u32),
            (1, 0, 0x4541b374),
            (12345, 7, 0x455c297e),
            (134259, 249, 0x0),
            (67130, 125, 0x4577fd2b),
            (100000, 42, 0x457d91aa),
        ];
        for (vertex, volume, bits) in samples {
            assert_eq!(run.course(vertex)[volume].to_bits(), bits, "vertex {vertex} volume {volume}");
        }
        let first: f64 = (0..run.vertices).map(|vertex| run.course(vertex)[0] as f64).sum();
        assert!((first - 406630304.01482016).abs() < 1e-3, "volume 0 sum {first}");
    }

    /// `nibabel.load` on X001 `benson/lh_benson.gii`: three float32 TIME_SERIES arrays.
    #[test]
    fn example_benson_matches_nibabel() {
        let Some(bytes) = example("benson/lh_benson.gii") else { return };
        let gifti = read(&bytes).expect("lh_benson.gii reads");
        assert_eq!(gifti.arrays.len(), 3);
        let firsts = [[172.2421f32, 168.83913, 173.67378], [1.1579015, 1.0612755, 1.0873103], [-1.0, -1.0, -1.0]];
        let sums = [1460198.1363985396, 196451.9393994268, -164.121513530612];
        for ((array, first), sum) in gifti.arrays.iter().zip(firsts).zip(sums) {
            assert_eq!((array.intent.as_str(), array.dims.as_slice()), ("NIFTI_INTENT_TIME_SERIES", &[134260][..]));
            let head: Vec<f32> = array.data[..3].iter().map(|value| *value as f32).collect();
            assert_eq!(head, first);
            let total: f64 = array.data.iter().sum();
            assert!((total - sum).abs() < 1e-6 * sum.abs().max(1.0), "sum {total} != {sum}");
        }
    }
}
