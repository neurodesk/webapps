//! `matching.py`: scale search, patch-configuration search and fine matching, with the
//! shortlist streamed by `shortlist` and the rerank recomputed from the slab.

use std::collections::HashMap;

use serde::Serialize;

use crate::f16::round_f16;
use crate::features::{
    BINS, CELL, HogVotes, hog_dim, mind_patch, norm01, normalize_lastdim, pair_ngf_similarity,
    sobel, sum_products,
};
use crate::linalg::lstsq;
use crate::preprocess::Slab;
use crate::rng::Pcg64;
use crate::shortlist::{
    BankSpec, Cand, ScanSet, ShortlistJob, ShortlistResult, patch_mask_rows, rb_pad_len, select,
};
use crate::stats::{median_f32, quantile_weak_f32};
use crate::torchops::{resize_bilinear, resize_nearest, scaled_size};
use crate::{Result, bail};

/// `PROFILES["default"]["matcher"]` of histo2mri v0.1.1.
#[derive(Debug, Clone, Serialize)]
pub struct MatcherSettings {
    pub min_histo_mask_frac: f32,
    pub min_mri_mask_frac: f32,
    pub min_overlap_frac: f64,
    pub topk_hog: usize,
    pub w_hog: f64,
    pub w_mind: f64,
    /// `FINE_MATCH_W_NGF` (also the plain matcher's default).
    pub w_ngf: f64,
}

impl Default for MatcherSettings {
    fn default() -> Self {
        MatcherSettings {
            min_histo_mask_frac: 0.2,
            min_mri_mask_frac: 0.5,
            min_overlap_frac: 0.35,
            topk_hog: 64,
            w_hog: 0.6,
            w_mind: 0.4,
            w_ngf: 0.2,
        }
    }
}

/// One match (`hist_center_yx` etc.); MRI fields are (-1, -1, -1) when nothing survived.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Match {
    pub hist_index: usize,
    pub hist_center_yx: (i64, i64),
    pub hist_topleft_yx: (i64, i64),
    pub mri_center_zyx: (i64, i64, i64),
    pub mri_topleft_zyx: (i64, i64, i64),
    /// float32 score widened to float64 (-inf when unmatched).
    pub score: f64,
}

impl Match {
    pub fn valid(&self) -> bool {
        self.mri_center_zyx.0 >= 0
    }
}

/// Histology patches of one (scaled) histology image and patch grid.
#[derive(Debug, Clone)]
pub struct HistPatches {
    pub patch: usize,
    pub stride: usize,
    pub n: usize,
    pub topleft: Vec<(usize, usize)>,
    /// (n, F) float32 HOG with each patch's own mask and image-level gradients.
    pub hog: Vec<f32>,
    pub mask_rows: Vec<u128>,
    /// (n, P) patch intensities and masks.
    pub img: Vec<f32>,
    pub mask: Vec<bool>,
    pub pad: (usize, usize),
}

/// Kept histology patches of `run_patch_matching_*` on the bottom/right padded image.
pub fn hist_patches(
    img: &[f32],
    mask: &[bool],
    h: usize,
    w: usize,
    patch: usize,
    stride: usize,
    min_frac: f32,
) -> Result<HistPatches> {
    let ph = rb_pad_len(h, patch, stride);
    let pw = rb_pad_len(w, patch, stride);
    let (hh, ww) = (h + ph, w + pw);
    let mut pi = vec![0f32; hh * ww];
    let mut pm = vec![false; hh * ww];
    for y in 0..h {
        pi[y * ww..y * ww + w].copy_from_slice(&img[y * w..(y + 1) * w]);
        pm[y * ww..y * ww + w].copy_from_slice(&mask[y * w..(y + 1) * w]);
    }
    let mut gx = vec![0f32; hh * ww];
    let mut gy = vec![0f32; hh * ww];
    sobel(&pi, hh, ww, &mut gx, &mut gy);
    let votes = HogVotes::new(&gx, &gy, &pm, hh, ww);
    let pp = patch * patch;
    let fd = hog_dim(patch);
    let ny = (hh - patch) / stride + 1;
    let nx = (ww - patch) / stride + 1;
    let mut out = HistPatches {
        patch,
        stride,
        n: 0,
        topleft: vec![],
        hog: vec![],
        mask_rows: vec![],
        img: vec![],
        mask: vec![],
        pad: (ph, pw),
    };
    let mut d = vec![0f32; fd];
    for iy in 0..ny {
        for ix in 0..nx {
            let (y0, x0) = (iy * stride, ix * stride);
            let mut cnt = 0u32;
            for r in 0..patch {
                cnt += pm[(y0 + r) * ww + x0..(y0 + r) * ww + x0 + patch]
                    .iter()
                    .filter(|&&b| b)
                    .count() as u32;
            }
            if (cnt as f32) / (pp as f32) < min_frac {
                continue;
            }
            votes.patch_raw(y0, x0, patch, &mut d);
            normalize_lastdim(&mut d, 1e-6);
            out.hog.extend_from_slice(&d);
            out.mask_rows
                .extend(patch_mask_rows(&pm, ww, y0, x0, patch));
            for r in 0..patch {
                out.img
                    .extend_from_slice(&pi[(y0 + r) * ww + x0..(y0 + r) * ww + x0 + patch]);
                out.mask
                    .extend_from_slice(&pm[(y0 + r) * ww + x0..(y0 + r) * ww + x0 + patch]);
            }
            out.topleft.push((y0, x0));
            out.n += 1;
        }
    }
    if out.n == 0 {
        bail!("No histology patches survived mask filtering.");
    }
    Ok(out)
}

