use std::io::Write;

use neurodesk_nifti::affine::{
    affine_from_mat4, mat4_from_affine, qform_from_header_clamped, ras_lps_flip, sform_affine,
};
use neurodesk_nifti::volume::{HeaderSpec, QformMode};
use neurodesk_nifti::{Nifti1Header, is_gzip};

pub use neurodesk_nifti::volume::ScalarType;

use crate::{Error, Grid, Mat4, Result};

#[derive(Clone, Debug)]
pub struct NiftiImage {
    pub grid: Grid,
    pub data: Vec<f32>,
    pub scalar_type: ScalarType,
}

#[derive(Clone, Debug)]
pub struct NiftiSeries {
    pub grid: Grid,
    /// Volumes are contiguous in NIfTI order.
    pub data: Vec<f32>,
    pub scalar_type: ScalarType,
    pub timepoints: usize,
    pub time_spacing: f32,
    /// NIfTI temporal unit bits (8 seconds, 16 milliseconds, 24 microseconds).
    pub time_units: u8,
}

#[derive(Clone, Debug)]
pub struct VectorField {
    pub grid: Grid,
    /// Interleaved x, y, z vectors in LPS millimetres for encoded warps; the
    /// SV registration keeps its internal velocity in fixed voxel units.
    pub data: Vec<[f32; 3]>,
}

#[derive(Clone)]
struct Header {
    little: bool,
    dims: [usize; 8],
    datatype: ScalarType,
    offset: usize,
    slope: f32,
    intercept: f32,
    grid: Grid,
    time_spacing: f32,
    time_units: u8,
}

fn voxel_count(dims: [usize; 3]) -> Result<usize> {
    dims.iter().try_fold(1_usize, |count, &dim| {
        count
            .checked_mul(dim)
            .ok_or_else(|| Error("NIfTI voxel count overflow".into()))
    })
}

fn unpack(bytes: &[u8]) -> Result<Vec<u8>> {
    if is_gzip(bytes) {
        #[cfg(feature = "gzip")]
        {
            neurodesk_nifti::gzip::decompress_owned(bytes)
                .map_err(|e| Error(format!("gzip read: {e}")))
        }
        #[cfg(not(feature = "gzip"))]
        {
            Err(Error("gzip NIfTI requires host-side decompression".into()))
        }
    } else {
        Ok(bytes.to_vec())
    }
}

