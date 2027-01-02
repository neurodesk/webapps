use neurodesk_nifti::affine::{
    affine_from_mat4, column_spacing_mat4, det3_mat4, mat4_from_affine, MAT4_IDENTITY,
};
use neurodesk_nifti::volume::{resolve_ras_affine, HeaderSpec, QformMode, ScalarType};
use neurodesk_nifti::Nifti1Header;

pub use neurodesk_nifti::affine::{mat4_apply, mat4_invert_affine as mat4_invert, mat4_mul, Mat4};

/// Scalar 3D NIfTI volume stored in Fortran (x-fastest: x + nx*(y + ny*z)) order.
#[derive(Clone, Debug)]
pub struct Volume {
    pub dims: [usize; 3],
    pub affine: Mat4,
    pub data: Vec<f32>,
}

/// 3D vector field (e.g., 3D displacement warp stored as NIfTI 5D [nx, ny, nz, 1, 3] or [nx, ny, nz, 3]).
#[derive(Clone, Debug)]
pub struct VectorField3D {
    pub dims: [usize; 3],
    pub affine: Mat4,
    /// Interleaved [dx, dy, dz] per voxel in x-fastest order (len = 3 * nx * ny * nz).
    pub data: Vec<f32>,
}

/// 2D vector field (e.g., 2D ANTs SyN warp [nx, ny, 1, 1, 2]).
#[derive(Clone, Debug)]
pub struct VectorField2D {
    pub dims: [usize; 2],
    pub affine: Mat4,
    /// Interleaved [dx, dy] per pixel in x-fastest order (len = 2 * nx * ny).
    pub data: Vec<f32>,
}

pub fn mat4_identity() -> Mat4 {
    MAT4_IDENTITY
}

impl Volume {
    pub fn zeros(dims: [usize; 3], affine: Mat4) -> Self {
        let len = dims[0] * dims[1] * dims[2];
        Self {
            dims,
            affine,
            data: vec![0.0; len],
        }
    }

    #[inline]
    pub fn idx(&self, x: usize, y: usize, z: usize) -> usize {
        x + self.dims[0] * (y + self.dims[1] * z)
    }

    #[inline]
    pub fn get(&self, x: usize, y: usize, z: usize) -> f32 {
        self.data[self.idx(x, y, z)]
    }

    #[inline]
    pub fn set(&mut self, x: usize, y: usize, z: usize, v: f32) {
        let i = self.idx(x, y, z);
        self.data[i] = v;
    }

    pub fn spacing(&self) -> [f64; 3] {
        column_spacing_mat4(&self.affine)
    }

    pub fn voxel_volume(&self) -> f64 {
        det3_mat4(&self.affine).abs()
    }

    pub fn sample_trilinear(&self, x: f64, y: f64, z: f64, outside: f32) -> f32 {
        let [nx, ny, nz] = self.dims;
        if x < 0.0
            || y < 0.0
            || z < 0.0
            || x > (nx as f64 - 1.0)
            || y > (ny as f64 - 1.0)
            || z > (nz as f64 - 1.0)
        {
            return outside;
        }
        let x0 = x.floor() as usize;
        let y0 = y.floor() as usize;
        let z0 = z.floor() as usize;
        let x1 = (x0 + 1).min(nx - 1);
        let y1 = (y0 + 1).min(ny - 1);
        let z1 = (z0 + 1).min(nz - 1);
        let fx = (x - x0 as f64) as f32;
        let fy = (y - y0 as f64) as f32;
        let fz = (z - z0 as f64) as f32;
        let c000 = self.get(x0, y0, z0);
        let c100 = self.get(x1, y0, z0);
        let c010 = self.get(x0, y1, z0);
        let c110 = self.get(x1, y1, z0);
        let c001 = self.get(x0, y0, z1);
        let c101 = self.get(x1, y0, z1);
        let c011 = self.get(x0, y1, z1);
        let c111 = self.get(x1, y1, z1);
        let c00 = c000 * (1.0 - fx) + c100 * fx;
        let c10 = c010 * (1.0 - fx) + c110 * fx;
        let c01 = c001 * (1.0 - fx) + c101 * fx;
        let c11 = c011 * (1.0 - fx) + c111 * fx;
        let c0 = c00 * (1.0 - fy) + c10 * fy;
        let c1 = c01 * (1.0 - fy) + c11 * fy;
        c0 * (1.0 - fz) + c1 * fz
    }

