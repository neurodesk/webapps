//! `refine.py` helpers used before the refinement: the initial sheet (`tps_sheet_xyz_norm`) and
//! its folding share (`sheet_folding_pct`).

use crate::plane::GlobalPlane;
use crate::tps::{CanvasUv, SheetResidual, support_conf};

/// `tps_sheet_xyz_norm` with `ResidualToGSurface3D(G, residual)`: (H*W) normalised xyz.
pub fn tps_sheet_xyz_norm(
    res: &SheetResidual,
    g: &GlobalPlane,
    cuv: &CanvasUv,
    dims_xyz: [usize; 3],
    ctrl_uv: &[[f32; 2]],
    sigma: f64,
    min_conf: f64,
    max_disp_vox: f64,
) -> Vec<[f32; 3]> {
    let md = max_disp_vox as f32;
    let den = [
        (dims_xyz[0].max(2) - 1) as f32,
        (dims_xyz[1].max(2) - 1) as f32,
        (dims_xyz[2].max(2) - 1) as f32,
    ];
    cuv.uv
        .iter()
        .map(|&[u, v]| {
            let xg = g.xyz(u, v);
            let d = res.eval(u, v);
            let xt = [xg[0] + d[0], xg[1] + d[1], xg[2] + d[2]];
            let mut disp = [xt[0] - xg[0], xt[1] - xg[1], xt[2] - xg[2]];
            let dn = (disp[0] * disp[0] + disp[1] * disp[1] + disp[2] * disp[2])
                .sqrt()
                .max(1e-6);
            let f = (md / dn).min(1.0);
            for c in disp.iter_mut() {
                *c *= f;
            }
            let (conf, _) = support_conf(ctrl_uv, u, v, sigma, min_conf, 2.0);
            let xs = [
                xg[0] + conf * disp[0],
                xg[1] + conf * disp[1],
                xg[2] + conf * disp[2],
            ];
            [xs[0] / den[0], xs[1] / den[1], xs[2] / den[2]]
        })
        .collect()
}

/// `sheet_folding_pct` (float64, np.gradient, interior valid nodes).
pub fn sheet_folding_pct(
    xyz_norm: &[[f32; 3]],
    valid: &[bool],
    h: usize,
    w: usize,
    dims_xyz: [usize; 3],
    g: &GlobalPlane,
) -> f64 {
    sheet_folding_pct_e(xyz_norm, valid, h, w, dims_xyz, g.e1, g.e2)
}

/// `sheet_folding_pct` with G's in-plane axes given directly.
pub fn sheet_folding_pct_e(
    xyz_norm: &[[f32; 3]],
    valid: &[bool],
    h: usize,
    w: usize,
    dims_xyz: [usize; 3],
    g_e1: [f32; 3],
    g_e2: [f32; 3],
) -> f64 {
    let p: Vec<[f64; 3]> = xyz_norm
        .iter()
        .map(|q| {
            [
                q[0] as f64 * (dims_xyz[0] as f64 - 1.0),
                q[1] as f64 * (dims_xyz[1] as f64 - 1.0),
                q[2] as f64 * (dims_xyz[2] as f64 - 1.0),
            ]
        })
        .collect();
    let unit = |e: [f32; 3]| {
        let v = [e[0] as f64, e[1] as f64, e[2] as f64];
        let n = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
        [v[0] / n, v[1] / n, v[2] / n]
    };
    let (e1, e2) = (unit(g_e1), unit(g_e2));
    // Only interior nodes are counted, where np.gradient is the central difference.
    let central = |im: usize, ip: usize| -> [f64; 3] {
        [
            (p[ip][0] - p[im][0]) / 2.0,
            (p[ip][1] - p[im][1]) / 2.0,
            (p[ip][2] - p[im][2]) / 2.0,
        ]
    };
    let dot = |a: [f64; 3], b: [f64; 3]| a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    let (mut folded, mut total) = (0usize, 0usize);
    for y in 1..h.saturating_sub(1) {
        for x in 1..w.saturating_sub(1) {
            let i = y * w + x;
            if !(valid[i] && valid[i - w] && valid[i + w] && valid[i - 1] && valid[i + 1]) {
                continue;
            }
            let pv = central(i - w, i + w);
            let pu = central(i - 1, i + 1);
            let det = dot(pu, e1) * dot(pv, e2) - dot(pu, e2) * dot(pv, e1);
            total += 1;
            if det <= 0.0 {
                folded += 1;
            }
        }
    }
    if total == 0 {
        0.0
    } else {
        100.0 * folded as f64 / total as f64
    }
}
