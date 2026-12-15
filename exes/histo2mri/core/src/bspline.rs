//! `bspline.py`: uniform cubic B-spline control-grid fields over the canvas
//! (`BSplineResidualSurface3D`, `BSplineFFD2D`, `ScalarNormalOffsetField`), their adjoints, the
//! bending energy and the coarse-to-fine control-grid upsampling (`_upsample_ctrl`).
//!
//! Control points are float32, as the PyTorch parameters are; evaluation and gradients are
//! float64. The basis weights are computed in float32 exactly as `bspline_basis_1d` does, so the
//! knot spans chosen for each canvas coordinate are identical to the reference.

/// A control grid (gh, gw, c), row-major `[row (v)][column (u)][channel]`.
#[derive(Debug, Clone, PartialEq)]
pub struct Ctrl {
    pub gh: usize,
    pub gw: usize,
    pub c: usize,
    pub v: Vec<f32>,
}

impl Ctrl {
    pub fn zeros(gh: usize, gw: usize, c: usize) -> Ctrl {
        Ctrl {
            gh,
            gw,
            c,
            v: vec![0.0; gh * gw * c],
        }
    }
    pub fn from_vec(gh: usize, gw: usize, c: usize, v: Vec<f32>) -> Ctrl {
        assert_eq!(v.len(), gh * gw * c, "control grid size");
        Ctrl { gh, gw, c, v }
    }
    pub fn to_f64(&self) -> Vec<f64> {
        self.v.iter().map(|&x| x as f64).collect()
    }
    pub fn len(&self) -> usize {
        self.v.len()
    }
    pub fn is_empty(&self) -> bool {
        self.v.is_empty()
    }
}

/// `bspline_basis_1d` for one parameter, in float32: (first control index, 4 weights).
pub fn basis_1d(t: f32, grid_size: usize) -> (usize, [f32; 4]) {
    let u = t * (grid_size as f32 - 3.0);
    let idx0 = u.floor().clamp(0.0, grid_size as f32 - 4.0);
    let du = u - idx0;
    let one_m = 1.0f32 - du;
    let du2 = du * du;
    let du3 = du * du * du;
    let w0 = (one_m * one_m * one_m) / 6.0;
    let w1 = (3.0 * du3 - 6.0 * du2 + 4.0) / 6.0;
    let w2 = (-3.0 * du3 + 3.0 * du2 + 3.0 * du + 1.0) / 6.0;
    let w3 = du3 / 6.0;
    (idx0 as usize, [w0, w1, w2, w3])
}

/// Basis of every canvas column and row for one control-grid size. The canvas coordinates of
/// `uv_norm_pix` are separable (u depends on the column only, v on the row only).
#[derive(Debug, Clone)]
pub struct GridBasis {
    pub gh: usize,
    pub gw: usize,
    pub h: usize,
    pub w: usize,
    pub bu: Vec<(usize, [f64; 4])>,
    pub bv: Vec<(usize, [f64; 4])>,
}

fn widen(b: (usize, [f32; 4])) -> (usize, [f64; 4]) {
    (b.0, b.1.map(|x| x as f64))
}

impl GridBasis {
    /// `u_cols[x]` = u of column x, `v_rows[y]` = v of row y (normalised to [0, 1]).
    pub fn new(gh: usize, gw: usize, u_cols: &[f32], v_rows: &[f32]) -> GridBasis {
        GridBasis {
            gh,
            gw,
            h: v_rows.len(),
            w: u_cols.len(),
            bu: u_cols.iter().map(|&u| widen(basis_1d(u, gw))).collect(),
            bv: v_rows.iter().map(|&v| widen(basis_1d(v, gh))).collect(),
        }
    }

    /// Field values at every canvas pixel: (h * w * c), row-major.
    pub fn eval(&self, ctrl: &[f64], c: usize) -> Vec<f64> {
        let (gw, w) = (self.gw, self.w);
        let mut out = vec![0.0; self.h * w * c];
        let mut tmp = vec![0.0; gw * c];
        for (y, &(iv, wv)) in self.bv.iter().enumerate() {
            tmp.iter_mut().for_each(|t| *t = 0.0);
            for (dv, &wvv) in wv.iter().enumerate() {
                let row = &ctrl[(iv + dv) * gw * c..(iv + dv + 1) * gw * c];
                for (t, &r) in tmp.iter_mut().zip(row) {
                    *t += wvv * r;
                }
            }
            let orow = &mut out[y * w * c..(y + 1) * w * c];
            for (x, &(iu, wu)) in self.bu.iter().enumerate() {
                for k in 0..c {
                    let mut s = 0.0;
                    for (du, &wuu) in wu.iter().enumerate() {
                        s += wuu * tmp[(iu + du) * c + k];
                    }
                    orow[x * c + k] = s;
                }
            }
        }
        out
    }

