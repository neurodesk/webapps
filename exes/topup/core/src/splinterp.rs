// Rust port of FSL topup. Translated from miscmaths/splinterpolator.h (Splinterpolator<float>,
// cubic order, periodic extrapolation) of FSL 6.0.7.20, by Jesper Andersson, FMRIB Image Analysis
// Group. Copyright (C) 2008 University of Oxford.
// Distributed under the FSL licence, solely for non-commercial use; see LICENCE.FSL.
//
// topup sets periodic extrapolation on every image, so only that boundary is ported.

use crate::par;

const PREC: f64 = 1e-8;

/// Cubic spline interpolation of a 3D float image with periodic boundaries.
#[derive(Clone, Debug)]
pub struct SplineInterp {
    pub dims: [usize; 3],
    /// Interpolation coefficients, stored as float after each axis as FSL does.
    coef: Vec<f32>,
}

/// `SplineColumn::Deconv` for order 3 and periodic extrapolation.
fn deconv(col: &mut [f64]) {
    let sz = col.len();
    let z = 3.0f64.sqrt() - 2.0;
    let n = ((PREC.ln() / z.abs().ln() + 1.5) as usize).min(sz);
    // init_fwd_sweep
    let mut iv = col[0];
    let mut z2i = z;
    for i in 1..n {
        iv += z2i * col[sz - i];
        z2i *= z;
    }
    col[0] = iv;
    for i in 1..sz {
        col[i] += z * col[i - 1];
    }
    // init_bwd_sweep
    let mut iv = z * col[sz - 1];
    let mut z2i = z * z;
    for i in 1..n {
        iv += z2i * col[i - 1];
        z2i *= z;
    }
    iv /= z2i - 1.0;
    col[sz - 1] = iv;
    for i in (0..sz - 1).rev() {
        col[i] = z * (col[i + 1] - col[i]);
    }
    for v in col.iter_mut() {
        *v *= 6.0;
    }
}

#[inline]
fn wgt(x: f64) -> f64 {
    let ax = x.abs();
    if ax < 1.0 {
        2.0 / 3.0 + 0.5 * ax * ax * (ax - 2.0)
    } else if ax < 2.0 {
        let a = 2.0 - ax;
        (1.0 / 6.0) * (a * a * a)
    } else {
        0.0
    }
}

#[inline]
fn dwgt(x: f64) -> f64 {
    let ax = x.abs();
    let sign = if ax != 0.0 { (x / ax) as i32 as f64 } else { 1.0 };
    if ax < 1.0 {
        sign * (1.5 * ax * ax - 2.0 * ax)
    } else if ax < 2.0 {
        let a = 2.0 - ax;
        sign * -0.5 * a * a
    } else {
        0.0
    }
}

#[inline]
fn wrap(i: i64, n: usize) -> usize {
    i.rem_euclid(n as i64) as usize
}

impl SplineInterp {
    pub fn new(data: &[f32], dims: [usize; 3]) -> Self {
        let mut coef = data.to_vec();
        let strides = [1, dims[0], dims[0] * dims[1]];
        for d in 0..3 {
            if dims[d] <= 1 {
                continue;
            }
            let (oa, ob) = match d {
                0 => (1, 2),
                1 => (0, 2),
                _ => (0, 1),
            };
            let n = dims[d];
            let lines: Vec<Vec<f32>> = par::map(dims[oa] * dims[ob], |l| {
                let base = (l % dims[oa]) * strides[oa] + (l / dims[oa]) * strides[ob];
                let mut col: Vec<f64> = (0..n).map(|i| coef[base + i * strides[d]] as f64).collect();
                deconv(&mut col);
                col.iter().map(|&v| v as f32).collect()
            });
            for (l, line) in lines.iter().enumerate() {
                let base = (l % dims[oa]) * strides[oa] + (l / dims[oa]) * strides[ob];
                for (i, &v) in line.iter().enumerate() {
                    coef[base + i * strides[d]] = v;
                }
            }
        }
        SplineInterp { dims, coef }
    }

    #[inline]
    fn setup(&self, x: f64) -> (i64, [f64; 4]) {
        let s = x.ceil() as i64 - 2;
        (s, std::array::from_fn(|i| wgt(x - (s + i as i64) as f64)))
    }

