// SPDX-License-Identifier: Apache-2.0
//! The image model of Andersson, Skare and Ashburner (2003), NeuroImage 20:870-888: one field
//! and one head position per volume explain every volume's distortion. This module gives the
//! objective and its Gauss-Newton expansion at one resolution.
//!
//! At a lattice voxel x, volume m is undistorted by
//!
//! f_m(x) = y_m(R_m(x) + T_m ω(x) p_m) · (1 + T_m p_m · ∇ω(x)),
//!
//! with the field ω in Hz, the total readout time T_m in seconds, the phase encoding vector p_m
//! in voxels and the head position R_m. The objective is
//!
//! E = 1/(V·M) Σ_x Σ_m (f_m(x) - f̄(x))² + λ/2 wᵀBw + κ/2 (sᵀw)²
//!
//! over the V voxels that are inside every volume (with M volumes, so 2/(V·M) reduces to 1/V
//! for a two-volume pair and keeps the data-to-regularisation balance invariant to replicating
//! volumes). sᵀw is the mean of the field over the head.
//! The last term only picks one of equivalent solutions: adding a constant to the field and
//! moving every head position along its phase encoding axis leaves the images as they are. The
//! scanner's centre frequency is set on the head, so that mean is put at 0 Hz.

use rayon::prelude::*;

use crate::field::{Bending, Channel, FieldBasis, Knots, Normal, pairs};
use crate::image::SplineImage;
use crate::rigid::{self, Rigid};

/// κ, in squared intensity (of a mean of 100) per Hz². The images say nothing about the mean,
/// so any positive value gives a mean of 0; this one is of the order of the images' own
/// curvature, which keeps the linear systems well conditioned.
const MEAN_FIELD_WEIGHT: f64 = 1.0;

/// How one volume was acquired.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Encoding {
    /// Phase encoding direction in voxel axes, a unit vector.
    pub direction: [f64; 3],
    /// Total readout time, seconds.
    pub readout_time: f64,
}

/// The unknowns: the field's coefficients (Hz) and each volume's head position. The first
/// volume is the reference and does not move.
#[derive(Clone, Debug)]
pub struct State {
    pub coefficients: Vec<f64>,
    pub motion: Vec<Rigid>,
}

/// The number of motion parameters of a volume.
pub const MOTION: usize = 6;

pub struct Level<'a> {
    pub dims: [usize; 3],
    pub voxel_size: [f64; 3],
    pub encodings: &'a [Encoding],
    pub images: Vec<SplineImage>,
    pub stride: [usize; 3],
    pub basis: FieldBasis,
    pub bending: Bending,
    pub lambda: f64,
    /// s, when the head positions are estimated; without them the images determine the mean.
    mean_field: Option<Vec<f64>>,
    channels: Vec<Channel>,
}

/// The second-order expansion of the objective at a state, without the terms of `Level`.
pub struct Expansion {
    /// 1 / V, the scale of `normal`.
    pub scale: f64,
    pub normal: Normal,
    /// The gradient of the whole objective with respect to the coefficients.
    pub gradient: Vec<f64>,
    pub motion_gradient: Vec<f64>,
    /// Motion by motion, row major.
    pub motion_normal: Vec<f64>,
    /// Coefficients by motion: one column of coefficients per motion parameter.
    pub cross: Vec<Vec<f64>>,
}

/// One volume at one voxel: the undistorted value and its derivatives.
#[derive(Clone, Copy, Default)]
struct Sample {
    value: f64,
    /// By the field's channels.
    field: [f64; 4],
    motion: [f64; MOTION],
}

/// A head position in the form the voxel loop uses.
struct Pose {
    rotation: rigid::Mat3,
    derivatives: [rigid::Mat3; 3],
    translation: [f64; 3],
}

struct SliceExpansion {
    count: usize,
    normal: Vec<f32>,
    /// The gradient's knot planes, then those of each motion parameter's cross terms; each
    /// has `plane_len` values per z order in use.
    planes: Vec<f64>,
    motion_gradient: Vec<f64>,
    /// The lower triangle.
    motion_normal: Vec<f64>,
}

