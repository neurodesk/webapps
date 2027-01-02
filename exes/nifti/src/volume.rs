//! High-level NIfTI-1 scalar type, header builder, and 3D/4D volume I/O.

use std::io::Write;

use crate::affine::{
    column_spacing, qform_affine, qform_from_header, quaternion_from_affine, quaternion_from_mat3,
    sform_affine, validate_affine, Affine,
};
use crate::{decode_nifti1, product, put16, put32, put_i32, Nifti1Header};

/// NIfTI-1 scalar voxel datatypes supported across Neurodesk native tools (including 64-bit ints).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScalarType {
    U8,
    I8,
    I16,
    U16,
    I32,
    U32,
    I64,
    U64,
    F32,
    F64,
}

impl ScalarType {
    /// Maps a NIfTI-1 datatype code to [`ScalarType`].
    pub fn from_code(code: i16) -> Result<Self, String> {
        match code {
            2 => Ok(Self::U8),
            256 => Ok(Self::I8),
            4 => Ok(Self::I16),
            512 => Ok(Self::U16),
            8 => Ok(Self::I32),
            768 => Ok(Self::U32),
            1024 => Ok(Self::I64),
            1280 => Ok(Self::U64),
            16 => Ok(Self::F32),
            64 => Ok(Self::F64),
            _ => Err(format!("unsupported NIfTI scalar datatype {code}")),
        }
    }

    /// NIfTI-1 integer datatype code.
    pub const fn code(self) -> i16 {
        match self {
            Self::U8 => 2,
            Self::I8 => 256,
            Self::I16 => 4,
            Self::U16 => 512,
            Self::I32 => 8,
            Self::U32 => 768,
            Self::I64 => 1024,
            Self::U64 => 1280,
            Self::F32 => 16,
            Self::F64 => 64,
        }
    }

    /// Byte width of one scalar voxel.
    pub const fn bytes(self) -> usize {
        match self {
            Self::U8 | Self::I8 => 1,
            Self::I16 | Self::U16 => 2,
            Self::I32 | Self::U32 | Self::F32 => 4,
            Self::I64 | Self::U64 | Self::F64 => 8,
        }
    }

    /// Bit width (`bitpix`) of one scalar voxel.
    pub const fn bitpix(self) -> i16 {
        (self.bytes() * 8) as i16
    }

    /// Decodes one scalar sample from a slice of length `self.bytes()` into `f64`.
    #[inline]
    pub fn decode_f64(self, raw: &[u8], little_endian: bool) -> f64 {
        macro_rules! read_num {
            ($t:ty) => {{
                let arr = raw.try_into().unwrap();
                if little_endian {
                    <$t>::from_le_bytes(arr) as f64
                } else {
                    <$t>::from_be_bytes(arr) as f64
                }
            }};
        }
        match self {
            Self::U8 => raw[0] as f64,
            Self::I8 => raw[0] as i8 as f64,
            Self::I16 => read_num!(i16),
            Self::U16 => read_num!(u16),
            Self::I32 => read_num!(i32),
            Self::U32 => read_num!(u32),
            Self::I64 => read_num!(i64),
            Self::U64 => read_num!(u64),
            Self::F32 => read_num!(f32),
            Self::F64 => read_num!(f64),
        }
    }

    /// Decodes one scalar sample directly to `f32` (preserves native `f32` bits without widening).
    #[inline]
    pub fn decode_f32(self, raw: &[u8], little_endian: bool) -> f32 {
        macro_rules! read_num {
            ($t:ty) => {{
                let arr = raw.try_into().unwrap();
                if little_endian {
                    <$t>::from_le_bytes(arr) as f32
                } else {
                    <$t>::from_be_bytes(arr) as f32
                }
            }};
        }
        match self {
            Self::U8 => raw[0] as f32,
            Self::I8 => raw[0] as i8 as f32,
            Self::I16 => read_num!(i16),
            Self::U16 => read_num!(u16),
            Self::I32 => read_num!(i32),
            Self::U32 => read_num!(u32),
            Self::I64 => read_num!(i64),
            Self::U64 => read_num!(u64),
            Self::F32 => read_num!(f32),
            Self::F64 => read_num!(f64),
        }
    }

