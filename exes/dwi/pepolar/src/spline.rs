// SPDX-License-Identifier: Apache-2.0
//! One axis of the field's uniform cubic B-spline: knot layout, basis values at voxel
//! positions, exact Gram matrices and the projection from one knot spacing to another.
//!
//! The layout is the one `dwi_pe_field::TopupCoefficients` reads: for a spacing of k >= 2
//! voxels, ⌊N/k⌋ + 3 knots with knot j at voxel (j - 1)·k; for k = 1, N knots with knot j at
//! voxel j. Knots past the grid do not exist, which is the same as a coefficient of 0.

/// The centred cubic B-spline (support (-2, 2)) or its first or second derivative at `t`.
fn bspline(t: f64, derivative: usize) -> f64 {
    let a = t.abs();
    if a >= 2.0 {
        return 0.0;
    }
    let s = 2.0 - a;
    match (derivative, a < 1.0) {
        (0, true) => 2.0 / 3.0 - a * a + a * a * a / 2.0,
        (0, false) => s * s * s / 6.0,
        (1, true) => t.signum() * (1.5 * a * a - 2.0 * a),
        (1, false) => -t.signum() * s * s / 2.0,
        (2, true) => 3.0 * a - 2.0,
        (2, false) => s,
        _ => unreachable!("only derivatives 0, 1 and 2 are used"),
    }
}

/// The knots along an axis of `voxels` voxels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct KnotAxis {
    pub voxels: usize,
    /// Knot spacing in voxels.
    pub spacing: usize,
    pub count: usize,
}

/// Four-point Gauss-Legendre nodes and weights on [0, 1], exact up to degree 7: the product of
/// two cubic B-spline pieces has degree 6.
const GAUSS: [(f64, f64); 4] = [
    (0.069_431_844_202_973_71, 0.173_927_422_568_726_93),
    (0.330_009_478_207_571_9, 0.326_072_577_431_273_07),
    (0.669_990_521_792_428_1, 0.326_072_577_431_273_07),
    (0.930_568_155_797_026_3, 0.173_927_422_568_726_93),
];

impl KnotAxis {
    /// `voxels` is at least 4. A spacing larger than the axis is reduced to it, which leaves
    /// at least the four knots that one position needs.
    pub fn new(voxels: usize, spacing: usize) -> Self {
        assert!(voxels >= 4, "an axis needs at least 4 voxels");
        let spacing = spacing.clamp(1, voxels);
        let count = match spacing {
            1 => voxels,
            k => voxels / k + 3,
        };
        Self {
            voxels,
            spacing,
            count,
        }
    }

    /// The knots whose B-splines cover voxel position `x`, as the first of four consecutive
    /// knots and their weights, with the derivative taken per voxel. The window is moved
    /// inside the grid where one of the four knots does not exist.
    pub fn weights(&self, x: f64, derivative: usize) -> (usize, [f64; 4]) {
        let u = x / self.spacing as f64;
        let cell = u.floor();
        let frac = u - cell;
        let scale = (self.spacing as f64).powi(-(derivative as i32));
        let first = cell as isize - isize::from(self.spacing == 1);
        let start = first.clamp(0, self.count as isize - 4);
        let mut w = [0.0; 4];
        for (i, t) in [1.0 + frac, frac, frac - 1.0, frac - 2.0]
            .into_iter()
            .enumerate()
        {
            let slot = first + i as isize - start;
            if (0..4).contains(&slot) {
                w[slot as usize] = scale * bspline(t, derivative);
            }
        }
        (start as usize, w)
    }

    /// The voxel range on which every B-spline that covers a point has its knot in the grid.
    /// Straight lines are splines there, so bending energy over this range is zero for them.
    fn complete_range(&self) -> std::ops::Range<usize> {
        match self.spacing {
            1 => 1..self.voxels - 2,
            k => 0..(self.voxels - 1).min(self.voxels / k * k),
        }
    }

    /// The length of `complete_range`, in voxels.
    pub fn bending_length(&self) -> f64 {
        self.complete_range().len() as f64
    }

    /// The Gram matrix of the `derivative`-th derivatives of the B-splines (per voxel), over
    /// the range where the basis is complete: row i holds columns i - 3 ..= i + 3.
    pub fn gram(&self, derivative: usize) -> Vec<[f64; 7]> {
        let mut gram = vec![[0.0; 7]; self.count];
        // Knots are at whole voxels, so every voxel interval is one polynomial piece.
        for cell in self.complete_range() {
            for (node, weight) in GAUSS {
                let (start, w) = self.weights(cell as f64 + node, derivative);
                for i in 0..4 {
                    for j in 0..4 {
                        gram[start + i][3 + j - i] += weight * w[i] * w[j];
                    }
                }
            }
        }
        gram
    }