/// One lattice row of the expansion before its adjoint. A row at a time keeps the cross terms
/// of many volumes in the cache.
struct Row {
    width: usize,
    channels: usize,
    /// For the gradient and then each motion parameter, the channels' rows.
    values: Vec<f64>,
    /// The derivatives of one voxel by every motion parameter.
    motion: Vec<f64>,
    /// Scratch of `FieldBasis::row_adjoint`.
    line: Vec<f64>,
}

impl<'a> Level<'a> {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        volumes: &[Vec<f32>],
        dims: [usize; 3],
        voxel_size: [f64; 3],
        encodings: &'a [Encoding],
        knots: &Knots,
        fwhm: f64,
        stride: [usize; 3],
        lambda: f64,
        estimate_motion: bool,
    ) -> Self {
        let images: Vec<SplineImage> = volumes
            .iter()
            .map(|v| SplineImage::new(v, dims, voxel_size, fwhm))
            .collect();
        let basis = FieldBasis::new(knots, stride);
        let channels = std::iter::once(Channel::Value)
            .chain((0..3).filter_map(|a| {
                encodings
                    .iter()
                    .any(|e| e.readout_time > 0.0 && e.direction[a] != 0.0)
                    .then_some(Channel::Slope(a))
            }))
            .collect();
        let mut level = Self {
            dims,
            voxel_size,
            encodings,
            images,
            stride,
            basis,
            bending: Bending::new(knots, voxel_size),
            lambda,
            mean_field: None,
            channels,
        };
        if estimate_motion {
            level.mean_field = Some(level.head_mean());
        }
        level
    }

    /// The voxel at position `i` of lattice slice `z`.
    #[inline]
    fn voxel(&self, i: usize, z: usize) -> [f64; 3] {
        let gx = self.basis.grid()[0];
        let lattice = [i % gx, i / gx, z];
        std::array::from_fn(|a| (lattice[a] * self.stride[a]) as f64)
    }

    /// The linear form that takes the field's mean over the head. Voxels count by the squared
    /// mean intensity of the volumes, which is close to zero in air.
    fn head_mean(&self) -> Vec<f64> {
        let [gx, gy, _] = self.basis.grid();
        let mut weights = vec![0.0; self.basis.grid().iter().product()];
        weights
            .par_chunks_exact_mut(gx * gy)
            .enumerate()
            .for_each(|(z, slice)| {
                for (i, w) in slice.iter_mut().enumerate() {
                    let p = self.voxel(i, z);
                    let sum: f64 = self
                        .images
                        .iter()
                        .map(|y| y.sample(p).map_or(0.0, |s| s.0))
                        .sum();
                    *w = sum * sum;
                }
            });
        let total: f64 = weights.iter().sum();
        let mut s = self.basis.adjoint(&weights, Channel::Value);
        for v in &mut s {
            *v /= total;
        }
        s
    }

    fn poses(&self, state: &State) -> Vec<Pose> {
        state
            .motion
            .iter()
            .map(|m| Pose {
                rotation: m.matrix(),
                derivatives: m.matrix_derivatives(),
                translation: m.translation,
            })
            .collect()
    }

    /// The field's channels on lattice slice `z`, one after the other.
    fn field_slice(&self, state: &State, z: usize, plane: &mut Vec<f64>, out: &mut [f64]) {
        let [gx, gy, _] = self.basis.grid();
        for (c, values) in out.chunks_exact_mut(gx * gy).enumerate() {
            self.basis
                .slice(&state.coefficients, z, self.channels[c], plane, values);
        }
    }

    /// Every volume undistorted at lattice voxel `i` of slice `z`. False when the voxel is
    /// outside a volume.
    #[inline]
    fn undistort(
        &self,
        poses: &[Pose],
        field: &[f64],
        n: usize,
        (i, z): (usize, usize),
        samples: &mut [Sample],
    ) -> bool {
        let voxel = self.voxel(i, z);
        let centre = self.dims.map(|d| (d as f64 - 1.0) / 2.0);
        let mm: [f64; 3] = std::array::from_fn(|a| self.voxel_size[a] * (voxel[a] - centre[a]));
        for (m, sample) in samples.iter_mut().enumerate() {
            let Encoding {
                direction: p,
                readout_time: t,
            } = self.encodings[m];
            let pose = &poses[m];
            let moved = rigid::apply(&pose.rotation, mm);
            let shift = t * field[i];
            let position = std::array::from_fn(|a| {
                centre[a] + (moved[a] + pose.translation[a]) / self.voxel_size[a] + shift * p[a]
            });
            let Some((y, slope)) = self.images[m].sample(position) else {
                return false;
            };
            let mut jacobian = 1.0;
            for (c, channel) in self.channels.iter().enumerate().skip(1) {
                let Channel::Slope(a) = channel else {
                    unreachable!("the value is the first channel")
                };
                jacobian += t * p[*a] * field[c * n + i];
                sample.field[c] = y * t * p[*a];
            }
            sample.value = y * jacobian;
            sample.field[0] = jacobian * t * (0..3).map(|a| p[a] * slope[a]).sum::<f64>();
            let by_mm: [f64; 3] = std::array::from_fn(|a| jacobian * slope[a] / self.voxel_size[a]);
            for a in 0..3 {
                sample.motion[a] = by_mm[a];
                let d = rigid::apply(&pose.derivatives[a], mm);
                sample.motion[3 + a] = (0..3).map(|b| by_mm[b] * d[b]).sum();
            }
        }
        true
    }

    /// The objective at `state`; None when no voxel is inside every volume.
    pub fn objective(&self, state: &State) -> Option<f64> {
        let [gx, gy, gz] = self.basis.grid();
        let n = gx * gy;
        let poses = self.poses(state);
        let sums: Vec<(f64, usize)> = (0..gz)
            .into_par_iter()
            .map_init(
                || {
                    (
                        Vec::new(),
                        vec![0.0; self.channels.len() * n],
                        vec![Sample::default(); self.images.len()],
                    )
                },
                |(plane, field, samples), z| {
                    self.field_slice(state, z, plane, field);
                    let (mut sum, mut count) = (0.0, 0);
                    for i in 0..n {
                        if self.undistort(&poses, field, n, (i, z), samples) {
                            let mean =
                                samples.iter().map(|s| s.value).sum::<f64>() / samples.len() as f64;
                            sum += samples
                                .iter()
                                .map(|s| (s.value - mean).powi(2))
                                .sum::<f64>();
                            count += 1;
                        }
                    }
                    (sum, count)
                },
            )
            .collect();
        let (sum, count) = sums
            .iter()
            .fold((0.0, 0), |(s, c), (ds, dc)| (s + ds, c + dc));
        let w = &state.coefficients;
        let bending = dot(w, &self.bending.apply(w));
        let mean = self.mean_field.as_ref().map_or(0.0, |s| dot(s, w));
        (count > 0).then(|| {
            let data_scale = 2.0 / (count * self.images.len()) as f64;
            0.5 * (sum * data_scale + self.lambda * bending + MEAN_FIELD_WEIGHT * mean * mean)
        })
    }

    /// Adds λB·x + κ s sᵀx to `out`.
    pub fn apply_penalties(&self, x: &[f64], out: &mut [f64]) {
        for (o, b) in out.iter_mut().zip(self.bending.apply(x)) {
            *o += self.lambda * b;
        }
        if let Some(s) = &self.mean_field {
            let mean = MEAN_FIELD_WEIGHT * dot(s, x);
            for (o, s) in out.iter_mut().zip(s) {
                *o += mean * s;
            }
        }
    }

    /// The Gauss-Newton expansion at `state`, whose objective must exist. With
    /// `estimate_motion` false, the motion parts are empty.
    pub fn expand(&self, state: &State) -> Expansion {
        let [gx, gy, gz] = self.basis.grid();
        let n = gx * gy;
        let nc = self.channels.len();
        let volumes = self.images.len();
        let columns = if self.mean_field.is_some() {
            MOTION * (volumes - 1)
        } else {
            0
        };
        let len = self.basis.plane_len();
        let z_orders = 1 + usize::from(self.channels.contains(&Channel::Slope(2)));
        let poses = self.poses(state);
        let slices: Vec<SliceExpansion> = (0..gz)
            .into_par_iter()
            .map_init(
                || {
                    (
                        Vec::new(),
                        vec![0.0; nc * n],
                        vec![Sample::default(); volumes],
                        Row::new(gx, nc, columns),
                    )
                },
                |(plane, field, samples, row), z| {
                    self.field_slice(state, z, plane, field);
                    let mut out = SliceExpansion {
                        count: 0,
                        normal: vec![0.0; nc * (nc + 1) / 2 * n],
                        planes: vec![0.0; (1 + columns) * z_orders * len],
                        motion_gradient: vec![0.0; columns],
                        motion_normal: vec![0.0; columns * columns],
                    };
                    for y in 0..gy {
                        row.values.fill(0.0);
                        for x in 0..gx {
                            let i = x + gx * y;
                            if self.undistort(&poses, field, n, (i, z), samples) {
                                out.count += 1;
                                row.accumulate(samples, (x, i, n), &mut out);
                            }
                        }
                        for (k, values) in row.values.chunks_exact(nc * gx).enumerate() {
                            let target = &mut out.planes[k * z_orders * len..][..z_orders * len];
                            for (v, &channel) in values.chunks_exact(gx).zip(&self.channels) {
                                let order = usize::from(channel == Channel::Slope(2));
                                self.basis.row_adjoint(
                                    v,
                                    y,
                                    channel,
                                    &mut row.line,
                                    &mut target[order * len..][..len],
                                );
                            }
                        }
                    }
                    out
                },
            )
            .collect();
        let count: usize = slices.iter().map(|s| s.count).sum();
        let scale = 2.0 / (count * volumes) as f64;
        let mut motion_gradient = vec![0.0; columns];
        let mut motion_normal = vec![0.0; columns * columns];
        for s in &slices {
            for (t, v) in motion_gradient.iter_mut().zip(&s.motion_gradient) {
                *t += scale * v;
            }
            for (t, v) in motion_normal.iter_mut().zip(&s.motion_normal) {
                *t += scale * v;
            }
        }
        for i in 0..columns {
            for j in 0..i {
                motion_normal[j * columns + i] = motion_normal[i * columns + j];
            }
        }
        let gather = |k: usize| {
            let mut out = vec![0.0; self.basis.coefficient_count()];
            for order in 0..z_orders {
                let at = (k * z_orders + order) * len;
                self.basis
                    .gather(order, |z| &slices[z].planes[at..at + len], &mut out);
            }
            for v in &mut out {
                *v *= scale;
            }
            out
        };
        let mut gradient = gather(0);
        self.apply_penalties(&state.coefficients, &mut gradient);
        let cross = (1..=columns).map(gather).collect();
        Expansion {
            scale,
            gradient,
            motion_gradient,
            motion_normal,
            cross,
            normal: Normal {
                channels: self.channels.clone(),
                weights: slices.into_iter().map(|s| s.normal).collect(),
            },
        }
    }
}