    pub fn sample_trilinear_clamped(&self, x: f64, y: f64, z: f64) -> f32 {
        let [nx, ny, nz] = self.dims;
        let cx = x.clamp(0.0, (nx.saturating_sub(1)) as f64);
        let cy = y.clamp(0.0, (ny.saturating_sub(1)) as f64);
        let cz = z.clamp(0.0, (nz.saturating_sub(1)) as f64);
        self.sample_trilinear(cx, cy, cz, 0.0)
    }

    pub fn sample_nearest(&self, x: f64, y: f64, z: f64, outside: f32) -> f32 {
        let xi = x.round() as isize;
        let yi = y.round() as isize;
        let zi = z.round() as isize;
        if xi < 0
            || yi < 0
            || zi < 0
            || xi >= self.dims[0] as isize
            || yi >= self.dims[1] as isize
            || zi >= self.dims[2] as isize
        {
            return outside;
        }
        self.get(xi as usize, yi as usize, zi as usize)
    }
}

impl VectorField3D {
    pub fn zeros(dims: [usize; 3], affine: Mat4) -> Self {
        Self {
            dims,
            affine,
            data: vec![0.0; 3 * dims[0] * dims[1] * dims[2]],
        }
    }

    #[inline]
    pub fn get(&self, x: usize, y: usize, z: usize) -> [f32; 3] {
        let i = 3 * (x + self.dims[0] * (y + self.dims[1] * z));
        [self.data[i], self.data[i + 1], self.data[i + 2]]
    }

    #[inline]
    pub fn set(&mut self, x: usize, y: usize, z: usize, v: [f32; 3]) {
        let i = 3 * (x + self.dims[0] * (y + self.dims[1] * z));
        self.data[i] = v[0];
        self.data[i + 1] = v[1];
        self.data[i + 2] = v[2];
    }

    pub fn sample_trilinear(&self, x: f64, y: f64, z: f64) -> [f64; 3] {
        let [nx, ny, nz] = self.dims;
        if x < 0.0
            || y < 0.0
            || z < 0.0
            || x > (nx as f64 - 1.0)
            || y > (ny as f64 - 1.0)
            || z > (nz as f64 - 1.0)
        {
            return [0.0, 0.0, 0.0];
        }
        let x0 = x.floor() as usize;
        let y0 = y.floor() as usize;
        let z0 = z.floor() as usize;
        let x1 = (x0 + 1).min(nx - 1);
        let y1 = (y0 + 1).min(ny - 1);
        let z1 = (z0 + 1).min(nz - 1);
        let fx = x - x0 as f64;
        let fy = y - y0 as f64;
        let fz = z - z0 as f64;
        let corners = [
            (self.get(x0, y0, z0), (1.0 - fx) * (1.0 - fy) * (1.0 - fz)),
            (self.get(x1, y0, z0), fx * (1.0 - fy) * (1.0 - fz)),
            (self.get(x0, y1, z0), (1.0 - fx) * fy * (1.0 - fz)),
            (self.get(x1, y1, z0), fx * fy * (1.0 - fz)),
            (self.get(x0, y0, z1), (1.0 - fx) * (1.0 - fy) * fz),
            (self.get(x1, y0, z1), fx * (1.0 - fy) * fz),
            (self.get(x0, y1, z1), (1.0 - fx) * fy * fz),
            (self.get(x1, y1, z1), fx * fy * fz),
        ];
        let mut out = [0.0; 3];
        for (v, w) in corners {
            out[0] += v[0] as f64 * w;
            out[1] += v[1] as f64 * w;
            out[2] += v[2] as f64 * w;
        }
        out
    }

    /// Convert ITK LPS displacement field (as written by Greedy/ANTs) to RAS world displacement.
    /// ITK stores LPS displacements; RAS world flips X and Y components: (-dx, -dy, +dz).
    pub fn itk_lps_to_ras_world(&self) -> Self {
        let mut out = self.clone();
        for chunk in out.data.as_chunks_mut::<3>().0 {
            chunk[0] = -chunk[0];
            chunk[1] = -chunk[1];
        }
        out
    }
}

/// Maximum decompressed NIfTI payload allowed (512 MiB) to bound memory in WASM/browser environments.
pub const MAX_NIFTI_DECOMPRESSED_BYTES: usize = 512 * 1024 * 1024;

