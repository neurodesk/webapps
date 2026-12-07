use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use neurodesk_nifti::Nifti1Header;
use std::io::{Read, Write};

fn sform_to_affine(srow: &[[f32; 4]; 3]) -> Mat4 {
    [
        [srow[0][0] as f64, srow[0][1] as f64, srow[0][2] as f64, srow[0][3] as f64],
        [srow[1][0] as f64, srow[1][1] as f64, srow[1][2] as f64, srow[1][3] as f64],
        [srow[2][0] as f64, srow[2][1] as f64, srow[2][2] as f64, srow[2][3] as f64],
        [0.0, 0.0, 0.0, 1.0],
    ]
}

fn qform_to_affine(qfac: f32, pixdim: [f32; 3], quat: [f32; 3], qoffset: [f32; 3]) -> Mat4 {
    let b = quat[0] as f64;
    let c = quat[1] as f64;
    let d = quat[2] as f64;
    let a = (1.0 - (b * b + c * c + d * d)).max(0.0).sqrt();
    let r = [
        [a * a + b * b - c * c - d * d, 2.0 * (b * c - a * d), 2.0 * (b * d + a * c)],
        [2.0 * (b * c + a * d), a * a + c * c - b * b - d * d, 2.0 * (c * d - a * b)],
        [2.0 * (b * d - a * c), 2.0 * (c * d + a * b), a * a + d * d - b * b - c * c],
    ];
    let q = if qfac < 0.0 { -1.0 } else { 1.0 };
    let sx = pixdim[0] as f64;
    let sy = pixdim[1] as f64;
    let sz = (pixdim[2] as f64) * q;
    [
        [r[0][0] * sx, r[0][1] * sy, r[0][2] * sz, qoffset[0] as f64],
        [r[1][0] * sx, r[1][1] * sy, r[1][2] * sz, qoffset[1] as f64],
        [r[2][0] * sx, r[2][1] * sy, r[2][2] * sz, qoffset[2] as f64],
        [0.0, 0.0, 0.0, 1.0],
    ]
}

fn quaternion_from_mat3(m: &[[f64; 3]; 3]) -> (f64, [f64; 3], [f64; 3]) {
    let mut sx = (m[0][0] * m[0][0] + m[1][0] * m[1][0] + m[2][0] * m[2][0]).sqrt();
    let mut sy = (m[0][1] * m[0][1] + m[1][1] * m[1][1] + m[2][1] * m[2][1]).sqrt();
    let mut sz = (m[0][2] * m[0][2] + m[1][2] * m[1][2] + m[2][2] * m[2][2]).sqrt();
    if sx == 0.0 { sx = 1.0; }
    if sy == 0.0 { sy = 1.0; }
    if sz == 0.0 { sz = 1.0; }
    let mut r = [
        [m[0][0] / sx, m[0][1] / sy, m[0][2] / sz],
        [m[1][0] / sx, m[1][1] / sy, m[1][2] / sz],
        [m[2][0] / sx, m[2][1] / sy, m[2][2] / sz],
    ];
    let det = r[0][0] * (r[1][1] * r[2][2] - r[1][2] * r[2][1])
        - r[0][1] * (r[1][0] * r[2][2] - r[1][2] * r[2][0])
        + r[0][2] * (r[1][0] * r[2][1] - r[1][1] * r[2][0]);
    let qfac = if det < 0.0 {
        r[0][2] = -r[0][2];
        r[1][2] = -r[1][2];
        r[2][2] = -r[2][2];
        -1.0
    } else {
        1.0
    };
    let tr = r[0][0] + r[1][1] + r[2][2];
    let (mut a, mut b, mut c, mut d) = if tr > 0.0 {
        let s = (tr + 1.0).sqrt() * 2.0;
        (0.25 * s, (r[2][1] - r[1][2]) / s, (r[0][2] - r[2][0]) / s, (r[1][0] - r[0][1]) / s)
    } else if r[0][0] > r[1][1] && r[0][0] > r[2][2] {
        let s = (1.0 + r[0][0] - r[1][1] - r[2][2]).max(0.0).sqrt() * 2.0;
        ((r[2][1] - r[1][2]) / s, 0.25 * s, (r[0][1] + r[1][0]) / s, (r[0][2] + r[2][0]) / s)
    } else if r[1][1] > r[2][2] {
        let s = (1.0 + r[1][1] - r[0][0] - r[2][2]).max(0.0).sqrt() * 2.0;
        ((r[0][2] - r[2][0]) / s, (r[0][1] + r[1][0]) / s, 0.25 * s, (r[1][2] + r[2][1]) / s)
    } else {
        let s = (1.0 + r[2][2] - r[0][0] - r[1][1]).max(0.0).sqrt() * 2.0;
        ((r[1][0] - r[0][1]) / s, (r[0][2] + r[2][0]) / s, (r[1][2] + r[2][1]) / s, 0.25 * s)
    };
    if a < 0.0 {
        a = -a;
        b = -b;
        c = -c;
        d = -d;
    }
    let _ = a;
    (qfac, [sx, sy, sz], [b, c, d])
}