/// Raw float16 MRI patch at a bank position and its mask (zero padding beyond the slab).
pub fn mri_patch(slab: &Slab, c: &Cand, p: usize) -> (Vec<f32>, Vec<bool>) {
    let (nx, ny) = (slab.nx, slab.ny);
    let z = c.z as usize;
    let mut img = vec![0f32; p * p];
    let mut msk = vec![false; p * p];
    for r in 0..p {
        let y = c.y0 as usize + r;
        if y >= ny {
            continue;
        }
        for q in 0..p {
            let x = c.x0 as usize + q;
            if x >= nx {
                continue;
            }
            let k = (z * ny + y) * nx + x;
            img[r * p + q] = round_f16(slab.image[k]);
            msk[r * p + q] = slab.mask[k] != 0;
        }
    }
    (img, msk)
}

/// Mask-independent parts of one patch for the pairwise rerank.
struct PairParts {
    img: Vec<f32>,
    mask: Vec<bool>,
    votes: HogVotes,
    /// (8, P) MIND, normalised over channels, not yet masked.
    mind: Vec<f32>,
}

fn pair_parts(img: Vec<f32>, mask: Vec<bool>, p: usize) -> PairParts {
    let mut gx = vec![0f32; p * p];
    let mut gy = vec![0f32; p * p];
    sobel(&img, p, p, &mut gx, &mut gy);
    let votes = HogVotes::new(&gx, &gy, &vec![true; p * p], p, p);
    let mut mind = vec![0f32; 8 * p * p];
    mind_unmasked(&img, p, &mut mind);
    PairParts {
        img,
        mask,
        votes,
        mind,
    }
}

/// MIND per pixel, normalised over the 8 channels, before the patch mask.
fn mind_unmasked(img: &[f32], p: usize, out: &mut [f32]) {
    crate::features::mind_channels(img, p, out);
}

fn masked_hog(votes: &HogVotes, pair: &[bool], p: usize, out: &mut [f32]) {
    let nc = p / CELL;
    for cy in 0..nc {
        for cx in 0..nc {
            let k = (cy * nc + cx) * BINS;
            let h = &mut out[k..k + BINS];
            h.fill(0.0);
            for y in cy * CELL..(cy + 1) * CELL {
                for x in cx * CELL..(cx + 1) * CELL {
                    let i = y * p + x;
                    h[votes.b0[i] as usize] += if pair[i] { votes.v0[i] } else { 0.0 };
                }
            }
            for y in cy * CELL..(cy + 1) * CELL {
                for x in cx * CELL..(cx + 1) * CELL {
                    let i = y * p + x;
                    h[votes.b1[i] as usize] += if pair[i] { votes.v1[i] } else { 0.0 };
                }
            }
        }
    }
    normalize_lastdim(out, 1e-6);
}

fn masked_mind(mind: &[f32], pair: &[bool], out: &mut [f32]) {
    let n = pair.len();
    for k in 0..8 {
        for i in 0..n {
            out[k * n + i] = mind[k * n + i] * if pair[i] { 1.0 } else { 0.0 };
        }
    }
    normalize_lastdim(out, 1e-8);
}