pub fn maybe_gunzip(bytes: &[u8]) -> Result<Vec<u8>, String> {
    if !neurodesk_nifti::is_gzip(bytes) {
        if bytes.len() > MAX_NIFTI_DECOMPRESSED_BYTES {
            return Err(format!(
                "NIfTI input exceeds safety limit ({MAX_NIFTI_DECOMPRESSED_BYTES} bytes)"
            ));
        }
        return Ok(bytes.to_vec());
    }
    let limit_err =
        format!("Decompressed NIfTI exceeds safety limit ({MAX_NIFTI_DECOMPRESSED_BYTES} bytes)");
    neurodesk_nifti::gzip::decompress(bytes, Some(MAX_NIFTI_DECOMPRESSED_BYTES as u64), &limit_err)
        .map(|cow| cow.into_owned())
}

fn checked_payload_end(vox_offset: usize, count: usize, width: usize) -> Result<usize, String> {
    let payload_bytes = count
        .checked_mul(width)
        .ok_or_else(|| "NIfTI payload size overflow".to_string())?;
    vox_offset
        .checked_add(payload_bytes)
        .ok_or_else(|| "NIfTI vox_offset + payload overflow".to_string())
}

fn checked_dim_pos(val: i16, name: &str) -> Result<usize, String> {
    if val <= 0 {
        return Err(format!("Invalid non-positive NIfTI dimension {name}={val}"));
    }
    Ok(val as usize)
}

fn checked_vox_offset(hdr: &Nifti1Header, raw: &[u8]) -> Result<usize, String> {
    if !hdr.vox_offset.is_finite() || hdr.vox_offset < 0.0 {
        return Err(format!("Invalid NIfTI vox_offset {}", hdr.vox_offset));
    }
    let min_offset = if neurodesk_nifti::has_nifti1_magic(raw) {
        352
    } else {
        348
    };
    Ok((hdr.vox_offset as usize).max(min_offset))
}

pub fn gzip_bytes(bytes: &[u8]) -> Result<Vec<u8>, String> {
    neurodesk_nifti::gzip::compress_level(bytes, 1)
}

fn header_affine(hdr: &Nifti1Header) -> Mat4 {
    mat4_from_affine(&resolve_ras_affine(hdr))
}

pub fn read_volume(bytes: &[u8]) -> Result<Volume, String> {
    let raw = maybe_gunzip(bytes)?;
    if raw.len() < 348 {
        return Err("NIfTI file smaller than 348 bytes".to_string());
    }
    let hdr_bytes: &[u8; 348] = raw[0..348].try_into().unwrap();
    let hdr = Nifti1Header::decode(hdr_bytes);
    let ndim = hdr.dim[0];
    if !(2..=7).contains(&ndim) {
        return Err(format!("Invalid NIfTI ndim {ndim}"));
    }
    for (d, &size) in hdr
        .dim
        .iter()
        .enumerate()
        .take((ndim as usize).min(7) + 1)
        .skip(4)
    {
        if size > 1 {
            return Err(format!(
                "Expected 3D structural NIfTI volume, got {ndim}D volume with dim[{d}]={size}"
            ));
        }
    }
    let nx = checked_dim_pos(hdr.dim[1], "dim[1]")?;
    let ny = checked_dim_pos(hdr.dim[2], "dim[2]")?;
    let nz = if ndim >= 3 {
        checked_dim_pos(hdr.dim[3], "dim[3]")?
    } else {
        1
    };
    let vox_offset = checked_vox_offset(&hdr, &raw)?;
    let (width, decode) = hdr.scalar_decoder()?;
    let n = nx
        .checked_mul(ny)
        .and_then(|xy| xy.checked_mul(nz))
        .ok_or_else(|| format!("NIfTI dimensions overflow: {nx}x{ny}x{nz}"))?;
    let end = checked_payload_end(vox_offset, n, width)?;
    if raw.len() < end {
        return Err(format!(
            "Truncated NIfTI payload: expected {end} bytes, got {}",
            raw.len()
        ));
    }
    let (slope, inter) = hdr.effective_scaling();
    let mut data = Vec::with_capacity(n);
    for chunk in raw[vox_offset..end].chunks_exact(width) {
        data.push((decode(chunk) * slope + inter) as f32);
    }
    Ok(Volume {
        dims: [nx, ny, nz],
        affine: header_affine(&hdr),
        data,
    })
}