/// 4x4 row-major affine matrix (voxel i,j,k -> scanner RAS x,y,z in mm).
pub type Mat4 = [[f64; 4]; 4];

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
    [
        [1.0, 0.0, 0.0, 0.0],
        [0.0, 1.0, 0.0, 0.0],
        [0.0, 0.0, 1.0, 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ]
}

pub fn mat4_mul(a: &Mat4, b: &Mat4) -> Mat4 {
    let mut out = [[0.0; 4]; 4];
    for r in 0..4 {
        for c in 0..4 {
            out[r][c] = a[r][0] * b[0][c]
                + a[r][1] * b[1][c]
                + a[r][2] * b[2][c]
                + a[r][3] * b[3][c];
        }
    }
    out
}

pub fn mat4_apply(m: &Mat4, p: [f64; 3]) -> [f64; 3] {
    [
        m[0][0] * p[0] + m[0][1] * p[1] + m[0][2] * p[2] + m[0][3],
        m[1][0] * p[0] + m[1][1] * p[1] + m[1][2] * p[2] + m[1][3],
        m[2][0] * p[0] + m[2][1] * p[1] + m[2][2] * p[2] + m[2][3],
    ]
}

pub fn mat4_invert(m: &Mat4) -> Result<Mat4, String> {
    let a = [
        [m[0][0], m[0][1], m[0][2]],
        [m[1][0], m[1][1], m[1][2]],
        [m[2][0], m[2][1], m[2][2]],
    ];
    let det = a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1])
        - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0])
        + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
    if det.abs() < 1e-18 {
        return Err("Singular 4x4 affine matrix".to_string());
    }
    let inv_det = 1.0 / det;
    let mut inv = [[0.0; 4]; 4];
    inv[0][0] = (a[1][1] * a[2][2] - a[1][2] * a[2][1]) * inv_det;
    inv[0][1] = (a[0][2] * a[2][1] - a[0][1] * a[2][2]) * inv_det;
    inv[0][2] = (a[0][1] * a[1][2] - a[0][2] * a[1][1]) * inv_det;
    inv[1][0] = (a[1][2] * a[2][0] - a[1][0] * a[2][2]) * inv_det;
    inv[1][1] = (a[0][0] * a[2][2] - a[0][2] * a[2][0]) * inv_det;
    inv[1][2] = (a[0][2] * a[1][0] - a[0][0] * a[1][2]) * inv_det;
    inv[2][0] = (a[1][0] * a[2][1] - a[1][1] * a[2][0]) * inv_det;
    inv[2][1] = (a[0][1] * a[2][0] - a[0][0] * a[2][1]) * inv_det;
    inv[2][2] = (a[0][0] * a[1][1] - a[0][1] * a[1][0]) * inv_det;
    let t = [m[0][3], m[1][3], m[2][3]];
    for row in inv.iter_mut().take(3) {
        row[3] = -(row[0] * t[0] + row[1] * t[1] + row[2] * t[2]);
    }
    inv[3][3] = 1.0;
    Ok(inv)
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
        [
            (self.affine[0][0].powi(2) + self.affine[1][0].powi(2) + self.affine[2][0].powi(2))
                .sqrt(),
            (self.affine[0][1].powi(2) + self.affine[1][1].powi(2) + self.affine[2][1].powi(2))
                .sqrt(),
            (self.affine[0][2].powi(2) + self.affine[1][2].powi(2) + self.affine[2][2].powi(2))
                .sqrt(),
        ]
    }

    pub fn voxel_volume(&self) -> f64 {
        let a = &self.affine;
        let det = a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1])
            - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0])
            + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
        det.abs()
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
    if bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b {
        let dec = GzDecoder::new(bytes);
        let mut limited = dec.take((MAX_NIFTI_DECOMPRESSED_BYTES + 1) as u64);
        let mut out = Vec::new();
        limited
            .read_to_end(&mut out)
            .map_err(|e| format!("Failed to gunzip NIfTI: {e}"))?;
        if out.len() > MAX_NIFTI_DECOMPRESSED_BYTES {
            return Err(format!(
                "Decompressed NIfTI exceeds safety limit ({MAX_NIFTI_DECOMPRESSED_BYTES} bytes)"
            ));
        }
        Ok(out)
    } else {
        if bytes.len() > MAX_NIFTI_DECOMPRESSED_BYTES {
            return Err(format!(
                "NIfTI input exceeds safety limit ({MAX_NIFTI_DECOMPRESSED_BYTES} bytes)"
            ));
        }
        Ok(bytes.to_vec())
    }
}