    /// Writes a single `f32` value in little-endian wire encoding for `self`.
    #[inline]
    pub fn write_f32(self, out: &mut (impl Write + ?Sized), value: f32) -> std::io::Result<()> {
        match self {
            Self::U8 => out.write_all(&[value as u8]),
            Self::I8 => out.write_all(&[value as i8 as u8]),
            Self::I16 => out.write_all(&(value as i16).to_le_bytes()),
            Self::U16 => out.write_all(&(value as u16).to_le_bytes()),
            Self::I32 => out.write_all(&(value as i32).to_le_bytes()),
            Self::U32 => out.write_all(&(value as u32).to_le_bytes()),
            Self::I64 => out.write_all(&(value as i64).to_le_bytes()),
            Self::U64 => out.write_all(&(value as u64).to_le_bytes()),
            Self::F32 => out.write_all(&value.to_le_bytes()),
            Self::F64 => out.write_all(&(value as f64).to_le_bytes()),
        }
    }
}

/// Strategy for populating NIfTI-1 qform fields when encoding a header.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QformMode {
    /// Leave qform unset (`qform_code = 0`, `pixdim[0] = 1.0`).
    None,
    /// Write qform fields when the affine is orthonormal (nibabel behaviour: writes quaternion
    /// even when `qform_code == 0`, leaves unset on shear).
    Orthonormal { qform_code: i16 },
    /// Always extract `(qfac, spacing, quaternion)` from the 3x3 linear matrix and populate qform.
    Always { qform_code: i16 },
}

/// Builder specification for a 352-byte little-endian NIfTI-1 header (`n+1\0`).
#[derive(Clone, Debug)]
pub struct HeaderSpec<'a> {
    /// Active dimensions `[dim[1], ..., dim[ndim]]` (length `1..=7`).
    pub dims: &'a [usize],
    /// Voxel datatype.
    pub datatype: ScalarType,
    /// 3x4 voxel-to-RAS affine matrix.
    pub affine: Affine,
    /// Optional explicit `pixdim[1..=3]` override; defaults to `column_spacing(&affine)`.
    pub spatial_pixdim: Option<[f32; 3]>,
    /// Temporal spacing (`pixdim[4]`, defaults to `1.0`).
    pub time_spacing: f32,
    /// `pixdim[5..=7]` fill value (defaults to `1.0`).
    pub trailing_pixdim: f32,
    /// `xyzt_units` byte (defaults to `2` = mm).
    pub xyzt_units: u8,
    /// `sform_code` (defaults to `1` = scanner anatomical).
    pub sform_code: i16,
    /// `qform` population policy (defaults to [`QformMode::None`]).
    pub qform: QformMode,
    /// `intent_code` (defaults to `0`).
    pub intent_code: i16,
    /// `intent_p1..=intent_p3` (defaults to `[0.0; 3]`).
    pub intent_p: [f32; 3],
    /// Up to 79 bytes copied into `descrip[148..228]`.
    pub descrip: &'a [u8],
}

impl<'a> HeaderSpec<'a> {
    /// Creates a standard 3D/4D/5D header spec with `sform_code = 1`, `xyzt_units = 2` (mm),
    /// and no qform.
    pub fn new(dims: &'a [usize], datatype: ScalarType, affine: Affine) -> Self {
        Self {
            dims,
            datatype,
            affine,
            spatial_pixdim: None,
            time_spacing: 1.0,
            trailing_pixdim: 1.0,
            xyzt_units: 2,
            sform_code: 1,
            qform: QformMode::None,
            intent_code: 0,
            intent_p: [0.0; 3],
            descrip: b"",
        }
    }

