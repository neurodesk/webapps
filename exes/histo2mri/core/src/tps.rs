//! `tps.py`: thin-plate-spline surfaces (u, v) -> xyz and maps (u, v) -> xy, the robust TPS fit
//! of the initial surface (`fit_tps_robust`), the residual TPS on top of G and the histology
//! resampled onto the initial surface.
//!
//! The robust fits are float64 in the reference (CPU, whatever the device) and are float64 here,
//! solved to about the exact solution. The residual TPS are float32 in the reference; here the
//! system is assembled in float32 as there and solved in float64, and the coefficients rounded
//! to float32.

use serde::Serialize;

use crate::linalg::{lstsq, solve_refined};
use crate::plane::{CanvasMatch, GlobalPlane, norm_f32_sdot};
use crate::rng::{Mt19937, Pcg64};
use crate::stats::{median_f32, torch_median_f64};
use crate::torchops::{grid_sample_2d_bilinear, grid_sample_2d_nearest};
use crate::{Result, bail};

/// `MAD_FLOOR_VOX`.
pub const MAD_FLOOR_VOX: f64 = 0.5;

/// Kernel of `ThinPlateSplineSurface3D` (`_tps_kernel_r2logr`) or `ThinPlateSplineMap2D`
/// (`_tps_kernel_r2logr_2d`).
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub enum Kernel {
    Surface3D,
    Map2D,
}

/// A fitted TPS with `d` outputs. `f32_model` marks a float32 module (inputs, kernel and the
/// evaluation run in float32 as in torch).
#[derive(Debug, Clone, Serialize)]
pub struct Tps {
    pub kernel: Kernel,
    pub f32_model: bool,
    pub d: usize,
    pub ctrl: Vec<[f64; 2]>,
    /// (N, d) kernel weights, row-major.
    pub w: Vec<f64>,
    /// (3, d) affine part: rows (1, u, v).
    pub a: Vec<f64>,
    pub lam: f64,
}

fn kernel64(k: Kernel, r2: f64) -> f64 {
    let eps = 1e-9;
    let r = r2.max(eps).sqrt();
    match k {
        Kernel::Surface3D => {
            if r2 > 0.0 {
                r2 * r.ln()
            } else {
                0.0
            }
        }
        Kernel::Map2D => r2 * (r + eps).ln(),
    }
}

fn kernel32(k: Kernel, r2: f32) -> f32 {
    let eps = 1e-9f32;
    let r = r2.max(eps).sqrt();
    match k {
        Kernel::Surface3D => {
            if r2 > 0.0 {
                r2 * ((r as f64).ln() as f32)
            } else {
                0.0
            }
        }
        Kernel::Map2D => r2 * (((r + eps) as f64).ln() as f32),
    }
}

/// torch.round (half to even).
fn round_even(v: f64) -> i64 {
    v.round_ties_even() as i64
}