/// Pairwise-masked HOG + MIND + NGF rerank of one histology patch (plain matcher).
fn rerank_plain(
    hp: &HistPatches,
    h: usize,
    sel: &[Cand],
    slab: &Slab,
    cache: &mut HashMap<u64, PairParts>,
    s: &MatcherSettings,
) -> Option<(f32, Cand)> {
    let p = hp.patch;
    let pp = p * p;
    let min_overlap = (pp as f64 * s.min_overlap_frac) as usize;
    let himg = hp.img[h * pp..(h + 1) * pp].to_vec();
    let hmask = &hp.mask[h * pp..(h + 1) * pp];
    let hparts = pair_parts(himg, hmask.to_vec(), p);
    let fd = hog_dim(p);
    let (mut a, mut b) = (vec![0f32; fd], vec![0f32; fd]);
    let (mut ma, mut mb) = (vec![0f32; 8 * pp], vec![0f32; 8 * pp]);
    let mut kept: Vec<Cand> = Vec::new();
    let (mut hog_sim, mut mind_sim, mut ngf_sim) = (vec![], vec![], vec![]);
    for c in sel {
        let parts = cache.entry(c.key()).or_insert_with(|| {
            let (img, msk) = mri_patch(slab, c, p);
            pair_parts(img, msk, p)
        });
        let pair: Vec<bool> = hmask
            .iter()
            .zip(&parts.mask)
            .map(|(x, y)| *x && *y)
            .collect();
        if pair.iter().filter(|&&v| v).count() < min_overlap {
            continue;
        }
        masked_hog(&hparts.votes, &pair, p, &mut a);
        masked_hog(&parts.votes, &pair, p, &mut b);
        hog_sim.push(sum_products(&a, &b));
        masked_mind(&hparts.mind, &pair, &mut ma);
        masked_mind(&parts.mind, &pair, &mut mb);
        mind_sim.push(sum_products(&ma, &mb));
        if s.w_ngf > 0.0 {
            ngf_sim.push(pair_ngf_similarity(&hparts.img, &parts.img, &pair, p));
        }
        kept.push(*c);
    }
    if kept.is_empty() {
        return None;
    }
    let hn = norm01(&hog_sim);
    let mn = norm01(&mind_sim);
    let nn = if s.w_ngf > 0.0 {
        norm01(&ngf_sim)
    } else {
        vec![0.0; kept.len()]
    };
    let total = (s.w_hog + s.w_mind + s.w_ngf) as f32;
    let (wh, wm, wn) = (s.w_hog as f32, s.w_mind as f32, s.w_ngf as f32);
    let combo: Vec<f32> = (0..kept.len())
        .map(|k| (wh * hn[k] + wm * mn[k] + wn * nn[k]) / total)
        .collect();
    let bi = argmax_first(&combo);
    Some((combo[bi], kept[bi]))
}

fn argmax_first(v: &[f32]) -> usize {
    let mut bi = 0;
    for (i, &x) in v.iter().enumerate() {
        if x > v[bi] || (v[bi].is_nan() && !x.is_nan()) {
            bi = i;
        }
    }
    bi
}

/// Cached HOG + MIND rerank of one histology patch (scale search).
fn rerank_cached(
    hp: &HistPatches,
    h: usize,
    h_mind: &[f32],
    sel: &[Cand],
    slab: &Slab,
    cache: &mut HashMap<u64, Vec<f32>>,
    s: &MatcherSettings,
) -> Option<(f32, Cand)> {
    if sel.is_empty() {
        return None;
    }
    let p = hp.patch;
    let pp = p * p;
    let mut hog_sim = Vec::with_capacity(sel.len());
    let mut mind_sim = Vec::with_capacity(sel.len());
    for c in sel {
        hog_sim.push(c.score);
        let md = cache.entry(c.key()).or_insert_with(|| {
            let (img, msk) = mri_patch(slab, c, p);
            let mut d = vec![0f32; 8 * pp];
            mind_patch(&img, &msk, p, &mut d);
            for v in d.iter_mut() {
                *v = round_f16(*v);
            }
            d
        });
        mind_sim.push(crate::shortlist::dot8(h_mind, md));
    }
    let _ = h;
    let hn = norm01(&hog_sim);
    let mn = norm01(&mind_sim);
    let (wh, wm) = (s.w_hog as f32, s.w_mind as f32);
    let combo: Vec<f32> = (0..sel.len()).map(|k| wh * hn[k] + wm * mn[k]).collect();
    let bi = argmax_first(&combo);
    Some((combo[bi], sel[bi]))
}

fn pack(hp: &HistPatches, best: Vec<Option<(f32, Cand)>>) -> Vec<Match> {
    let p = hp.patch;
    best.into_iter()
        .enumerate()
        .map(|(i, b)| {
            let (y0, x0) = hp.topleft[i];
            let (mc, mt, score) = match b {
                Some((s, c)) => {
                    let (z, y, x) = (c.z as i64, c.y0 as i64, c.x0 as i64);
                    (
                        (z, y + (p / 2) as i64, x + (p / 2) as i64),
                        (z, y, x),
                        s as f64,
                    )
                }
                None => ((-1, -1, -1), (-1, -1, -1), f64::NEG_INFINITY),
            };
            Match {
                hist_index: i,
                hist_center_yx: ((y0 + p / 2) as i64, (x0 + p / 2) as i64),
                hist_topleft_yx: (y0 as i64, x0 as i64),
                mri_center_zyx: mc,
                mri_topleft_zyx: mt,
                score,
            }
        })
        .collect()
}