    /// Encodes the 352-byte little-endian NIfTI-1 header (348-byte header + 4 zero extension bytes).
    pub fn encode(&self) -> Result<[u8; 352], String> {
        if self.dims.is_empty() || self.dims.len() > 7 {
            return Err(format!(
                "NIfTI ndim must be in 1..=7, got {}",
                self.dims.len()
            ));
        }
        for &d in self.dims {
            if d == 0 || d > i16::MAX as usize {
                return Err(format!("NIfTI dimension {d} must be in 1..=32767"));
            }
        }
        let mut h = [0u8; 352];
        put_i32(&mut h, 0, 348);
        put16(&mut h, 40, self.dims.len() as i16);
        for a in 0..7 {
            let d = self.dims.get(a).copied().unwrap_or(1) as i16;
            put16(&mut h, 42 + 2 * a, d);
        }
        for (k, &p) in self.intent_p.iter().enumerate() {
            put32(&mut h, 56 + 4 * k, p);
        }
        put16(&mut h, 68, self.intent_code);
        put16(&mut h, 70, self.datatype.code());
        put16(&mut h, 72, self.datatype.bitpix());

        let spacing_f64 = column_spacing(&self.affine);
        let pixdim3 = self
            .spatial_pixdim
            .unwrap_or_else(|| spacing_f64.map(|v| v as f32));
        put32(&mut h, 76, 1.0);
        for (a, &p) in pixdim3.iter().enumerate() {
            put32(&mut h, 80 + 4 * a, p);
        }
        put32(&mut h, 92, self.time_spacing);
        for a in 5..8 {
            put32(&mut h, 76 + 4 * a, self.trailing_pixdim);
        }
        put32(&mut h, 108, 352.0);
        put32(&mut h, 112, 1.0);
        put32(&mut h, 116, 0.0);
        h[123] = self.xyzt_units;

        let desc_len = self.descrip.len().min(79);
        h[148..148 + desc_len].copy_from_slice(&self.descrip[..desc_len]);

        match self.qform {
            QformMode::None => {}
            QformMode::Orthonormal { qform_code } => {
                if let Some((qfac, q)) = quaternion_from_affine(&self.affine, &spacing_f64) {
                    put32(&mut h, 76, qfac as f32);
                    put16(&mut h, 252, qform_code);
                    for (i, &qv) in q.iter().enumerate() {
                        put32(&mut h, 256 + 4 * i, qv as f32);
                        put32(&mut h, 268 + 4 * i, self.affine[i][3] as f32);
                    }
                }
            }
            QformMode::Always { qform_code } => {
                let rot = [
                    [self.affine[0][0], self.affine[0][1], self.affine[0][2]],
                    [self.affine[1][0], self.affine[1][1], self.affine[1][2]],
                    [self.affine[2][0], self.affine[2][1], self.affine[2][2]],
                ];
                let (qfac, q_spacing, q) = quaternion_from_mat3(&rot);
                put32(&mut h, 76, qfac as f32);
                if self.spatial_pixdim.is_none() {
                    for (a, &p) in q_spacing.iter().enumerate() {
                        put32(&mut h, 80 + 4 * a, p as f32);
                    }
                }
                put16(&mut h, 252, qform_code);
                for (i, &qv) in q.iter().enumerate() {
                    put32(&mut h, 256 + 4 * i, qv as f32);
                    put32(&mut h, 268 + 4 * i, self.affine[i][3] as f32);
                }
            }
        }

        put16(&mut h, 254, self.sform_code);
        for (r, row) in self.affine.iter().enumerate() {
            for (c, &v) in row.iter().enumerate() {
                put32(&mut h, 280 + 16 * r + 4 * c, v as f32);
            }
        }
        h[344..348].copy_from_slice(b"n+1\0");
        Ok(h)
    }
}

/// A 3D scalar volume in Fortran / NIfTI memory order (`x` fastest).
#[derive(Clone, Debug, PartialEq)]
pub struct Volume3D<T> {
    pub dims: [usize; 3],
    pub affine: Affine,
    pub data: Vec<T>,
}

/// A 4D scalar volume in Fortran / NIfTI memory order (`x` fastest, timepoint slowest).
#[derive(Clone, Debug, PartialEq)]
pub struct Volume4D<T> {
    pub dims: [usize; 4],
    pub affine: Affine,
    pub data: Vec<T>,
}

