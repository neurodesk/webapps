//! NIfTI-1 scalar volumes (NIfTI-2 input is translated to NIfTI-1 first) backed by `neurodesk-nifti`.
//! Reading follows SynthSR / `nifti-reader-js` geometry (`read_nifti_reader_js_3d`); writing mirrors
//! `writeVolume` in `packages/synthsr/src/volume.js`.

pub use neurodesk_nifti::affine::Affine;
pub use neurodesk_nifti::volume::Volume3D as Volume;

use neurodesk_nifti::volume::{HeaderSpec, ScalarType, read_nifti_reader_js_3d};
use neurodesk_nifti::{Nifti1Header, nifti2_to_nifti1_bytes};

/// Voxel types `write` stores: float32 for intensities, uint8 for masks.
pub trait Voxel: Copy {
    const SCALAR: ScalarType;
    fn put(self, out: &mut Vec<u8>);
}
impl Voxel for f32 {
    const SCALAR: ScalarType = ScalarType::F32;
    fn put(self, out: &mut Vec<u8>) {
        out.extend_from_slice(&self.to_le_bytes());
    }
}
impl Voxel for u8 {
    const SCALAR: ScalarType = ScalarType::U8;
    fn put(self, out: &mut Vec<u8>) {
        out.push(self);
    }
}

/// `writeVolume`: NIfTI-1, sform only (code 1), spacing from the affine's column norms, `description` in descrip.
pub fn write<T: Voxel>(v: &Volume<T>, description: &str) -> Vec<u8> {
    let mut spec = HeaderSpec::new(&v.dims, T::SCALAR, v.affine);
    spec.time_spacing = 0.0;
    spec.trailing_pixdim = 0.0;
    spec.descrip = description.as_bytes();
    let hdr = spec.encode().expect("valid 3D volume header");
    let mut b = Vec::with_capacity(hdr.len() + v.data.len() * T::SCALAR.bytes());
    b.extend_from_slice(&hdr);
    for &x in &v.data {
        x.put(&mut b);
    }
    b
}

pub fn gunzip(bytes: &[u8]) -> Result<Vec<u8>, String> {
    neurodesk_nifti::gzip::decompress_owned(bytes)
}

pub fn gzip(bytes: &[u8]) -> Vec<u8> {
    neurodesk_nifti::gzip::compress(bytes).expect("gzip into memory")
}

/// SynthSR's reader, after translating a NIfTI-2 header.
pub fn read(bytes: &[u8]) -> Result<Volume<f32>, String> {
    read_nifti_reader_js_3d(&nifti2_to_nifti1_bytes(gunzip(bytes)?)?)
}

/// `readAdditional(buffer, 'binary')`: at most two distinct finite values (after scaling, compared in f64). With
/// two, the larger is the lesion; with one, any nonzero value is.
pub fn read_binary(bytes: &[u8]) -> Result<Volume<u8>, String> {
    let raw = nifti2_to_nifti1_bytes(gunzip(bytes)?)?;
    let geometry = read_nifti_reader_js_3d(&raw)?;
    let header = Nifti1Header::decode(raw[..348].try_into().unwrap());
    let (width, decode) = header.scalar_decoder()?;
    let offset = header.vox_offset as usize;
    let n = geometry.data.len();
    let voxels = raw
        .get(offset..offset + n * width)
        .ok_or("The NIfTI voxel data is truncated.")?;
    let slope = header.scl_slope as f64;
    let (slope, inter) = if slope != 0.0 {
        (slope, header.scl_inter as f64)
    } else {
        (1.0, 0.0)
    };
    let values: Vec<f64> = voxels
        .chunks_exact(width)
        .map(|c| decode(c) * slope + inter)
        .collect();
    let first = values[0];
    let mut second: Option<f64> = None;
    for &v in &values {
        if !v.is_finite() {
            return Err("Lesion maps must contain finite values.".into());
        }
        if v != first && second.is_none() {
            second = Some(v);
        } else if v != first && Some(v) != second {
            return Err("Lesion maps must contain no more than two discrete values.".into());
        }
    }
    let data = match second {
        None => values.iter().map(|&v| u8::from(v != 0.0)).collect(),
        Some(s) => {
            let foreground = first.max(s);
            values.iter().map(|&v| u8::from(v == foreground)).collect()
        }
    };
    Ok(Volume {
        data,
        dims: geometry.dims,
        affine: geometry.affine,
    })
}

