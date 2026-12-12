// ponytail: loops mirror the Python index for index; clamp differs from max/min only for NaN, which is rejected earlier.
#![allow(clippy::needless_range_loop, clippy::manual_clamp)]
// Minimal NIfTI-1 scalar volume I/O (shared helpers in exes/synth-common). Reads to f64 like
// nibabel get_fdata, averages 4D channels like SynthSeg's preprocess(), writes int32 label maps
// and float32 probability maps.
use neurodesk_synth_common::nifti::{
    decode_header, decompress, init_header, put16, put32, qform_affine, sform_affine,
    validate_affine,
};
pub use neurodesk_synth_common::nifti::{product, Affine};

pub struct Volume<T> {
    pub data: Vec<T>,
    pub dims: [usize; 3],
    pub pixdim: [f64; 3],
    pub affine: Affine,
    /// qform_code, sform_code and xyzt_units: nibabel keeps the input's for the 1 mm path and writes
    /// (0, 2, mm) for a resampled image, so the output header mirrors that.
    pub codes: [i16; 2],
    pub units: u8,
}

pub fn read(bytes: &[u8]) -> Result<Volume<f64>, String> {
    // Cap the decompressed size before any header is trusted (a gzip of zeros expands ~1000x).
    const CAP: u64 = 2 << 30;
    let buf = decompress(bytes, Some(CAP), "The decompressed NIfTI exceeds 2 GB.")?;
    let header = decode_header(&buf)?;
    let ndim = header.dim[0] as usize;
    let dim = header.dim;
    if ndim < 3 || (5..=ndim.min(7)).any(|a| dim[a] > 1) {
        return Err("SynthSeg needs a 3D image (or 4D multichannel).".into());
    }
    let dims = [dim[1], dim[2], dim[3]];
    if dims.iter().any(|&d| d < 2) {
        return Err("Unsupported image dimensions.".into());
    }
    let dims = dims.map(|d| d as usize);
    let channels = if ndim >= 4 { dim[4].max(1) as usize } else { 1 };
    if product(&dims).saturating_mul(channels) > 256 * 1024 * 1024 {
        return Err("Unsupported image dimensions.".into());
    }
    let (width, decode) = header.scalar_decoder()?;
    let offset = header.vox_offset;
    if !(352.0..=buf.len() as f32).contains(&offset) {
        return Err("Invalid NIfTI vox_offset.".into());
    }
    let n = product(&dims);
    let raw = buf
        .get(offset as usize..offset as usize + n * channels * width)
        .ok_or("The NIfTI voxel data is truncated.")?;
    // nibabel: a zero or non-finite slope/intercept means "unscaled".
    let (slope, inter) = (header.scl_slope as f64, header.scl_inter as f64);
    let (slope, inter) = if slope != 0.0 && slope.is_finite() && inter.is_finite() {
        (slope, inter)
    } else {
        (1.0, 0.0)
    };
    let mut data = vec![0f64; n];
    for (i, c) in raw.chunks_exact(width).enumerate() {
        let v = decode(c) * slope + inter;
        if !v.is_finite() {
            return Err("The image contains non-finite intensities.".into());
        }
        data[i % n] += v / channels as f64;
    }
    // nibabel: sform when sform_code > 0, else qform when qform_code > 0, else pixdim.
    let pixdim0 = header.pixdim[0] as f64;
    let spatial_pixdim = [
        header.pixdim[1] as f64,
        header.pixdim[2] as f64,
        header.pixdim[3] as f64,
    ];
    let (qcode, scode) = (header.qform_code, header.sform_code);
    let affine = if scode > 0 {
        sform_affine(&header.srow)
    } else if qcode > 0 {
        let (b, c, d) = (
            header.quaternion[0] as f64,
            header.quaternion[1] as f64,
            header.quaternion[2] as f64,
        );
        let a = (1.0 - (b * b + c * c + d * d)).max(0.0).sqrt();
        let qfac = if pixdim0 < 0.0 { -1.0 } else { 1.0 };
        let qoffset = [
            header.qoffset[0] as f64,
            header.qoffset[1] as f64,
            header.qoffset[2] as f64,
        ];
        qform_affine(a, b, c, d, &spatial_pixdim, qfac, qoffset)
    } else {
        // nibabel fallback: shape_zoom_affine with x flipped, origin at the volume centre.
        let mut aff = [[0.0f64; 4]; 3];
        for r in 0..3 {
            let z = spatial_pixdim[r] * if r == 0 { -1.0 } else { 1.0 };
            aff[r][r] = z;
            aff[r][3] = -z * (dims[r] - 1) as f64 / 2.0;
        }
        aff
    };
    validate_affine(&affine)?;
    Ok(Volume {
        data,
        dims,
        pixdim: [
            spatial_pixdim[0].abs(),
            spatial_pixdim[1].abs(),
            spatial_pixdim[2].abs(),
        ],
        affine,
        codes: [qcode, scode],
        units: if header.xyzt_units == 0 {
            2
        } else {
            header.xyzt_units
        }, // nibabel writes mm when the input has no units
    })
}