/// Resolves a standard NIfTI-1 voxel-to-RAS affine: `sform` when `sform_code > 0`,
/// else `qform` when `qform_code > 0`, else `diag(pixdim[1..=3])` (with zero replaced by 1.0),
/// scaled to millimetres via `xyzt_units`.
pub fn resolve_ras_affine(hdr: &Nifti1Header) -> Affine {
    let mut aff = if hdr.sform_code > 0 {
        sform_affine(&hdr.srow)
    } else if hdr.qform_code > 0 {
        qform_from_header(hdr)
    } else {
        let p = |i: usize| {
            let v = hdr.pixdim[i] as f64;
            if v > 0.0 {
                v
            } else {
                1.0
            }
        };
        [
            [p(1), 0.0, 0.0, 0.0],
            [0.0, p(2), 0.0, 0.0],
            [0.0, 0.0, p(3), 0.0],
        ]
    };
    let scale = hdr.spatial_unit_scale();
    if (scale - 1.0).abs() > 1e-12 {
        for row in &mut aff {
            for cell in row {
                *cell *= scale;
            }
        }
    }
    aff
}

/// Decodes a 3D NIfTI-1 scalar volume (`.nii` or `.nii.gz` when `feature = "gzip"` is enabled)
/// into `f32` voxels using standard `sform > qform > pixdim` RAS geometry.
pub fn read_3d_f32(bytes: &[u8]) -> Result<Volume3D<f32>, String> {
    let buf = unpack_for_read(bytes)?;
    let hdr = Nifti1Header::decode_checked(&buf)?;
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
                "Expected 3D NIfTI volume, got {ndim}D volume with dim[{d}]={size}"
            ));
        }
    }
    let nx = positive_dim(hdr.dim[1], "dim[1]")?;
    let ny = positive_dim(hdr.dim[2], "dim[2]")?;
    let nz = if ndim >= 3 {
        positive_dim(hdr.dim[3], "dim[3]")?
    } else {
        1
    };
    let n = nx
        .checked_mul(ny)
        .and_then(|xy| xy.checked_mul(nz))
        .ok_or_else(|| format!("NIfTI dimensions overflow: {nx}x{ny}x{nz}"))?;
    let data = decode_payload_f32(&buf, &hdr, n)?;
    Ok(Volume3D {
        dims: [nx, ny, nz],
        affine: resolve_ras_affine(&hdr),
        data,
    })
}

/// Decodes a 4D NIfTI-1 scalar volume (`.nii` or `.nii.gz` when `feature = "gzip"` is enabled)
/// into `f32` voxels using standard `sform > qform > pixdim` RAS geometry.
pub fn read_4d_f32(bytes: &[u8]) -> Result<Volume4D<f32>, String> {
    let buf = unpack_for_read(bytes)?;
    let hdr = Nifti1Header::decode_checked(&buf)?;
    let ndim = hdr.dim[0];
    if !(4..=7).contains(&ndim) {
        return Err(format!("Expected 4D NIfTI volume, got {ndim}D"));
    }
    for (d, &size) in hdr
        .dim
        .iter()
        .enumerate()
        .take((ndim as usize).min(7) + 1)
        .skip(5)
    {
        if size > 1 {
            return Err(format!(
                "Expected 4D NIfTI volume, got {ndim}D volume with dim[{d}]={size}"
            ));
        }
    }
    let nx = positive_dim(hdr.dim[1], "dim[1]")?;
    let ny = positive_dim(hdr.dim[2], "dim[2]")?;
    let nz = positive_dim(hdr.dim[3], "dim[3]")?;
    let nt = positive_dim(hdr.dim[4], "dim[4]")?;
    let n = nx
        .checked_mul(ny)
        .and_then(|xy| xy.checked_mul(nz))
        .and_then(|xyz| xyz.checked_mul(nt))
        .ok_or_else(|| format!("NIfTI dimensions overflow: {nx}x{ny}x{nz}x{nt}"))?;
    let data = decode_payload_f32(&buf, &hdr, n)?;
    Ok(Volume4D {
        dims: [nx, ny, nz, nt],
        affine: resolve_ras_affine(&hdr),
        data,
    })
}