impl Row {
    fn new(width: usize, channels: usize, columns: usize) -> Self {
        Self {
            width,
            channels,
            values: vec![0.0; (1 + columns) * channels * width],
            motion: vec![0.0; columns],
            line: Vec::new(),
        }
    }

    /// Adds the part of one voxel: at `x` in the row and `i` in its slice of `n`. The residuals
    /// are f_m - f̄, so every sum over volumes is of derivatives with their mean over the
    /// volumes taken out.
    #[inline]
    fn accumulate(
        &mut self,
        samples: &[Sample],
        (x, i, n): (usize, usize, usize),
        out: &mut SliceExpansion,
    ) {
        let (nc, width, columns) = (self.channels, self.width, self.motion.len());
        let share = 1.0 / samples.len() as f64;
        let mean = share * samples.iter().map(|s| s.value).sum::<f64>();
        let mut field_mean = [0.0; 4];
        for s in samples {
            for (mean, d) in field_mean.iter_mut().zip(s.field) {
                *mean += share * d;
            }
        }
        for (p, (a, b)) in pairs(nc).enumerate() {
            out.normal[p * n + i] = samples
                .iter()
                .map(|s| (s.field[a] - field_mean[a]) * (s.field[b] - field_mean[b]))
                .sum::<f64>() as f32;
        }
        for c in 0..nc {
            self.values[c * width + x] =
                samples.iter().map(|s| (s.value - mean) * s.field[c]).sum();
        }
        if columns == 0 {
            return;
        }
        for (block, s) in self.motion.chunks_exact_mut(MOTION).zip(&samples[1..]) {
            block.copy_from_slice(&s.motion);
        }
        for (m, s) in samples[1..].iter().enumerate() {
            for (a, d) in s.motion.into_iter().enumerate() {
                let row = m * MOTION + a;
                out.motion_gradient[row] += (s.value - mean) * d;
                for (c, (by_field, mean)) in s.field.iter().zip(field_mean).take(nc).enumerate() {
                    self.values[((1 + row) * nc + c) * width + x] = (by_field - mean) * d;
                }
                let target = &mut out.motion_normal[row * columns..][..=row];
                for (t, v) in target.iter_mut().zip(&self.motion) {
                    *t -= share * d * v;
                }
                for (t, v) in target[m * MOTION..].iter_mut().zip(s.motion) {
                    *t += d * v;
                }
            }
        }
    }
}

