//! `plane.py`: the global in-plane transform G (`fit_global_plane`), `matches_to_common_canvas`
//! and `plane_tilt_deg`. numpy's linalg computes float32 inputs in float64 and casts the result,
//! which is what is done here.

use serde::Serialize;

use crate::linalg::{lstsq, svd};
use crate::matching::Match;
use crate::rng::Pcg64;
use crate::stats::{median_f32, percentile_linear_f32};
use crate::{Result, bail};

/// A match with histology coordinates in the common canvas (floats).
#[derive(Debug, Clone, Serialize)]
pub struct CanvasMatch {
    pub hist_index: usize,
    pub hist_center_yx: (f64, f64),
    pub hist_topleft_yx: (f64, f64),
    pub mri_center_zyx: (i64, i64, i64),
    pub mri_topleft_zyx: (i64, i64, i64),
    pub score: f64,
}

pub fn matches_to_common_canvas(clean: &[Match], oy_h: usize, ox_h: usize) -> Vec<CanvasMatch> {
    clean
        .iter()
        .filter(|m| m.mri_center_zyx != (-1, -1, -1))
        .map(|m| CanvasMatch {
            hist_index: m.hist_index,
            hist_center_yx: (
                (m.hist_center_yx.0 + oy_h as i64) as f64,
                (m.hist_center_yx.1 + ox_h as i64) as f64,
            ),
            hist_topleft_yx: (
                (m.hist_topleft_yx.0 + oy_h as i64) as f64,
                (m.hist_topleft_yx.1 + ox_h as i64) as f64,
            ),
            mri_center_zyx: m.mri_center_zyx,
            mri_topleft_zyx: m.mri_topleft_zyx,
            score: m.score,
        })
        .collect()
}

#[derive(Debug, Clone, Serialize)]
pub struct Reprojection {
    pub mean_px: f64,
    pub median_px: f64,
    pub p95_px: f64,
    pub max_px: f64,
    pub num: usize,
    pub num_all: usize,
}

/// The global plane dict G (float32 entries stored as f32).
#[derive(Debug, Clone, Serialize)]
pub struct GlobalPlane {
    #[serde(rename = "X0")]
    pub x0: [f32; 3],
    pub e1: [f32; 3],
    pub e2: [f32; 3],
    pub n: [f32; 3],
    #[serde(rename = "A2")]
    pub a2: [f32; 4],
    pub t_xy: [f32; 2],
    #[serde(rename = "A2_invT")]
    pub a2_inv_t: [f32; 4],
    pub s: f32,
    #[serde(rename = "R2")]
    pub r2: [f32; 4],
    #[serde(rename = "A_residual")]
    pub a_residual: [f32; 4],
    pub plane_abc: (f64, f64, f64),
    pub origin_xy_native: (f64, f64),
    pub x_range: (f64, f64),
    pub y_range: (f64, f64),
    pub plane_step: f64,
    pub x_range_native: (f64, f64),
    pub y_range_native: (f64, f64),
    pub reprojection: Reprojection,
    #[serde(skip)]
    pub draws: Vec<[i64; 3]>,
}

