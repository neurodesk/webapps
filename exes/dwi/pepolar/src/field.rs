// SPDX-License-Identifier: Apache-2.0
//! The field's tensor-product B-spline as a linear operator on a lattice of voxels: values and
//! first derivatives (`FieldBasis`), their adjoint, and the bending energy (`Bending`).
//! Each is applied one axis at a time, without forming a matrix.

use rayon::prelude::*;

use crate::spline::KnotAxis;

pub type Knots = [KnotAxis; 3];

pub fn knot_dims(knots: &Knots) -> [usize; 3] {
    knots.map(|axis| axis.count)
}

/// What is taken of the field at a voxel: its value, or its derivative per voxel along an axis.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Channel {
    Value,
    Slope(usize),
}

impl Channel {
    fn order(self, axis: usize) -> usize {
        usize::from(self == Channel::Slope(axis))
    }
}

/// Weights of four consecutive knots for each lattice position of one axis.
#[derive(Clone, Debug)]
struct AxisTable {
    start: Vec<usize>,
    /// The basis value, then its derivative.
    weights: [Vec<[f64; 4]>; 2],
    /// Products of those for the diagonal of a normal matrix: value², value·slope, slope².
    products: [Vec<[f64; 4]>; 3],
}

impl AxisTable {
    fn new(axis: &KnotAxis, stride: usize) -> Self {
        let at = |d: usize| -> Vec<(usize, [f64; 4])> {
            (0..axis.voxels)
                .step_by(stride)
                .map(|x| axis.weights(x as f64, d))
                .collect()
        };
        let value = at(0);
        let start = value.iter().map(|(s, _)| *s).collect();
        let weights = [value, at(1)].map(|w| w.into_iter().map(|(_, w)| w).collect::<Vec<_>>());
        let product = |a: usize, b: usize| {
            weights[a]
                .iter()
                .zip(&weights[b])
                .map(|(p, q)| std::array::from_fn(|i| p[i] * q[i]))
                .collect()
        };
        let products = [product(0, 0), product(0, 1), product(1, 1)];
        Self {
            start,
            weights,
            products,
        }
    }
}

/// The basis on the lattice of every `stride[a]`-th voxel of axis a, from voxel 0.
#[derive(Clone, Debug)]
pub struct FieldBasis {
    coefficient_dims: [usize; 3],
    grid: [usize; 3],
    tables: [AxisTable; 3],
}

impl FieldBasis {
    pub fn new(knots: &Knots, stride: [usize; 3]) -> Self {
        let tables = std::array::from_fn(|a| AxisTable::new(&knots[a], stride[a]));
        Self {
            coefficient_dims: knot_dims(knots),
            grid: std::array::from_fn(|a| tables[a].start.len()),
            tables,
        }
    }

    /// Lattice dimensions.
    pub fn grid(&self) -> [usize; 3] {
        self.grid
    }

    pub fn coefficient_count(&self) -> usize {
        self.coefficient_dims.iter().product()
    }

    /// The number of coefficients in one plane of knots.
    pub fn plane_len(&self) -> usize {
        self.coefficient_dims[0] * self.coefficient_dims[1]
    }

    /// `channel` of the field on lattice slice `z`, into `out`. `plane` is scratch.
    pub fn slice(
        &self,
        coefficients: &[f64],
        z: usize,
        channel: Channel,
        plane: &mut Vec<f64>,
        out: &mut [f64],
    ) {
        let kx = self.coefficient_dims[0];
        let len = self.plane_len();
        let [tx, ty, tz] = &self.tables;
        plane.clear();
        plane.resize(len, 0.0);
        let first = tz.start[z];
        for (i, w) in tz.weights[channel.order(2)][z].iter().enumerate() {
            let source = &coefficients[(first + i) * len..][..len];
            for (p, c) in plane.iter_mut().zip(source) {
                *p += w * c;
            }
        }
        let wx = &tx.weights[channel.order(0)];
        let wy = &ty.weights[channel.order(1)];
        let mut line = vec![0.0; kx];
        for (y, row) in out.chunks_exact_mut(self.grid[0]).enumerate() {
            let rows = &plane[ty.start[y] * kx..][..4 * kx];
            let [a, b, c, d] = std::array::from_fn(|i| &rows[i * kx..][..kx]);
            let w = wy[y];
            for i in 0..kx {
                line[i] = w[0] * a[i] + w[1] * b[i] + w[2] * c[i] + w[3] * d[i];
            }
            for ((v, &s), w) in row.iter_mut().zip(&tx.start).zip(wx) {
                let l = &line[s..s + 4];
                *v = w[0] * l[0] + w[1] * l[1] + w[2] * l[2] + w[3] * l[3];
            }
        }
    }