pub fn read_vector_field_3d(bytes: &[u8]) -> Result<VectorField3D, String> {
    let raw = maybe_gunzip(bytes)?;
    if raw.len() < 348 {
        return Err("NIfTI warp smaller than 348 bytes".to_string());
    }
    let hdr_bytes: &[u8; 348] = raw[0..348].try_into().unwrap();
    let hdr = Nifti1Header::decode(hdr_bytes);
    let nx = checked_dim_pos(hdr.dim[1], "dim[1]")?;
    let ny = checked_dim_pos(hdr.dim[2], "dim[2]")?;
    let nz = checked_dim_pos(hdr.dim[3], "dim[3]")?;
    let n = nx
        .checked_mul(ny)
        .and_then(|xy| xy.checked_mul(nz))
        .ok_or_else(|| format!("3D vector NIfTI dimensions overflow: {nx}x{ny}x{nz}"))?;
    let total_elems = n
        .checked_mul(3)
        .ok_or_else(|| "3D vector NIfTI element count overflow".to_string())?;
    let vox_offset = checked_vox_offset(&hdr, &raw)?;
    let (width, decode) = hdr.scalar_decoder()?;
    let end = checked_payload_end(vox_offset, total_elems, width)?;
    if raw.len() < end {
        return Err(format!(
            "Truncated 3D vector NIfTI: expected {end} bytes, got {}",
            raw.len()
        ));
    }
    let (slope, inter) = hdr.effective_scaling();
    // NIfTI 5D vector field stores all X components, then all Y, then all Z.
    let mut data = vec![0.0f32; total_elems];
    let comp_bytes = n * width;
    for comp in 0..3 {
        let base = vox_offset + comp * comp_bytes;
        for (i, chunk) in raw[base..base + comp_bytes].chunks_exact(width).enumerate() {
            data[3 * i + comp] = (decode(chunk) * slope + inter) as f32;
        }
    }
    Ok(VectorField3D {
        dims: [nx, ny, nz],
        affine: header_affine(&hdr),
        data,
    })
}