/// `robust_match_score`.
pub fn robust_match_score(matches: &[Match], top_frac: f64, min_keep: usize) -> f64 {
    let mut s: Vec<f32> = matches
        .iter()
        .map(|m| m.score as f32)
        .filter(|v| v.is_finite())
        .collect();
    if s.is_empty() {
        return f64::NEG_INFINITY;
    }
    s.sort_by(|a, b| a.total_cmp(b));
    let k = min_keep.max((top_frac * s.len() as f64).ceil() as usize);
    let top = &s[s.len().saturating_sub(k)..];
    median_f32(top) as f64
}

/// `estimate_z_band` (score quantile 0.7, k_mad 3, min radius 8).
pub fn estimate_z_band(matches: &[Match]) -> Option<(i64, i64, i64)> {
    let pairs: Vec<(i32, f32)> = matches
        .iter()
        .map(|m| (m.mri_center_zyx.0 as i32, m.score as f32))
        .filter(|(z, s)| s.is_finite() && *z >= 0)
        .collect();
    if pairs.is_empty() {
        return None;
    }
    let s: Vec<f32> = pairs.iter().map(|p| p.1).collect();
    let thr = quantile_weak_f32(&s, 0.7);
    let keep: Vec<i32> = pairs.iter().filter(|p| p.1 >= thr).map(|p| p.0).collect();
    let z_top: Vec<i32> = if keep.len() < 10 {
        let mut idx: Vec<usize> = (0..pairs.len()).collect();
        idx.sort_by(|&a, &b| s[a].total_cmp(&s[b]));
        idx[idx.len().saturating_sub(10)..]
            .iter()
            .map(|&i| pairs[i].0)
            .collect()
    } else {
        keep
    };
    Some(z_band(&z_top, 3.0, 8))
}

fn median_i(v: &[f64]) -> f64 {
    crate::stats::median_f64(v)
}

fn z_band(z_top: &[i32], k_mad: f64, min_radius: i64) -> (i64, i64, i64) {
    let zf: Vec<f64> = z_top.iter().map(|&z| z as f64).collect();
    let zc = median_i(&zf) as i64;
    let dev: Vec<f64> = z_top
        .iter()
        .map(|&z| ((z as i64) - zc).abs() as f64)
        .collect();
    let mad = median_i(&dev);
    let zr = min_radius.max((k_mad * mad).ceil() as i64);
    (zc, (zc - zr).max(0), zc + zr)
}

/// `z_band_from_inliers`: (z_center, z_min, z_max, z_radius).
pub fn z_band_from_inliers(matches: &[&Match]) -> Result<(i64, i64, i64, i64)> {
    let z: Vec<i32> = matches
        .iter()
        .map(|m| m.mri_center_zyx.0 as i32)
        .filter(|&z| z >= 0)
        .collect();
    if z.is_empty() {
        bail!("No valid z in inlier_matches.");
    }
    let (zc, zmin, zmax) = z_band(&z, 3.0, 8);
    Ok((zc, zmin, zmax, zmax - zc))
}

/// `score_stability` (only the fields the ranking uses).
#[derive(Debug, Clone, Serialize)]
pub struct ScoreStats {
    pub n: usize,
    pub median_top: f64,
    pub iqr_top: f64,
}

pub fn score_stability(matches: &[Match], top_frac: f64, min_keep: usize) -> ScoreStats {
    let mut s: Vec<f32> = matches
        .iter()
        .map(|m| m.score as f32)
        .filter(|v| v.is_finite())
        .collect();
    if s.is_empty() {
        return ScoreStats {
            n: 0,
            median_top: f64::NAN,
            iqr_top: f64::NAN,
        };
    }
    s.sort_by(|a, b| a.total_cmp(b));
    let k = min_keep.max((top_frac * s.len() as f64).ceil() as usize);
    let top = &s[s.len().saturating_sub(k)..];
    let iqr = quantile_weak_f32(top, 0.75) - quantile_weak_f32(top, 0.25);
    ScoreStats {
        n: s.len(),
        median_top: median_f32(top) as f64,
        iqr_top: iqr as f64,
    }
}

/// `ransac_affine_from_matches` result.
#[derive(Debug, Clone, Serialize)]
pub struct AffineRansac {
    pub ok: bool,
    pub reason: String,
    pub m: [f64; 6],
    pub inlier_idx: Vec<usize>,
    pub inlier_count: usize,
    pub total_valid: usize,
    pub inlier_ratio: f64,
    pub median_reproj: f64,
    /// RNG draws (for the stream check).
    #[serde(skip)]
    pub draws: Vec<[i64; 3]>,
}