fn parse_header(b: &[u8]) -> Result<Header> {
    if b.len() < 352 {
        return Err(Error("NIfTI-1 file is smaller than its header".into()));
    }
    let hdr = Nifti1Header::decode_checked(b)
        .map_err(|_| Error("expected a NIfTI-1 header (sizeof_hdr = 348)".into()))?;
    let mut dims = [1usize; 8];
    let ndim = hdr.dim[0];
    if !(3..=5).contains(&ndim) {
        return Err(Error(format!(
            "only 3-D NIfTI-1 images and 5-D vector fields are supported (got {ndim}-D)"
        )));
    }
    for (i, dim) in dims.iter_mut().enumerate().take(ndim as usize + 1) {
        let value = hdr.dim[i];
        if value <= 0 {
            return Err(Error("NIfTI header has a non-positive dimension".into()));
        }
        *dim = value as usize;
    }
    let datatype = ScalarType::from_code(hdr.datatype()).map_err(Error)?;
    if hdr.bitpix as usize != datatype.bytes() * 8 {
        return Err(Error("NIfTI datatype/bitpix mismatch".into()));
    }
    let offset = hdr.vox_offset.max(352.0) as usize;
    let slope = match hdr.scl_slope {
        x if x == 0.0 || !x.is_finite() => 1.0,
        x => x,
    };
    let intercept = match hdr.scl_inter {
        x if x.is_finite() => x,
        _ => 0.0,
    };
    let spacing = [
        hdr.pixdim[1].abs() as f64,
        hdr.pixdim[2].abs() as f64,
        hdr.pixdim[3].abs() as f64,
    ];
    if spacing
        .iter()
        .any(|value| !value.is_finite() || *value <= 0.0)
    {
        return Err(Error(
            "NIfTI voxel spacing must be positive and finite".into(),
        ));
    }
    let qform = if hdr.qform_code > 0 {
        Mat4(mat4_from_affine(&qform_from_header_clamped(
            &hdr, true, false,
        )))
    } else {
        // nifti1_io's qto_xyz when no qform is present.
        Mat4([
            [spacing[0], 0.0, 0.0, 0.0],
            [0.0, spacing[1], 0.0, 0.0],
            [0.0, 0.0, spacing[2], 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ])
    };
    let sform = Mat4(mat4_from_affine(&sform_affine(&hdr.srow)));
    let ras = if hdr.sform_code > 0
        && itk_prefers_sform(sform, qform, hdr.sform_code, hdr.qform_code)
    {
        sform
    } else if hdr.sform_code > 0 && hdr.qform_code == 0 {
        // ITK throws here too; the diagonal fallback would drop the origin and the
        // left-right flip of a sheared (e.g. gantry-tilted CT) sform.
        return Err(Error(
            "NIfTI sform is not orthonormal (sheared) and there is no qform; resample it to an orthogonal grid".into(),
        ));
    } else {
        #[cfg(not(target_arch = "wasm32"))]
        if hdr.sform_code > 0 && hdr.qform_code > 0 {
            eprintln!(
                "Warning: NIfTI sform differs from qform or is sheared. Greedy is using qform per ITK. Check alignment and reconcile the transforms before registration."
            );
        }
        qform
    };
    if ras.0.iter().flatten().any(|value| !value.is_finite()) {
        return Err(Error(
            "NIfTI spatial transform contains non-finite values".into(),
        ));
    }
    // ITK keeps only the direction cosines of the chosen matrix; spacing
    // always comes from pixdim. Real sforms carry scale rounding, so this is
    // observable at the 1e-6 level.
    let mut lps = ras.0;
    for c in 0..3 {
        let norm = (0..3).map(|r| lps[r][c] * lps[r][c]).sum::<f64>().sqrt();
        if norm == 0.0 {
            return Err(Error("NIfTI header has a zero direction column".into()));
        }
        for row in lps.iter_mut().take(3) {
            row[c] *= spacing[c] / norm;
        }
    }
    lps = ras_lps_flip(&lps);
    let spatial_scale = hdr.spatial_unit_scale();
    for row in lps.iter_mut().take(3) {
        for value in row {
            *value *= spatial_scale;
        }
    }
    Ok(Header {
        little: hdr.is_little_endian(),
        dims,
        datatype,
        offset,
        slope,
        intercept,
        grid: Grid {
            dims: [dims[1], dims[2], dims[3]],
            lps_from_voxel: Mat4(lps),
        },
        time_spacing: if hdr.pixdim[4].is_finite() && hdr.pixdim[4] != 0.0 {
            hdr.pixdim[4].abs()
        } else {
            1.0
        },
        time_units: hdr.xyzt_units & 0x38,
    })
}

/// ITK 5.3+ (`itkNiftiImageIO::SetImageIOOrientationFromNIfTI`): the sform
/// wins when it equals the qform, or when it is orthonormal and either the
/// qform is absent, the sform is scanner-anatomical, or both forms agree
/// within 1e-4. Otherwise the qform wins.
fn itk_prefers_sform(sform: Mat4, qform: Mat4, sform_code: i16, qform_code: i16) -> bool {
    let close = |a: f64, b: f64, tol: f64| (a - b).abs() <= tol;
    let linear_equal =
        |tol: f64| (0..3).all(|r| (0..3).all(|c| close(sform.0[r][c], qform.0[r][c], tol)));
    let offset_equal = |tol: f64| (0..3).all(|r| close(sform.0[r][3], qform.0[r][3], tol));
    let offset_l1 = (0..3)
        .map(|r| (sform.0[r][3] - qform.0[r][3]).abs())
        .sum::<f64>();
    if linear_equal(1e-5) && offset_l1 <= 1e-7 {
        return true;
    }
    let column_norms = |m: Mat4| -> [f64; 3] {
        std::array::from_fn(|c| (0..3).map(|r| m.0[r][c] * m.0[r][c]).sum::<f64>().sqrt())
    };
    let normalized = |m: Mat4| -> [[f64; 3]; 3] {
        let norms = column_norms(m);
        std::array::from_fn(|r| std::array::from_fn(|c| m.0[r][c] / norms[c]))
    };
    let s = normalized(sform);
    let orthonormal = (0..3).all(|i| {
        (0..3).all(|j| {
            let dot = (0..3).map(|k| s[i][k] * s[j][k]).sum::<f64>();
            close(dot, if i == j { 1.0 } else { 0.0 }, 1e-4)
        })
    });
    if !orthonormal {
        return false;
    }
    if qform_code == 0 || sform_code == 1 {
        return true;
    }
    // ponytail: ITK compares SVD factors here; for orthonormal-times-scale
    // matrices that is the same as comparing rotations, scales, and offsets.
    let q = normalized(qform);
    let (sn, qn) = (column_norms(sform), column_norms(qform));
    (0..3).all(|r| (0..3).all(|c| close(s[r][c], q[r][c], 1e-4)))
        && (0..3).all(|c| close(sn[c], qn[c], 1e-4))
        && offset_equal(1e-4)
}

fn decode_scalars(raw: &[u8], h: &Header, count: usize) -> Result<Vec<f32>> {
    let width = h.datatype.bytes();
    let bytes = count
        .checked_mul(width)
        .ok_or_else(|| Error("NIfTI data size overflow".into()))?;
    let end = h
        .offset
        .checked_add(bytes)
        .ok_or_else(|| Error("NIfTI data size overflow".into()))?;
    if raw.len() < end {
        return Err(Error("NIfTI image data are truncated".into()));
    }
    let mut data = Vec::with_capacity(count);
    for chunk in raw[h.offset..end].chunks_exact(width) {
        data.push(h.datatype.decode_f32(chunk, h.little) * h.slope + h.intercept);
    }
    // Greedy derives masks from NaN voxels; v1 has no masks, so fail early
    // instead of letting NaN spread through the pyramid and the metrics.
    if data.iter().any(|value| !value.is_finite()) {
        return Err(Error(
            "NIfTI image contains non-finite voxels; masks are not supported".into(),
        ));
    }
    Ok(data)
}

fn decoded_scalar_type(h: &Header) -> ScalarType {
    if (h.slope != 1.0 || h.intercept != 0.0)
        && !matches!(h.datatype, ScalarType::F32 | ScalarType::F64)
    {
        ScalarType::F32
    } else {
        h.datatype
    }
}

pub fn decode_image(bytes: &[u8]) -> Result<NiftiImage> {
    let raw = unpack(bytes)?;
    let h = parse_header(&raw)?;
    if h.dims[0] != 3 && h.dims[4..].iter().any(|&d| d != 1) {
        return Err(Error("expected a scalar 3-D NIfTI image".into()));
    }
    let data = decode_scalars(&raw, &h, voxel_count(h.grid.dims)?)?;
    let scalar_type = decoded_scalar_type(&h);
    Ok(NiftiImage {
        grid: h.grid,
        data,
        scalar_type,
    })
}

pub fn decode_series(bytes: &[u8]) -> Result<NiftiSeries> {
    let raw = unpack(bytes)?;
    let h = parse_header(&raw)?;
    if !matches!(h.dims[0], 3 | 4) || h.dims[5..].iter().any(|&d| d != 1) {
        return Err(Error("expected a scalar 3-D or 4-D NIfTI image".into()));
    }
    let spatial = voxel_count(h.grid.dims)?;
    let timepoints = if h.dims[0] == 4 { h.dims[4] } else { 1 };
    let count = spatial
        .checked_mul(timepoints)
        .ok_or_else(|| Error("NIfTI voxel count overflow".into()))?;
    let data = decode_scalars(&raw, &h, count)?;
    let scalar_type = decoded_scalar_type(&h);
    Ok(NiftiSeries {
        grid: h.grid,
        data,
        scalar_type,
        timepoints,
        time_spacing: h.time_spacing,
        time_units: h.time_units,
    })
}

pub fn decode_vector_field(bytes: &[u8]) -> Result<VectorField> {
    let raw = unpack(bytes)?;
    let h = parse_header(&raw)?;
    if h.dims[0] != 5 || h.dims[4] != 1 || h.dims[5] != 3 {
        return Err(Error(
            "expected a NIfTI-1 5-D displacement field with dim[4]=1, dim[5]=3".into(),
        ));
    }
    let count = voxel_count(h.grid.dims)?;
    let width = h.datatype.bytes();
    let bytes = count
        .checked_mul(3)
        .and_then(|count| count.checked_mul(width))
        .ok_or_else(|| Error("NIfTI data size overflow".into()))?;
    let end = h
        .offset
        .checked_add(bytes)
        .ok_or_else(|| Error("NIfTI vector data size overflow".into()))?;
    if raw.len() < end {
        return Err(Error("NIfTI vector field data are truncated".into()));
    }
    let mut data = vec![[0.0; 3]; count];
    for c in 0..3 {
        for (i, value) in data.iter_mut().enumerate() {
            let at = h.offset + (c * count + i) * width;
            value[c] =
                h.datatype.decode_f32(&raw[at..at + width], h.little) * h.slope + h.intercept;
        }
    }
    if data.iter().flatten().any(|value| !value.is_finite()) {
        return Err(Error(
            "NIfTI vector field contains non-finite values".into(),
        ));
    }
    Ok(VectorField { grid: h.grid, data })
}

fn header(
    grid: &Grid,
    kind: ScalarType,
    components: usize,
    timepoints: usize,
    time_spacing: f32,
    time_units: u8,
) -> Result<Vec<u8>> {
    if grid.dims.iter().any(|&d| d == 0 || d > i16::MAX as usize) {
        return Err(Error("NIfTI dimensions must be in 1..=32767".into()));
    }
    if timepoints == 0 || timepoints > i16::MAX as usize {
        return Err(Error("NIfTI timepoints must be in 1..=32767".into()));
    }
    let dims_vec: Vec<usize> = if components == 3 {
        vec![grid.dims[0], grid.dims[1], grid.dims[2], 1, 3]
    } else if timepoints > 1 {
        vec![grid.dims[0], grid.dims[1], grid.dims[2], timepoints]
    } else {
        vec![grid.dims[0], grid.dims[1], grid.dims[2]]
    };
    let ras = affine_from_mat4(&ras_lps_flip(&grid.lps_from_voxel.0));
    let mut spec = HeaderSpec::new(&dims_vec, kind, ras);
    spec.time_spacing = time_spacing;
    spec.trailing_pixdim = 0.0;
    spec.xyzt_units = 2 | (time_units & 0x38);
    spec.sform_code = 1;
    spec.qform = QformMode::None;
    spec.intent_code = if components == 3 { 1007 } else { 0 };
    spec.encode().map(|h| h.to_vec()).map_err(Error)
}

pub fn write_scalars(
    out: &mut (impl Write + ?Sized),
    values: &[f32],
    kind: ScalarType,
) -> Result<()> {
    if values.iter().any(|value| !value.is_finite()) {
        return Err(Error("NIfTI image contains non-finite voxels".into()));
    }
    for &value in values {
        kind.write_f32(out, value)
            .map_err(|error| Error(format!("NIfTI write: {error}")))?;
    }
    Ok(())
}

fn maybe_gzip(raw: Vec<u8>, gzip: bool) -> Result<Vec<u8>> {
    if !gzip {
        return Ok(raw);
    }
    #[cfg(feature = "gzip")]
    {
        neurodesk_nifti::gzip::compress(&raw).map_err(Error)
    }
    #[cfg(not(feature = "gzip"))]
    {
        let _ = raw;
        Err(Error("gzip NIfTI requires host-side compression".into()))
    }
}

pub fn encode_image(image: &NiftiImage, gzip: bool) -> Result<Vec<u8>> {
    if image.data.len() != voxel_count(image.grid.dims)? {
        return Err(Error("image data do not match grid dimensions".into()));
    }
    let mut raw = header(&image.grid, image.scalar_type, 1, 1, 1.0, 8)?;
    write_scalars(&mut raw, &image.data, image.scalar_type)?;
    maybe_gzip(raw, gzip)
}

pub fn encode_series_header(series: &NiftiSeries) -> Result<Vec<u8>> {
    header(
        &series.grid,
        series.scalar_type,
        1,
        series.timepoints,
        series.time_spacing,
        series.time_units,
    )
}

pub fn encode_series(series: &NiftiSeries, gzip: bool) -> Result<Vec<u8>> {
    let count = voxel_count(series.grid.dims)?
        .checked_mul(series.timepoints)
        .ok_or_else(|| Error("NIfTI voxel count overflow".into()))?;
    if series.data.len() != count {
        return Err(Error("series data do not match grid dimensions".into()));
    }
    let mut raw = encode_series_header(series)?;
    write_scalars(&mut raw, &series.data, series.scalar_type)?;
    maybe_gzip(raw, gzip)
}

/// Greedy's default `-wp` saved warp quantization in voxels (`0.0` disables quantization).
pub const DEFAULT_WARP_PRECISION: f64 = 0.1;

fn quantized_warp_vectors(field: &VectorField, precision: f64) -> Result<Vec<[f32; 3]>> {
    if !precision.is_finite() || precision < 0.0 {
        return Err(Error(
            "warp precision must be finite and non-negative".into(),
        ));
    }
    if precision == 0.0 {
        return Ok(field.data.clone());
    }
    let inverse = field.grid.lps_from_voxel.inverse()?;
    let voxel_origin = inverse.apply([0.0; 3]);
    let lps_origin = field.grid.lps_from_voxel.apply([0.0; 3]);
    Ok(field
        .data
        .iter()
        .map(|value| {
            let voxel = inverse.apply(value.map(f64::from));
            let voxel = std::array::from_fn(|axis| {
                ((voxel[axis] - voxel_origin[axis]) / precision + 0.5).floor() * precision
            });
            std::array::from_fn(|axis| {
                (field.grid.lps_from_voxel.apply(voxel)[axis] - lps_origin[axis]) as f32
            })
        })
        .collect())
}

pub fn encode_vector_field(field: &VectorField, gzip: bool) -> Result<Vec<u8>> {
    encode_vector_field_with_precision(field, gzip, DEFAULT_WARP_PRECISION)
}

pub fn encode_vector_field_with_precision(
    field: &VectorField,
    gzip: bool,
    precision: f64,
) -> Result<Vec<u8>> {
    if field.data.len() != voxel_count(field.grid.dims)? {
        return Err(Error(
            "vector field data do not match grid dimensions".into(),
        ));
    }
    if field.data.iter().flatten().any(|value| !value.is_finite()) {
        return Err(Error(
            "NIfTI vector field contains non-finite values".into(),
        ));
    }
    let mut raw = header(&field.grid, ScalarType::F32, 3, 1, 1.0, 8)?;
    let data = quantized_warp_vectors(field, precision)?;
    for c in 0..3 {
        for value in &data {
            raw.extend_from_slice(&value[c].to_le_bytes());
        }
    }
    maybe_gzip(raw, gzip)
}