/// Encodes a 3D `f32` volume as little-endian NIfTI-1 (optionally gzipped when `feature = "gzip"`).
pub fn write_3d_f32(
    vol: &Volume3D<f32>,
    descrip: &[u8],
    compress: bool,
) -> Result<Vec<u8>, String> {
    let expected = product(&vol.dims);
    if vol.data.len() != expected {
        return Err(format!(
            "3D f32 volume has {} voxels, expected {expected}",
            vol.data.len()
        ));
    }
    let mut spec = HeaderSpec::new(&vol.dims, ScalarType::F32, vol.affine);
    spec.descrip = descrip;
    let hdr = spec.encode()?;
    let mut out = Vec::with_capacity(352 + vol.data.len() * 4);
    out.extend_from_slice(&hdr);
    for &v in &vol.data {
        out.extend_from_slice(&v.to_le_bytes());
    }
    maybe_compress(out, compress)
}

/// Encodes a 3D `u16` volume as little-endian NIfTI-1 (optionally gzipped when `feature = "gzip"`).
pub fn write_3d_u16(
    vol: &Volume3D<u16>,
    descrip: &[u8],
    compress: bool,
) -> Result<Vec<u8>, String> {
    let expected = product(&vol.dims);
    if vol.data.len() != expected {
        return Err(format!(
            "3D u16 volume has {} voxels, expected {expected}",
            vol.data.len()
        ));
    }
    let mut spec = HeaderSpec::new(&vol.dims, ScalarType::U16, vol.affine);
    spec.descrip = descrip;
    let hdr = spec.encode()?;
    let mut out = Vec::with_capacity(352 + vol.data.len() * 2);
    out.extend_from_slice(&hdr);
    for &v in &vol.data {
        out.extend_from_slice(&v.to_le_bytes());
    }
    maybe_compress(out, compress)
}

/// Encodes a 3D `u8` volume as little-endian NIfTI-1 (optionally gzipped when `feature = "gzip"`).
pub fn write_3d_u8(vol: &Volume3D<u8>, descrip: &[u8], compress: bool) -> Result<Vec<u8>, String> {
    let expected = product(&vol.dims);
    if vol.data.len() != expected {
        return Err(format!(
            "3D u8 volume has {} voxels, expected {expected}",
            vol.data.len()
        ));
    }
    let mut spec = HeaderSpec::new(&vol.dims, ScalarType::U8, vol.affine);
    spec.descrip = descrip;
    let hdr = spec.encode()?;
    let mut out = Vec::with_capacity(352 + vol.data.len());
    out.extend_from_slice(&hdr);
    out.extend_from_slice(&vol.data);
    maybe_compress(out, compress)
}

