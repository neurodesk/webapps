//! `outliers.py`: coarse RANSAC plane filter, then the plane / kNN-IQR / connected-component
//! cleanup (`filter_outliers`).

use serde::Serialize;

use crate::linalg::svd;
use crate::matching::Match;
use crate::rng::Pcg64;
use crate::stats::{median_f64, percentile_linear_f64};
use crate::{Result, bail};

/// `PROFILES["default"]["outlier_knn"]`.
#[derive(Debug, Clone, Serialize)]
pub struct KnnParams {
    pub k: usize,
    pub plane_mad_k: f64,
    pub tukey_k: f64,
    pub cc_radius_scale: f64,
    pub min_component_size: usize,
}

impl Default for KnnParams {
    fn default() -> Self {
        KnnParams {
            k: 8,
            plane_mad_k: 3.0,
            tukey_k: 3.0,
            cc_radius_scale: 3.0,
            min_component_size: 6,
        }
    }
}

/// Result of `ransac_plane_fit_z_from_matches_robust`.
#[derive(Debug, Clone, Serialize)]
pub struct PlaneRansac {
    pub inlier_idx: Vec<usize>,
    #[serde(skip)]
    pub draws: Vec<[i64; 3]>,
}

fn valid_points(matches: &[Match], z_min: Option<i64>, z_max: Option<i64>) -> Vec<usize> {
    (0..matches.len())
        .filter(|&i| {
            let m = &matches[i];
            let (z, _, _) = m.mri_center_zyx;
            m.score.is_finite()
                && z >= 0
                && z_min.is_none_or(|a| z >= a)
                && z_max.is_none_or(|b| z <= b)
        })
        .collect()
}

pub fn ransac_plane_fit(
    matches: &[Match],
    z_min: Option<i64>,
    z_max: Option<i64>,
    dist_thresh: f64,
    n_iter: usize,
    seed: u64,
    knn_k: usize,
    knn_mad_k: f64,
) -> Result<PlaneRansac> {
    let valid = valid_points(matches, z_min, z_max);
    if valid.len() < 3 {
        bail!(
            "Coarse outlier filter failed (too_few_points): too few usable matches ({} candidates)",
            matches.len()
        );
    }
    let pts: Vec<[f64; 3]> = valid
        .iter()
        .map(|&i| {
            let (z, y, x) = matches[i].mri_center_zyx;
            [z as f64, y as f64, x as f64]
        })
        .collect();
    let n = pts.len();
    let k = knn_k.min((n - 1).max(1));
    let keep: Vec<bool> = if n > 3 && k >= 1 {
        let mut dk = vec![0.0; n];
        for i in 0..n {
            let mut d: Vec<f64> = (0..n)
                .map(|j| {
                    if i == j {
                        f64::INFINITY
                    } else {
                        let dx = pts[i][2] - pts[j][2];
                        let dy = pts[i][1] - pts[j][1];
                        (dx * dx + dy * dy).sqrt()
                    }
                })
                .collect();
            d.sort_by(|a, b| a.total_cmp(b));
            dk[i] = d[k - 1];
        }
        let med = median_f64(&dk);
        let dev: Vec<f64> = dk.iter().map(|v| (v - med).abs()).collect();
        let mad = median_f64(&dev) + 1e-8;
        let thr = med + knn_mad_k * 1.4826 * mad;
        dk.iter().map(|&v| v <= thr).collect()
    } else {
        vec![true; n]
    };
    let idx2: Vec<usize> = (0..n).filter(|&i| keep[i]).map(|i| valid[i]).collect();
    let xyz: Vec<[f64; 3]> = (0..n)
        .filter(|&i| keep[i])
        .map(|i| [pts[i][2], pts[i][1], pts[i][0]])
        .collect();
    if xyz.len() < 3 {
        bail!(
            "Coarse outlier filter failed (too_few_after_spatial_filter): too few usable matches ({} candidates)",
            matches.len()
        );
    }
    let n2 = xyz.len();
    let mut rng = Pcg64::from_seed(seed);
    let mut best: Option<Vec<bool>> = None;
    let mut best_cnt: i64 = -1;
    let mut draws = Vec::with_capacity(n_iter);
    for _ in 0..n_iter {
        let s = rng.choice_no_replace(n2, 3);
        draws.push([s[0], s[1], s[2]]);
        let (p1, p2, p3) = (xyz[s[0] as usize], xyz[s[1] as usize], xyz[s[2] as usize]);
        let a = [p2[0] - p1[0], p2[1] - p1[1], p2[2] - p1[2]];
        let b = [p3[0] - p1[0], p3[1] - p1[1], p3[2] - p1[2]];
        let mut nv = [
            a[1] * b[2] - a[2] * b[1],
            a[2] * b[0] - a[0] * b[2],
            a[0] * b[1] - a[1] * b[0],
        ];
        let nn = (nv[0] * nv[0] + nv[1] * nv[1] + nv[2] * nv[2]).sqrt();
        if nn < 1e-8 {
            continue;
        }
        for v in nv.iter_mut() {
            *v /= nn;
        }
        let d = -(nv[0] * p1[0] + nv[1] * p1[1] + nv[2] * p1[2]);
        let inl: Vec<bool> = xyz
            .iter()
            .map(|q| (q[0] * nv[0] + q[1] * nv[1] + q[2] * nv[2] + d).abs() <= dist_thresh)
            .collect();
        let cnt = inl.iter().filter(|&&v| v).count() as i64;
        if cnt > best_cnt {
            best_cnt = cnt;
            best = Some(inl);
        }
    }
    match best {
        Some(b) if best_cnt >= 3 => Ok(PlaneRansac {
            inlier_idx: (0..n2).filter(|&i| b[i]).map(|i| idx2[i]).collect(),
            draws,
        }),
        _ => bail!(
            "Coarse outlier filter failed (no_model): too few usable matches ({} candidates)",
            matches.len()
        ),
    }
}

