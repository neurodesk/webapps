//! Higher-order image interpolators matching ITK's `BSplineInterpolateImageFunction`
//! and `GaussianInterpolateImageFunction` (ANTs `BSpline[order]` and `Gaussian[sigma,alpha]`).

use std::f64::consts::SQRT_2;

use crate::{Error, NiftiImage, Result};

/// Maximum B-spline order supported by ITK's `BSplineInterpolateImageFunction`.
pub const MAX_BSPLINE_ORDER: u8 = 5;

/// Error function `erf(x)` to full IEEE-754 `f64` precision using W. J. Cody's
/// rational Chebyshev approximation (Math. Comp. 23, 1969, 631-637).
#[allow(clippy::excessive_precision)]
pub(crate) fn erf(x: f64) -> f64 {
    if x.is_nan() {
        return f64::NAN;
    }
    let ax = x.abs();
    if ax <= 0.46875 {
        const A: [f64; 5] = [
            3.161_123_743_870_565_6e00,
            1.138_641_541_510_501_6e02,
            3.774_852_376_853_020_2e02,
            3.209_377_589_138_469_5e03,
            1.857_777_061_846_031_5e-01,
        ];
        const B: [f64; 4] = [
            2.360_129_095_234_412_1e01,
            2.440_246_379_344_441_7e02,
            1.282_616_526_077_372_3e03,
            2.844_236_833_439_170_6e03,
        ];
        let y = ax * ax;
        let num = (((A[4] * y + A[0]) * y + A[1]) * y + A[2]) * y + A[3];
        let den = (((y + B[0]) * y + B[1]) * y + B[2]) * y + B[3];
        x * num / den
    } else if ax <= 4.0 {
        const C: [f64; 9] = [
            5.641_884_969_886_700_9e-01,
            8.883_149_794_388_375_9e00,
            6.611_919_063_714_162_9e01,
            2.986_351_381_974_001_3e02,
            8.819_522_212_417_690_9e02,
            1.712_047_612_634_070_6e03,
            2.051_078_377_826_071_5e03,
            1.230_339_354_797_997_3e03,
            2.153_115_354_744_038_5e-08,
        ];
        const D: [f64; 8] = [
            1.574_492_611_070_983_5e01,
            1.176_939_508_913_124_9e02,
            5.371_811_018_620_098_6e02,
            1.621_389_574_566_690_2e03,
            3.290_799_235_733_459_6e03,
            4.362_619_090_143_247_2e03,
            3.439_367_674_143_721_6e03,
            1.230_339_354_803_749_4e03,
        ];
        let num = (((((((C[8] * ax + C[0]) * ax + C[1]) * ax + C[2]) * ax + C[3]) * ax + C[4])
            * ax
            + C[5])
            * ax
            + C[6])
            * ax
            + C[7];
        let den = (((((((ax + D[0]) * ax + D[1]) * ax + D[2]) * ax + D[3]) * ax + D[4]) * ax
            + D[5])
            * ax
            + D[6])
            * ax
            + D[7];
        let erfc = (-ax * ax).exp() * num / den;
        (1.0 - erfc).copysign(x)
    } else if ax < 26.543 {
        const P: [f64; 6] = [
            3.053_266_349_612_323_4e-01,
            3.603_448_999_498_044_4e-01,
            1.257_817_261_112_292_5e-01,
            1.608_378_514_874_227_7e-02,
            6.587_491_615_298_378_0e-04,
            1.631_538_713_730_209_8e-02,
        ];
        const Q: [f64; 5] = [
            2.568_520_192_289_822_4e00,
            1.872_952_849_923_460_5e00,
            5.279_051_029_514_284_1e-01,
            6.051_834_131_244_131_9e-02,
            2.335_204_976_268_691_9e-03,
        ];
        let y = 1.0 / (ax * ax);
        let num = ((((P[5] * y + P[0]) * y + P[1]) * y + P[2]) * y + P[3]) * y + P[4];
        let den = ((((y + Q[0]) * y + Q[1]) * y + Q[2]) * y + Q[3]) * y + Q[4];
        let erfc = ((-ax * ax).exp() / ax)
            * (std::f64::consts::FRAC_1_SQRT_2 * 0.797_884_560_802_865_4 - y * num / den);
        (1.0 - erfc).copysign(x)
    } else {
        1.0_f64.copysign(x)
    }
}

fn is_inside_itk_buffer(voxel: [f64; 3], dims: [usize; 3]) -> bool {
    (0..3).all(|axis| {
        voxel[axis].is_finite() && voxel[axis] >= -0.5 && voxel[axis] < dims[axis] as f64 - 0.5
    })
}