    /// The x and y passes of the adjoint of `slice`, for lattice row `y` of a slice: adds
    /// `row` to `plane` (`plane_len` values), which `gather` then takes along z. `line` is
    /// scratch.
    pub fn row_adjoint(
        &self,
        row: &[f64],
        y: usize,
        channel: Channel,
        line: &mut Vec<f64>,
        plane: &mut [f64],
    ) {
        let [tx, ty, _] = &self.tables;
        self.spread_row(
            row,
            y,
            &tx.weights[channel.order(0)],
            &ty.weights[channel.order(1)],
            line,
            plane,
        );
    }

    fn slice_adjoint(&self, values: &[f64], channel: Channel, plane: &mut [f64]) {
        let mut line = Vec::new();
        for (y, row) in values.chunks_exact(self.grid[0]).enumerate() {
            self.row_adjoint(row, y, channel, &mut line, plane);
        }
    }

    fn spread_row(
        &self,
        row: &[f64],
        y: usize,
        wx: &[[f64; 4]],
        wy: &[[f64; 4]],
        line: &mut Vec<f64>,
        plane: &mut [f64],
    ) {
        let kx = self.coefficient_dims[0];
        let [tx, ty, _] = &self.tables;
        line.clear();
        line.resize(kx, 0.0);
        // The window's four sums stay in registers until it moves on: consecutive voxels share
        // knots, and adding to memory each time would wait for the store before.
        let mut at = tx.start[0];
        let mut sums = [0.0; 4];
        for ((v, &s), w) in row.iter().zip(&tx.start).zip(wx) {
            while at < s {
                line[at] += sums[0];
                sums = [sums[1], sums[2], sums[3], 0.0];
                at += 1;
            }
            for i in 0..4 {
                sums[i] += w[i] * v;
            }
        }
        for (l, s) in line[at..at + 4].iter_mut().zip(sums) {
            *l += s;
        }
        for (i, w) in wy[y].iter().enumerate() {
            let target = &mut plane[(ty.start[y] + i) * kx..][..kx];
            for (t, l) in target.iter_mut().zip(line.iter()) {
                *t += w * l;
            }
        }
    }

    /// The z pass of the adjoint: the planes of every lattice slice, added to `out`. Each
    /// coefficient sums its slices in order, so the result does not depend on the threads.
    fn gather_with<'a>(
        &self,
        weights: &[[f64; 4]],
        planes: impl Fn(usize) -> &'a [f64] + Sync,
        out: &mut [f64],
    ) {
        let start = &self.tables[2].start;
        out.par_chunks_mut(self.plane_len())
            .enumerate()
            .for_each(|(k, target)| {
                for (z, w) in weights.iter().enumerate() {
                    if (start[z]..start[z] + 4).contains(&k) {
                        let w = w[k - start[z]];
                        for (t, p) in target.iter_mut().zip(planes(z)) {
                            *t += w * p;
                        }
                    }
                }
            });
    }

    /// Completes the adjoint for planes whose channels have derivative `order` (0 or 1) in z.
    pub fn gather<'a>(
        &self,
        order: usize,
        planes: impl Fn(usize) -> &'a [f64] + Sync,
        out: &mut [f64],
    ) {
        self.gather_with(&self.tables[2].weights[order], planes, out);
    }

    /// `channel` of the field on the whole lattice (x fastest).
    pub fn evaluate(&self, coefficients: &[f64], channel: Channel) -> Vec<f64> {
        let mut out = vec![0.0; self.grid.iter().product()];
        out.par_chunks_mut(self.grid[0] * self.grid[1])
            .enumerate()
            .for_each_init(Vec::new, |plane, (z, slice)| {
                self.slice(coefficients, z, channel, plane, slice)
            });
        out
    }

    /// The adjoint (transpose) of `evaluate`.
    pub fn adjoint(&self, values: &[f64], channel: Channel) -> Vec<f64> {
        let planes: Vec<Vec<f64>> = values
            .par_chunks(self.grid[0] * self.grid[1])
            .map(|slice| {
                let mut plane = vec![0.0; self.plane_len()];
                self.slice_adjoint(slice, channel, &mut plane);
                plane
            })
            .collect();
        let mut out = vec![0.0; self.coefficient_count()];
        self.gather(channel.order(2), |z| &planes[z], &mut out);
        out
    }
}

