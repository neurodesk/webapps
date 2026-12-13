// ponytail: loops mirror the Python index for index.
#![allow(clippy::needless_range_loop, clippy::manual_clamp)]
// SynthSeg preprocess() port: resample to 1 mm, align to RAS, percentile rescale, pad.
// Arithmetic is f64 like the NumPy reference; the model input is stored as f32 at the end.
use crate::nifti::{product, Affine, Volume};
use neurodesk_synth_common::volume::{
    flip_x as common_flip_x, ras_orientation, resample as common_resample,
};
pub use neurodesk_synth_common::volume::{mi, ni};

/// Flip along the first model axis (SynthSeg RandomFlip(flip_axis=0)).
pub fn flip_x(input: &[f32], dims: &[usize; 3]) -> Vec<f32> {
    common_flip_x(input, dims)
}

// SynthSeg resample_volume(volume, aff, [1,1,1]): blur when downsampling, linear interpolation on
// the NumPy arange grid, coordinates clamped to the volume.
pub fn resample_1mm(v: &Volume<f64>) -> Result<Volume<f64>, String> {
    resample(v, 1.0)
}

fn resample(v: &Volume<f64>, voxel_size_mm: f64) -> Result<Volume<f64>, String> {
    let (data, dims, affine) = common_resample(
        &v.data,
        &v.dims,
        &v.affine,
        voxel_size_mm,
        64 * 1024 * 1024,
        "The 1 mm image is too large.",
    )?;
    Ok(Volume {
        data,
        dims,
        pixdim: [voxel_size_mm; 3],
        affine,
        codes: [0, 2], // nibabel: qform unknown, sform aligned, when the affine changed
        units: v.units,
    })
}

pub struct Prepared {
    /// Padded model input, `mi` order.
    pub input: Vec<f32>,
    pub padded: [usize; 3],
    pub aligned: [usize; 3],
    pub offsets: [usize; 3],
    pub axes: [usize; 3],
    pub flips: [bool; 3],
    /// 1 mm volume in the input axis order: the output geometry.
    pub dims: [usize; 3],
    pub affine: Affine,
    pub codes: [i16; 2],
    pub units: u8,
}

// np.percentile(v, p) with linear interpolation; two order statistics via selection, not a full sort.
fn percentile(v: &mut [f64], p: f64) -> f64 {
    let pos = p / 100.0 * (v.len() - 1) as f64;
    let lo = pos.floor() as usize;
    let hi = (lo + 1).min(v.len() - 1);
    let cmp = |a: &f64, b: &f64| a.partial_cmp(b).unwrap();
    let (_, &mut x_lo, rest) = v.select_nth_unstable_by(lo, cmp);
    let x_hi = if hi > lo {
        *rest.select_nth_unstable_by(0, cmp).1
    } else {
        x_lo
    };
    // numpy's _lerp switches form at t >= 0.5 to stay monotonic; match it bit for bit.
    let t = pos - lo as f64;
    if t < 0.5 {
        x_lo + (x_hi - x_lo) * t
    } else {
        x_hi - (x_hi - x_lo) * (1.0 - t)
    }
}

pub fn prepare(v: &Volume<f64>, ct: bool) -> Result<Prepared, String> {
    prepare_at_resolution(v, ct, 1.0)
}

/// The browser can explicitly use a coarser grid after its 1 mm input exceeds GPU limits.
pub fn prepare_at_resolution(
    v: &Volume<f64>,
    ct: bool,
    voxel_size_mm: f64,
) -> Result<Prepared, String> {
    if !(1.0..=3.0).contains(&voxel_size_mm) {
        return Err("Processing voxel size must be between 1 and 3 mm.".into());
    }
    let resampled;
    let r = if voxel_size_mm != 1.0 || v.pixdim.iter().any(|&p| !(0.95..=1.05).contains(&p)) {
        resampled = if voxel_size_mm == 1.0 {
            resample_1mm(v)?
        } else {
            resample(v, voxel_size_mm)?
        };
        &resampled
    } else {
        v
    };
    let neurodesk_synth_common::volume::RasOrientation {
        axes,
        flips,
        aligned,
    } = ras_orientation(&r.affine, &r.dims)?;
    let padded = aligned.map(|s| s.div_ceil(32) * 32).map(|s| s.max(128));
    if product(&padded) > 64 * 1024 * 1024 || aligned.iter().any(|&s| s > i16::MAX as usize) {
        return Err("The 1 mm image is too large.".into());
    }
    let mut im = vec![0f64; product(&aligned)];
    for x in 0..aligned[0] {
        for y in 0..aligned[1] {
            for z in 0..aligned[2] {
                let mut src = [0usize; 3];
                for (a, p) in [x, y, z].into_iter().enumerate() {
                    src[axes[a]] = if flips[a] { aligned[a] - 1 - p } else { p };
                }
                let val = r.data[ni(src[0], src[1], src[2], &r.dims)];
                im[mi(x, y, z, &aligned)] = if ct { val.max(0.0).min(80.0) } else { val };
            }
        }
    }
    let mut scratch = im.clone();
    let (min, max) = (
        percentile(&mut scratch, 0.5),
        percentile(&mut scratch, 99.5),
    );
    drop(scratch);
    let offsets: [usize; 3] = std::array::from_fn(|a| (padded[a] - aligned[a]) / 2);
    let mut input = vec![0f32; product(&padded)];
    for x in 0..aligned[0] {
        for y in 0..aligned[1] {
            for z in 0..aligned[2] {
                let val = im[mi(x, y, z, &aligned)].max(min).min(max);
                let scaled = if max > min {
                    (val - min) / (max - min)
                } else {
                    0.0
                };
                input[mi(x + offsets[0], y + offsets[1], z + offsets[2], &padded)] = scaled as f32;
            }
        }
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
        codes: r.codes,
        units: r.units,
    })
}

/// Aligned-space labels or maps (`mi` order over `p.aligned`) back to the input axis order.
pub fn restore<T: Copy + Default>(labels: &[T], p: &Prepared) -> Volume<T> {
    let d = &p.aligned;
    let mut data = vec![T::default(); product(&p.dims)];
    for x in 0..d[0] {
        for y in 0..d[1] {
            for z in 0..d[2] {
                let mut dst = [0usize; 3];
                for (a, v) in [x, y, z].into_iter().enumerate() {
                    dst[p.axes[a]] = if p.flips[a] { d[a] - 1 - v } else { v };
                }
                data[ni(dst[0], dst[1], dst[2], &p.dims)] = labels[mi(x, y, z, d)];
            }
        }
    }
    Volume {
        data,
        dims: p.dims,
        pixdim: [1.0; 3],
        affine: p.affine,
        codes: p.codes,
        units: p.units,
    }
}
