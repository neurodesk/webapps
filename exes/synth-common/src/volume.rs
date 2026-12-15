// Shared 3D volume math for SynthSeg (f64 storage) and SynthSR (f32 storage).
// Arithmetic runs in f64 with storage conversion via `Scalar`, keeping both bit-identical
// to their respective Python/JS references.
// ponytail: loops mirror the reference index for index; clamp differs from max/min only for NaN, which is rejected earlier.
#![allow(clippy::needless_range_loop, clippy::manual_clamp)]

use crate::nifti::{column_spacing, product, Affine};
use neurodesk_nifti::affine::ras_axes;

/// Voxel storage scalar (`f64` for SynthSeg, `f32` for SynthSR).
pub trait Scalar: Copy {
    fn zero() -> Self;
    fn to_f64(self) -> f64;
    fn from_f64(v: f64) -> Self;
}

impl Scalar for f64 {
    #[inline]
    fn zero() -> Self {
        0.0
    }
    #[inline]
    fn to_f64(self) -> f64 {
        self
    }
    #[inline]
    fn from_f64(v: f64) -> Self {
        v
    }
}

impl Scalar for f32 {
    #[inline]
    fn zero() -> Self {
        0.0
    }
    #[inline]
    fn to_f64(self) -> f64 {
        self as f64
    }
    #[inline]
    fn from_f64(v: f64) -> Self {
        v as f32
    }
}

/// NIfTI memory order: x fastest.
#[inline]
pub fn ni(x: usize, y: usize, z: usize, d: &[usize; 3]) -> usize {
    x + d[0] * (y + d[1] * z)
}

/// Model tensor order (NDHWC / NCDHW spatial): z fastest.
#[inline]
pub fn mi(x: usize, y: usize, z: usize, d: &[usize; 3]) -> usize {
    (x * d[1] + y) * d[2] + z
}

pub fn reflect(i: isize, n: isize) -> usize {
    let p = ((i % (2 * n)) + 2 * n) % (2 * n);
    (if p < n { p } else { 2 * n - 1 - p }) as usize
}

/// `scipy.ndimage.gaussian_filter`: separable, reflect boundaries, `truncate = 4`.
pub fn gaussian<T: Scalar>(data: &[T], dims: &[usize; 3], sigmas: [f64; 3]) -> Vec<T> {
    let mut current: Vec<T> = data.to_vec();
    for axis in 0..3 {
        let sigma = sigmas[axis];
        let radius = (4.0 * sigma + 0.5).floor() as isize;
        if sigma < 1e-15 || radius == 0 {
            continue;
        }
        let kernel: Vec<f64> = (0..=2 * radius)
            .map(|i| (-0.5 * ((i - radius) as f64 / sigma).powi(2)).exp())
            .collect();
        let sum: f64 = kernel.iter().sum();
        let mut out = vec![T::zero(); data.len()];
        let stride = [1, dims[0], dims[0] * dims[1]][axis];
        let n = dims[axis] as isize;
        for z in 0..dims[2] {
            for y in 0..dims[1] {
                for x in 0..dims[0] {
                    let pos = [x, y, z][axis];
                    let base = ni(x, y, z, dims) - pos * stride;
                    let mut value = 0.0f64;
                    for k in -radius..=radius {
                        value += current[base + reflect(pos as isize + k, n) * stride].to_f64()
                            * kernel[(k + radius) as usize]
                            / sum;
                    }
                    out[ni(x, y, z, dims)] = T::from_f64(value);
                }
            }
        }
        current = out;
    }
    current
}