impl Tps {
    /// `fit_from_uv_xyz` / `fit_from_uv_xy` (normalize_uv=False).
    pub fn fit(
        kernel: Kernel,
        f32_model: bool,
        ctrl_in: &[[f64; 2]],
        targets_in: &[f64],
        d: usize,
        lam: f64,
    ) -> Result<Tps> {
        let n0 = ctrl_in.len();
        if n0 < 3 {
            bail!("Need at least 3 control points for TPS.");
        }
        let q = |v: f64| if f32_model { (v as f32) as f64 } else { v };
        let mut ctrl: Vec<[f64; 2]> = ctrl_in.iter().map(|c| [q(c[0]), q(c[1])]).collect();
        let mut tg: Vec<f64> = targets_in.iter().map(|&v| q(v)).collect();
        // Merge control points closer than 1e-5 (torch.unique sorts the keys).
        let keys: Vec<(i64, i64)> = ctrl
            .iter()
            .map(|c| {
                if f32_model {
                    (
                        round_even(((c[0] as f32) / 1e-5f32) as f64),
                        round_even(((c[1] as f32) / 1e-5f32) as f64),
                    )
                } else {
                    (round_even(c[0] / 1e-5), round_even(c[1] / 1e-5))
                }
            })
            .collect();
        let mut uniq = keys.clone();
        uniq.sort();
        uniq.dedup();
        if uniq.len() < n0 {
            let nu = uniq.len();
            let mut us = vec![[0.0f64; 2]; nu];
            let mut ts = vec![0.0f64; nu * d];
            let mut cnt = vec![0.0f64; nu];
            for i in 0..n0 {
                let k = uniq.binary_search(&keys[i]).unwrap();
                for a in 0..2 {
                    us[k][a] = q(us[k][a] + ctrl[i][a]);
                }
                for a in 0..d {
                    ts[k * d + a] = q(ts[k * d + a] + tg[i * d + a]);
                }
                cnt[k] += 1.0;
            }
            ctrl = (0..nu)
                .map(|k| [q(us[k][0] / cnt[k]), q(us[k][1] / cnt[k])])
                .collect();
            tg = (0..nu * d).map(|i| q(ts[i] / cnt[i / d])).collect();
            if nu < 3 {
                bail!("Too few unique control points after deduplication.");
            }
        }
        let n = ctrl.len();
        let m = n + 3;
        let mut k = vec![0.0f64; n * n];
        for i in 0..n {
            for j in 0..n {
                k[i * n + j] = if f32_model {
                    let dx = ctrl[i][0] as f32 - ctrl[j][0] as f32;
                    let dy = ctrl[i][1] as f32 - ctrl[j][1] as f32;
                    kernel32(kernel, dx * dx + dy * dy) as f64
                } else {
                    let dx = ctrl[i][0] - ctrl[j][0];
                    let dy = ctrl[i][1] - ctrl[j][1];
                    kernel64(kernel, dx * dx + dy * dy)
                };
            }
        }
        let mut b = vec![0.0f64; m * d];
        b[..n * d].copy_from_slice(&tg);
        let lam_base = lam.max(1e-6);
        let build = |lam_try: f64| -> Vec<f64> {
            let mut l = vec![0.0f64; m * m];
            for i in 0..n {
                for j in 0..n {
                    let mut v = k[i * n + j];
                    if i == j {
                        v = if f32_model {
                            ((v as f32) + (lam_try as f32)) as f64
                        } else {
                            v + lam_try
                        };
                    }
                    l[i * m + j] = v;
                }
                let p = [1.0, ctrl[i][0], ctrl[i][1]];
                for a in 0..3 {
                    l[i * m + n + a] = p[a];
                    l[(n + a) * m + i] = p[a];
                }
            }
            l
        };
        let mut sol = None;
        let mut lam_used = lam_base;
        for fac in [1.0, 10.0, 100.0, 1000.0] {
            let lt = lam_base * fac;
            if let Ok(s) = solve_refined(&build(lt), m, &b, d) {
                sol = Some(s);
                lam_used = lt;
                break;
            }
        }
        let sol = match sol {
            Some(s) => s,
            None => {
                let l = build(lam_base * 1000.0);
                lam_used = lam_base * 1000.0;
                let mut out = vec![0.0; m * d];
                for c in 0..d {
                    let col: Vec<f64> = (0..m).map(|i| b[i * d + c]).collect();
                    let x = lstsq(&l, m, m, &col);
                    for i in 0..m {
                        out[i * d + c] = x[i];
                    }
                }
                out
            }
        };
        let sol: Vec<f64> = sol.iter().map(|&v| q(v)).collect();
        Ok(Tps {
            kernel,
            f32_model,
            d,
            w: sol[..n * d].to_vec(),
            a: sol[n * d..].to_vec(),
            ctrl,
            lam: lam_used,
        })
    }