/// `knn_outlier_mask_plane_xy_iqr`: keep mask over the given (z, y, x) points.
pub fn knn_outlier_mask(pts_zyx: &[[f64; 3]], kp: &KnnParams) -> Vec<bool> {
    let n = pts_zyx.len();
    if n < 4 {
        return vec![true; n];
    }
    let x: Vec<[f64; 3]> = pts_zyx.iter().map(|p| [p[2], p[1], p[0]]).collect();
    let mut x0 = [0.0; 3];
    for p in &x {
        for a in 0..3 {
            x0[a] += p[a];
        }
    }
    for v in x0.iter_mut() {
        *v /= n as f64;
    }
    let xc: Vec<f64> = x
        .iter()
        .flat_map(|p| [p[0] - x0[0], p[1] - x0[1], p[2] - x0[2]])
        .collect();
    let (_, _, v) = svd(&xc, n, 3);
    let col = |j: usize| [v[j], v[3 + j], v[6 + j]];
    let (e1, e2, mut nrm) = (col(0), col(1), col(2));
    let nn = (nrm[0] * nrm[0] + nrm[1] * nrm[1] + nrm[2] * nrm[2]).sqrt() + 1e-12;
    for c in nrm.iter_mut() {
        *c /= nn;
    }
    let dot = |a: &[f64], b: &[f64; 3]| a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    let d_plane: Vec<f64> = (0..n)
        .map(|i| dot(&xc[3 * i..3 * i + 3], &nrm).abs())
        .collect();
    let med = median_f64(&d_plane);
    let dev: Vec<f64> = d_plane.iter().map(|d| (d - med).abs()).collect();
    let sigma = 1.4826 * median_f64(&dev) + 1e-8;
    let thr = med + kp.plane_mad_k * sigma;
    let keep_plane: Vec<bool> = d_plane.iter().map(|&d| d <= thr).collect();
    if keep_plane.iter().filter(|&&b| b).count() < 3 {
        return keep_plane;
    }
    let p: Vec<[f64; 2]> = (0..n)
        .map(|i| {
            [
                dot(&xc[3 * i..3 * i + 3], &e1),
                dot(&xc[3 * i..3 * i + 3], &e2),
            ]
        })
        .collect();
    let idx_plane: Vec<usize> = (0..n).filter(|&i| keep_plane[i]).collect();
    let dist = |a: [f64; 2], b: [f64; 2]| {
        let (dx, dy) = (a[0] - b[0], a[1] - b[1]);
        (dx * dx + dy * dy).sqrt()
    };
    let kk = (kp.k + 1).min(idx_plane.len());
    let r_plane: Vec<f64> = idx_plane
        .iter()
        .map(|&i| {
            if kk <= 1 {
                return 0.0;
            }
            let mut d: Vec<f64> = idx_plane.iter().map(|&j| dist(p[i], p[j])).collect();
            d.sort_by(|a, b| a.total_cmp(b));
            median_f64(&d[1..kk])
        })
        .collect();
    let q1 = percentile_linear_f64(&r_plane, 25.0);
    let q3 = percentile_linear_f64(&r_plane, 75.0);
    let iqr = (q3 - q1).max(1e-8);
    let lo = (q1 - kp.tukey_k * iqr).max(0.0);
    let hi = q3 + kp.tukey_k * iqr;
    let mut r = vec![f64::INFINITY; n];
    let mut keep2 = vec![false; n];
    for (k, &i) in idx_plane.iter().enumerate() {
        r[i] = r_plane[k];
        if r_plane[k] >= lo && r_plane[k] <= hi {
            keep2[i] = true;
        }
    }
    let idx_keep: Vec<usize> = (0..n).filter(|&i| keep2[i]).collect();
    if idx_keep.len() >= kp.min_component_size.max(3) {
        let rk: Vec<f64> = idx_keep
            .iter()
            .map(|&i| r[i])
            .filter(|v| v.is_finite())
            .collect();
        let med_r = if rk.is_empty() { 0.0 } else { median_f64(&rk) };
        let radius = (kp.cc_radius_scale * med_r).max(1e-8);
        let m = idx_keep.len();
        let mut visited = vec![false; m];
        let mut comps: Vec<Vec<usize>> = vec![];
        for i in 0..m {
            if visited[i] {
                continue;
            }
            let mut stack = vec![i];
            visited[i] = true;
            let mut comp = vec![];
            while let Some(u) = stack.pop() {
                comp.push(u);
                for v in 0..m {
                    if !visited[v] && dist(p[idx_keep[u]], p[idx_keep[v]]) <= radius {
                        visited[v] = true;
                        stack.push(v);
                    }
                }
            }
            comps.push(comp);
        }
        let mut largest = 0;
        for (ci, c) in comps.iter().enumerate() {
            if c.len() > comps[largest].len() {
                largest = ci;
            }
        }
        if comps[largest].len() >= kp.min_component_size {
            let mut k2 = vec![false; n];
            for &u in &comps[largest] {
                k2[idx_keep[u]] = true;
            }
            keep2 = k2;
        }
    }
    keep2
}