pub fn dot(a: &[f64], b: &[f64]) -> f64 {
    a.iter().zip(b).map(|(a, b)| a * b).sum()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::spline::KnotAxis;

    const DIMS: [usize; 3] = [13, 12, 11];

    /// Three volumes with different smooth content, axes and readout times.
    fn level(encodings: &[Encoding]) -> Level<'_> {
        let volumes: Vec<Vec<f32>> = (0..3)
            .map(|m| {
                (0..DIMS.iter().product::<usize>())
                    .map(|i| {
                        let [x, y, z] = [i % 13, i / 13 % 12, i / 156].map(|v| v as f64);
                        let m = m as f64;
                        (100.0
                            + 40.0 * (0.6 * x + 0.1 * m).sin()
                            + 30.0 * (0.5 * y - 0.2 * m).cos()
                            + 20.0 * (0.4 * z + 0.3 * x).sin()) as f32
                    })
                    .collect()
            })
            .collect();
        let knots = [(13, 3), (12, 4), (11, 1)].map(|(n, k)| KnotAxis::new(n, k));
        Level::new(
            &volumes,
            DIMS,
            [2.0, 2.5, 3.0],
            encodings,
            &knots,
            3.0,
            [1, 1, 2],
            5.0,
            true,
        )
    }

    fn state(level: &Level) -> State {
        let moved = |s: f64| Rigid {
            translation: [0.3 * s, -0.4 * s, 0.2 * s],
            rotation: [0.02 * s, -0.03 * s, 0.01 * s],
        };
        State {
            coefficients: (0..level.basis.coefficient_count())
                .map(|i| 8.0 * (i as f64 * 0.9).sin())
                .collect(),
            motion: vec![Rigid::default(), moved(1.0), moved(-0.7)],
        }
    }

    fn encodings() -> [Encoding; 3] {
        [
            ([0.0, 1.0, 0.0], 0.04),
            ([-1.0, 0.0, 0.0], 0.05),
            ([0.0, 0.0, 1.0], 0.03),
        ]
        .map(|(direction, readout_time)| Encoding {
            direction,
            readout_time,
        })
    }

    #[test]
    fn the_gradient_matches_finite_differences() {
        let encodings = encodings();
        let level = level(&encodings);
        let at = state(&level);
        let e = level.expand(&at);
        let check = |name: String, h: f64, analytic: f64, change: &dyn Fn(&mut State, f64)| {
            let value = |d: f64| {
                let mut s = at.clone();
                change(&mut s, d);
                level.objective(&s).unwrap()
            };
            let numeric = (value(h) - value(-h)) / (2.0 * h);
            let scale = analytic.abs().max(1e-3);
            assert!(
                (numeric - analytic).abs() < 1e-5 * scale,
                "{name}: {numeric} {analytic}"
            );
        };
        for i in (0..e.gradient.len()).step_by(17) {
            check(format!("knot {i}"), 1e-4, e.gradient[i], &|s, d| {
                s.coefficients[i] += d
            });
        }
        for (i, g) in e.motion_gradient.iter().enumerate() {
            check(format!("motion {i}"), 1e-6, *g, &|s, d| {
                let pose = &mut s.motion[1 + i / MOTION];
                match i % MOTION {
                    a @ 0..3 => pose.translation[a] += d,
                    a => pose.rotation[a - 3] += d,
                }
            });
        }
    }

    /// The expansion's matrix is the normal matrix of the residuals' derivatives, which are
    /// taken here by finite differences of the undistorted volumes.
    #[test]
    fn the_normal_matrix_matches_finite_differences_of_the_residuals() {
        let encodings = encodings();
        let level = level(&encodings);
        let at = state(&level);
        let e = level.expand(&at);
        let residuals = |s: &State| -> Vec<f64> {
            let [gx, gy, gz] = level.basis.grid();
            let poses = level.poses(s);
            let mut field = vec![0.0; level.channels.len() * gx * gy];
            let mut samples = [Sample::default(); 3];
            let mut out = Vec::new();
            for z in 0..gz {
                level.field_slice(s, z, &mut Vec::new(), &mut field);
                for i in 0..gx * gy {
                    let inside = level.undistort(&poses, &field, gx * gy, (i, z), &mut samples);
                    let mean = samples.iter().map(|s| s.value).sum::<f64>() / 3.0;
                    out.extend(samples.map(|s| if inside { s.value - mean } else { 0.0 }));
                }
            }
            out
        };
        let derivative = |change: &dyn Fn(&mut State, f64)| -> Vec<f64> {
            let h = 1e-5;
            let [plus, minus] = [h, -h].map(|d| {
                let mut s = at.clone();
                change(&mut s, d);
                residuals(&s)
            });
            let difference = |(a, b): (&f64, &f64)| (a - b) / (2.0 * h);
            plus.iter().zip(&minus).map(difference).collect()
        };
        let by_field = derivative(&|s, d| {
            for (i, c) in s.coefficients.iter_mut().enumerate() {
                *c += d * (i as f64 * 1.7).cos();
            }
        });
        let by_motion: Vec<Vec<f64>> = (0..2 * MOTION)
            .map(|i| {
                derivative(&|s, d| {
                    let pose = &mut s.motion[1 + i / MOTION];
                    match i % MOTION {
                        a @ 0..3 => pose.translation[a] += d,
                        a => pose.rotation[a - 3] += d,
                    }
                })
            })
            .collect();
        let close = |name: &str, a: f64, b: f64, size: f64| {
            assert!((a - b).abs() < 1e-6 * size, "{name}: {a} {b}")
        };
        let x: Vec<f64> = (0..e.gradient.len())
            .map(|i| (i as f64 * 1.7).cos())
            .collect();
        let mut product = vec![0.0; x.len()];
        e.normal.apply(&level.basis, &x, e.scale, &mut product);
        let expected = e.scale * dot(&by_field, &by_field);
        close("field", dot(&x, &product), expected, expected);
        for (i, a) in by_motion.iter().enumerate() {
            let own = e.scale * dot(a, a);
            let cross = e.scale * dot(a, &by_field);
            close(
                "cross",
                dot(&e.cross[i], &x),
                cross,
                (own * expected).sqrt(),
            );
            for (j, b) in by_motion.iter().enumerate() {
                let size = (own * e.scale * dot(b, b)).sqrt();
                let entry = e.motion_normal[i * 2 * MOTION + j];
                close("motion", entry, e.scale * dot(a, b), size);
            }
        }
    }

    #[test]
    fn undistorted_volume_on_another_axis_does_not_add_a_slope_channel() {
        let encodings = [
            Encoding {
                direction: [0.0, -1.0, 0.0],
                readout_time: 0.05,
            },
            Encoding {
                direction: [1.0, 0.0, 0.0],
                readout_time: 0.0,
            },
            Encoding {
                direction: [0.0, 0.0, 1.0],
                readout_time: 0.0,
            },
        ];
        let level = level(&encodings);
        assert_eq!(level.channels, vec![Channel::Value, Channel::Slope(1)]);
    }
}