    /// Adjoint of `eval`: gradient of the control grid from the gradient of the field values.
    pub fn adjoint(&self, g: &[f64], c: usize) -> Vec<f64> {
        let (gw, w) = (self.gw, self.w);
        let mut out = vec![0.0; self.gh * gw * c];
        let mut tmp = vec![0.0; gw * c];
        for (y, &(iv, wv)) in self.bv.iter().enumerate() {
            tmp.iter_mut().for_each(|t| *t = 0.0);
            let grow = &g[y * w * c..(y + 1) * w * c];
            for (x, &(iu, wu)) in self.bu.iter().enumerate() {
                for k in 0..c {
                    let gk = grow[x * c + k];
                    if gk == 0.0 {
                        continue;
                    }
                    for (du, &wuu) in wu.iter().enumerate() {
                        tmp[(iu + du) * c + k] += wuu * gk;
                    }
                }
            }
            for (dv, &wvv) in wv.iter().enumerate() {
                let row = &mut out[(iv + dv) * gw * c..(iv + dv + 1) * gw * c];
                for (r, &t) in row.iter_mut().zip(&tmp) {
                    *r += wvv * t;
                }
            }
        }
        out
    }
}

/// First control index and the four cubic B-spline weights along one axis.
pub type AxisTaps = (usize, [f64; 4]);

/// Basis at scattered points (the warm start's match positions).
pub struct PointBasis {
    pub gh: usize,
    pub gw: usize,
    /// (row taps, column taps) per point.
    pub pts: Vec<(AxisTaps, AxisTaps)>,
}

impl PointBasis {
    pub fn new(gh: usize, gw: usize, uv: &[[f32; 2]]) -> PointBasis {
        PointBasis {
            gh,
            gw,
            pts: uv
                .iter()
                .map(|p| (widen(basis_1d(p[0], gw)), widen(basis_1d(p[1], gh))))
                .collect(),
        }
    }
    pub fn eval(&self, ctrl: &[f64], c: usize) -> Vec<f64> {
        let mut out = vec![0.0; self.pts.len() * c];
        for (i, &((iu, wu), (iv, wv))) in self.pts.iter().enumerate() {
            for (du, &a) in wu.iter().enumerate() {
                for (dv, &b) in wv.iter().enumerate() {
                    let base = ((iv + dv) * self.gw + iu + du) * c;
                    for k in 0..c {
                        out[i * c + k] += a * b * ctrl[base + k];
                    }
                }
            }
        }
        out
    }
    pub fn adjoint(&self, g: &[f64], c: usize) -> Vec<f64> {
        let mut out = vec![0.0; self.gh * self.gw * c];
        for (i, &((iu, wu), (iv, wv))) in self.pts.iter().enumerate() {
            for (du, &a) in wu.iter().enumerate() {
                for (dv, &b) in wv.iter().enumerate() {
                    let base = ((iv + dv) * self.gw + iu + du) * c;
                    for k in 0..c {
                        out[base + k] += a * b * g[i * c + k];
                    }
                }
            }
        }
        out
    }
}

/// float32 evaluation in the reference's order (du outer, dv inner, `pts += ctrl * (wu * wv)`),
/// used where the reference evaluates a field once without gradient (the warm-start residual
/// on the canvas, which becomes part of the fixed base sheet).
pub fn eval_grid_f32(ctrl: &Ctrl, u_cols: &[f32], v_rows: &[f32]) -> Vec<f32> {
    let c = ctrl.c;
    let bu: Vec<_> = u_cols.iter().map(|&u| basis_1d(u, ctrl.gw)).collect();
    let bv: Vec<_> = v_rows.iter().map(|&v| basis_1d(v, ctrl.gh)).collect();
    let w = u_cols.len();
    let mut out = vec![0f32; v_rows.len() * w * c];
    for (y, &(iv, wv)) in bv.iter().enumerate() {
        for (x, &(iu, wu)) in bu.iter().enumerate() {
            let o = &mut out[(y * w + x) * c..(y * w + x + 1) * c];
            for (du, &a) in wu.iter().enumerate() {
                for (dv, &b) in wv.iter().enumerate() {
                    let wt = a * b;
                    let base = ((iv + dv) * ctrl.gw + iu + du) * c;
                    for k in 0..c {
                        o[k] += ctrl.v[base + k] * wt;
                    }
                }
            }
        }
    }
    out
}

/// `bending_energy`: mean squared second difference along rows plus along columns, over the
/// interior control points. Returns (value, gradient).
pub fn bending_energy(ctrl: &[f64], gh: usize, gw: usize, c: usize) -> (f64, Vec<f64>) {
    let mut g = vec![0.0; ctrl.len()];
    if gh < 3 || gw < 3 {
        return (0.0, g);
    }
    let n = ((gh - 2) * (gw - 2) * c) as f64;
    let at = |r: usize, q: usize, k: usize| (r * gw + q) * c + k;
    let (mut sx, mut sy) = (0.0, 0.0);
    for r in 1..gh - 1 {
        for q in 1..gw - 1 {
            for k in 0..c {
                let dx = ctrl[at(r + 1, q, k)] - 2.0 * ctrl[at(r, q, k)] + ctrl[at(r - 1, q, k)];
                let dy = ctrl[at(r, q + 1, k)] - 2.0 * ctrl[at(r, q, k)] + ctrl[at(r, q - 1, k)];
                sx += dx * dx;
                sy += dy * dy;
                let gx = 2.0 * dx / n;
                let gy = 2.0 * dy / n;
                g[at(r + 1, q, k)] += gx;
                g[at(r - 1, q, k)] += gx;
                g[at(r, q, k)] -= 2.0 * gx + 2.0 * gy;
                g[at(r, q + 1, k)] += gy;
                g[at(r, q - 1, k)] += gy;
            }
        }
    }
    (sx / n + sy / n, g)
}