/// Output of `filter_outliers`.
#[derive(Debug, Clone, Serialize)]
pub struct OutlierResult {
    /// Indices into the input match list.
    pub clean_idx: Vec<usize>,
    pub coarse_idx: Vec<usize>,
    /// float32 (z, y, x) of the clean matches and their float32 scores.
    pub pts_clean: Vec<[f32; 3]>,
    pub sc_clean: Vec<f32>,
    #[serde(skip)]
    pub draws: Vec<[i64; 3]>,
}

pub fn filter_outliers(
    all: &[Match],
    z_min: Option<i64>,
    z_max: Option<i64>,
    plane_dist_thresh: f64,
    kp: &KnnParams,
) -> Result<OutlierResult> {
    let coarse = ransac_plane_fit(all, z_min, z_max, plane_dist_thresh, 2000, 0, 3, 3.5)?;
    let valid = valid_points(all, z_min, z_max);
    let inl: std::collections::HashSet<usize> = coarse.inlier_idx.iter().cloned().collect();
    let idx_in: Vec<usize> = valid.into_iter().filter(|i| inl.contains(i)).collect();
    let pts_in: Vec<[f32; 3]> = idx_in
        .iter()
        .map(|&i| {
            let (z, y, x) = all[i].mri_center_zyx;
            [z as f32, y as f32, x as f32]
        })
        .collect();
    let pts64: Vec<[f64; 3]> = pts_in
        .iter()
        .map(|p| [p[0] as f64, p[1] as f64, p[2] as f64])
        .collect();
    let keep = knn_outlier_mask(&pts64, kp);
    let mut out = OutlierResult {
        clean_idx: vec![],
        coarse_idx: coarse.inlier_idx.clone(),
        pts_clean: vec![],
        sc_clean: vec![],
        draws: coarse.draws,
    };
    for (k, &i) in idx_in.iter().enumerate() {
        if keep[k] {
            out.clean_idx.push(i);
            out.pts_clean.push(pts_in[k]);
            out.sc_clean.push(all[i].score as f32);
        }
    }
    Ok(out)
}