/// Reads a single 3D NIfTI-1 scalar volume following `nifti-reader-js` / SynthSR's exact geometry,
/// scaling, error-precedence and finiteness contract. Shared by `exes/synthsr` and `exes/syncro`.
pub fn read_nifti_reader_js_3d(bytes: &[u8]) -> Result<Volume3D<f32>, String> {
    let buf = unpack_for_read(bytes)?;
    let header = decode_nifti1(&buf)?;
    let ndim = header.dim[0] as usize;
    let dim = header.dim;
    if (4..=ndim.min(7)).any(|a| dim[a] > 1) {
        return Err(
            "This operation needs a single 3D image. Extract a volume from this 4D image first."
                .into(),
        );
    }
    let dims = [dim[1], dim[2], dim[3]];
    if dims.iter().any(|&d| d < 2) {
        return Err("Unsupported image dimensions.".into());
    }
    let dims = dims.map(|d| d as usize);
    if product(&dims) > 128 * 1024 * 1024 {
        return Err("Unsupported image dimensions.".into());
    }
    let (width, decode) = header.scalar_decoder()?;
    let offset = header.vox_offset as usize;
    let n = product(&dims);
    let raw = buf
        .get(offset..offset + n * width)
        .ok_or("The NIfTI voxel data is truncated.")?;
    let slope = header.scl_slope as f64;
    let (slope, inter) = if slope != 0.0 {
        (slope, header.scl_inter as f64)
    } else {
        (1.0, 0.0)
    };
    let mut data = Vec::with_capacity(n);
    for c in raw.chunks_exact(width) {
        let v = decode(c);
        let v = (v * slope + inter) as f32;
        if !v.is_finite() {
            return Err(
                "The image contains non-finite intensities. Clean NaN/Infinity values before synthesis."
                    .into(),
            );
        }
        data.push(v);
    }
    // nifti-reader-js: qform when qform_code > 0 and sform_code < qform_code, else sform, else pixdim.
    let pixdim0 = header.pixdim[0] as f64;
    let spatial_pixdim = [
        header.pixdim[1] as f64,
        header.pixdim[2] as f64,
        header.pixdim[3] as f64,
    ];
    let (qcode, scode) = (header.qform_code, header.sform_code);
    let mut affine = if qcode > 0 && scode < qcode {
        let (b, c, d) = (
            header.quaternion[0] as f64,
            header.quaternion[1] as f64,
            header.quaternion[2] as f64,
        );
        let a = (1.0 - (b * b + c * c + d * d)).sqrt();
        let qfac = if pixdim0 == 0.0 { 1.0 } else { pixdim0 };
        let qoffset = [
            header.qoffset[0] as f64,
            header.qoffset[1] as f64,
            header.qoffset[2] as f64,
        ];
        qform_affine(a, b, c, d, &spatial_pixdim, qfac, qoffset)
    } else if scode > 0 {
        sform_affine(&header.srow)
    } else {
        let mut aff = [[0.0f64; 4]; 3];
        for (r, row) in aff.iter_mut().enumerate() {
            row[r] = spatial_pixdim[r];
        }
        aff
    };
    let scale = header.spatial_unit_scale();
    for row in affine.iter_mut() {
        for v in row.iter_mut() {
            *v *= scale;
        }
    }
    validate_affine(&affine)?;
    Ok(Volume3D { data, dims, affine })
}

fn positive_dim(val: i16, name: &str) -> Result<usize, String> {
    if val <= 0 {
        return Err(format!("Invalid non-positive NIfTI dimension {name}={val}"));
    }
    Ok(val as usize)
}

fn decode_payload_f32(buf: &[u8], hdr: &Nifti1Header, count: usize) -> Result<Vec<f32>, String> {
    if !hdr.vox_offset.is_finite() || hdr.vox_offset < 0.0 {
        return Err(format!("Invalid NIfTI vox_offset {}", hdr.vox_offset));
    }
    // Single-file NIfTI-1 (`n+1\0`) always reserves 4 extension bytes after the 348-byte header,
    // so an unset (`0`) or `348` vox_offset still starts voxel data at byte 352.
    let min_offset = if crate::has_nifti1_magic(buf) {
        352
    } else {
        348
    };
    let vox_offset = (hdr.vox_offset as usize).max(min_offset);
    let scalar = ScalarType::from_code(hdr.datatype())?;
    let width = scalar.bytes();
    let payload_bytes = count
        .checked_mul(width)
        .ok_or_else(|| "NIfTI payload size overflow".to_string())?;
    let end = vox_offset
        .checked_add(payload_bytes)
        .ok_or_else(|| "NIfTI vox_offset + payload overflow".to_string())?;
    if buf.len() < end {
        return Err(format!(
            "Truncated NIfTI payload: expected {end} bytes, got {}",
            buf.len()
        ));
    }
    let (slope, inter) = hdr.effective_scaling();
    let scaled = slope != 1.0 || inter != 0.0;
    let le = hdr.is_little_endian();
    let mut data = Vec::with_capacity(count);
    for chunk in buf[vox_offset..end].chunks_exact(width) {
        if scaled {
            data.push((scalar.decode_f64(chunk, le) * slope + inter) as f32);
        } else {
            data.push(scalar.decode_f32(chunk, le));
        }
    }
    Ok(data)
}