/// True for an image holding exactly two distinct values (a mask passed where a scan belongs).
pub fn has_two_values(data: &[f32]) -> bool {
    let first = data[0];
    let mut second: Option<f32> = None;
    for &v in data {
        if v == first || Some(v) == second {
            continue;
        }
        if second.is_none() {
            second = Some(v);
        } else {
            return false;
        }
    }
    second.is_some()
}

#[cfg(test)]
mod tests {
    // The previous JavaScript pipeline and the app's reader accept NIfTI-2; the core must too.
    #[test]
    fn reads_nifti2() {
        let mut b = vec![0u8; 544];
        b[0..4].copy_from_slice(&540i32.to_le_bytes());
        b[4..12].copy_from_slice(b"n+2\0\r\n\x1a\n");
        b[12..14].copy_from_slice(&16i16.to_le_bytes());
        b[14..16].copy_from_slice(&32i16.to_le_bytes());
        for (a, d) in [3i64, 2, 2, 2, 1, 1, 1, 1].iter().enumerate() {
            b[16 + 8 * a..24 + 8 * a].copy_from_slice(&d.to_le_bytes());
        }
        b[168..176].copy_from_slice(&544i64.to_le_bytes());
        b[348..352].copy_from_slice(&1i32.to_le_bytes());
        let sform = [
            [2.0, 0.0, 0.0, -10.0],
            [0.0, 3.0, 0.0, 20.0],
            [0.0, 0.0, 4.0, 30.0],
        ];
        for (r, row) in sform.iter().enumerate() {
            for (c, v) in row.iter().enumerate() {
                let o = 400 + 32 * r + 8 * c;
                b[o..o + 8].copy_from_slice(&f64::to_le_bytes(*v));
            }
        }
        for v in 1..=8 {
            b.extend_from_slice(&(v as f32).to_le_bytes());
        }
        let mut empty = b.clone();
        let v = super::read(&b).unwrap();
        assert_eq!(v.dims, [2, 2, 2]);
        assert_eq!(v.data, (1..=8).map(|v| v as f32).collect::<Vec<_>>());
        assert_eq!(v.affine, sform);
        // A valid quaternion (0.6, 0.8, 0) selected over the sform (audit 2026-11-24): narrowed to f32 its norm
        // exceeds 1; nifti-reader-js gives [[-0.28, 0.96, 0], [0.96, 0.28, 0], [0, 0, -1]] from the f64 header.
        let mut q = b.clone();
        q[344..348].copy_from_slice(&2i32.to_le_bytes());
        for (o, v) in [(104, 1.0), (352, 0.6), (360, 0.8)] {
            q[o..o + 8].copy_from_slice(&f64::to_le_bytes(v));
        }
        for o in [112, 120, 128] {
            q[o..o + 8].copy_from_slice(&1f64.to_le_bytes());
        }
        let close = |q: &[u8], expected: [[f64; 3]; 3]| {
            let affine = super::read(q).unwrap().affine;
            for (row, want) in affine.iter().zip(expected) {
                for (got, want) in row.iter().zip(want) {
                    assert!((got - want).abs() < 1e-6, "{affine:?}");
                }
            }
        };
        close(
            &q,
            [[-0.28, 0.96, 0.0], [0.96, 0.28, 0.0], [0.0, 0.0, -1.0]],
        );
        // A 180° rotation, b = c = sqrt(0.5): |q|^2 is 1 + 2e-16 in f64 (re-audit).
        for o in [352, 360] {
            q[o..o + 8].copy_from_slice(&0.5f64.sqrt().to_le_bytes());
        }
        close(&q, [[0.0, 1.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, -1.0]]);
        // An empty lesion stored scaled: 100 * 0.01 - 1 is 0 in f64, but not with float32 scaling.
        empty[12..14].copy_from_slice(&2i16.to_le_bytes());
        empty[14..16].copy_from_slice(&8i16.to_le_bytes());
        empty[176..184].copy_from_slice(&0.01f64.to_le_bytes());
        empty[184..192].copy_from_slice(&(-1f64).to_le_bytes());
        empty.truncate(544);
        empty.extend_from_slice(&[100; 8]);
        assert_eq!(super::read_binary(&empty).unwrap().data, [0; 8]);
    }
}