fn fit_affine_xy(src: &[[f64; 2]], dst: &[[f64; 2]]) -> [f64; 6] {
    let n = src.len();
    let mut x = vec![0.0; 2 * n * 6];
    let mut y = vec![0.0; 2 * n];
    for i in 0..n {
        let r0 = 2 * i;
        let r1 = 2 * i + 1;
        x[r0 * 6] = src[i][0];
        x[r0 * 6 + 1] = src[i][1];
        x[r0 * 6 + 2] = 1.0;
        x[r1 * 6 + 3] = src[i][0];
        x[r1 * 6 + 4] = src[i][1];
        x[r1 * 6 + 5] = 1.0;
        y[r0] = dst[i][0];
        y[r1] = dst[i][1];
    }
    let p = lstsq(&x, 2 * n, 6, &y);
    [p[0], p[1], p[2], p[3], p[4], p[5]]
}

fn affine_err(m: &[f64; 6], s: [f64; 2], d: [f64; 2]) -> f64 {
    let px = s[0] * m[0] + s[1] * m[1] + m[2];
    let py = s[0] * m[3] + s[1] * m[4] + m[5];
    let (dx, dy) = (px - d[0], py - d[1]);
    (dx * dx + dy * dy).sqrt()
}

pub fn ransac_affine_from_matches(
    matches: &[Match],
    reproj_thresh: f64,
    n_iter: usize,
    min_samples: usize,
    seed: u64,
) -> AffineRansac {
    let fail = |r: &str| AffineRansac {
        ok: false,
        reason: r.into(),
        m: [0.0; 6],
        inlier_idx: vec![],
        inlier_count: 0,
        total_valid: 0,
        inlier_ratio: 0.0,
        median_reproj: f64::INFINITY,
        draws: vec![],
    };
    if matches.len() < min_samples {
        return fail("too_few_matches");
    }
    let mut hist = vec![];
    let mut mri = vec![];
    let mut zv = vec![];
    let mut idx = vec![];
    for (i, m) in matches.iter().enumerate() {
        let (z, y, x) = m.mri_center_zyx;
        if z < 0 {
            continue;
        }
        hist.push([m.hist_center_yx.1 as f64, m.hist_center_yx.0 as f64]);
        mri.push([x as f64, y as f64]);
        zv.push(z as f64);
        idx.push(i);
    }
    if idx.len() < min_samples {
        return fail("too_few_valid_matches");
    }
    let zc = crate::stats::median_f64(&zv);
    let dev: Vec<f64> = zv.iter().map(|z| (z - zc).abs()).collect();
    let mad = crate::stats::median_f64(&dev);
    let z_tol = (3.0 * mad).max(2.0);
    let keep: Vec<bool> = zv.iter().map(|z| (z - zc).abs() <= z_tol).collect();
    if keep.iter().filter(|&&k| k).count() >= min_samples {
        let f = |v: &Vec<[f64; 2]>| {
            v.iter()
                .zip(&keep)
                .filter(|(_, k)| **k)
                .map(|(a, _)| *a)
                .collect::<Vec<_>>()
        };
        hist = f(&hist);
        mri = f(&mri);
        idx = idx
            .iter()
            .zip(&keep)
            .filter(|(_, k)| **k)
            .map(|(a, _)| *a)
            .collect();
    }
    let n = hist.len();
    if n < min_samples {
        return fail("too_few_after_z_filter");
    }
    let mut rng = Pcg64::from_seed(seed);
    let mut best: Option<Vec<bool>> = None;
    let (mut best_count, mut best_med) = (-1i64, f64::INFINITY);
    let mut draws = Vec::with_capacity(n_iter);
    for _ in 0..n_iter {
        let s = rng.choice_no_replace(n, min_samples);
        draws.push([s[0], s[1], s[2]]);
        let src: Vec<[f64; 2]> = s.iter().map(|&k| hist[k as usize]).collect();
        let dst: Vec<[f64; 2]> = s.iter().map(|&k| mri[k as usize]).collect();
        let m = fit_affine_xy(&src, &dst);
        let err: Vec<f64> = (0..n).map(|k| affine_err(&m, hist[k], mri[k])).collect();
        let inl: Vec<bool> = err.iter().map(|&e| e <= reproj_thresh).collect();
        let cnt = inl.iter().filter(|&&b| b).count() as i64;
        if cnt < min_samples as i64 {
            continue;
        }
        let e_in: Vec<f64> = err
            .iter()
            .zip(&inl)
            .filter(|(_, b)| **b)
            .map(|(e, _)| *e)
            .collect();
        let med = crate::stats::median_f64(&e_in);
        if cnt > best_count || (cnt == best_count && med < best_med) {
            best_count = cnt;
            best_med = med;
            best = Some(inl);
        }
    }
    let Some(best) = best else {
        let mut f = fail("no_model");
        f.draws = draws;
        return f;
    };
    let src: Vec<[f64; 2]> = (0..n).filter(|&k| best[k]).map(|k| hist[k]).collect();
    let dst: Vec<[f64; 2]> = (0..n).filter(|&k| best[k]).map(|k| mri[k]).collect();
    let m = fit_affine_xy(&src, &dst);
    let err: Vec<f64> = (0..n).map(|k| affine_err(&m, hist[k], mri[k])).collect();
    let inl: Vec<bool> = err.iter().map(|&e| e <= reproj_thresh).collect();
    let cnt = inl.iter().filter(|&&b| b).count();
    let e_in: Vec<f64> = err
        .iter()
        .zip(&inl)
        .filter(|(_, b)| **b)
        .map(|(e, _)| *e)
        .collect();
    AffineRansac {
        ok: true,
        reason: String::new(),
        m,
        inlier_idx: (0..n).filter(|&k| inl[k]).map(|k| idx[k]).collect(),
        inlier_count: cnt,
        total_valid: n,
        inlier_ratio: cnt as f64 / n as f64,
        median_reproj: if cnt > 0 {
            crate::stats::median_f64(&e_in)
        } else {
            f64::INFINITY
        },
        draws,
    }
}