/// `_fit_similarity` (Umeyama, float64), returning float32 (A2, t).
fn fit_similarity(p: &[[f32; 2]], u: &[[f32; 2]]) -> ([f32; 4], [f32; 2]) {
    let n = p.len() as f64;
    let mut mup = [0.0f64; 2];
    let mut muu = [0.0f64; 2];
    for i in 0..p.len() {
        for k in 0..2 {
            mup[k] += p[i][k] as f64;
            muu[k] += u[i][k] as f64;
        }
    }
    for k in 0..2 {
        mup[k] /= n;
        muu[k] /= n;
    }
    let mut c = [0.0f64; 4];
    let mut varp = 0.0;
    for i in 0..p.len() {
        let pc = [p[i][0] as f64 - mup[0], p[i][1] as f64 - mup[1]];
        let uc = [u[i][0] as f64 - muu[0], u[i][1] as f64 - muu[1]];
        for r in 0..2 {
            for k in 0..2 {
                c[r * 2 + k] += uc[r] * pc[k];
            }
        }
        varp += pc[0] * pc[0] + pc[1] * pc[1];
    }
    for v in c.iter_mut() {
        *v /= n;
    }
    varp /= n;
    let (uu, d, v) = svd(&c, 2, 2);
    let det_u = uu[0] * uu[3] - uu[1] * uu[2];
    let det_v = v[0] * v[3] - v[1] * v[2];
    let sdiag = [1.0, if det_u * det_v < 0.0 { -1.0 } else { 1.0 }];
    // R = U diag(S) V^T
    let mut r = [0.0f64; 4];
    for i in 0..2 {
        for j in 0..2 {
            r[i * 2 + j] = (0..2)
                .map(|k| uu[i * 2 + k] * sdiag[k] * v[j * 2 + k])
                .sum();
        }
    }
    let s = (d[0] * sdiag[0] + d[1] * sdiag[1]) / varp.max(1e-12);
    let a2: [f32; 4] = [
        (s * r[0]) as f32,
        (s * r[1]) as f32,
        (s * r[2]) as f32,
        (s * r[3]) as f32,
    ];
    let t = [
        (muu[0] - (a2[0] as f64 * mup[0] + a2[1] as f64 * mup[1])) as f32,
        (muu[1] - (a2[2] as f64 * mup[0] + a2[3] as f64 * mup[1])) as f32,
    ];
    (a2, t)
}

/// float32 `P @ A2.T + t` (sgemm with one FMA, then the add) and the float64 norm of the error.
fn residuals(a2: &[f32; 4], t: &[f32; 2], p: &[[f32; 2]], u: &[[f32; 2]]) -> Vec<f32> {
    p.iter()
        .zip(u)
        .map(|(pp, uu)| {
            let hx = pp[1].mul_add(a2[1], pp[0] * a2[0]) + t[0];
            let hy = pp[1].mul_add(a2[3], pp[0] * a2[2]) + t[1];
            let (dx, dy) = (hx - uu[0], hy - uu[1]);
            (dx * dx + dy * dy).sqrt()
        })
        .collect()
}

/// `_decompose_A2` on float64: (s_uni, R2, A_residual).
fn decompose_a2(a2: &[f64; 4]) -> (f64, [f64; 4], [f64; 4]) {
    let (mut u, sv, v) = svd(a2, 2, 2);
    let mul = |u: &[f64], v: &[f64]| -> [f64; 4] {
        let mut r = [0.0; 4];
        for i in 0..2 {
            for j in 0..2 {
                r[i * 2 + j] = (0..2).map(|k| u[i * 2 + k] * v[j * 2 + k]).sum();
            }
        }
        r
    };
    let mut r2 = mul(&u, &v);
    if r2[0] * r2[3] - r2[1] * r2[2] < 0.0 {
        u[1] = -u[1];
        u[3] = -u[3];
        r2 = mul(&u, &v);
    }
    // S = V diag(s) V^T
    let mut sm = [0.0; 4];
    for i in 0..2 {
        for j in 0..2 {
            sm[i * 2 + j] = (0..2).map(|k| v[i * 2 + k] * sv[k] * v[j * 2 + k]).sum();
        }
    }
    let s_uni = (sm[0] * sm[3] - sm[1] * sm[2]).max(1e-12).sqrt();
    let d = s_uni.max(1e-8);
    (s_uni, r2, [sm[0] / d, sm[1] / d, sm[2] / d, sm[3] / d])
}

/// numpy's float32 `np.linalg.norm` of a 1-D vector: OpenBLAS sdot (float32 products summed in
/// float64, cast to float32), then sqrt.
pub fn norm_f32_sdot(v: &[f32]) -> f32 {
    let s: f64 = v.iter().map(|&x| (x * x) as f64).sum();
    (s as f32).sqrt()
}