/// Resamples a 3D volume to isotropic `voxel_size_mm`: Gaussian anti-aliasing when downsampling,
/// trilinear interpolation on the NumPy `arange` grid, coordinates clamped to the volume.
pub fn resample<T: Scalar>(
    data: &[T],
    dims: &[usize; 3],
    affine: &Affine,
    voxel_size_mm: f64,
    max_voxels: usize,
    too_large_msg: &str,
) -> Result<(Vec<T>, [usize; 3], Affine), String> {
    let spacing = column_spacing(affine);
    if spacing.iter().any(|&s| !(0.05..=20.0).contains(&s)) {
        return Err("Voxel spacing is outside the supported range (0.05–20 mm).".into());
    }
    let factors = spacing.map(|s| s / voxel_size_mm);
    // Match NumPy arange(start, stop, step), including its endpoint rounding.
    let starts = factors.map(|f| -(f - 1.0) / (2.0 * f));
    let steps = factors.map(|f| 1.0 / f);
    let shape: [usize; 3] = std::array::from_fn(|a| {
        (((starts[a] + steps[a] * (dims[a] as f64 * factors[a]).ceil()) - starts[a]) / steps[a])
            .ceil() as usize
    });
    if product(&shape) > max_voxels {
        return Err(too_large_msg.into());
    }
    let filtered = gaussian(
        data,
        dims,
        factors.map(|f| if f > 1.0 { 0.0 } else { 0.25 / f }),
    );
    let coords: Vec<Vec<f64>> = (0..3)
        .map(|a| {
            (0..shape[a])
                .map(|i| {
                    (starts[a] + i as f64 * ((starts[a] + steps[a]) - starts[a]))
                        .max(0.0)
                        .min((dims[a] - 1) as f64)
                })
                .collect()
        })
        .collect();
    let mut out = vec![T::zero(); product(&shape)];
    for z in 0..shape[2] {
        let fz = coords[2][z];
        let z0 = fz.floor() as usize;
        let z1 = (z0 + 1).min(dims[2] - 1);
        let tz = fz - z0 as f64;
        for y in 0..shape[1] {
            let fy = coords[1][y];
            let y0 = fy.floor() as usize;
            let y1 = (y0 + 1).min(dims[1] - 1);
            let ty = fy - y0 as f64;
            let b00 = dims[0] * (y0 + dims[1] * z0);
            let b10 = dims[0] * (y1 + dims[1] * z0);
            let b01 = dims[0] * (y0 + dims[1] * z1);
            let b11 = dims[0] * (y1 + dims[1] * z1);
            for x in 0..shape[0] {
                let fx = coords[0][x];
                let x0 = fx.floor() as usize;
                let x1 = (x0 + 1).min(dims[0] - 1);
                let tx = fx - x0 as f64;
                let lerp = |b: usize| {
                    filtered[b + x0].to_f64() * (1.0 - tx) + filtered[b + x1].to_f64() * tx
                };
                let (v00, v10, v01, v11) = (lerp(b00), lerp(b10), lerp(b01), lerp(b11));
                out[ni(x, y, z, &shape)] = T::from_f64(
                    (v00 * (1.0 - ty) + v10 * ty) * (1.0 - tz) + (v01 * (1.0 - ty) + v11 * ty) * tz,
                );
            }
        }
    }
    let mut aff = *affine;
    for r in 0..3 {
        for a in 0..3 {
            aff[r][a] /= factors[a];
        }
        aff[r][3] -= (0..3).fold(0.0, |v, a| v + aff[r][a] * 0.5 * (factors[a] - 1.0));
    }
    Ok((out, shape, aff))
}

/// RAS axis permutation, per-axis flip flags, and RAS-aligned dimensions.
pub struct RasOrientation {
    pub axes: [usize; 3],
    pub flips: [bool; 3],
    pub aligned: [usize; 3],
}

/// Computes RAS axis permutation, per-axis flip flags, and RAS-aligned dimensions.
pub fn ras_orientation(affine: &Affine, dims: &[usize; 3]) -> Result<RasOrientation, String> {
    let axes = ras_axes(affine)?;
    let flips: [bool; 3] = std::array::from_fn(|i| affine[i][axes[i]] < 0.0);
    let aligned = axes.map(|a| dims[a]);
    Ok(RasOrientation {
        axes,
        flips,
        aligned,
    })
}

/// Flips a model-order (`mi`) tensor along its first axis (left–right in RAS space).
pub fn flip_x(input: &[f32], dims: &[usize; 3]) -> Vec<f32> {
    let slab = dims[1] * dims[2];
    let mut out = vec![0f32; input.len()];
    for x in 0..dims[0] {
        out[(dims[0] - 1 - x) * slab..(dims[0] - x) * slab]
            .copy_from_slice(&input[x * slab..(x + 1) * slab]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flip_x_is_an_involution() {
        let a: Vec<f32> = (0..24).map(|i| i as f32).collect();
        assert_eq!(flip_x(&flip_x(&a, &[2, 3, 4]), &[2, 3, 4]), a);
    }

    #[test]
    fn gaussian_preserves_constant_fields_for_f32_and_f64() {
        let d = [4, 5, 6];
        let g64 = gaussian(&vec![3.5f64; product(&d)], &d, [1.2, 0.0, 0.8]);
        assert!(g64.iter().all(|&v| (v - 3.5).abs() < 1e-12));
        let g32 = gaussian(&vec![3.5f32; product(&d)], &d, [1.2, 0.0, 0.8]);
        assert!(g32.iter().all(|&v| (v - 3.5).abs() < 1e-6));
    }

    #[test]
    fn resample_rejects_out_of_range_spacing_and_oversized_grids() {
        let tiny = [
            [0.01, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
        ];
        assert!(
            resample(&[0.0f64; 8], &[2, 2, 2], &tiny, 1.0, 1024, "too large")
                .err()
                .unwrap()
                .contains("0.05–20 mm")
        );
        let unit = [
            [2.0, 0.0, 0.0, 0.0],
            [0.0, 2.0, 0.0, 0.0],
            [0.0, 0.0, 2.0, 0.0],
        ];
        assert_eq!(
            resample(&[0.0f32; 8], &[2, 2, 2], &unit, 1.0, 16, "custom limit")
                .err()
                .unwrap(),
            "custom limit"
        );
    }
}