// ---------------------------------------------------------------- scale search

/// `np.arange(1.00, scale_max + 1e-6, scale_step)`, sorted, unique, cast to float32.
pub fn scale_grid(scale_max: f64, step: f64) -> Vec<f32> {
    let stop = scale_max + 1e-6;
    let n = ((stop - 1.0) / step).ceil() as usize;
    let mut v: Vec<f32> = (0..n).map(|i| (1.0 + i as f64 * step) as f32).collect();
    v.sort_by(|a, b| a.total_cmp(b));
    v.dedup();
    v
}

/// One resized histology (`resize_hist_pair`): image, mask, (h, w).
pub fn resize_hist(
    img: &[f32],
    mask: &[bool],
    h: usize,
    w: usize,
    scale: f64,
) -> (Vec<f32>, Vec<bool>, usize, usize) {
    let nh = scaled_size(h, scale);
    let nw = scaled_size(w, scale);
    let im = resize_bilinear(img, h, w, nh, nw);
    let mf: Vec<f32> = mask.iter().map(|&b| if b { 1.0 } else { 0.0 }).collect();
    let mr = resize_nearest(&mf, h, w, nh, nw);
    (im, mr.iter().map(|&v| v > 0.5).collect(), nh, nw)
}

#[derive(Debug, Clone, Serialize)]
pub struct ScaleRecord {
    pub scale: f64,
    pub score: f64,
    pub n_matches: usize,
    pub z_center: Option<i64>,
    pub z_min: Option<i64>,
    pub z_max: Option<i64>,
}

pub struct ScaleSearch {
    pub scales: Vec<f32>,
    pub sets: Vec<HistPatches>,
    pub h_mind: Vec<Vec<f32>>,
    pub job: ShortlistJob,
}

#[derive(Debug, Clone, Serialize)]
pub struct ScaleOutcome {
    pub records: Vec<ScaleRecord>,
    pub best: usize,
    pub best_scale: f64,
    pub best_score: f64,
    pub best_matches: Vec<Match>,
}

/// Prepare `search_scale` (96 px patches, histology stride 64, MRI stride 8, all slices).
pub fn scale_search_prepare(
    proc_img: &[f32],
    proc_mask: &[bool],
    h: usize,
    w: usize,
    slab: &Slab,
    s: &MatcherSettings,
) -> Result<ScaleSearch> {
    let scales = scale_grid(1.30, 0.05);
    let spec = BankSpec::new(96, 8, slab.ny, slab.nx);
    let mut sets = vec![];
    let mut h_mind = vec![];
    let mut scan_sets = vec![];
    for &sc in &scales {
        let (im, mk, nh, nw) = resize_hist(proc_img, proc_mask, h, w, sc as f64);
        let hp = hist_patches(&im, &mk, nh, nw, 96, 64, s.min_histo_mask_frac)?;
        let pp = 96 * 96;
        let mut minds = vec![0f32; hp.n * 8 * pp];
        for i in 0..hp.n {
            mind_patch(
                &hp.img[i * pp..(i + 1) * pp],
                &hp.mask[i * pp..(i + 1) * pp],
                96,
                &mut minds[i * 8 * pp..(i + 1) * 8 * pp],
            );
        }
        scan_sets.push(ScanSet {
            bank: 0,
            n: hp.n,
            hog: hp.hog.clone(),
            mask_rows: hp.mask_rows.clone(),
            per_slice: false,
        });
        sets.push(hp);
        h_mind.push(minds);
    }
    let job = ShortlistJob {
        banks: vec![spec],
        sets: scan_sets,
        topk: s.topk_hog,
        min_overlap_frac: s.min_overlap_frac,
        min_mri_mask_frac: s.min_mri_mask_frac,
    };
    Ok(ScaleSearch {
        scales,
        sets,
        h_mind,
        job,
    })
}