fn unpack_for_read(bytes: &[u8]) -> Result<std::borrow::Cow<'_, [u8]>, String> {
    #[cfg(any(feature = "gzip", feature = "gzip-zlib-rs"))]
    {
        crate::gzip::decompress(bytes, None, "")
    }
    #[cfg(not(any(feature = "gzip", feature = "gzip-zlib-rs")))]
    {
        if crate::is_gzip(bytes) {
            return Err("gzip NIfTI requires the `gzip` feature".into());
        }
        Ok(std::borrow::Cow::Borrowed(bytes))
    }
}

fn maybe_compress(raw: Vec<u8>, compress: bool) -> Result<Vec<u8>, String> {
    if !compress {
        return Ok(raw);
    }
    #[cfg(any(feature = "gzip", feature = "gzip-zlib-rs"))]
    {
        crate::gzip::compress(&raw)
    }
    #[cfg(not(any(feature = "gzip", feature = "gzip-zlib-rs")))]
    {
        let _ = raw;
        Err("gzip NIfTI requires the `gzip` feature".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_3d_and_4d_volumes_with_qform_and_sform() {
        let affine: Affine = [
            [-1.5, 0.0, 0.0, 12.0],
            [0.0, 2.0, 0.0, -8.0],
            [0.0, 0.0, 2.5, 4.0],
        ];
        let vol = Volume3D {
            dims: [2, 3, 2],
            affine,
            data: (0..12).map(|i| i as f32 * 0.5 - 1.0).collect(),
        };
        let bytes = write_3d_f32(&vol, b"unit test", false).unwrap();
        let back = read_3d_f32(&bytes).unwrap();
        assert_eq!(back, vol);

        // 4D header + payload roundtrip with qform populated.
        let mut spec = HeaderSpec::new(&[2, 2, 2, 3], ScalarType::I16, affine);
        spec.qform = QformMode::Always { qform_code: 1 };
        spec.time_spacing = 1.5;
        let hdr_bytes = spec.encode().unwrap();
        let mut raw = hdr_bytes.to_vec();
        let vals: Vec<i16> = (0..24).map(|i| i * 3 - 10).collect();
        for &v in &vals {
            raw.extend_from_slice(&v.to_le_bytes());
        }
        // Clear sform_code so read_4d_f32 must recover affine from qform.
        put16(&mut raw, 254, 0);
        let back4 = read_4d_f32(&raw).unwrap();
        assert_eq!(back4.dims, [2, 2, 2, 3]);
        for (a, b) in back4.affine.iter().flatten().zip(affine.iter().flatten()) {
            assert!((a - b).abs() < 1e-6, "{a} != {b}");
        }
        let expected: Vec<f32> = vals.iter().map(|&v| v as f32).collect();
        assert_eq!(back4.data, expected);
    }

    #[cfg(any(feature = "gzip", feature = "gzip-zlib-rs"))]
    #[test]
    fn roundtrip_gzipped_u16_and_f32_volumes() {
        let affine: Affine = [
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
        ];
        let u16_vol = Volume3D {
            dims: [2, 2, 2],
            affine,
            data: vec![0, 1, 2, 3, 100, 500, 1000, u16::MAX],
        };
        let gz = write_3d_u16(&u16_vol, b"labels", true).unwrap();
        assert!(crate::is_gzip(&gz));
        let back = read_3d_f32(&gz).unwrap();
        let expected: Vec<f32> = u16_vol.data.iter().map(|&v| v as f32).collect();
        assert_eq!(back.data, expected);
    }

    #[test]
    fn nifti1_single_file_clamps_short_vox_offset_to_352() {
        let affine: Affine = [
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
        ];
        let vol = Volume3D {
            dims: [3, 1, 1],
            affine,
            data: vec![1.0, 2.0, 3.0],
        };
        let base = write_3d_f32(&vol, b"vox_offset test", false).unwrap();
        for short_offset in [0.0f32, 348.0f32] {
            let mut raw = base.clone();
            put32(&mut raw, 108, short_offset);
            let decoded = read_3d_f32(&raw).unwrap();
            assert_eq!(
                decoded.data,
                vec![1.0, 2.0, 3.0],
                "vox_offset={short_offset} on n+1 must start at byte 352"
            );
        }
    }
}