/// The normal matrix Σ_x Σ_ab h_ab(x) · a(x) b(x)ᵀ of the field's channels a, b.
pub struct Normal {
    pub channels: Vec<Channel>,
    /// For each lattice slice, the weights h_ab of the channel pairs a <= b (in the order of
    /// `pairs`), one slice of voxels after the other.
    pub weights: Vec<Vec<f32>>,
}

/// The channel pairs a <= b, in storage order.
pub fn pairs(channels: usize) -> impl Iterator<Item = (usize, usize)> {
    (0..channels).flat_map(move |a| (a..channels).map(move |b| (a, b)))
}

impl Normal {
    /// Adds `scale` times the matrix's product with `x` to `out`.
    pub fn apply(&self, basis: &FieldBasis, x: &[f64], scale: f64, out: &mut [f64]) {
        let nc = self.channels.len();
        let n = basis.grid[0] * basis.grid[1];
        // Planes of the channels with z order 0 and of the z slope, for each slice.
        let has_slope_z = self.channels.contains(&Channel::Slope(2));
        let len = basis.plane_len();
        let planes: Vec<Vec<f64>> = self
            .weights
            .par_iter()
            .enumerate()
            .map_init(
                || (Vec::new(), vec![0.0; nc * n], vec![0.0; nc * n]),
                |(plane, values, products), (z, h)| {
                    for (c, v) in values.chunks_exact_mut(n).enumerate() {
                        basis.slice(x, z, self.channels[c], plane, v);
                    }
                    products.fill(0.0);
                    for (h, (a, b)) in h.chunks_exact(n).zip(pairs(nc)) {
                        let (va, vb) = (&values[a * n..][..n], &values[b * n..][..n]);
                        for ((p, h), v) in products[a * n..][..n].iter_mut().zip(h).zip(vb) {
                            *p += *h as f64 * v;
                        }
                        if a != b {
                            for ((p, h), v) in products[b * n..][..n].iter_mut().zip(h).zip(va) {
                                *p += *h as f64 * v;
                            }
                        }
                    }
                    let mut target = vec![0.0; len * (1 + usize::from(has_slope_z))];
                    for (c, p) in products.chunks_exact_mut(n).enumerate() {
                        for v in p.iter_mut() {
                            *v *= scale;
                        }
                        let channel = self.channels[c];
                        let offset = len * channel.order(2);
                        basis.slice_adjoint(p, channel, &mut target[offset..][..len]);
                    }
                    target
                },
            )
            .collect();
        basis.gather(0, |z| &planes[z][..len], out);
        if has_slope_z {
            basis.gather(1, |z| &planes[z][len..], out);
        }
    }

    /// The matrix's diagonal, times `scale`.
    pub fn diagonal(&self, basis: &FieldBasis, scale: f64) -> Vec<f64> {
        let n = basis.grid[0] * basis.grid[1];
        let [tx, ty, tz] = &basis.tables;
        let mut out = vec![0.0; basis.coefficient_count()];
        for (p, (a, b)) in pairs(self.channels.len()).enumerate() {
            let (ca, cb) = (self.channels[a], self.channels[b]);
            let order = |axis| ca.order(axis) + cb.order(axis);
            let factor = if a == b { scale } else { 2.0 * scale };
            let planes: Vec<Vec<f64>> = self
                .weights
                .par_iter()
                .map(|h| {
                    let values: Vec<f64> =
                        h[p * n..][..n].iter().map(|v| *v as f64 * factor).collect();
                    let mut plane = vec![0.0; basis.plane_len()];
                    let mut line = Vec::new();
                    for (y, row) in values.chunks_exact(basis.grid[0]).enumerate() {
                        basis.spread_row(
                            row,
                            y,
                            &tx.products[order(0)],
                            &ty.products[order(1)],
                            &mut line,
                            &mut plane,
                        );
                    }
                    plane
                })
                .collect();
            basis.gather_with(&tz.products[order(2)], |z| &planes[z], &mut out);
        }
        out
    }
}