    /// Evaluate at (u, v); output has `d` values.
    pub fn eval(&self, u: f64, v: f64, out: &mut [f64]) {
        let n = self.ctrl.len();
        let d = self.d;
        if self.f32_model {
            let (uf, vf) = (u as f32, v as f32);
            let mut acc = vec![0.0f64; d];
            for i in 0..n {
                let dx = uf - self.ctrl[i][0] as f32;
                let dy = vf - self.ctrl[i][1] as f32;
                let kv = kernel32(self.kernel, dx * dx + dy * dy) as f64;
                for c in 0..d {
                    acc[c] += kv * self.w[i * d + c];
                }
            }
            for c in 0..d {
                let aff =
                    (self.a[c] as f32 + self.a[d + c] as f32 * uf) + self.a[2 * d + c] as f32 * vf;
                out[c] = (aff + acc[c] as f32) as f64;
            }
        } else {
            for c in 0..d {
                out[c] = self.a[c] + self.a[d + c] * u + self.a[2 * d + c] * v;
            }
            let mut acc = vec![0.0f64; d];
            for i in 0..n {
                let dx = u - self.ctrl[i][0];
                let dy = v - self.ctrl[i][1];
                let kv = kernel64(self.kernel, dx * dx + dy * dy);
                for c in 0..d {
                    acc[c] += kv * self.w[i * d + c];
                }
            }
            for c in 0..d {
                out[c] += acc[c];
            }
        }
    }

    /// Coefficients as (w_c, a_c) per output component.
    pub fn component(&self, c: usize) -> (Vec<f64>, Vec<f64>) {
        let n = self.ctrl.len();
        (
            (0..n).map(|i| self.w[i * self.d + c]).collect(),
            (0..3).map(|r| self.a[r * self.d + c]).collect(),
        )
    }
}

/// Which robust method of `fit_tps_robust`.
#[derive(Debug, Clone, Serialize)]
pub enum RobustMethod {
    Mad {
        thresh: f64,
        iterations: usize,
    },
    Ransac {
        n_iters: usize,
        sample_size: usize,
        inlier_thresh: f64,
        min_inliers: usize,
        seed: u64,
    },
}

/// Output of `fit_tps_robust`.
#[derive(Debug, Clone, Serialize)]
pub struct RobustTps {
    pub tps: Tps,
    /// float32 inlier (u, v) and MRI (x, y, z).
    pub uv_in: Vec<[f32; 2]>,
    pub xyz_in: Vec<[f32; 3]>,
    pub inlier_mask: Vec<bool>,
    /// float32 residuals at all valid matches.
    pub residuals: Vec<f32>,
    pub score: Option<i64>,
    pub hist_index: Vec<usize>,
    #[serde(skip)]
    pub randperm_draws: Vec<Vec<i64>>,
}

fn residuals_of(t: &Tps, uv: &[[f64; 2]], xyz: &[[f64; 3]]) -> Vec<f64> {
    let mut o = [0.0f64; 3];
    uv.iter()
        .zip(xyz)
        .map(|(p, x)| {
            t.eval(p[0], p[1], &mut o);
            let (a, b, c) = (x[0] - o[0], x[1] - o[1], x[2] - o[2]);
            (a * a + b * b + c * c).sqrt()
        })
        .collect()
}

fn fit3(uv: &[[f64; 2]], xyz: &[[f64; 3]], lam: f64) -> Result<Tps> {
    let t: Vec<f64> = xyz.iter().flatten().cloned().collect();
    Tps::fit(Kernel::Surface3D, false, uv, &t, 3, lam)
}