    /// The matrix (row major, `self.count` x `coarse.count`) that takes coefficients on
    /// `coarse` to the least-squares closest spline on `self`, in the L2 norm over the axis.
    pub fn projection_from(&self, coarse: &KnotAxis) -> Vec<f64> {
        assert_eq!(self.voxels, coarse.voxels);
        let (n, m) = (self.count, coarse.count);
        let mut normal = vec![0.0; n * n];
        let mut rhs = vec![0.0; n * m];
        for cell in 0..self.voxels - 1 {
            for (node, weight) in GAUSS {
                let x = cell as f64 + node;
                let (fs, fw) = self.weights(x, 0);
                let (cs, cw) = coarse.weights(x, 0);
                for i in 0..4 {
                    for j in 0..4 {
                        normal[(fs + i) * n + fs + j] += weight * fw[i] * fw[j];
                        rhs[(fs + i) * m + cs + j] += weight * fw[i] * cw[j];
                    }
                }
            }
        }
        // The outermost B-splines barely reach the axis. A faint second-difference penalty
        // sets their coefficients by extrapolation instead of by rounding error.
        let ridge = 1e-7 * self.spacing as f64;
        for i in 0..n - 2 {
            let d = [1.0, -2.0, 1.0];
            for a in 0..3 {
                for b in 0..3 {
                    normal[(i + a) * n + i + b] += ridge * d[a] * d[b];
                }
            }
        }
        let factor = Cholesky::new(normal, n).expect("the B-spline Gram matrix is definite");
        let mut out = vec![0.0; n * m];
        let mut column = vec![0.0; n];
        for j in 0..m {
            for i in 0..n {
                column[i] = rhs[i * m + j];
            }
            factor.solve(&mut column);
            for i in 0..n {
                out[i * m + j] = column[i];
            }
        }
        out
    }
}

/// The Cholesky factor of a small symmetric positive definite matrix (row major).
pub struct Cholesky {
    n: usize,
    l: Vec<f64>,
}

impl Cholesky {
    /// None when the matrix is not positive definite.
    pub fn new(mut a: Vec<f64>, n: usize) -> Option<Self> {
        for j in 0..n {
            for i in j..n {
                let mut sum = a[i * n + j];
                for k in 0..j {
                    sum -= a[i * n + k] * a[j * n + k];
                }
                if i > j {
                    a[i * n + j] = sum / a[j * n + j];
                } else if sum > 0.0 {
                    a[j * n + j] = sum.sqrt();
                } else {
                    return None;
                }
            }
        }
        Some(Self { n, l: a })
    }

    pub fn solve(&self, b: &mut [f64]) {
        let (n, l) = (self.n, &self.l);
        for i in 0..n {
            for k in 0..i {
                b[i] -= l[i * n + k] * b[k];
            }
            b[i] /= l[i * n + i];
        }
        for i in (0..n).rev() {
            for k in i + 1..n {
                b[i] -= l[k * n + i] * b[k];
            }
            b[i] /= l[i * n + i];
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn value(axis: &KnotAxis, coefficients: &[f64], x: f64, derivative: usize) -> f64 {
        let (start, w) = axis.weights(x, derivative);
        (0..4).map(|i| w[i] * coefficients[start + i]).sum()
    }

    #[test]
    fn derivatives_match_finite_differences() {
        let h = 1e-5;
        for i in -190..190 {
            let t = i as f64 / 93.0;
            for d in 0..2 {
                let numeric = (bspline(t + h, d) - bspline(t - h, d)) / (2.0 * h);
                assert!((numeric - bspline(t, d + 1)).abs() < 1e-4, "{t} {d}");
            }
        }
    }

    #[test]
    fn bending_grams_ignore_straight_lines_and_integrate_curvature() {
        for (voxels, spacing) in [(24, 1), (25, 2), (25, 4), (27, 5), (9, 20)] {
            let axis = KnotAxis::new(voxels, spacing);
            let k = axis.spacing as f64;
            let knot = |j: usize| match axis.spacing {
                1 => j as f64,
                _ => (j as f64 - 1.0) * k,
            };
            let energy = |c: &[f64], d: usize| -> f64 {
                let gram = axis.gram(d);
                (0..axis.count)
                    .flat_map(|i| (0..7).map(move |o| (i, o)))
                    .filter(|(i, o)| i + o >= 3 && i + o - 3 < axis.count)
                    .map(|(i, o)| c[i] * gram[i][o] * c[i + o - 3])
                    .sum()
            };
            // B-spline coefficients that are a linear function of the knots give that function.
            let line: Vec<f64> = (0..axis.count).map(|j| 3.0 - 0.7 * knot(j)).collect();
            assert!(energy(&line, 2).abs() < 1e-10, "{axis:?}");
            let slope = energy(&line, 1);
            assert!((slope - 0.49 * axis.bending_length()).abs() < 1e-9);
            // Those of x² - k²/3 give x².
            let square: Vec<f64> = (0..axis.count)
                .map(|j| knot(j).powi(2) - k * k / 3.0)
                .collect();
            assert!((energy(&square, 2) - 4.0 * axis.bending_length()).abs() < 1e-8);
        }
    }

    #[test]
    fn projection_keeps_a_spline_that_the_finer_knots_contain() {
        for voxels in [40, 41, 43] {
            let coarse = KnotAxis::new(voxels, 8);
            let fine = KnotAxis::new(voxels, 4);
            let c: Vec<f64> = (0..coarse.count).map(|j| ((j * j) as f64).sin()).collect();
            let p = fine.projection_from(&coarse);
            let f: Vec<f64> = (0..fine.count)
                .map(|i| {
                    (0..coarse.count)
                        .map(|j| p[i * coarse.count + j] * c[j])
                        .sum()
                })
                .collect();
            // Voxels past the last knot interval are splines with a missing knot; compare
            // where both bases are complete.
            for x in 0..voxels / 8 * 8 {
                let (a, b) = (
                    value(&coarse, &c, x as f64, 0),
                    value(&fine, &f, x as f64, 0),
                );
                assert!((a - b).abs() < 0.02, "{voxels} {x}: {a} {b}");
            }
        }
    }
}