/// ITK's `BSplineDecompositionImageFilter` poles for spline orders 0..=5.
fn bspline_poles(order: u8) -> Vec<f64> {
    match order {
        0 | 1 => Vec::new(),
        2 => vec![8.0_f64.sqrt() - 3.0],
        3 => vec![3.0_f64.sqrt() - 2.0],
        4 => vec![
            (664.0 - 438_976.0_f64.sqrt()).sqrt() + 304.0_f64.sqrt() - 19.0,
            (664.0 + 438_976.0_f64.sqrt()).sqrt() - 304.0_f64.sqrt() - 19.0,
        ],
        5 => vec![
            0.5 * ((270.0 - 70_980.0_f64.sqrt()).sqrt() + 105.0_f64.sqrt() - 13.0),
            0.5 * ((270.0 + 70_980.0_f64.sqrt()).sqrt() - 105.0_f64.sqrt() - 13.0),
        ],
        _ => unreachable!("B-spline order validated before pole lookup"),
    }
}

/// 1-D mirror-boundary B-spline prefilter (`itk::BSplineDecompositionImageFilter`).
fn decompose_1d(line: &mut [f64], poles: &[f64]) {
    let n = line.len();
    if n <= 1 || poles.is_empty() {
        return;
    }
    let mut gain = 1.0;
    for &z in poles {
        gain *= (1.0 - z) * (1.0 - 1.0 / z);
    }
    for value in line.iter_mut() {
        *value *= gain;
    }
    const TOLERANCE: f64 = 1.0e-10;
    for &z in poles {
        let horizon = (TOLERANCE.ln() / z.abs().ln()).ceil() as usize;
        if horizon < n {
            let mut zn = z;
            let mut sum = line[0];
            for value in &line[1..horizon] {
                sum += zn * *value;
                zn *= z;
            }
            line[0] = sum;
        } else {
            let mut zn = z;
            let iz = 1.0 / z;
            let mut z2n = z.powi((n - 1) as i32);
            let mut sum = line[0] + z2n * line[n - 1];
            z2n = z2n * z2n * iz;
            for value in &line[1..n - 1] {
                sum += (zn + z2n) * *value;
                zn *= z;
                z2n *= iz;
            }
            line[0] = sum / (1.0 - zn * zn);
        }
        for i in 1..n {
            line[i] += z * line[i - 1];
        }
        line[n - 1] = (z / (z * z - 1.0)) * (z * line[n - 2] + line[n - 1]);
        for i in (0..n - 1).rev() {
            line[i] = z * (line[i + 1] - line[i]);
        }
    }
}

/// Mirror-boundary index into `[0, dim)` matching `itk::BSplineInterpolateImageFunction`.
fn mirror_index(mut index: isize, dim: usize) -> usize {
    if dim <= 1 {
        return 0;
    }
    let period = (2 * dim - 2) as isize;
    if index < 0 {
        index = -index;
    }
    if index >= period {
        index %= period;
    }
    if index >= dim as isize {
        index = period - index;
    }
    index as usize
}

/// 1-D B-spline starting index and `(order + 1)` weights at continuous index `x`.
fn bspline_weights_1d(x: f64, order: u8) -> (isize, [f64; 6]) {
    let half = (order / 2) as isize;
    let start = if order % 2 == 1 {
        x.floor() as isize - half
    } else {
        (x + 0.5).floor() as isize - half
    };
    let mut weights = [0.0; 6];
    let count = order as usize + 1;
    for (k, weight) in weights.iter_mut().take(count).enumerate() {
        let t = (x - (start + k as isize) as f64).abs();
        *weight = match order {
            // Order 0 has support width 1; `start = floor(x + 0.5)` already picks
            // the nearest voxel, so its sole weight is always 1 (matching ITK).
            0 => 1.0,
            1 => (1.0 - t).max(0.0),
            2 => {
                if t < 0.5 {
                    0.75 - t * t
                } else if t < 1.5 {
                    let d = 1.5 - t;
                    0.5 * d * d
                } else {
                    0.0
                }
            }
            3 => {
                if t < 1.0 {
                    (2.0 / 3.0) - t * t + 0.5 * t * t * t
                } else if t < 2.0 {
                    let d = 2.0 - t;
                    d * d * d / 6.0
                } else {
                    0.0
                }
            }
            4 => {
                if t < 0.5 {
                    let t2 = t * t;
                    115.0 / 192.0 - 0.625 * t2 + 0.25 * t2 * t2
                } else if t < 1.5 {
                    let t2 = t * t;
                    (55.0 + 20.0 * t - 120.0 * t2 + 80.0 * t2 * t - 16.0 * t2 * t2) / 96.0
                } else if t < 2.5 {
                    let d = 2.5 - t;
                    let d2 = d * d;
                    d2 * d2 / 24.0
                } else {
                    0.0
                }
            }
            5 => {
                if t < 1.0 {
                    let t2 = t * t;
                    let t4 = t2 * t2;
                    11.0 / 20.0 - 0.5 * t2 + 0.25 * t4 - (1.0 / 12.0) * t4 * t
                } else if t < 2.0 {
                    let t2 = t * t;
                    let t3 = t2 * t;
                    let t4 = t2 * t2;
                    let t5 = t4 * t;
                    17.0 / 40.0 + (5.0 / 8.0) * t - (7.0 / 4.0) * t2 + (5.0 / 4.0) * t3
                        - (3.0 / 8.0) * t4
                        + (1.0 / 24.0) * t5
                } else if t < 3.0 {
                    let d = 3.0 - t;
                    let d2 = d * d;
                    d2 * d2 * d / 120.0
                } else {
                    0.0
                }
            }
            _ => unreachable!("B-spline order validated before evaluation"),
        };
    }
    (start, weights)
}

