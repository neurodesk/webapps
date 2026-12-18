//! `canvas.py`: the MRI plane through the clean matches (`extract_roi_plane`) and the common
//! canvas shared by histology and MRI (`create_common_canvas`).

use serde::Serialize;

use crate::linalg::lstsq;
use crate::preprocess::Slab;
use crate::torchops::grid_sample_3d_trilinear;
use crate::{Result, bail};

/// `fit_plane_z_ax_by_c` (unweighted, float64 least squares): z = a x + b y + c.
pub fn fit_plane_z_ax_by_c(pts_zyx: &[[f32; 3]]) -> (f64, f64, f64) {
    let a: Vec<f64> = pts_zyx
        .iter()
        .flat_map(|p| [p[2] as f64, p[1] as f64, 1.0])
        .collect();
    let z: Vec<f64> = pts_zyx.iter().map(|p| p[0] as f64).collect();
    let s = lstsq(&a, pts_zyx.len(), 3, &z);
    (s[0], s[1], s[2])
}

/// Output of `extract_roi_plane`.
#[derive(Debug, Clone, Serialize)]
pub struct RoiPlane {
    /// (H, W) MRI sampled on the plane, NaN where the plane leaves the slab in z.
    #[serde(skip)]
    pub img: Vec<f32>,
    pub h: usize,
    pub w: usize,
    pub x0: i64,
    pub x1: i64,
    pub y0: i64,
    pub y1: i64,
    pub abc: (f64, f64, f64),
}

/// `np.arange(a, b + 1e-6, 1.0, dtype=float32)`.
pub fn arange_f32(a: f64, b: f64, step: f64) -> Vec<f32> {
    let n = ((b + 1e-6 - a) / step).ceil().max(0.0) as usize;
    (0..n).map(|i| (a + i as f64 * step) as f32).collect()
}

/// `extract_roi_plane` (margin 12, pad 32, step 1) with `resample_mri_on_plane_gpu`.
pub fn extract_roi_plane(pts_clean: &[[f32; 3]], slab: &Slab) -> Result<RoiPlane> {
    if pts_clean.len() < 3 {
        bail!("Need >=3 clean_matches to fit the ROI plane.");
    }
    let (a, b, c) = fit_plane_z_ax_by_c(pts_clean);
    let (margin, pad) = (12.0f32, 32i64);
    let fmin = |k: usize| pts_clean.iter().map(|p| p[k]).fold(f32::INFINITY, f32::min);
    let fmax = |k: usize| {
        pts_clean
            .iter()
            .map(|p| p[k])
            .fold(f32::NEG_INFINITY, f32::max)
    };
    let x_min = ((fmin(2) - margin).floor() as i64).max(0);
    let x_max = (fmax(2) + margin).ceil() as i64;
    let y_min = ((fmin(1) - margin).floor() as i64).max(0);
    let y_max = (fmax(1) + margin).ceil() as i64;
    let (x0, x1, y0, y1) = (x_min - pad, x_max + pad, y_min - pad, y_max + pad);
    let xs = arange_f32(x0 as f64, x1 as f64, 1.0);
    let ys = arange_f32(y0 as f64, y1 as f64, 1.0);
    let (nz, ny, nx) = (slab.nz, slab.ny, slab.nx);
    let (af, bf, cf) = (a as f32, b as f32, c as f32);
    let dx = (nx.max(2) - 1) as f32;
    let dy = (ny.max(2) - 1) as f32;
    let dz = (nz.max(2) - 1) as f32;
    let mut img = vec![0f32; xs.len() * ys.len()];
    for (i, &yy) in ys.iter().enumerate() {
        for (j, &xx) in xs.iter().enumerate() {
            let zz = af * xx + bf * yy + cf;
            let valid = zz >= 0.0 && zz <= (nz as f32 - 1.0);
            let gx = 2.0 * (xx / dx) - 1.0;
            let gy = 2.0 * (yy / dy) - 1.0;
            let gz = 2.0 * (zz / dz) - 1.0;
            let v = grid_sample_3d_trilinear(&slab.image, nz, ny, nx, gx, gy, gz);
            img[i * xs.len() + j] = if valid { v } else { f32::NAN };
        }
    }
    Ok(RoiPlane {
        img,
        h: ys.len(),
        w: xs.len(),
        x0,
        x1,
        y0,
        y1,
        abc: (a, b, c),
    })
}

/// Output of `create_common_canvas`.
#[derive(Debug, Clone, Serialize)]
pub struct Canvas {
    #[serde(rename = "Hc")]
    pub hc: usize,
    #[serde(rename = "Wc")]
    pub wc: usize,
    pub oy_h: usize,
    pub ox_h: usize,
    pub oy_m: usize,
    pub ox_m: usize,
    #[serde(skip)]
    pub hist: Vec<f32>,
    #[serde(skip)]
    pub mri: Vec<f32>,
    #[serde(skip)]
    pub mask: Vec<f32>,
}

fn pad_to(img: &[f32], h: usize, w: usize, hc: usize, wc: usize, oy: usize, ox: usize) -> Vec<f32> {
    let mut out = vec![0f32; hc * wc];
    for y in 0..h {
        out[(oy + y) * wc + ox..(oy + y) * wc + ox + w].copy_from_slice(&img[y * w..(y + 1) * w]);
    }
    out
}

pub fn create_common_canvas(
    hist: &[f32],
    mask: &[bool],
    hh: usize,
    wh: usize,
    plane: &RoiPlane,
) -> Canvas {
    let (hm, wm) = (plane.h, plane.w);
    let hc = hh.max(hm);
    let wc = wh.max(wm);
    let (oy_h, ox_h, oy_m, ox_m) = ((hc - hh) / 2, (wc - wh) / 2, (hc - hm) / 2, (wc - wm) / 2);
    let mf: Vec<f32> = mask.iter().map(|&b| if b { 1.0 } else { 0.0 }).collect();
    Canvas {
        hc,
        wc,
        oy_h,
        ox_h,
        oy_m,
        ox_m,
        hist: pad_to(hist, hh, wh, hc, wc, oy_h, ox_h),
        mask: pad_to(&mf, hh, wh, hc, wc, oy_h, ox_h),
        mri: pad_to(&plane.img, hm, wm, hc, wc, oy_m, ox_m),
    }
}