/// The bending energy matrix: wᵀBw is the mean over the volume of the squared second
/// derivatives (Hz²/mm⁴), ω_xx² + ω_yy² + ω_zz² + 2(ω_xy² + ω_xz² + ω_yz²). As a sum of
/// Kronecker products of one-dimensional Gram matrices with 7 bands.
pub struct Bending {
    dims: [usize; 3],
    /// `grams[axis][derivative]`.
    grams: [[Vec<[f64; 7]>; 3]; 3],
    /// The x axis's, by derivative and band: the rows are contiguous, so whole rows can be
    /// multiplied at once.
    bands_x: [[Vec<f64>; 7]; 3],
}

impl Bending {
    pub fn new(knots: &Knots, voxel_size: [f64; 3]) -> Self {
        let grams: [[Vec<[f64; 7]>; 3]; 3] = std::array::from_fn(|a| {
            std::array::from_fn(|d| {
                let scale = voxel_size[a].powi(-2 * d as i32) / knots[a].bending_length();
                let mut gram = knots[a].gram(d);
                for v in gram.iter_mut().flatten() {
                    *v *= scale;
                }
                gram
            })
        });
        Self {
            dims: knot_dims(knots),
            bands_x: std::array::from_fn(|d| {
                std::array::from_fn(|o| grams[0][d].iter().map(|row| row[o]).collect())
            }),
            grams,
        }
    }

    /// B·x.
    pub fn apply(&self, x: &[f64]) -> Vec<f64> {
        let [kx, ky, _] = self.dims;
        let len = kx * ky;
        let [_, gy, gz] = &self.grams;
        // For each plane of knots, the x and y factors of the terms with a z derivative of
        // order 0, 1 and 2.
        let planes: Vec<Vec<f64>> = x
            .par_chunks_exact(len)
            .map(|plane| {
                let mut padded = vec![0.0; kx + 6];
                let along_x: [Vec<f64>; 3] = std::array::from_fn(|d| {
                    let mut out = vec![0.0; len];
                    for (row, target) in plane.chunks_exact(kx).zip(out.chunks_exact_mut(kx)) {
                        padded[3..3 + kx].copy_from_slice(row);
                        for (o, band) in self.bands_x[d].iter().enumerate() {
                            for ((t, g), v) in target.iter_mut().zip(band).zip(&padded[o..]) {
                                *t += g * v;
                            }
                        }
                    }
                    out
                });
                let mut out = vec![0.0; 3 * len];
                for (dz, dx, dy, factor) in [
                    (0, 2, 0, 1.0),
                    (0, 0, 2, 1.0),
                    (0, 1, 1, 2.0),
                    (1, 1, 0, 2.0),
                    (1, 0, 1, 2.0),
                    (2, 0, 0, 1.0),
                ] {
                    let target = &mut out[dz * len..][..len];
                    for (i, row) in target.chunks_exact_mut(kx).enumerate() {
                        for j in i.saturating_sub(3)..(i + 4).min(ky) {
                            let g = factor * gy[dy][i][j + 3 - i];
                            for (t, s) in row.iter_mut().zip(&along_x[dx][j * kx..][..kx]) {
                                *t += g * s;
                            }
                        }
                    }
                }
                out
            })
            .collect();
        let mut out = vec![0.0; x.len()];
        out.par_chunks_exact_mut(len)
            .enumerate()
            .for_each(|(i, target)| {
                for j in i.saturating_sub(3)..(i + 4).min(planes.len()) {
                    for (dz, gram) in gz.iter().enumerate() {
                        let g = gram[i][j + 3 - i];
                        for (t, s) in target.iter_mut().zip(&planes[j][dz * len..][..len]) {
                            *t += g * s;
                        }
                    }
                }
            });
        out
    }

    pub fn diagonal(&self) -> Vec<f64> {
        let [kx, ky, kz] = self.dims;
        let d = |axis: usize, order: usize, i: usize| self.grams[axis][order][i][3];
        let mut out = Vec::with_capacity(kx * ky * kz);
        for k in 0..kz {
            for j in 0..ky {
                for i in 0..kx {
                    let term = |a, b, c| d(0, a, i) * d(1, b, j) * d(2, c, k);
                    out.push(
                        term(2, 0, 0)
                            + term(0, 2, 0)
                            + term(0, 0, 2)
                            + 2.0 * (term(1, 1, 0) + term(1, 0, 1) + term(0, 1, 1)),
                    );
                }
            }
        }
        out
    }
}