/// Precomputed 3-D B-spline coefficient volume (`itk::BSplineInterpolateImageFunction`).
pub(crate) struct BSplineVolume {
    dims: [usize; 3],
    order: u8,
    coeffs: Vec<f64>,
}

impl BSplineVolume {
    pub(crate) fn from_image(image: &NiftiImage, order: u8) -> Result<Self> {
        if order > MAX_BSPLINE_ORDER {
            return Err(Error(format!(
                "B-spline interpolation order must be between 0 and {MAX_BSPLINE_ORDER} (got {order})"
            )));
        }
        let dims = image.grid.dims;
        let poles = bspline_poles(order);
        let mut coeffs: Vec<f64> = image.data.iter().map(|&v| v as f64).collect();
        if !poles.is_empty() {
            let [nx, ny, nz] = dims;
            // X pass (contiguous rows)
            for z in 0..nz {
                for y in 0..ny {
                    let base = nx * (y + ny * z);
                    decompose_1d(&mut coeffs[base..base + nx], &poles);
                }
            }
            // Y pass
            let mut line = vec![0.0; ny.max(nz)];
            for z in 0..nz {
                for x in 0..nx {
                    for (y, slot) in line.iter_mut().take(ny).enumerate() {
                        *slot = coeffs[x + nx * (y + ny * z)];
                    }
                    decompose_1d(&mut line[..ny], &poles);
                    for (y, &value) in line.iter().take(ny).enumerate() {
                        coeffs[x + nx * (y + ny * z)] = value;
                    }
                }
            }
            // Z pass
            for y in 0..ny {
                for x in 0..nx {
                    for (z, slot) in line.iter_mut().take(nz).enumerate() {
                        *slot = coeffs[x + nx * (y + ny * z)];
                    }
                    decompose_1d(&mut line[..nz], &poles);
                    for (z, &value) in line.iter().take(nz).enumerate() {
                        coeffs[x + nx * (y + ny * z)] = value;
                    }
                }
            }
        }
        Ok(Self {
            dims,
            order,
            coeffs,
        })
    }

    pub(crate) fn evaluate(&self, voxel: [f64; 3], background: f32) -> f32 {
        if !is_inside_itk_buffer(voxel, self.dims) {
            return background;
        }
        let count = self.order as usize + 1;
        let (sx, wx) = bspline_weights_1d(voxel[0], self.order);
        let (sy, wy) = bspline_weights_1d(voxel[1], self.order);
        let (sz, wz) = bspline_weights_1d(voxel[2], self.order);
        let [nx, ny, nz] = self.dims;
        let mut ix = [0_usize; 6];
        let mut iy = [0_usize; 6];
        let mut iz = [0_usize; 6];
        for k in 0..count {
            ix[k] = mirror_index(sx + k as isize, nx);
            iy[k] = mirror_index(sy + k as isize, ny);
            iz[k] = mirror_index(sz + k as isize, nz);
        }
        let mut sum = 0.0;
        for kz in 0..count {
            let z_off = ny * iz[kz];
            let wzk = wz[kz];
            for ky in 0..count {
                let wyz = wy[ky] * wzk;
                let base = nx * (iy[ky] + z_off);
                for kx in 0..count {
                    sum += wx[kx] * wyz * self.coeffs[base + ix[kx]];
                }
            }
        }
        sum as f32
    }
}