    /// `value_at`.
    pub fn value(&self, x: f64, y: f64, z: f64) -> f64 {
        let (sx, iw) = self.setup(x);
        let (sy, jw) = self.setup(y);
        let (sz, kw) = self.setup(z);
        let [nx, ny, nz] = self.dims;
        let xi: [usize; 4] = std::array::from_fn(|i| wrap(sx + i as i64, nx));
        let mut val = 0.0;
        for k in 0..4 {
            let kk = wrap(sz + k as i64, nz);
            let wgt1 = kw[k];
            for j in 0..4 {
                let jj = wrap(sy + j as i64, ny);
                let wgt2 = wgt1 * jw[j];
                let row = &self.coef[(kk * ny + jj) * nx..];
                for i in 0..4 {
                    val += row[xi[i]] as f64 * iw[i] * wgt2;
                }
            }
        }
        val
    }

    /// `value_and_derivatives_at` with all three first derivatives (per voxel).
    pub fn value_and_derivs(&self, x: f64, y: f64, z: f64) -> (f64, [f64; 3]) {
        let (sx, iw) = self.setup(x);
        let (sy, jw) = self.setup(y);
        let (sz, kw) = self.setup(z);
        let diw: [f64; 4] = std::array::from_fn(|i| dwgt(x - (sx + i as i64) as f64));
        let djw: [f64; 4] = std::array::from_fn(|i| dwgt(y - (sy + i as i64) as f64));
        let dkw: [f64; 4] = std::array::from_fn(|i| dwgt(z - (sz + i as i64) as f64));
        let [nx, ny, nz] = self.dims;
        let xi: [usize; 4] = std::array::from_fn(|i| wrap(sx + i as i64, nx));
        let mut val = 0.0;
        let mut dval = [0.0; 3];
        for k in 0..4 {
            let kk = wrap(sz + k as i64, nz);
            let wgt1 = kw[k];
            let dwgt1 = [wgt1, wgt1, dkw[k]];
            for j in 0..4 {
                let jj = wrap(sy + j as i64, ny);
                let wgt2 = wgt1 * jw[j];
                let dwgt2 = [dwgt1[0] * jw[j], dwgt1[1] * djw[j], dwgt1[2] * jw[j]];
                let row = &self.coef[(kk * ny + jj) * nx..];
                for i in 0..4 {
                    let c = row[xi[i]] as f64;
                    val += c * iw[i] * wgt2;
                    dval[0] += c * diw[i] * dwgt2[0];
                    dval[1] += c * iw[i] * dwgt2[1];
                    dval[2] += c * iw[i] * dwgt2[2];
                }
            }
        }
        (val, dval)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interpolates_data_at_grid_points() {
        // Axes longer than the truncated pole sum (15 terms), so the prefilter is exact.
        let dims = [20, 18, 16];
        let data: Vec<f32> = (0..20 * 18 * 16).map(|i| ((i * 37) % 23) as f32).collect();
        let s = SplineInterp::new(&data, dims);
        for (x, y, z) in [(0, 0, 0), (4, 3, 2), (19, 17, 15), (10, 9, 8)] {
            let v = s.value(x as f64, y as f64, z as f64);
            let want = data[(z * 18 + y) * 20 + x] as f64;
            assert!((v - want).abs() < 1e-4, "{v} vs {want}");
        }
    }

    #[test]
    fn derivative_matches_finite_difference() {
        let dims = [12, 10, 8];
        let data: Vec<f32> = (0..12 * 10 * 8)
            .map(|i| {
                let (x, y, z) = ((i % 12) as f32, ((i / 12) % 10) as f32, (i / 120) as f32);
                (x * 0.5).sin() + (y * 0.6).cos() * (z * 0.7).sin()
            })
            .collect();
        let s = SplineInterp::new(&data, dims);
        let (x, y, z) = (4.3, 5.7, 3.2);
        let (_, d) = s.value_and_derivs(x, y, z);
        let h = 1e-5;
        let fd = [
            (s.value(x + h, y, z) - s.value(x - h, y, z)) / (2.0 * h),
            (s.value(x, y + h, z) - s.value(x, y - h, z)) / (2.0 * h),
            (s.value(x, y, z + h) - s.value(x, y, z - h)) / (2.0 * h),
        ];
        for a in 0..3 {
            assert!((d[a] - fd[a]).abs() < 1e-5, "axis {a}: {} vs {}", d[a], fd[a]);
        }
    }
}