#[allow(clippy::too_many_arguments)]
pub fn fit_global_plane(
    matches: &[CanvasMatch],
    x_range_native: (f64, f64),
    y_range_native: (f64, f64),
    mri_hw: (i64, i64),
    hist_hw: (usize, usize),
) -> Result<GlobalPlane> {
    let (ransac_thr, ransac_iters, trim_thr, min_inliers) = (10.0f32, 2000usize, 20.0f32, 4usize);
    let mut x_zyx: Vec<[f32; 3]> = vec![];
    let mut u_yx: Vec<[f32; 2]> = vec![];
    for m in matches {
        if m.mri_center_zyx == (-1, -1, -1) {
            continue;
        }
        let (z, y, x) = m.mri_center_zyx;
        x_zyx.push([z as f32, y as f32, x as f32]);
        u_yx.push([m.hist_center_yx.0 as f32, m.hist_center_yx.1 as f32]);
    }
    if x_zyx.len() < 3 {
        bail!("Need >= 3 valid matches.");
    }
    let keep: Vec<bool> = x_zyx
        .iter()
        .zip(&u_yx)
        .map(|(p, h)| {
            p[2] >= 0.0
                && p[2] < mri_hw.1 as f32
                && p[1] >= 0.0
                && p[1] < mri_hw.0 as f32
                && h[1] >= 0.0
                && h[1] < hist_hw.1 as f32
                && h[0] >= 0.0
                && h[0] < hist_hw.0 as f32
        })
        .collect();
    let x_zyx: Vec<[f32; 3]> = x_zyx
        .iter()
        .zip(&keep)
        .filter(|k| *k.1)
        .map(|k| *k.0)
        .collect();
    let u_yx: Vec<[f32; 2]> = u_yx
        .iter()
        .zip(&keep)
        .filter(|k| *k.1)
        .map(|k| *k.0)
        .collect();
    if x_zyx.len() < 3 {
        bail!("Too few matches after bounds filtering.");
    }
    // Native plane z = a x + b y + c (float32 lstsq = float64 solve cast to float32).
    let am: Vec<f64> = x_zyx
        .iter()
        .flat_map(|p| [p[2] as f64, p[1] as f64, 1.0])
        .collect();
    let zv: Vec<f64> = x_zyx.iter().map(|p| p[0] as f64).collect();
    let sol = lstsq(&am, x_zyx.len(), 3, &zv);
    let (a, b, c_native) = (sol[0] as f32, sol[1] as f32, sol[2] as f32);
    let (x0, x1) = x_range_native;
    let (y0, y1) = y_range_native;
    let step = 1.0f64;
    let wm = crate::canvas::arange_f32(x0, x1, step).len();
    let hm = crate::canvas::arange_f32(y0, y1, step).len();
    // float(c_native + a*x0 + b*y0) in float32 arithmetic (NEP 50).
    let c_local = (c_native + a * (x0 as f32)) + b * (y0 as f32);
    let p_local: Vec<[f32; 2]> = x_zyx
        .iter()
        .map(|p| [p[2] - x0 as f32, p[1] - y0 as f32])
        .collect();
    let u_xy: Vec<[f32; 2]> = u_yx.iter().map(|h| [h[1], h[0]]).collect();
    let n = p_local.len();
    let mut draws = vec![];
    let (a2, t_xy, inlier_mask) = if n >= 4 {
        let mut rng = Pcg64::from_seed(0);
        let mut best: Option<Vec<bool>> = None;
        let mut best_count: i64 = -1;
        for _ in 0..ransac_iters {
            let s = rng.choice_no_replace(n, 3);
            draws.push([s[0], s[1], s[2]]);
            let ps: Vec<[f32; 2]> = s.iter().map(|&i| p_local[i as usize]).collect();
            let us: Vec<[f32; 2]> = s.iter().map(|&i| u_xy[i as usize]).collect();
            let (a2c, tc) = fit_similarity(&ps, &us);
            let r = residuals(&a2c, &tc, &p_local, &u_xy);
            let inl: Vec<bool> = r.iter().map(|&v| v <= ransac_thr).collect();
            let c = inl.iter().filter(|&&v| v).count() as i64;
            if c > best_count {
                best_count = c;
                best = Some(inl);
            }
        }
        let best_inl = match best {
            Some(b) if b.iter().filter(|&&v| v).count() >= min_inliers => b,
            _ => vec![true; n],
        };
        let sel = |m: &[bool]| -> (Vec<[f32; 2]>, Vec<[f32; 2]>) {
            (
                (0..n).filter(|&i| m[i]).map(|i| p_local[i]).collect(),
                (0..n).filter(|&i| m[i]).map(|i| u_xy[i]).collect(),
            )
        };
        let (pp, uu) = sel(&best_inl);
        let (a2, t) = fit_similarity(&pp, &uu);
        let r = residuals(&a2, &t, &p_local, &u_xy);
        let inl2: Vec<bool> = r.iter().map(|&v| v <= trim_thr).collect();
        if inl2.iter().filter(|&&v| v).count() >= min_inliers {
            let (pp, uu) = sel(&inl2);
            let (a2b, tb) = fit_similarity(&pp, &uu);
            (a2b, tb, inl2)
        } else {
            (a2, t, best_inl)
        }
    } else {
        let (a2, t) = fit_similarity(&p_local, &u_xy);
        (a2, t, vec![true; n])
    };
    // inv(A2).T: float64 inverse cast to float32.
    let a64 = [a2[0] as f64, a2[1] as f64, a2[2] as f64, a2[3] as f64];
    let det = a64[0] * a64[3] - a64[1] * a64[2];
    let inv = [a64[3] / det, -a64[1] / det, -a64[2] / det, a64[0] / det];
    let a2_inv_t = [inv[0] as f32, inv[2] as f32, inv[1] as f32, inv[3] as f32];
    let (s_uni, r2, a_res) = decompose_a2(&a64);
    let e1 = [1.0f32, 0.0, a];
    let e2 = [0.0f32, 1.0, b];
    let cr = [
        e1[1] * e2[2] - e1[2] * e2[1],
        e1[2] * e2[0] - e1[0] * e2[2],
        e1[0] * e2[1] - e1[1] * e2[0],
    ];
    let nn = norm_f32_sdot(&cr) + 1e-12f32;
    let nvec = [cr[0] / nn, cr[1] / nn, cr[2] / nn];
    let err = residuals(&a2, &t_xy, &p_local, &u_xy);
    let mut err_in: Vec<f32> = if inlier_mask.iter().any(|&v| v) {
        (0..n).filter(|&i| inlier_mask[i]).map(|i| err[i]).collect()
    } else {
        err.clone()
    };
    let mean = err_in.iter().sum::<f32>() / err_in.len() as f32;
    let med = median_f32(&err_in);
    let mx = err_in.iter().cloned().fold(f32::NEG_INFINITY, f32::max);
    let p95 = percentile_linear_f32(&mut err_in, 95.0);
    Ok(GlobalPlane {
        x0: [x0 as f32, y0 as f32, c_local],
        e1,
        e2,
        n: nvec,
        a2,
        t_xy,
        a2_inv_t,
        s: s_uni as f32,
        r2: [r2[0] as f32, r2[1] as f32, r2[2] as f32, r2[3] as f32],
        a_residual: [
            a_res[0] as f32,
            a_res[1] as f32,
            a_res[2] as f32,
            a_res[3] as f32,
        ],
        plane_abc: (a as f64, b as f64, c_local as f64),
        origin_xy_native: (x0, y0),
        x_range: (0.0, (wm as f64 - 1.0) * step),
        y_range: (0.0, (hm as f64 - 1.0) * step),
        plane_step: step,
        x_range_native,
        y_range_native,
        reprojection: Reprojection {
            mean_px: mean as f64,
            median_px: med as f64,
            p95_px: p95,
            max_px: mx as f64,
            num: err_in.len(),
            num_all: err.len(),
        },
        draws,
    })
}

/// `plane_tilt_deg`.
pub fn plane_tilt_deg(g: &GlobalPlane) -> f64 {
    let a = g.e1[2] as f64;
    let b = g.e2[2] as f64;
    a.hypot(b).atan().to_degrees()
}

impl GlobalPlane {
    /// float32 `X0 + u e1 + v e2` (numpy broadcasting, left to right).
    pub fn xyz(&self, u: f32, v: f32) -> [f32; 3] {
        let mut o = [0f32; 3];
        for k in 0..3 {
            o[k] = (self.x0[k] + u * self.e1[k]) + v * self.e2[k];
        }
        o
    }
    /// float32 `uv @ A2.T + t` (sgemm with one FMA, then the add).
    pub fn hist_xy(&self, u: f32, v: f32) -> [f32; 2] {
        [
            v.mul_add(self.a2[1], u * self.a2[0]) + self.t_xy[0],
            v.mul_add(self.a2[3], u * self.a2[2]) + self.t_xy[1],
        ]
    }
}