/// Coefficients on `coarse` as coefficients of the closest spline on `fine`.
pub fn refine(coefficients: &[f64], coarse: &Knots, fine: &Knots) -> Vec<f64> {
    if coarse == fine {
        return coefficients.to_vec();
    }
    let mut dims = knot_dims(coarse);
    let mut data = coefficients.to_vec();
    for a in 0..3 {
        let matrix = fine[a].projection_from(&coarse[a]);
        let (inner, n, outer) = (
            dims[..a].iter().product::<usize>(),
            dims[a],
            dims[a + 1..].iter().product::<usize>(),
        );
        let m = fine[a].count;
        let mut out = vec![0.0; inner * m * outer];
        for o in 0..outer {
            for i in 0..m {
                let target = &mut out[(o * m + i) * inner..][..inner];
                for j in 0..n {
                    let w = matrix[i * n + j];
                    let source = &data[(o * n + j) * inner..][..inner];
                    for (t, s) in target.iter_mut().zip(source) {
                        *t += w * s;
                    }
                }
            }
        }
        dims[a] = m;
        data = out;
    }
    data
}

#[cfg(test)]
mod tests {
    use super::*;

    const CHANNELS: [Channel; 4] = [
        Channel::Value,
        Channel::Slope(0),
        Channel::Slope(1),
        Channel::Slope(2),
    ];

    fn noise(n: usize, seed: u64) -> Vec<f64> {
        let mut state = seed;
        (0..n)
            .map(|_| {
                state = state
                    .wrapping_mul(6_364_136_223_846_793_005)
                    .wrapping_add(1);
                (state >> 33) as f64 / (1u64 << 30) as f64 - 1.0
            })
            .collect()
    }

    fn dot(a: &[f64], b: &[f64]) -> f64 {
        a.iter().zip(b).map(|(a, b)| a * b).sum()
    }

    fn knots(voxels: [usize; 3], spacing: [usize; 3]) -> Knots {
        std::array::from_fn(|a| KnotAxis::new(voxels[a], spacing[a]))
    }

    fn layouts() -> Vec<(Knots, [usize; 3])> {
        vec![
            (knots([16, 14, 12], [2, 2, 2]), [1, 1, 1]),
            (knots([17, 15, 11], [3, 4, 1]), [1, 1, 1]),
            (knots([13, 9, 7], [1, 5, 2]), [2, 2, 1]),
        ]
    }

    #[test]
    fn the_adjoint_is_the_transpose_along_each_axis_and_in_three_dimensions() {
        for (knots, stride) in layouts() {
            let basis = FieldBasis::new(&knots, stride);
            for (i, channel) in CHANNELS.into_iter().enumerate() {
                let x = noise(basis.coefficient_count(), 3 + i as u64);
                let y = noise(basis.grid().iter().product(), 11 + i as u64);
                let ax = basis.evaluate(&x, channel);
                let aty = basis.adjoint(&y, channel);
                let (left, right) = (dot(&ax, &y), dot(&x, &aty));
                let size = dot(&ax, &ax).sqrt() * dot(&y, &y).sqrt();
                assert!(
                    (left - right).abs() < 1e-11 * size,
                    "{channel:?}: {left} {right}"
                );
            }
        }
    }

    #[test]
    fn the_slopes_are_the_derivatives_of_the_value() {
        // Coefficients that are a linear function of the knots give that function.
        let k = knots([17, 15, 11], [3, 4, 2]);
        let basis = FieldBasis::new(&k, [1; 3]);
        let [kx, ky, _] = knot_dims(&k);
        let c: Vec<f64> = (0..basis.coefficient_count())
            .map(|i| {
                let knot = |a: usize, j: usize| (j as f64 - 1.0) * k[a].spacing as f64;
                2.0 * knot(0, i % kx) - 3.0 * knot(1, i / kx % ky) + 0.5 * knot(2, i / kx / ky)
            })
            .collect();
        for (channel, slope) in CHANNELS.into_iter().skip(1).zip([2.0, -3.0, 0.5]) {
            let d = basis.evaluate(&c, channel);
            // The first 12 voxels of each axis are inside the last knots.
            for z in 0..10 {
                for y in 0..12 {
                    for x in 0..12 {
                        assert!((d[x + 17 * (y + 15 * z)] - slope).abs() < 1e-12);
                    }
                }
            }
        }
    }