/// Per the NIfTI-1 specification, `scl_slope == 0` (or non-finite) disables intensity scaling
/// completely (`slope = 1`, `inter = 0`) so `scl_inter` is ignored when `scl_slope == 0`.
fn effective_scaling(hdr: &Nifti1Header) -> (f64, f64) {
    if hdr.scl_slope.is_finite() && hdr.scl_slope != 0.0 {
        let inter = if hdr.scl_inter.is_finite() {
            hdr.scl_inter as f64
        } else {
            0.0
        };
        (hdr.scl_slope as f64, inter)
    } else {
        (1.0, 0.0)
    }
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

fn checked_vox_offset(hdr: &Nifti1Header) -> Result<usize, String> {
    if !hdr.vox_offset.is_finite() || hdr.vox_offset < 0.0 {
        return Err(format!("Invalid NIfTI vox_offset {}", hdr.vox_offset));
    }
    Ok((hdr.vox_offset as usize).max(348))
}

pub fn gzip_bytes(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::fast());
    enc.write_all(bytes)
        .map_err(|e| format!("Failed to gzip bytes: {e}"))?;
    enc.finish()
        .map_err(|e| format!("Failed to finish gzip stream: {e}"))
}

fn header_affine(hdr: &Nifti1Header) -> Mat4 {
    let unit_scale: f64 = match hdr.xyzt_units & 0x07 {
        1 => 1000.0, // meters -> mm
        3 => 0.001,  // microns -> mm
        _ => 1.0,    // mm or unspecified
    };
    let mut aff = if hdr.sform_code > 0 {
        sform_to_affine(&hdr.srow)
    } else if hdr.qform_code > 0 {
        qform_to_affine(
            hdr.pixdim[0],
            [hdr.pixdim[1], hdr.pixdim[2], hdr.pixdim[3]],
            hdr.quaternion,
            hdr.qoffset,
        )
    } else {
        let sx = if hdr.pixdim[1] > 0.0 {
            hdr.pixdim[1] as f64
        } else {
            1.0
        };
        let sy = if hdr.pixdim[2] > 0.0 {
            hdr.pixdim[2] as f64
        } else {
            1.0
        };
        let sz = if hdr.pixdim[3] > 0.0 {
            hdr.pixdim[3] as f64
        } else {
            1.0
        };
        [
            [sx, 0.0, 0.0, 0.0],
            [0.0, sy, 0.0, 0.0],
            [0.0, 0.0, sz, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ]
    };
    if (unit_scale - 1.0).abs() > 1e-12 {
        for row in aff.iter_mut().take(3) {
            for cell in row.iter_mut() {
                *cell *= unit_scale;
            }
        }
    }
    aff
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
    for d in 4..=(ndim as usize).min(7) {
        if hdr.dim[d] > 1 {
            return Err(format!(
                "Expected 3D structural NIfTI volume, got {}D volume with dim[{d}]={}",
                ndim, hdr.dim[d]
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
    let vox_offset = checked_vox_offset(&hdr)?;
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
    let (slope, inter) = effective_scaling(&hdr);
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
    let vox_offset = checked_vox_offset(&hdr)?;
    let (width, decode) = hdr.scalar_decoder()?;
    let end = checked_payload_end(vox_offset, total_elems, width)?;
    if raw.len() < end {
        return Err(format!(
            "Truncated 3D vector NIfTI: expected {end} bytes, got {}",
            raw.len()
        ));
    }
    let (slope, inter) = effective_scaling(&hdr);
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
    let vox_offset = checked_vox_offset(&hdr)?;
    let (width, decode) = hdr.scalar_decoder()?;
    let end = checked_payload_end(vox_offset, total_elems, width)?;
    if raw.len() < end {
        return Err(format!(
            "Truncated 2D vector NIfTI: expected {end} bytes, got {}",
            raw.len()
        ));
    }
    let (slope, inter) = effective_scaling(&hdr);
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
    dims: [i16; 8],
    affine: &Mat4,
    datatype: i16,
    bitpix: i16,
    intent_code: i16,
) -> [u8; 352] {
    let mut h = [0u8; 352];
    let write_i16 = |buf: &mut [u8], o: usize, v: i16| buf[o..o + 2].copy_from_slice(&v.to_le_bytes());
    let write_i32 = |buf: &mut [u8], o: usize, v: i32| buf[o..o + 4].copy_from_slice(&v.to_le_bytes());
    let write_f32 = |buf: &mut [u8], o: usize, v: f32| buf[o..o + 4].copy_from_slice(&v.to_le_bytes());

    write_i32(&mut h, 0, 348);
    for (k, &d) in dims.iter().enumerate() {
        write_i16(&mut h, 40 + 2 * k, d);
    }
    write_i16(&mut h, 68, intent_code);
    write_i16(&mut h, 70, datatype);
    write_i16(&mut h, 72, bitpix);

    let rot = [
        [affine[0][0], affine[0][1], affine[0][2]],
        [affine[1][0], affine[1][1], affine[1][2]],
        [affine[2][0], affine[2][1], affine[2][2]],
    ];
    let (qfac, pixdim3, quat) = quaternion_from_mat3(&rot);
    write_f32(&mut h, 76, qfac as f32);
    write_f32(&mut h, 80, pixdim3[0] as f32);
    write_f32(&mut h, 84, pixdim3[1] as f32);
    write_f32(&mut h, 88, pixdim3[2] as f32);
    write_f32(&mut h, 92, 1.0);
    write_f32(&mut h, 108, 352.0);
    write_f32(&mut h, 112, 1.0);
    write_f32(&mut h, 116, 0.0);
    h[123] = 2; // NIFTI_UNITS_MM
    write_i16(&mut h, 252, 1); // qform_code = scanner
    write_i16(&mut h, 254, 1); // sform_code = scanner
    write_f32(&mut h, 256, quat[0] as f32);
    write_f32(&mut h, 260, quat[1] as f32);
    write_f32(&mut h, 264, quat[2] as f32);
    write_f32(&mut h, 268, affine[0][3] as f32);
    write_f32(&mut h, 272, affine[1][3] as f32);
    write_f32(&mut h, 276, affine[2][3] as f32);
    for (r, row) in affine.iter().enumerate().take(3) {
        for (c, &val) in row.iter().enumerate() {
            write_f32(&mut h, 280 + (r * 4 + c) * 4, val as f32);
        }
    }
    h[344..348].copy_from_slice(b"n+1\0");
    h
}

pub fn write_volume(vol: &Volume, dtype: NiftiDtype, compress: bool) -> Result<Vec<u8>, String> {
    let [nx, ny, nz] = vol.dims;
    let dims = [3, nx as i16, ny as i16, nz as i16, 1, 1, 1, 1];
    let (dt, bp, stride) = match dtype {
        NiftiDtype::U8 => (2i16, 8i16, 1usize),
        NiftiDtype::I16 => (4i16, 16i16, 2usize),
        NiftiDtype::F32 => (16i16, 32i16, 4usize),
    };
    let hdr = build_header(dims, &vol.affine, dt, bp, 0);
    let mut out = Vec::with_capacity(352 + vol.data.len() * stride);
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
    let dims_hdr = [2, dims[0] as i16, dims[1] as i16, 1, 1, 1, 1, 1];
    let hdr = build_header(dims_hdr, affine, 16, 32, 0);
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
    let dims = [5, nx as i16, ny as i16, nz as i16, 1, 3, 1, 1];
    let hdr = build_header(dims, &field.affine, 16, 32, 1007);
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
        assert!(err.contains("5D") && err.contains("dim[5]=3"), "unexpected error: {err}");
    }
}
