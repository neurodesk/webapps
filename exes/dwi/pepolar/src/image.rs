// SPDX-License-Identifier: Apache-2.0
//! Images: Gaussian smoothing and cubic B-spline interpolation with exact derivatives.
//!
//! The interpolating B-spline coefficients come from the two-pass recursive filter of Unser
//! (1999), "Splines: a perfect fit for signal and image processing", IEEE Signal Processing
//! Magazine 16(6):22-38, with mirror boundaries.

use rayon::prelude::*;

/// Applies `filter` to every line of `data` (x fastest) along `axis`.
fn filter_lines(
    data: &mut [f64],
    dims: [usize; 3],
    axis: usize,
    filter: impl Fn(&mut [f64]) + Sync,
) {
    let [nx, ny, nz] = dims;
    match axis {
        0 => data.par_chunks_exact_mut(nx).for_each(&filter),
        1 => data.par_chunks_exact_mut(nx * ny).for_each_init(
            || vec![0.0; ny],
            |line, slice| {
                for x in 0..nx {
                    for (y, l) in line.iter_mut().enumerate() {
                        *l = slice[x + nx * y];
                    }
                    filter(line);
                    for (y, l) in line.iter().enumerate() {
                        slice[x + nx * y] = *l;
                    }
                }
            },
        ),
        _ => {
            // Lines along z, in (z, x, y) order, so that threads write disjoint chunks.
            let mut turned = vec![0.0; data.len()];
            turned
                .par_chunks_exact_mut(nz * nx)
                .enumerate()
                .for_each(|(y, chunk)| {
                    for (x, line) in chunk.chunks_exact_mut(nz).enumerate() {
                        for (z, l) in line.iter_mut().enumerate() {
                            *l = data[x + nx * (y + ny * z)];
                        }
                        filter(line);
                    }
                });
            data.par_chunks_exact_mut(nx * ny)
                .enumerate()
                .for_each(|(z, slice)| {
                    for (y, row) in slice.chunks_exact_mut(nx).enumerate() {
                        for (x, v) in row.iter_mut().enumerate() {
                            *v = turned[z + nz * (x + nx * y)];
                        }
                    }
                });
        }
    }
}

/// Gaussian smoothing by `fwhm` mm. At the edges the kernel is cut and normalised.
fn smooth(data: &mut [f64], dims: [usize; 3], voxel_size: [f64; 3], fwhm: f64) {
    for axis in 0..3 {
        let sigma = fwhm / voxel_size[axis] / (8.0 * std::f64::consts::LN_2).sqrt();
        let radius = (4.0 * sigma).ceil() as usize;
        if radius == 0 {
            continue;
        }
        let kernel: Vec<f64> = (0..=radius)
            .map(|i| (-0.5 * (i as f64 / sigma).powi(2)).exp())
            .collect();
        let n = dims[axis];
        filter_lines(data, dims, axis, |line| {
            let source = line.to_vec();
            for (i, v) in line.iter_mut().enumerate() {
                let (mut sum, mut norm) = (0.0, 0.0);
                for j in i.saturating_sub(radius)..(i + radius + 1).min(n) {
                    let w = kernel[i.abs_diff(j)];
                    sum += w * source[j];
                    norm += w;
                }
                *v = sum / norm;
            }
        });
    }
}

/// The pole of the cubic B-spline's inverse filter, √3 - 2.
const POLE: f64 = -0.267_949_192_431_122_7;

/// Turns samples into cubic B-spline coefficients, with mirror boundaries about the first and
/// last sample.
fn prefilter_line(c: &mut [f64]) {
    let n = c.len();
    let period = 2 * n - 2;
    // Σ z^k s(k) over the mirrored line; z^30 is below double precision.
    let mut start = 0.0;
    let mut power = 1.0;
    for k in 0..30 {
        let i = k % period;
        start += power * c[if i < n { i } else { period - i }];
        power *= POLE;
    }
    c[0] = 6.0 * start;
    for i in 1..n {
        c[i] = 6.0 * c[i] + POLE * c[i - 1];
    }
    c[n - 1] = POLE / (POLE * POLE - 1.0) * (c[n - 1] + POLE * c[n - 2]);
    for i in (0..n - 1).rev() {
        c[i] = POLE * (c[i + 1] - c[i]);
    }
}

/// Values and derivatives of the cubic B-spline through the voxels of an image.
pub struct SplineImage {
    dims: [usize; 3],
    coefficients: Vec<f64>,
}

impl SplineImage {
    /// Smooths `data` by `fwhm` mm (0 for none) and fits the spline.
    pub fn new(data: &[f32], dims: [usize; 3], voxel_size: [f64; 3], fwhm: f64) -> Self {
        let mut coefficients: Vec<f64> = data.iter().map(|v| *v as f64).collect();
        if fwhm > 0.0 {
            smooth(&mut coefficients, dims, voxel_size, fwhm);
        }
        for axis in 0..3 {
            filter_lines(&mut coefficients, dims, axis, prefilter_line);
        }
        Self { dims, coefficients }
    }

