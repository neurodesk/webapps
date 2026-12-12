// ponytail: loops mirror the JS port index for index; clamp differs from max/min only for NaN, which is rejected earlier.
#![allow(clippy::needless_range_loop, clippy::manual_clamp)]
// SynthSR spatial/intensity contract, ported from packages/synthsr/src/volume.js.
// Arithmetic is f64 with f32 storage at the same points as the JS, so results match bit for bit.
use crate::nifti::{product, Affine, Volume};
use neurodesk_synth_common::volume::{
    flip_x, gaussian, mi, ni as index, ras_orientation, resample as common_resample,
};

pub fn resample_1mm(v: &Volume<f32>) -> Result<Volume<f32>, String> {
    let (data, dims, affine) = common_resample(
        &v.data,
        &v.dims,
        &v.affine,
        1.0,
        48 * 1024 * 1024,
        "The 1 mm output is too large. Crop excess background before synthesis.",
    )?;
    Ok(Volume { data, dims, affine })
}

pub struct Prepared {
    pub input: Vec<f32>,
    pub padded: [usize; 3],
    pub aligned: [usize; 3],
    pub offsets: [usize; 3],
    pub axes: [usize; 3],
    pub flips: [bool; 3],
    pub dims: [usize; 3],
    pub affine: Affine,
}

pub fn prepare(v: &Volume<f32>, ct: bool) -> Result<Prepared, String> {
    let r = resample_1mm(v)?;
    let neurodesk_synth_common::volume::RasOrientation {
        axes,
        flips,
        aligned,
    } = ras_orientation(&r.affine, &r.dims)?;
    let padded = aligned.map(|s| s.div_ceil(32) * 32);
    let offsets: [usize; 3] = std::array::from_fn(|a| (padded[a] - aligned[a]) / 2);
    let mut input = vec![0f32; product(&padded)];
    let has_padding = input.len() > r.data.len();
    let (mut min, mut max) = (f64::INFINITY, f64::NEG_INFINITY);
    for x in 0..aligned[0] {
        for y in 0..aligned[1] {
            for z in 0..aligned[2] {
                let mut src = [0usize; 3];
                for (a, p) in [x, y, z].into_iter().enumerate() {
                    src[axes[a]] = if flips[a] { aligned[a] - 1 - p } else { p };
                }
                let mut val = r.data[index(src[0], src[1], src[2], &r.dims)] as f64;
                if ct {
                    val = val.max(0.0).min(80.0);
                }
                input[mi(x + offsets[0], y + offsets[1], z + offsets[2], &padded)] = val as f32;
                min = min.min(val);
                max = max.max(val);
            }
        }
    }
    if max <= min {
        return Err("The input has no intensity variation after preprocessing.".into());
    }
    if has_padding {
        min = min.min(0.0);
        max = max.max(0.0);
    }
    for v in input.iter_mut() {
        *v = ((*v as f64 - min) / (max - min)) as f32;
    }
    Ok(Prepared {
        input,
        padded,
        aligned,
        offsets,
        axes,
        flips,
        dims: r.dims,
        affine: r.affine,
    })
}

pub fn flip_input(input: &[f32], dims: &[usize; 3]) -> Vec<f32> {
    flip_x(input, dims)
}

pub fn finish(prediction: &[f32], p: &Prepared, sharpen: bool) -> Volume<u8> {
    let (d, pd, o) = (&p.aligned, &p.padded, &p.offsets);
    let mut aligned = vec![0f32; product(d)];
    for x in 0..d[0] {
        for y in 0..d[1] {
            for z in 0..d[2] {
                aligned[index(x, y, z, d)] = prediction[mi(x + o[0], y + o[1], z + o[2], pd)];
            }
        }
    }
    if sharpen {
        let smooth = gaussian(&aligned, d, [1.5; 3]);
        for (a, s) in aligned.iter_mut().zip(&smooth) {
            *a = (2.0 * *a as f64 - *s as f64) as f32;
        }
    }
    let mut data = vec![0u8; product(&p.dims)];
    for x in 0..d[0] {
        for y in 0..d[1] {
            for z in 0..d[2] {
                let mut dst = [0usize; 3];
                for (a, v) in [x, y, z].into_iter().enumerate() {
                    dst[p.axes[a]] = if p.flips[a] { d[a] - 1 - v } else { v };
                }
                // numpy uint8 conversion truncates, it does not round.
                data[index(dst[0], dst[1], dst[2], &p.dims)] =
                    (2.0 * aligned[index(x, y, z, d)] as f64)
                        .max(0.0)
                        .min(255.0) as u8;
            }
        }
    }
    Volume {
        data,
        dims: p.dims,
        affine: p.affine,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_constant_images_before_padding() {
        for size in [2, 32] {
            for value in [-5.0, 0.0, 5.0] {
                let v = Volume {
                    data: vec![value; size * size * size],
                    dims: [size; 3],
                    affine: [[1., 0., 0., 0.], [0., 1., 0., 0.], [0., 0., 1., 0.]],
                };
                assert!(prepare(&v, false).err().unwrap().contains("variation"));
            }
        }
        let v = Volume {
            data: (0..8).map(|i| 100.0 + i as f32).collect(),
            dims: [2; 3],
            affine: [[1., 0., 0., 0.], [0., 1., 0., 0.], [0., 0., 1., 0.]],
        };
        assert!(prepare(&v, true).err().unwrap().contains("variation"));
        assert!(prepare(&v, false).is_ok());
    }
}