pub fn scale_search_finish(
    ss: &ScaleSearch,
    res: &ShortlistResult,
    slab: &Slab,
    s: &MatcherSettings,
) -> ScaleOutcome {
    let mut records = vec![];
    let mut best = (f64::NEG_INFINITY, usize::MAX);
    let mut best_matches = vec![];
    let z_last = slab.nz as i64 - 1;
    for (si, hp) in ss.sets.iter().enumerate() {
        let mut cache = HashMap::new();
        let pp = hp.patch * hp.patch;
        let picks: Vec<Option<(f32, Cand)>> = (0..hp.n)
            .map(|h| {
                let sel = select(&res.lists[si][h], s.topk_hog, None);
                rerank_cached(
                    hp,
                    h,
                    &ss.h_mind[si][h * 8 * pp..(h + 1) * 8 * pp],
                    &sel,
                    slab,
                    &mut cache,
                    s,
                )
            })
            .collect();
        let matches = pack(hp, picks);
        let sc = robust_match_score(&matches, 0.30, 10);
        let band = estimate_z_band(&matches);
        let (zc, mut zmin, mut zmax) = match band {
            Some((c, a, b)) => (Some(c), Some(a.max(0)), Some(b.min(z_last))),
            None => (None, None, None),
        };
        if let (Some(a), Some(b)) = (zmin, zmax)
            && b < a
        {
            zmin = None;
            zmax = None;
        }
        records.push(ScaleRecord {
            scale: ss.scales[si] as f64,
            score: sc,
            n_matches: matches.len(),
            z_center: zc,
            z_min: zmin,
            z_max: zmax,
        });
        if sc > best.0 {
            best = (sc, si);
            best_matches = matches;
        }
    }
    let bi = best.1;
    ScaleOutcome {
        best_scale: ss.scales[bi] as f64,
        best_score: best.0,
        best: bi,
        records,
        best_matches,
    }
}

// ---------------------------------------------------------------- patch configuration search

#[derive(Debug, Clone, Serialize)]
pub struct ConfigRow {
    pub patch: usize,
    pub hist_stride: usize,
    pub mri_stride: usize,
    pub robust_score: f64,
    pub n_matches: usize,
    pub score_median_top: f64,
    pub score_iqr_top: f64,
    pub ransac: AffineRansac,
    pub matches: Vec<Match>,
}

pub struct ConfigSearch {
    pub configs: Vec<(usize, usize, usize)>,
    pub sets: Vec<HistPatches>,
    pub job: ShortlistJob,
    /// Rescaled histology (image, mask, h, w).
    pub scaled: (Vec<f32>, Vec<bool>, usize, usize),
}

/// Prepare `search_patch_config` and the fine matching: both patch configurations at the best
/// scale, shortlists kept per slice so that the fine z window can be cut from them later.
pub fn config_search_prepare(
    proc_img: &[f32],
    proc_mask: &[bool],
    h: usize,
    w: usize,
    best_scale: f64,
    slab: &Slab,
    s: &MatcherSettings,
) -> Result<ConfigSearch> {
    let configs = vec![(96usize, 64usize, 8usize), (64, 32, 4)];
    let scaled = resize_hist(proc_img, proc_mask, h, w, best_scale);
    let mut banks = vec![];
    let mut sets = vec![];
    let mut scan_sets = vec![];
    for (bi, &(p, hs, ms)) in configs.iter().enumerate() {
        banks.push(BankSpec::new(p, ms, slab.ny, slab.nx));
        let hp = hist_patches(
            &scaled.0,
            &scaled.1,
            scaled.2,
            scaled.3,
            p,
            hs,
            s.min_histo_mask_frac,
        )?;
        scan_sets.push(ScanSet {
            bank: bi,
            n: hp.n,
            hog: hp.hog.clone(),
            mask_rows: hp.mask_rows.clone(),
            per_slice: true,
        });
        sets.push(hp);
    }
    let job = ShortlistJob {
        banks,
        sets: scan_sets,
        topk: s.topk_hog,
        min_overlap_frac: s.min_overlap_frac,
        min_mri_mask_frac: s.min_mri_mask_frac,
    };
    Ok(ConfigSearch {
        configs,
        sets,
        job,
        scaled,
    })
}