/// Precomputed parameters for ITK's `GaussianInterpolateImageFunction`
/// (ANTs `-n Gaussian[sigma,alpha]`, with `sigma` in physical millimetres).
pub(crate) struct GaussianInterpolator<'a> {
    image: &'a NiftiImage,
    cutoff: [f64; 3],
    erf_scale: [f64; 3],
}

impl<'a> GaussianInterpolator<'a> {
    pub(crate) fn new(image: &'a NiftiImage, sigma: f64, alpha: f64) -> Result<Self> {
        if !sigma.is_finite() || sigma <= 0.0 {
            return Err(Error(
                "Gaussian interpolation sigma must be finite and positive".into(),
            ));
        }
        if !alpha.is_finite() || alpha <= 0.0 {
            return Err(Error(
                "Gaussian interpolation alpha must be finite and positive".into(),
            ));
        }
        let mut cutoff = [0.0; 3];
        let mut erf_scale = [0.0; 3];
        for axis in 0..3 {
            let spacing = (0..3)
                .map(|row| image.grid.lps_from_voxel.0[row][axis].powi(2))
                .sum::<f64>()
                .sqrt();
            if !spacing.is_finite() || spacing <= 0.0 {
                return Err(Error(
                    "Gaussian interpolation requires positive voxel spacing".into(),
                ));
            }
            cutoff[axis] = sigma * alpha / spacing;
            erf_scale[axis] = spacing / (SQRT_2 * sigma);
        }
        Ok(Self {
            image,
            cutoff,
            erf_scale,
        })
    }

    pub(crate) fn evaluate(
        &self,
        voxel: [f64; 3],
        background: f32,
        scratch: &mut [Vec<f64>; 3],
    ) -> f32 {
        let dims = self.image.grid.dims;
        if !is_inside_itk_buffer(voxel, dims) {
            return background;
        }
        let mut bounds = [(0_usize, 0_usize); 3];
        for axis in 0..3 {
            let max_idx = dims[axis] as isize - 1;
            let lo = ((voxel[axis] - self.cutoff[axis] + 0.5).floor() as isize).clamp(0, max_idx);
            let hi = ((voxel[axis] + self.cutoff[axis] - 0.5).ceil() as isize).clamp(0, max_idx);
            let (b, e) = if lo <= hi {
                (lo as usize, hi as usize)
            } else {
                let nearest = (voxel[axis].round() as isize).clamp(0, max_idx) as usize;
                (nearest, nearest)
            };
            bounds[axis] = (b, e);
            let weights = &mut scratch[axis];
            weights.clear();
            let scale = self.erf_scale[axis];
            let mut prev = erf((b as f64 - 0.5 - voxel[axis]) * scale);
            for i in b..=e {
                let next = erf((i as f64 + 0.5 - voxel[axis]) * scale);
                weights.push(next - prev);
                prev = next;
            }
        }
        let [nx, ny, _] = dims;
        let data = &self.image.data;
        let mut numerator = 0.0;
        let mut denominator = 0.0;
        for (kz, iz) in (bounds[2].0..=bounds[2].1).enumerate() {
            let wz = scratch[2][kz];
            let z_off = ny * iz;
            for (ky, iy) in (bounds[1].0..=bounds[1].1).enumerate() {
                let wyz = scratch[1][ky] * wz;
                let base = nx * (iy + z_off);
                for (kx, ix) in (bounds[0].0..=bounds[0].1).enumerate() {
                    let w = scratch[0][kx] * wyz;
                    numerator += w * data[base + ix] as f64;
                    denominator += w;
                }
            }
        }
        if denominator > 0.0 {
            (numerator / denominator) as f32
        } else {
            background
        }
    }
}

#[cfg(test)]
mod tests {
    use super::erf;

    #[test]
    #[allow(clippy::excessive_precision)]
    fn erf_matches_known_reference_values_to_f64_precision() {
        // Exact / 17-digit reference values for erf(x) across all three regions.
        let cases = [
            (0.0, 0.0),
            (0.1, 0.112_462_916_018_284_90),
            (0.46875, 0.492_613_473_217_937_97),
            (0.5, 0.520_499_877_813_046_52),
            (1.0, 0.842_700_792_949_714_89),
            (2.0, 0.995_322_265_018_952_71),
            (3.99, 0.999_999_983_260_788_65),
            (4.01, 0.999_999_985_803_060_60),
            (5.0, 0.999_999_999_998_462_56),
            (10.0, 1.0),
        ];
        for (x, expected) in cases {
            let actual = erf(x);
            assert!(
                (actual - expected).abs() < 1e-14,
                "erf({x}): got {actual:.17}, expected {expected:.17}"
            );
            assert_eq!(erf(-x), -actual);
        }
    }
}