/// `fit_tps_robust` (float64, normalize_uv=False, score "inliers").
pub fn fit_tps_robust(
    matches: &[CanvasMatch],
    g: &GlobalPlane,
    method: &RobustMethod,
    lam_hyp: f64,
    lam_final: f64,
) -> Result<RobustTps> {
    let valid: Vec<&CanvasMatch> = matches
        .iter()
        .filter(|m| m.mri_center_zyx != (-1, -1, -1))
        .collect();
    if valid.len() < 3 {
        bail!("Not enough valid matches to fit TPS: N={}", valid.len());
    }
    let t = [g.t_xy[0] as f64, g.t_xy[1] as f64];
    let ai = g.a2_inv_t.map(|v| v as f64);
    let uv: Vec<[f64; 2]> = valid
        .iter()
        .map(|m| {
            let (hx, hy) = (m.hist_center_yx.1 - t[0], m.hist_center_yx.0 - t[1]);
            [hx * ai[0] + hy * ai[2], hx * ai[1] + hy * ai[3]]
        })
        .collect();
    let xyz: Vec<[f64; 3]> = valid
        .iter()
        .map(|m| {
            [
                m.mri_center_zyx.2 as f64,
                m.mri_center_zyx.1 as f64,
                m.mri_center_zyx.0 as f64,
            ]
        })
        .collect();
    let n = uv.len();
    let sel = |mask: &[bool]| -> (Vec<[f64; 2]>, Vec<[f64; 3]>) {
        (
            (0..n).filter(|&i| mask[i]).map(|i| uv[i]).collect(),
            (0..n).filter(|&i| mask[i]).map(|i| xyz[i]).collect(),
        )
    };
    let mut draws = vec![];
    let (mask, score) = match method {
        RobustMethod::Mad { thresh, iterations } => {
            let mut tps = fit3(&uv, &xyz, lam_hyp)?;
            let mut mask = vec![true; n];
            let mut res = residuals_of(&tps, &uv, &xyz);
            for _ in 0..(*iterations).max(1) {
                let med = torch_median_f64(&res);
                let dev: Vec<f64> = res.iter().map(|r| (r - med).abs()).collect();
                let mad = torch_median_f64(&dev);
                let scale = 1.4826 * mad + 1e-8;
                let th = (med + thresh * scale).max(MAD_FLOOR_VOX);
                let new_mask: Vec<bool> = res.iter().map(|&r| r <= th).collect();
                if new_mask.iter().filter(|&&b| b).count() < 3 || new_mask == mask {
                    break;
                }
                mask = new_mask;
                let (u2, x2) = sel(&mask);
                tps = fit3(&u2, &x2, lam_hyp)?;
                res = residuals_of(&tps, &uv, &xyz);
            }
            let c = mask.iter().filter(|&&b| b).count() as i64;
            (mask, Some(c))
        }
        RobustMethod::Ransac {
            n_iters,
            sample_size,
            inlier_thresh,
            min_inliers,
            seed,
        } => {
            if n < (*sample_size).max(3) {
                bail!("Not enough points for RANSAC TPS: N={n}, sample_size={sample_size}");
            }
            let mut g_cpu = Mt19937::new(*seed);
            let mut best: Option<(i64, Vec<bool>)> = None;
            for _ in 0..*n_iters {
                let perm = g_cpu.randperm(n);
                draws.push(perm.clone());
                let idx: Vec<usize> = perm[..*sample_size].iter().map(|&v| v as usize).collect();
                let us: Vec<[f64; 2]> = idx.iter().map(|&i| uv[i]).collect();
                let xs: Vec<[f64; 3]> = idx.iter().map(|&i| xyz[i]).collect();
                let Ok(h) = fit3(&us, &xs, lam_hyp) else {
                    continue;
                };
                let r = residuals_of(&h, &uv, &xyz);
                let inl: Vec<bool> = r.iter().map(|&v| v <= *inlier_thresh).collect();
                let ni = inl.iter().filter(|&&b| b).count();
                if ni < *min_inliers {
                    continue;
                }
                let sc = ni as i64;
                if best.as_ref().is_none_or(|b| sc > b.0) {
                    best = Some((sc, inl));
                    if ni as f64 > 0.9 * n as f64 {
                        break;
                    }
                }
            }
            match best {
                Some((s, m)) => (m, Some(s)),
                None => (vec![true; n], None),
            }
        }
    };
    let (u_in, x_in) = sel(&mask);
    let tps = fit3(&u_in, &x_in, lam_final)?;
    let res = residuals_of(&tps, &uv, &xyz);
    Ok(RobustTps {
        uv_in: u_in.iter().map(|p| [p[0] as f32, p[1] as f32]).collect(),
        xyz_in: x_in
            .iter()
            .map(|p| [p[0] as f32, p[1] as f32, p[2] as f32])
            .collect(),
        hist_index: valid.iter().map(|m| m.hist_index).collect(),
        residuals: res.iter().map(|&r| r as f32).collect(),
        inlier_mask: mask,
        score,
        tps,
        randperm_draws: draws,
    })
}