/// nibabel-style quaternion for an affine whose rotation part is orthonormal; None when it has shear.
fn quaternion(affine: &Affine, pixdim: &[f64; 3]) -> Option<(f64, [f64; 3])> {
    let mut r = [[0f64; 3]; 3];
    for c in 0..3 {
        for row in 0..3 {
            r[row][c] = affine[row][c] / pixdim[c];
        }
    }
    for i in 0..3 {
        for j in 0..3 {
            let dot: f64 = (0..3).map(|k| r[k][i] * r[k][j]).sum();
            if (dot - if i == j { 1.0 } else { 0.0 }).abs() > 1e-4 {
                return None;
            }
        }
    }
    let det = r[0][0] * (r[1][1] * r[2][2] - r[1][2] * r[2][1])
        - r[0][1] * (r[1][0] * r[2][2] - r[1][2] * r[2][0])
        + r[0][2] * (r[1][0] * r[2][1] - r[1][1] * r[2][0]);
    let qfac = if det < 0.0 { -1.0 } else { 1.0 };
    for row in r.iter_mut() {
        row[2] *= qfac;
    }
    let mut a = (1.0 + r[0][0] + r[1][1] + r[2][2]).max(0.0).sqrt() / 2.0;
    let (b, c, d) = if a > 0.5 {
        (
            (r[2][1] - r[1][2]) / (4.0 * a),
            (r[0][2] - r[2][0]) / (4.0 * a),
            (r[1][0] - r[0][1]) / (4.0 * a),
        )
    } else {
        // nifti1 reference: pick the largest diagonal term.
        let xd = 1.0 + r[0][0] - (r[1][1] + r[2][2]);
        let yd = 1.0 + r[1][1] - (r[0][0] + r[2][2]);
        let zd = 1.0 + r[2][2] - (r[0][0] + r[1][1]);
        if xd > 1.0 {
            let b = 0.5 * xd.sqrt();
            a = (r[2][1] - r[1][2]) / (4.0 * b);
            (
                b,
                0.25 * (r[0][1] + r[1][0]) / b,
                0.25 * (r[0][2] + r[2][0]) / b,
            )
        } else if yd > 1.0 {
            let c = 0.5 * yd.sqrt();
            a = (r[0][2] - r[2][0]) / (4.0 * c);
            (
                0.25 * (r[0][1] + r[1][0]) / c,
                c,
                0.25 * (r[1][2] + r[2][1]) / c,
            )
        } else {
            let d = 0.5 * zd.sqrt();
            a = (r[1][0] - r[0][1]) / (4.0 * d);
            (
                0.25 * (r[0][2] + r[2][0]) / d,
                0.25 * (r[1][2] + r[2][1]) / d,
                d,
            )
        }
    };
    let sign = if a < 0.0 { -1.0 } else { 1.0 };
    Some((qfac, [b * sign, c * sign, d * sign]))
}

/// A voxel type `write` stores: int32 labels or float32 probabilities, both 32 bits wide.
pub trait Sample: Copy {
    const DATATYPE: i16;
    const DESCRIP: &'static [u8];
    fn le_bytes(self) -> [u8; 4];
}

impl Sample for i32 {
    const DATATYPE: i16 = 8;
    const DESCRIP: &'static [u8] = b"SynthSeg 2.0 segmentation";
    fn le_bytes(self) -> [u8; 4] {
        self.to_le_bytes()
    }
}

impl Sample for f32 {
    const DATATYPE: i16 = 16;
    const DESCRIP: &'static [u8] = b"SynthSeg 2.0 tissue probability";
    fn le_bytes(self) -> [u8; 4] {
        self.to_le_bytes()
    }
}

pub fn write<T: Sample>(v: &Volume<T>) -> Vec<u8> {
    let (mut b, pixdim) = init_header(
        &v.dims,
        T::DATATYPE,
        32,
        T::DESCRIP,
        &v.affine,
        v.data.len() * 4,
    );
    for a in 4..8 {
        put32(&mut b, 76 + a * 4, 1.0);
    }
    b[123] = v.units;
    // nibabel stores the quaternion even when qform_code is 0.
    if let Some((qfac, q)) = quaternion(&v.affine, &pixdim) {
        put32(&mut b, 76, qfac as f32);
        put16(&mut b, 252, v.codes[0]);
        for i in 0..3 {
            put32(&mut b, 256 + 4 * i, q[i] as f32);
            put32(&mut b, 268 + 4 * i, v.affine[i][3] as f32);
        }
    }
    put16(&mut b, 254, v.codes[1].max(1));
    for (i, x) in v.data.iter().enumerate() {
        b[352 + 4 * i..356 + 4 * i].copy_from_slice(&x.le_bytes());
    }
    b
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn qform_roundtrips_rotations_with_a_negative_scalar_quaternion() {
        for axis in 0..3 {
            let angle = 220.0f64.to_radians();
            let mut affine = [[0.0; 4]; 3];
            affine[axis][axis] = 1.0;
            let (first, second) = ((axis + 1) % 3, (axis + 2) % 3);
            affine[first][first] = angle.cos();
            affine[first][second] = -angle.sin();
            affine[second][first] = angle.sin();
            affine[second][second] = angle.cos();
            let volume = Volume {
                data: vec![0i32; 8],
                dims: [2; 3],
                pixdim: [1.0; 3],
                affine,
                codes: [1, 1],
                units: 2,
            };
            let mut bytes = write(&volume);
            // Force the reader to use qform so a correct sform cannot hide a bad quaternion.
            bytes[254..256].copy_from_slice(&0i16.to_le_bytes());
            let decoded = read(&bytes).unwrap();
            for (actual, expected) in decoded.affine.iter().flatten().zip(affine.iter().flatten()) {
                assert!((actual - expected).abs() < 1e-6, "{actual} != {expected}");
            }
        }
    }
}