/// Plain matcher output for one configuration, optionally restricted to a z window.
pub fn plain_matches(
    cs: &ConfigSearch,
    ci: usize,
    res: &ShortlistResult,
    slab: &Slab,
    z_range: Option<(usize, usize)>,
    s: &MatcherSettings,
) -> Vec<Match> {
    let hp = &cs.sets[ci];
    let mut cache = HashMap::new();
    let picks: Vec<Option<(f32, Cand)>> = (0..hp.n)
        .map(|h| {
            let sel = select(&res.lists[ci][h], s.topk_hog, z_range);
            rerank_plain(hp, h, &sel, slab, &mut cache, s)
        })
        .collect();
    pack(hp, picks)
}

#[derive(Debug, Clone, Serialize)]
pub struct ConfigOutcome {
    /// Ranked best first.
    pub rows: Vec<ConfigRow>,
    pub chosen: usize,
    pub z_center: i64,
    pub z_band: (i64, i64),
    pub z_half: i64,
    pub fine_z: (i64, i64),
}

pub fn config_search_finish(
    cs: &ConfigSearch,
    res: &ShortlistResult,
    slab: &Slab,
    s: &MatcherSettings,
) -> Result<ConfigOutcome> {
    let mut rows = vec![];
    for (ci, &(p, hs, ms)) in cs.configs.iter().enumerate() {
        let matches = plain_matches(cs, ci, res, slab, None, s);
        let robust = robust_match_score(&matches, 0.30, 10);
        let st = score_stability(&matches, 0.30, 10);
        let rr = ransac_affine_from_matches(&matches, 12.0, 2000, 3, 42);
        rows.push((
            ci,
            ConfigRow {
                patch: p,
                hist_stride: hs,
                mri_stride: ms,
                robust_score: robust,
                n_matches: matches.len(),
                score_median_top: st.median_top,
                score_iqr_top: st.iqr_top,
                ransac: rr,
                matches,
            },
        ));
    }
    // evaluate_fixed_scale_multi_patch sorts by robust_score (stable, descending)...
    rows.sort_by(|a, b| b.1.robust_score.total_cmp(&a.1.robust_score));
    // ...then compare_patch_results_ransac by the geometry-first key (stable, descending).
    let key_cmp = |a: &ConfigRow, b: &ConfigRow| {
        let ka = (
            a.ransac.ok,
            a.ransac.inlier_count,
            a.ransac.inlier_ratio,
            -a.ransac.median_reproj,
            a.score_median_top,
            -a.score_iqr_top,
        );
        let kb = (
            b.ransac.ok,
            b.ransac.inlier_count,
            b.ransac.inlier_ratio,
            -b.ransac.median_reproj,
            b.score_median_top,
            -b.score_iqr_top,
        );
        kb.0.cmp(&ka.0)
            .then(kb.1.cmp(&ka.1))
            .then(kb.2.total_cmp(&ka.2))
            .then(kb.3.total_cmp(&ka.3))
            .then(kb.4.total_cmp(&ka.4))
            .then(kb.5.total_cmp(&ka.5))
    };
    rows.sort_by(|a, b| key_cmp(&a.1, &b.1));
    let chosen = rows[0].0;
    let best = &rows[0].1;
    if !best.ransac.ok {
        bail!(
            "Patch-configuration search failed: no configuration gave a RANSAC model ({})",
            best.ransac.reason
        );
    }
    let inl: Vec<&Match> = best
        .ransac
        .inlier_idx
        .iter()
        .map(|&i| &best.matches[i])
        .collect();
    let (zc, zmin, zmax, _) = z_band_from_inliers(&inl)?;
    let spacing_z = slab.geometry.spacing[2];
    let nz = slab.nz as i64;
    let z_half = if nz > 1 {
        py_round(24.0 / spacing_z)
    } else {
        0
    };
    let fine_z = ((zc - z_half).max(0), (zc + z_half).min(nz - 1));
    Ok(ConfigOutcome {
        rows: rows.into_iter().map(|r| r.1).collect(),
        chosen,
        z_center: zc,
        z_band: (zmin, zmax),
        z_half,
        fine_z,
    })
}

/// Python `round()` (half to even) to an integer.
pub fn py_round(v: f64) -> i64 {
    let r = v.round();
    if (v - v.trunc()).abs() == 0.5 && (r as i64) % 2 != 0 {
        (r - 1.0 * v.signum()) as i64
    } else {
        r as i64
    }
}