/// The adaptive RANSAC threshold: median + 3 * 1.4826 * MAD of the float32 residuals of the
/// diagnostic MAD fit, clipped to [3, 20] voxels.
pub fn adaptive_inlier_thresh(residuals: &[f32]) -> f64 {
    let med = median_f32(residuals);
    let dev: Vec<f32> = residuals.iter().map(|&r| (r - med).abs()).collect();
    let scale = 1.4826 * median_f32(&dev) as f64 + 1e-8;
    (med as f64 + 3.0 * scale).clamp(3.0, 20.0)
}

/// Nearest-control distance (cKDTree on float32 points, float64 distances).
pub fn nearest_dist(ctrl: &[[f32; 2]], u: f32, v: f32) -> f64 {
    let mut best = f64::INFINITY;
    for c in ctrl {
        let dx = u as f64 - c[0] as f64;
        let dy = v as f64 - c[1] as f64;
        best = best.min(dx * dx + dy * dy);
    }
    best.sqrt()
}

/// `build_G_anchors_uv_xyz`: anchor (u, v) on G's grid far from the controls.
pub fn build_anchors(
    uv_ctrl: &[[f32; 2]],
    g: &GlobalPlane,
    step: f64,
    far_thr: f64,
    max_anchors: usize,
    seed: u64,
) -> Vec<[f32; 2]> {
    let us = crate::canvas::arange_f32(g.x_range.0, g.x_range.1, step);
    let vs = crate::canvas::arange_f32(g.y_range.0, g.y_range.1, step);
    let mut out = vec![];
    for &v in &vs {
        for &u in &us {
            if uv_ctrl.is_empty() || nearest_dist(uv_ctrl, u, v) >= far_thr {
                out.push([u, v]);
            }
        }
    }
    if out.len() > max_anchors {
        let idx = Pcg64::from_seed(seed).choice_no_replace(out.len(), max_anchors);
        out = idx.iter().map(|&i| out[i as usize]).collect();
    }
    out
}

/// A residual TPS fit (`fit_residual_tps3d` / `fit_residual_tps2d`).
#[derive(Debug, Clone, Serialize)]
pub struct ResidualTps {
    pub tps: Tps,
    pub uv_all: Vec<[f32; 2]>,
    pub target_all: Vec<f32>,
    pub uv_anchor: Vec<[f32; 2]>,
}

fn fit_residual(
    kernel: Kernel,
    uv_ctrl: &[[f32; 2]],
    targets: Vec<f32>,
    d: usize,
    g: &GlobalPlane,
    lam: f64,
) -> Result<ResidualTps> {
    let anchors = build_anchors(uv_ctrl, g, 24.0, 35.0, 1200, 42);
    let mut uv_all: Vec<[f32; 2]> = uv_ctrl.to_vec();
    uv_all.extend_from_slice(&anchors);
    let mut t_all = targets;
    t_all.extend(std::iter::repeat_n(0.0f32, anchors.len() * d));
    let ctrl64: Vec<[f64; 2]> = uv_all.iter().map(|p| [p[0] as f64, p[1] as f64]).collect();
    let t64: Vec<f64> = t_all.iter().map(|&v| v as f64).collect();
    let tps = Tps::fit(kernel, true, &ctrl64, &t64, d, lam)?;
    Ok(ResidualTps {
        tps,
        uv_all,
        target_all: t_all,
        uv_anchor: anchors,
    })
}