/// One axis of `F.interpolate(..., mode="bilinear", align_corners=True)` (float32 indices and
/// weights as ATen's `HelperInterpLinear`).
fn linear_axis_ac(in_size: usize, out_size: usize) -> Vec<(usize, usize, f32, f32)> {
    let scale = if out_size > 1 {
        (in_size as f32 - 1.0) / (out_size as f32 - 1.0)
    } else {
        0.0
    };
    (0..out_size)
        .map(|i| {
            let real = scale * i as f32;
            let i0 = (real.floor() as i64).min(in_size as i64 - 1).max(0) as usize;
            let l1 = (real - i0 as f32).clamp(0.0, 1.0);
            let i1 = if i0 < in_size - 1 { i0 + 1 } else { i0 };
            (i0, i1, 1.0 - l1, l1)
        })
        .collect()
}

/// `_upsample_ctrl`: resize a control grid with bilinear interpolation (align_corners=True), in
/// float32.
pub fn upsample_ctrl(ctrl: &Ctrl, out_h: usize, out_w: usize) -> Ctrl {
    let ys = linear_axis_ac(ctrl.gh, out_h);
    let xs = linear_axis_ac(ctrl.gw, out_w);
    let c = ctrl.c;
    let mut out = vec![0f32; out_h * out_w * c];
    let at = |r: usize, q: usize, k: usize| ctrl.v[(r * ctrl.gw + q) * c + k];
    for (j, &(y0, y1, wy0, wy1)) in ys.iter().enumerate() {
        for (i, &(x0, x1, wx0, wx1)) in xs.iter().enumerate() {
            for k in 0..c {
                let t0 = at(y0, x0, k) * wx0 + at(y0, x1, k) * wx1;
                let t1 = at(y1, x0, k) * wx0 + at(y1, x1, k) * wx1;
                out[(j * out_w + i) * c + k] = t0 * wy0 + t1 * wy1;
            }
        }
    }
    Ctrl::from_vec(out_h, out_w, c, out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partition_of_unity() {
        for &t in &[0.0f32, 0.1, 0.5, 0.77, 1.0] {
            let (_, w) = basis_1d(t, 12);
            let s: f32 = w.iter().sum();
            assert!((s - 1.0).abs() < 1e-6);
        }
        assert_eq!(basis_1d(1.0, 12).0, 8);
        assert_eq!(basis_1d(0.0, 12).0, 0);
    }

    #[test]
    fn adjoint_is_transpose() {
        let u: Vec<f32> = (0..17).map(|x| x as f32 / 16.0).collect();
        let v: Vec<f32> = (0..13).map(|y| y as f32 / 12.0).collect();
        let b = GridBasis::new(6, 7, &u, &v);
        let c = 2;
        let ctrl: Vec<f64> = (0..6 * 7 * c)
            .map(|i| ((i * 37 % 11) as f64) - 5.0)
            .collect();
        let g: Vec<f64> = (0..13 * 17 * c)
            .map(|i| ((i * 13 % 7) as f64) - 3.0)
            .collect();
        let lhs: f64 = b.eval(&ctrl, c).iter().zip(&g).map(|(a, b)| a * b).sum();
        let rhs: f64 = b.adjoint(&g, c).iter().zip(&ctrl).map(|(a, b)| a * b).sum();
        assert!((lhs - rhs).abs() < 1e-9 * lhs.abs().max(1.0));
    }

    #[test]
    fn bending_gradient_matches_fd() {
        let (gh, gw, c) = (5, 6, 2);
        let ctrl: Vec<f64> = (0..gh * gw * c)
            .map(|i| ((i * 7919 % 101) as f64) / 50.0 - 1.0)
            .collect();
        let (_, g) = bending_energy(&ctrl, gh, gw, c);
        for i in 0..ctrl.len() {
            let h = 1e-6;
            let mut p = ctrl.clone();
            p[i] += h;
            let mut m = ctrl.clone();
            m[i] -= h;
            let fd =
                (bending_energy(&p, gh, gw, c).0 - bending_energy(&m, gh, gw, c).0) / (2.0 * h);
            assert!((fd - g[i]).abs() < 1e-7, "{i}: {fd} vs {}", g[i]);
        }
    }

    #[test]
    fn upsample_corners_kept() {
        let c = Ctrl::from_vec(2, 2, 1, vec![0.0, 1.0, 2.0, 3.0]);
        let u = upsample_ctrl(&c, 3, 3);
        assert_eq!(u.v, vec![0.0, 0.5, 1.0, 1.0, 1.5, 2.0, 2.0, 2.5, 3.0]);
    }
}
