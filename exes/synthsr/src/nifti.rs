// ponytail: loops mirror the JS port index for index; clamp differs from max/min only for NaN, which is rejected earlier.
#![allow(clippy::needless_range_loop, clippy::manual_clamp)]
// Minimal NIfTI-1 scalar volume I/O (shared header/affine helpers in exes/nifti). Mirrors
// packages/synthsr/src/volume.js readVolume/writeVolume and the affine rules of nifti-reader-js
// so both front ends see identical geometry.
pub use neurodesk_nifti::affine::Affine;
use neurodesk_nifti::affine::{qform_affine, sform_affine, validate_affine};
pub use neurodesk_nifti::product;
use neurodesk_nifti::{decode_nifti1, init_nifti1_header, put16};
use std::io::Read;

pub struct Volume<T> {
    pub data: Vec<T>,
    pub dims: [usize; 3],
    pub affine: Affine,
}

pub fn read(bytes: &[u8]) -> Result<Volume<f32>, String> {
    let owned;
    let buf = if bytes.starts_with(&[0x1f, 0x8b]) {
        let mut v = Vec::new();
        flate2::read::MultiGzDecoder::new(bytes)
            .read_to_end(&mut v)
            .map_err(|e| format!("Cannot decompress NIfTI: {e}"))?;
        owned = v;
        &owned[..]
    } else {
        bytes
    };
    let header = decode_nifti1(buf)?;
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
            return Err("The image contains non-finite intensities. Clean NaN/Infinity values before synthesis.".into());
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
        if qcode < 1 && scode < 1 {
            for r in 0..3 {
                aff[r][r] = spatial_pixdim[r];
            }
        }
        aff
    };
    let scale = match header.xyzt_units & 7 {
        1 => 1000.0,
        3 => 0.001,
        _ => 1.0,
    };
    for row in affine.iter_mut() {
        for v in row.iter_mut() {
            *v *= scale;
        }
    }
    validate_affine(&affine)?;
    Ok(Volume { data, dims, affine })
}

pub fn write(v: &Volume<u8>) -> Vec<u8> {
    let (mut b, _) = init_nifti1_header(
        &v.dims,
        2,
        8,
        b"SynthSR synthetic T1; 1mm; not acquired T1",
        &v.affine,
        v.data.len(),
    );
    b[123] = 2;
    put16(&mut b, 254, 1);
    b[352..].copy_from_slice(&v.data);
    b
}