/// `fit_residual_tps3d`: dxyz = xyz - G(uv), lam 0.1.
pub fn fit_residual_tps3d(
    uv: &[[f32; 2]],
    xyz: &[[f32; 3]],
    g: &GlobalPlane,
    lam: f64,
) -> Result<ResidualTps> {
    let t: Vec<f32> = uv
        .iter()
        .zip(xyz)
        .flat_map(|(p, x)| {
            let q = g.xyz(p[0], p[1]);
            [x[0] - q[0], x[1] - q[1], x[2] - q[2]]
        })
        .collect();
    fit_residual(Kernel::Surface3D, uv, t, 3, g, lam)
}

/// `fit_residual_tps2d`: dxy = hist_xy - G_hist(uv), lam 0.2.
pub fn fit_residual_tps2d(
    uv: &[[f32; 2]],
    hist_xy: &[[f32; 2]],
    g: &GlobalPlane,
    lam: f64,
) -> Result<ResidualTps> {
    let t: Vec<f32> = uv
        .iter()
        .zip(hist_xy)
        .flat_map(|(p, h)| {
            let q = g.hist_xy(p[0], p[1]);
            [h[0] - q[0], h[1] - q[1]]
        })
        .collect();
    fit_residual(Kernel::Map2D, uv, t, 2, g, lam)
}

/// `uv_support_confidence` / `_support_conf_from_ctrl_uv` for one query: (conf f32, d f64).
pub fn support_conf(
    ctrl: &[[f32; 2]],
    u: f32,
    v: f32,
    sigma: f64,
    min_conf: f64,
    hard_mult: f64,
) -> (f32, f64) {
    let d = nearest_dist(ctrl, u, v);
    let mut c = (-(d * d) / (2.0 * sigma * sigma)).exp();
    c = ((c - min_conf) / (1.0 - min_conf + 1e-8)).clamp(0.0, 1.0);
    c *= c;
    if d > hard_mult * sigma {
        c = 0.0;
    }
    (c as f32, d)
}

/// The canvas grid of G: per canvas pixel (u, v), and whether it lies in G's range.
pub struct CanvasUv {
    pub h: usize,
    pub w: usize,
    pub uv: Vec<[f32; 2]>,
    pub in_uv: Vec<bool>,
}

/// `prepare_coords_from_G_canvas` / the canvas branch of `resample_histology_on_surface`
/// (plane grid centred in the canvas).
pub fn canvas_uv(g: &GlobalPlane, h: usize, w: usize) -> CanvasUv {
    let step = g.plane_step as f32;
    let (u0, u1, v0, v1) = (
        g.x_range.0 as f32,
        g.x_range.1 as f32,
        g.y_range.0 as f32,
        g.y_range.1 as f32,
    );
    let wm = crate::canvas::arange_f32(g.x_range.0, g.x_range.1, g.plane_step).len();
    let hm = crate::canvas::arange_f32(g.y_range.0, g.y_range.1, g.plane_step).len();
    let oy = (h as i64 - hm as i64).div_euclid(2) as f32;
    let ox = (w as i64 - wm as i64).div_euclid(2) as f32;
    let mut uv = Vec::with_capacity(h * w);
    let mut in_uv = Vec::with_capacity(h * w);
    for y in 0..h {
        for x in 0..w {
            let u = (x as f32 - ox) * step + u0;
            let v = (y as f32 - oy) * step + v0;
            uv.push([u, v]);
            in_uv.push(u >= u0 && u <= u1 && v >= v0 && v <= v1);
        }
    }
    CanvasUv { h, w, uv, in_uv }
}

/// Output of `resample_histology_on_surface` (return_extra=True).
pub struct HistSurface {
    pub hist: Vec<f32>,
    pub valid: Vec<bool>,
    pub xy: Vec<[f32; 2]>,
    pub conf: Vec<f32>,
    pub dmin: Vec<f64>,
}