pub fn read_vector_field_2d(bytes: &[u8]) -> Result<VectorField2D, String> {
    let raw = maybe_gunzip(bytes)?;
    if raw.len() < 348 {
        return Err("NIfTI 2D warp smaller than 348 bytes".to_string());
    }
    let hdr_bytes: &[u8; 348] = raw[0..348].try_into().unwrap();
    let hdr = Nifti1Header::decode(hdr_bytes);
    let nx = checked_dim_pos(hdr.dim[1], "dim[1]")?;
    let ny = checked_dim_pos(hdr.dim[2], "dim[2]")?;
    let n = nx
        .checked_mul(ny)
        .ok_or_else(|| format!("2D vector NIfTI dimensions overflow: {nx}x{ny}"))?;
    let total_elems = n
        .checked_mul(2)
        .ok_or_else(|| "2D vector NIfTI element count overflow".to_string())?;
    let vox_offset = checked_vox_offset(&hdr, &raw)?;
    let (width, decode) = hdr.scalar_decoder()?;
    let end = checked_payload_end(vox_offset, total_elems, width)?;
    if raw.len() < end {
        return Err(format!(
            "Truncated 2D vector NIfTI: expected {end} bytes, got {}",
            raw.len()
        ));
    }
    let (slope, inter) = hdr.effective_scaling();
    let mut data = vec![0.0f32; total_elems];
    let comp_bytes = n * width;
    for comp in 0..2 {
        let base = vox_offset + comp * comp_bytes;
        for (i, chunk) in raw[base..base + comp_bytes].chunks_exact(width).enumerate() {
            data[2 * i + comp] = (decode(chunk) * slope + inter) as f32;
        }
    }
    Ok(VectorField2D {
        dims: [nx, ny],
        affine: header_affine(&hdr),
        data,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NiftiDtype {
    U8,
    I16,
    F32,
}

fn build_header(
    dims: &[usize],
    affine: &Mat4,
    datatype: ScalarType,
    intent_code: i16,
) -> Result<[u8; 352], String> {
    let mut spec = HeaderSpec::new(dims, datatype, affine_from_mat4(affine));
    spec.trailing_pixdim = 0.0;
    spec.xyzt_units = 2;
    spec.qform = QformMode::Always { qform_code: 1 };
    spec.sform_code = 1;
    spec.intent_code = intent_code;
    spec.encode()
}

pub fn write_volume(vol: &Volume, dtype: NiftiDtype, compress: bool) -> Result<Vec<u8>, String> {
    let scalar = match dtype {
        NiftiDtype::U8 => ScalarType::U8,
        NiftiDtype::I16 => ScalarType::I16,
        NiftiDtype::F32 => ScalarType::F32,
    };
    let hdr = build_header(&vol.dims, &vol.affine, scalar, 0)?;
    let mut out = Vec::with_capacity(352 + vol.data.len() * scalar.bytes());
    out.extend_from_slice(&hdr);
    match dtype {
        NiftiDtype::U8 => {
            for &v in &vol.data {
                out.push(v.round().clamp(0.0, 255.0) as u8);
            }
        }
        NiftiDtype::I16 => {
            for &v in &vol.data {
                let iv = v.round().clamp(i16::MIN as f32, i16::MAX as f32) as i16;
                out.extend_from_slice(&iv.to_le_bytes());
            }
        }
        NiftiDtype::F32 => {
            for &v in &vol.data {
                out.extend_from_slice(&v.to_le_bytes());
            }
        }
    }
    if compress {
        gzip_bytes(&out)
    } else {
        Ok(out)
    }
}

/// Write a 2D NIfTI volume (dim[0] = 2) for ANTs 2D registration (`slice_3d_to_2d.py`).
pub fn write_volume_2d(
    dims: [usize; 2],
    affine: &Mat4,
    data: &[f32],
    compress: bool,
) -> Result<Vec<u8>, String> {
    let hdr = build_header(&dims, affine, ScalarType::F32, 0)?;
    let mut out = Vec::with_capacity(352 + data.len() * 4);
    out.extend_from_slice(&hdr);
    for &v in data {
        out.extend_from_slice(&v.to_le_bytes());
    }
    if compress {
        gzip_bytes(&out)
    } else {
        Ok(out)
    }
}

/// Write a 5D NIfTI displacement field (intent_code = 1007 NIFTI_INTENT_VECTOR).
pub fn write_vector_field_3d(field: &VectorField3D, compress: bool) -> Result<Vec<u8>, String> {
    let [nx, ny, nz] = field.dims;
    let n = nx * ny * nz;
    let hdr = build_header(&[nx, ny, nz, 1, 3], &field.affine, ScalarType::F32, 1007)?;
    let mut out = Vec::with_capacity(352 + 3 * n * 4);
    out.extend_from_slice(&hdr);
    for comp in 0..3 {
        for i in 0..n {
            out.extend_from_slice(&field.data[3 * i + comp].to_le_bytes());
        }
    }
    if compress {
        gzip_bytes(&out)
    } else {
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scl_slope_zero_disables_scaling_including_intercept() {
        let vol = Volume {
            dims: [2, 2, 1],
            affine: mat4_identity(),
            data: vec![0.0, 1.0, 2.0, 3.0],
        };
        let mut bytes = write_volume(&vol, NiftiDtype::F32, false).unwrap();
        // Set scl_slope = 0.0 (offset 112) and scl_inter = 7.0 (offset 116)
        bytes[112..116].copy_from_slice(&0.0f32.to_le_bytes());
        bytes[116..120].copy_from_slice(&7.0f32.to_le_bytes());
        let decoded = read_volume(&bytes).unwrap();
        assert_eq!(decoded.data, vec![0.0, 1.0, 2.0, 3.0]);

        // Non-zero slope applies slope * x + inter
        bytes[112..116].copy_from_slice(&2.0f32.to_le_bytes());
        let scaled = read_volume(&bytes).unwrap();
        assert_eq!(scaled.data, vec![7.0, 9.0, 11.0, 13.0]);
    }

    #[test]
    fn read_volume_rejects_4d_volumes() {
        let vol = Volume {
            dims: [2, 2, 1],
            affine: mat4_identity(),
            data: vec![0.0; 4],
        };
        let mut bytes = write_volume(&vol, NiftiDtype::U8, false).unwrap();
        // Mark dim[0] = 4 and dim[4] = 2
        bytes[40..42].copy_from_slice(&4i16.to_le_bytes());
        bytes[48..50].copy_from_slice(&2i16.to_le_bytes());
        let err = read_volume(&bytes).unwrap_err();
        assert!(err.contains("4D"), "unexpected error: {err}");
    }

    #[test]
    fn read_volume_rejects_5d_vector_volumes() {
        let vol = Volume {
            dims: [2, 2, 2],
            affine: mat4_identity(),
            data: vec![0.0; 8],
        };
        let mut bytes = write_volume(&vol, NiftiDtype::U8, false).unwrap();
        // Mark dim[0] = 5, dim[4] = 1, dim[5] = 3 (5D vector field)
        bytes[40..42].copy_from_slice(&5i16.to_le_bytes());
        bytes[48..50].copy_from_slice(&1i16.to_le_bytes());
        bytes[50..52].copy_from_slice(&3i16.to_le_bytes());
        let err = read_volume(&bytes).unwrap_err();
        assert!(
            err.contains("5D") && err.contains("dim[5]=3"),
            "unexpected error: {err}"
        );
    }
}