    /// The image and its gradient (per voxel) at a voxel position; None outside the field of
    /// view, whose voxels reach half a voxel past the outermost centres.
    #[inline]
    pub fn sample(&self, p: [f64; 3]) -> Option<(f64, [f64; 3])> {
        let mut index = [[0usize; 4]; 3];
        let mut w = [[0.0; 4]; 3];
        let mut dw = [[0.0; 4]; 3];
        for a in 0..3 {
            let last = self.dims[a] as isize - 1;
            if !(p[a] >= -0.5 && p[a] <= last as f64 + 0.5) {
                return None;
            }
            let floor = p[a].floor();
            let t = p[a] - floor;
            let s = 1.0 - t;
            w[a] = [
                s * s * s / 6.0,
                2.0 / 3.0 - t * t + t * t * t / 2.0,
                2.0 / 3.0 - s * s + s * s * s / 2.0,
                t * t * t / 6.0,
            ];
            dw[a] = [
                -s * s / 2.0,
                1.5 * t * t - 2.0 * t,
                2.0 * s - 1.5 * s * s,
                t * t / 2.0,
            ];
            for (i, slot) in index[a].iter_mut().enumerate() {
                let j = floor as isize - 1 + i as isize;
                *slot = (if j < 0 {
                    -j
                } else if j > last {
                    2 * last - j
                } else {
                    j
                }) as usize;
            }
        }
        let [nx, ny, _] = self.dims;
        let contiguous = index[0][3] == index[0][0] + 3;
        let mut value = 0.0;
        let mut gradient = [0.0; 3];
        for k in 0..4 {
            let plane = index[2][k] * ny;
            let (mut v, mut gx, mut gy) = (0.0, 0.0, 0.0);
            for j in 0..4 {
                let row = (plane + index[1][j]) * nx;
                let c: [f64; 4] = if contiguous {
                    let at = row + index[0][0];
                    self.coefficients[at..at + 4].try_into().unwrap()
                } else {
                    index[0].map(|i| self.coefficients[row + i])
                };
                let line = w[0][0] * c[0] + w[0][1] * c[1] + w[0][2] * c[2] + w[0][3] * c[3];
                let slope = dw[0][0] * c[0] + dw[0][1] * c[1] + dw[0][2] * c[2] + dw[0][3] * c[3];
                v += w[1][j] * line;
                gx += w[1][j] * slope;
                gy += dw[1][j] * line;
            }
            value += w[2][k] * v;
            gradient[0] += w[2][k] * gx;
            gradient[1] += w[2][k] * gy;
            gradient[2] += dw[2][k] * v;
        }
        Some((value, gradient))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DIMS: [usize; 3] = [9, 7, 4];

    fn image() -> Vec<f32> {
        (0..DIMS.iter().product::<usize>())
            .map(|i| ((i * 37 % 101) as f32).sqrt())
            .collect()
    }

    #[test]
    fn the_spline_passes_through_every_voxel() {
        let data = image();
        let spline = SplineImage::new(&data, DIMS, [1.0; 3], 0.0);
        for z in 0..DIMS[2] {
            for y in 0..DIMS[1] {
                for x in 0..DIMS[0] {
                    let (v, _) = spline.sample([x as f64, y as f64, z as f64]).unwrap();
                    let expected = data[x + DIMS[0] * (y + DIMS[1] * z)] as f64;
                    assert!((v - expected).abs() < 1e-10, "{x} {y} {z}: {v} {expected}");
                }
            }
        }
        assert!(spline.sample([-0.6, 1.0, 1.0]).is_none());
        assert!(spline.sample([1.0, 1.0, 3.6]).is_none());
        assert!(spline.sample([f64::NAN, 1.0, 1.0]).is_none());
    }

    #[test]
    fn the_gradient_matches_finite_differences_up_to_the_edges() {
        let spline = SplineImage::new(&image(), DIMS, [2.0, 2.0, 3.0], 3.0);
        let h = 1e-5;
        for p in [[3.3, 2.7, 1.4], [-0.3, 6.2, 3.3], [8.4, -0.4, -0.2]] {
            let (_, g) = spline.sample(p).unwrap();
            for a in 0..3 {
                let at = |d: f64| {
                    let mut q = p;
                    q[a] += d;
                    spline.sample(q).unwrap().0
                };
                let numeric = (at(h) - at(-h)) / (2.0 * h);
                assert!(
                    (numeric - g[a]).abs() < 1e-7,
                    "{p:?} {a}: {numeric} {}",
                    g[a]
                );
            }
        }
    }

    #[test]
    fn smoothing_keeps_a_constant_and_has_the_requested_width() {
        let dims = [41, 4, 4];
        let mut flat = vec![7.0; 41 * 16];
        smooth(&mut flat, dims, [2.0; 3], 8.0);
        assert!(flat.iter().all(|v| (v - 7.0).abs() < 1e-12));
        let mut line = vec![0.0; 41 * 16];
        for i in 0..16 {
            line[41 * i + 20] = 1.0;
        }
        smooth(&mut line, dims, [2.0; 3], 8.0);
        // Half the height at half the width: 4 mm is 2 voxels.
        assert!((line[22] / line[20] - 0.5).abs() < 1e-12);
    }
}