    #[test]
    fn the_normal_matrix_is_the_weighted_sum_of_squares_of_the_channels() {
        for (knots, stride) in layouts() {
            let basis = FieldBasis::new(&knots, stride);
            let [gx, gy, gz] = basis.grid();
            let channels = vec![Channel::Value, Channel::Slope(1), Channel::Slope(2)];
            let weights: Vec<Vec<f32>> = (0..gz)
                .map(|z| {
                    noise(6 * gx * gy, 100 + z as u64)
                        .iter()
                        .map(|v| *v as f32)
                        .collect()
                })
                .collect();
            let x = noise(basis.coefficient_count(), 5);
            let values: Vec<Vec<f64>> = channels.iter().map(|c| basis.evaluate(&x, *c)).collect();
            let mut expected = 0.0;
            for (p, (a, b)) in pairs(3).enumerate() {
                let factor = if a == b { 1.0 } else { 2.0 };
                for (i, (va, vb)) in values[a].iter().zip(&values[b]).enumerate() {
                    let (z, at) = (i / (gx * gy), i % (gx * gy));
                    expected += factor * weights[z][p * gx * gy + at] as f64 * va * vb;
                }
            }
            let normal = Normal { channels, weights };
            let mut product = vec![0.0; x.len()];
            normal.apply(&basis, &x, 0.5, &mut product);
            assert!((dot(&x, &product) - 0.5 * expected).abs() < 1e-9);

            let diagonal = normal.diagonal(&basis, 0.5);
            for i in [0, 7, x.len() / 2, x.len() - 1] {
                let mut unit = vec![0.0; x.len()];
                unit[i] = 1.0;
                let mut column = vec![0.0; x.len()];
                normal.apply(&basis, &unit, 0.5, &mut column);
                assert!((column[i] - diagonal[i]).abs() < 1e-12);
            }
        }
    }

    #[test]
    fn the_bending_energy_of_a_quadratic_is_exact() {
        // ω = a x² + b xy + c yz in mm has ω_xx = 2a, ω_xy = b and ω_yz = c everywhere.
        let (a, b, c) = (0.3, -0.7, 0.2);
        let size = [2.0, 1.5, 3.0];
        for (k, _) in layouts() {
            let knot = |axis: usize, j: usize| {
                let first = if k[axis].spacing == 1 { 0.0 } else { 1.0 };
                (j as f64 - first) * k[axis].spacing as f64 * size[axis]
            };
            let [kx, ky, kz] = knot_dims(&k);
            let width = k[0].spacing as f64 * size[0];
            let mut w = Vec::new();
            for l in 0..kz {
                for j in 0..ky {
                    for i in 0..kx {
                        let (x, y, z) = (knot(0, i), knot(1, j), knot(2, l));
                        w.push(a * (x * x - width * width / 3.0) + b * x * y + c * y * z);
                    }
                }
            }
            let bending = Bending::new(&k, size);
            let product = bending.apply(&w);
            let expected = 4.0 * a * a + 2.0 * b * b + 2.0 * c * c;
            assert!((dot(&w, &product) - expected).abs() < 1e-9, "{k:?}");

            let diagonal = bending.diagonal();
            for i in [0, 9, w.len() / 2, w.len() - 1] {
                let mut unit = vec![0.0; w.len()];
                unit[i] = 1.0;
                assert!((bending.apply(&unit)[i] - diagonal[i]).abs() < 1e-15);
            }
        }
    }

    #[test]
    fn refining_keeps_the_field() {
        let dims = [41, 34, 29];
        let coarse = knots(dims, [8, 8, 8]);
        let fine = knots(dims, [4, 4, 4]);
        // A smooth field: B-spline coefficients sampled from a slow wave.
        let [kx, ky, kz] = knot_dims(&coarse);
        let c: Vec<f64> = (0..kx * ky * kz)
            .map(|i| ((i % kx) as f64 * 0.5 + (i / kx % ky) as f64 * 0.4).sin() * 30.0)
            .collect();
        let before = FieldBasis::new(&coarse, [1; 3]).evaluate(&c, Channel::Value);
        let after =
            FieldBasis::new(&fine, [1; 3]).evaluate(&refine(&c, &coarse, &fine), Channel::Value);
        let mean = before
            .iter()
            .zip(&after)
            .map(|(a, b)| (a - b).abs())
            .sum::<f64>()
            / before.len() as f64;
        assert!(mean < 0.2, "{mean}");
    }
}