/// `resample_histology_on_surface` on the common canvas (sigma 20, min_conf 0.25, hard 2,
/// max residual 20 px, invalid pixels set to 0).
pub fn resample_histology_on_surface(
    img: &[f32],
    hh: usize,
    wh: usize,
    g: &GlobalPlane,
    res2d: &Tps,
    ctrl_uv: &[[f32; 2]],
    cuv: &CanvasUv,
    is_mask: bool,
) -> HistSurface {
    let n = cuv.uv.len();
    let mut out = HistSurface {
        hist: vec![0.0; n],
        valid: vec![false; n],
        xy: vec![[0.0; 2]; n],
        conf: vec![0.0; n],
        dmin: vec![0.0; n],
    };
    let mut o = [0.0f64; 2];
    let wd = (wh.max(2) - 1) as f32;
    let hd = (hh.max(2) - 1) as f32;
    for i in 0..n {
        let [u, v] = cuv.uv[i];
        let xg = g.hist_xy(u, v);
        res2d.eval(u as f64, v as f64, &mut o);
        let (mut dx, mut dy) = (o[0] as f32, o[1] as f32);
        let dn = (dx * dx + dy * dy).sqrt() + 1e-8f32;
        let f = 1.0f32.min(20.0f32 / dn);
        dx *= f;
        dy *= f;
        let (c, d) = support_conf(ctrl_uv, u, v, 20.0, 0.25, 2.0);
        let xh = xg[0] + c * dx;
        let yh = xg[1] + c * dy;
        let valid = cuv.in_uv[i]
            && xh >= 0.0
            && xh <= (wh as f32 - 1.0)
            && yh >= 0.0
            && yh <= (hh as f32 - 1.0);
        let gx = 2.0 * (xh / wd) - 1.0;
        let gy = 2.0 * (yh / hd) - 1.0;
        let mut val = if is_mask {
            let s = grid_sample_2d_nearest(img, hh, wh, gx, gy);
            if s > 0.5 { 1.0 } else { 0.0 }
        } else {
            grid_sample_2d_bilinear(img, hh, wh, gx, gy)
        };
        if !valid {
            val = 0.0;
        }
        out.hist[i] = val;
        out.valid[i] = valid;
        out.xy[i] = [xh, yh];
        out.conf[i] = c;
        out.dmin[i] = d;
    }
    out
}

/// The residual used by the sheet: the 3D residual TPS, optionally with its in-plane part
/// scaled (`InplaneScaledResidual`).
#[derive(Debug, Clone)]
pub struct SheetResidual<'a> {
    pub tps: &'a Tps,
    /// (unit normal, scale) when the in-plane component is scaled.
    pub inplane: Option<([f32; 3], f32)>,
}

impl SheetResidual<'_> {
    pub fn new(tps: &Tps) -> SheetResidual<'_> {
        SheetResidual { tps, inplane: None }
    }
    pub fn scaled<'a>(tps: &'a Tps, normal: &[f32; 3], scale: f64) -> SheetResidual<'a> {
        let nn = norm_f32_sdot(normal);
        SheetResidual {
            tps,
            inplane: Some((
                [normal[0] / nn, normal[1] / nn, normal[2] / nn],
                scale as f32,
            )),
        }
    }
    /// float32 residual at (u, v).
    pub fn eval(&self, u: f32, v: f32) -> [f32; 3] {
        let mut o = [0.0f64; 3];
        self.tps.eval(u as f64, v as f64, &mut o);
        let d = [o[0] as f32, o[1] as f32, o[2] as f32];
        match self.inplane {
            None => d,
            Some((n, s)) => {
                let dot = n[2].mul_add(d[2], n[1].mul_add(d[1], n[0] * d[0]));
                let dn = [dot * n[0], dot * n[1], dot * n[2]];
                [
                    dn[0] + s * (d[0] - dn[0]),
                    dn[1] + s * (d[1] - dn[1]),
                    dn[2] + s * (d[2] - dn[2]),
                ]
            }
        }
    }
}
