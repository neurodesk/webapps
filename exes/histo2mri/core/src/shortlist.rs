//! Streamed HOG shortlist (stage 1 of `run_patch_matching_hog_mind_fusion_gpu[_cached]`)
//! without a cached MRI bank.
//!
//! The reference builds a bank of masked HOG descriptors (float16) for every MRI patch of the
//! slab and keeps, per histology patch, the `topk_hog` best dot products among the MRI patches
//! whose mask overlaps enough. Here each slab slice is scanned once: its descriptors are made
//! from per-slice 8x8 cell histograms (the same float32 sums as the reference's scatter_add),
//! scored against all histology patches, and dropped. Only the candidates survive, each keyed by
//! its bank position (z, y0, x0), which is also the bank's row order.
//!
//! Candidates are ranked by (score descending, bank position ascending). Under that total order
//! the best k of a union equal the best k of the per-part best k, so slices can be scanned by
//! any number of workers in any order and merged afterwards with an identical result.

use crate::f16::round_f16;
use crate::features::{BINS, CELL, HogVotes, hog_dim, normalize_lastdim, sobel};
use crate::{Result, bail};

/// One MRI bank configuration (patch size, grid step) on the zero-padded slab.
#[derive(Debug, Clone, PartialEq)]
pub struct BankSpec {
    pub patch: usize,
    pub stride: usize,
    /// Padded slice height and width (`_pad3d_zyx_rb`).
    pub hp: usize,
    pub wp: usize,
}

/// `_rb_pad_len`.
pub fn rb_pad_len(len: usize, patch: usize, stride: usize) -> usize {
    if len < patch {
        return patch - len;
    }
    let rem = (len - patch) % stride;
    if rem == 0 { 0 } else { stride - rem }
}

impl BankSpec {
    pub fn new(patch: usize, stride: usize, ny: usize, nx: usize) -> BankSpec {
        BankSpec {
            patch,
            stride,
            hp: ny + rb_pad_len(ny, patch, stride),
            wp: nx + rb_pad_len(nx, patch, stride),
        }
    }
}

/// Histology patches scored against one bank.
#[derive(Debug, Clone)]
pub struct ScanSet {
    pub bank: usize,
    pub n: usize,
    /// (n, F) float32 HOG descriptors.
    pub hog: Vec<f32>,
    /// (n, patch) row bit masks.
    pub mask_rows: Vec<u128>,
    /// Keep the best k per slice (true) or per scanned part (false).
    pub per_slice: bool,
}

#[derive(Debug, Clone)]
pub struct ShortlistJob {
    pub banks: Vec<BankSpec>,
    pub sets: Vec<ScanSet>,
    pub topk: usize,
    pub min_overlap_frac: f64,
    pub min_mri_mask_frac: f32,
}

/// A shortlist candidate: bank position and HOG score.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Cand {
    pub z: u32,
    pub y0: u16,
    pub x0: u16,
    pub score: f32,
}

impl Cand {
    pub fn key(&self) -> u64 {
        ((self.z as u64) << 32) | ((self.y0 as u64) << 16) | self.x0 as u64
    }
}

/// Order: higher score first, then lower bank position.
pub fn cand_cmp(a: &Cand, b: &Cand) -> std::cmp::Ordering {
    b.score.total_cmp(&a.score).then(a.key().cmp(&b.key()))
}

/// Keep the best k of `v` (sorted best first).
pub fn keep_best(v: &mut Vec<Cand>, k: usize) {
    if v.len() > k {
        v.select_nth_unstable_by(k - 1, cand_cmp);
        v.truncate(k);
    }
    v.sort_by(cand_cmp);
}

/// Per set, per histology patch: the candidate lists (one per slice when `per_slice`).
#[derive(Debug, Clone, Default)]
pub struct ShortlistResult {
    /// lists[set][patch] = candidates (per slice concatenated, each slice's best k).
    pub lists: Vec<Vec<Vec<Cand>>>,
    /// MRI patches scanned per bank (kept by the mask filter).
    pub bank_counts: Vec<u64>,
}

/// A z range of the slab (unpadded slices, (z, y, x) order) given to one worker.
pub struct SlabShard<'a> {
    pub z0: usize,
    pub nz: usize,
    pub ny: usize,
    pub nx: usize,
    pub image: &'a [f32],
    pub mask: &'a [u8],
}

fn row_bits(mask: &[bool], w: usize, y: usize) -> Vec<u64> {
    let words = w.div_ceil(64);
    let mut out = vec![0u64; words];
    for x in 0..w {
        if mask[y * w + x] {
            out[x / 64] |= 1u64 << (x % 64);
        }
    }
    out
}

#[inline]
fn extract_bits(row: &[u64], x0: usize, p: usize) -> u128 {
    let mut v: u128 = 0;
    let mut got = 0;
    let mut x = x0;
    while got < p {
        let w = x / 64;
        let b = x % 64;
        let take = (64 - b).min(p - got);
        let word = row[w] >> b;
        let bits = if take == 64 {
            word
        } else {
            word & ((1u64 << take) - 1)
        };
        v |= (bits as u128) << got;
        got += take;
        x += take;
    }
    v
}

/// Row bit masks of the p x p window at (y0, x0) of a (h, w) bool mask.
pub fn patch_mask_rows(mask: &[bool], w: usize, y0: usize, x0: usize, p: usize) -> Vec<u128> {
    (0..p)
        .map(|r| {
            let mut v: u128 = 0;
            for c in 0..p {
                if mask[(y0 + r) * w + x0 + c] {
                    v |= 1u128 << c;
                }
            }
            v
        })
        .collect()
}

/// Dot product with eight float32 accumulators (stands in for the sgemm of the reference).
#[inline]
pub fn dot8(a: &[f32], b: &[f32]) -> f32 {
    let mut acc = [0f32; 8];
    let n8 = a.len() / 8 * 8;
    let mut i = 0;
    while i < n8 {
        for l in 0..8 {
            acc[l] += a[i + l] * b[i + l];
        }
        i += 8;
    }
    let mut s = ((acc[0] + acc[1]) + (acc[2] + acc[3])) + ((acc[4] + acc[5]) + (acc[6] + acc[7]));
    for j in n8..a.len() {
        s += a[j] * b[j];
    }
    s
}

/// Padded slice z (absolute) of the shard as (image, mask).
pub fn padded_slice(shard: &SlabShard, z: usize, hp: usize, wp: usize) -> (Vec<f32>, Vec<bool>) {
    let zi = z - shard.z0;
    let (ny, nx) = (shard.ny, shard.nx);
    let mut img = vec![0f32; hp * wp];
    let mut msk = vec![false; hp * wp];
    for y in 0..ny {
        let src = (zi * ny + y) * nx;
        img[y * wp..y * wp + nx].copy_from_slice(&shard.image[src..src + nx]);
        for x in 0..nx {
            msk[y * wp + x] = shard.mask[src + x] != 0;
        }
    }
    (img, msk)
}

/// MRI bank rows of one padded slice: (y0, x0, float16-rounded descriptor) of every patch
/// that passes the mask filter (`build_mri_bank_hog_mind[_ngf]`).
pub struct SliceBank {
    pub pos: Vec<(u16, u16)>,
    pub hog: Vec<f32>,
    pub mask_rows: Vec<Vec<u128>>,
}

pub fn slice_bank(img: &[f32], msk: &[bool], spec: &BankSpec, min_frac: f32) -> SliceBank {
    let (hp, wp, p, stride) = (spec.hp, spec.wp, spec.patch, spec.stride);
    let mut gx = vec![0f32; hp * wp];
    let mut gy = vec![0f32; hp * wp];
    sobel(img, hp, wp, &mut gx, &mut gy);
    let votes = HogVotes::new(&gx, &gy, msk, hp, wp);
    drop(gx);
    drop(gy);
    let rows: Vec<Vec<u64>> = (0..hp).map(|y| row_bits(msk, wp, y)).collect();
    let g = gcd(stride, CELL);
    let ncy = (hp - CELL) / g + 1;
    let ncx = (wp - CELL) / g + 1;
    let mut cells: Vec<Option<Box<[f32; BINS]>>> = vec![None; ncy * ncx];
    let fd = hog_dim(p);
    let nc = p / CELL;
    let ny_m = (hp - p) / stride + 1;
    let nx_m = (wp - p) / stride + 1;
    let pf = (p * p) as f32;
    let mut out = SliceBank {
        pos: Vec::new(),
        hog: Vec::new(),
        mask_rows: Vec::new(),
    };
    let mut d = vec![0f32; fd];
    for iy in 0..ny_m {
        let y0 = iy * stride;
        for ix in 0..nx_m {
            let x0 = ix * stride;
            if !msk[(y0 + p / 2) * wp + x0 + p / 2] {
                continue;
            }
            let mrows: Vec<u128> = (0..p).map(|r| extract_bits(&rows[y0 + r], x0, p)).collect();
            let cnt: u32 = mrows.iter().map(|r| r.count_ones()).sum();
            if (cnt as f32) / pf < min_frac {
                continue;
            }
            for cy in 0..nc {
                for cx in 0..nc {
                    let (yy, xx) = (y0 + cy * CELL, x0 + cx * CELL);
                    let slot = (yy / g) * ncx + xx / g;
                    let c = cells[slot].get_or_insert_with(|| {
                        let mut h = Box::new([0f32; BINS]);
                        votes.cell(yy, xx, &mut h[..]);
                        h
                    });
                    let k = (cy * nc + cx) * BINS;
                    d[k..k + BINS].copy_from_slice(&c[..]);
                }
            }
            normalize_lastdim(&mut d, 1e-6);
            for v in d.iter_mut() {
                *v = round_f16(*v);
            }
            out.pos.push((y0 as u16, x0 as u16));
            out.hog.extend_from_slice(&d);
            out.mask_rows.push(mrows);
        }
    }
    out
}

fn gcd(a: usize, b: usize) -> usize {
    if b == 0 { a } else { gcd(b, a % b) }
}

/// Scan the shard's slices (stage-1 shortlist of the reference, streamed).
pub fn scan(job: &ShortlistJob, shard: &SlabShard) -> Result<ShortlistResult> {
    if shard.image.len() != shard.nz * shard.ny * shard.nx || shard.mask.len() != shard.image.len()
    {
        bail!("Slab shard has the wrong size.");
    }
    let mut res = ShortlistResult {
        lists: job.sets.iter().map(|s| vec![Vec::new(); s.n]).collect(),
        bank_counts: vec![0; job.banks.len()],
    };
    for z in shard.z0..shard.z0 + shard.nz {
        for (bi, spec) in job.banks.iter().enumerate() {
            let sets: Vec<usize> = (0..job.sets.len())
                .filter(|&s| job.sets[s].bank == bi)
                .collect();
            if sets.is_empty() {
                continue;
            }
            let (img, msk) = padded_slice(shard, z, spec.hp, spec.wp);
            let bank = slice_bank(&img, &msk, spec, job.min_mri_mask_frac);
            res.bank_counts[bi] += bank.pos.len() as u64;
            let p = spec.patch;
            let fd = hog_dim(p);
            let min_overlap = ((p * p) as f64 * job.min_overlap_frac) as u32;
            for &si in &sets {
                let set = &job.sets[si];
                for h in 0..set.n {
                    let hh = &set.hog[h * fd..(h + 1) * fd];
                    let hm = &set.mask_rows[h * p..(h + 1) * p];
                    let mut cands: Vec<Cand> = Vec::new();
                    for (k, &(y0, x0)) in bank.pos.iter().enumerate() {
                        let mr = &bank.mask_rows[k];
                        let ov: u32 = hm.iter().zip(mr).map(|(a, b)| (a & b).count_ones()).sum();
                        if ov < min_overlap {
                            continue;
                        }
                        let s = dot8(hh, &bank.hog[k * fd..(k + 1) * fd]);
                        cands.push(Cand {
                            z: z as u32,
                            y0,
                            x0,
                            score: s,
                        });
                    }
                    let list = &mut res.lists[si][h];
                    if set.per_slice {
                        keep_best(&mut cands, job.topk);
                        list.extend(cands);
                    } else {
                        list.extend(cands);
                        keep_best(list, job.topk);
                    }
                }
            }
        }
    }
    Ok(res)
}

/// Merge worker results (in any order) into one.
pub fn merge(job: &ShortlistJob, parts: Vec<ShortlistResult>) -> ShortlistResult {
    let mut out = ShortlistResult {
        lists: job.sets.iter().map(|s| vec![Vec::new(); s.n]).collect(),
        bank_counts: vec![0; job.banks.len()],
    };
    for part in parts {
        for (b, c) in part.bank_counts.iter().enumerate() {
            out.bank_counts[b] += c;
        }
        for (si, lists) in part.lists.into_iter().enumerate() {
            for (h, l) in lists.into_iter().enumerate() {
                out.lists[si][h].extend(l);
            }
        }
    }
    for (si, set) in job.sets.iter().enumerate() {
        for l in out.lists[si].iter_mut() {
            if set.per_slice {
                l.sort_by(|a, b| a.z.cmp(&b.z).then(cand_cmp(a, b)));
            } else {
                keep_best(l, job.topk);
            }
        }
    }
    out
}

/// The best k candidates of a per-slice list restricted to z in [z_min, z_max], in bank order
/// (`torch.unique` of the shortlist indices).
pub fn select(list: &[Cand], k: usize, z_range: Option<(usize, usize)>) -> Vec<Cand> {
    let mut v: Vec<Cand> = list
        .iter()
        .filter(|c| z_range.is_none_or(|(a, b)| (c.z as usize) >= a && (c.z as usize) <= b))
        .cloned()
        .collect();
    keep_best(&mut v, k);
    v.sort_by_key(|c| c.key());
    v
}

// ---------------------------------------------------------------- byte encoding (workers)

struct W(Vec<u8>);
impl W {
    fn u32(&mut self, v: u32) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }
    fn f32(&mut self, v: f32) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }
    fn f64(&mut self, v: f64) {
        self.0.extend_from_slice(&v.to_le_bytes());
    }
}
struct R<'a>(&'a [u8], usize);
impl R<'_> {
    fn u32(&mut self) -> Result<u32> {
        if self.1 + 4 > self.0.len() {
            bail!("Truncated shortlist message.");
        }
        let v = u32::from_le_bytes(self.0[self.1..self.1 + 4].try_into().unwrap());
        self.1 += 4;
        Ok(v)
    }
    fn f32(&mut self) -> Result<f32> {
        Ok(f32::from_bits(self.u32()?))
    }
    fn f64(&mut self) -> Result<f64> {
        let lo = self.u32()? as u64;
        let hi = self.u32()? as u64;
        Ok(f64::from_bits(lo | (hi << 32)))
    }
}

const JOB_MAGIC: u32 = 0x4a4c_5348; // "HSLJ"
const RES_MAGIC: u32 = 0x524c_5348; // "HSLR"

impl ShortlistJob {
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut w = W(Vec::new());
        w.u32(JOB_MAGIC);
        w.u32(self.topk as u32);
        w.f64(self.min_overlap_frac);
        w.f32(self.min_mri_mask_frac);
        w.u32(self.banks.len() as u32);
        for b in &self.banks {
            for v in [b.patch, b.stride, b.hp, b.wp] {
                w.u32(v as u32);
            }
        }
        w.u32(self.sets.len() as u32);
        for s in &self.sets {
            w.u32(s.bank as u32);
            w.u32(s.n as u32);
            w.u32(s.per_slice as u32);
            for &v in &s.hog {
                w.f32(v);
            }
            for &r in &s.mask_rows {
                w.0.extend_from_slice(&r.to_le_bytes());
            }
        }
        w.0
    }

    pub fn from_bytes(b: &[u8]) -> Result<ShortlistJob> {
        let mut r = R(b, 0);
        if r.u32()? != JOB_MAGIC {
            bail!("Not a shortlist job.");
        }
        let topk = r.u32()? as usize;
        let min_overlap_frac = r.f64()?;
        let min_mri_mask_frac = r.f32()?;
        let nb = r.u32()? as usize;
        let mut banks = Vec::with_capacity(nb);
        for _ in 0..nb {
            let v: Vec<usize> = (0..4)
                .map(|_| r.u32().map(|x| x as usize))
                .collect::<Result<_>>()?;
            banks.push(BankSpec {
                patch: v[0],
                stride: v[1],
                hp: v[2],
                wp: v[3],
            });
        }
        let ns = r.u32()? as usize;
        let mut sets = Vec::with_capacity(ns);
        for _ in 0..ns {
            let bank = r.u32()? as usize;
            let n = r.u32()? as usize;
            let per_slice = r.u32()? != 0;
            if bank >= banks.len() {
                bail!("Bad bank index in shortlist job.");
            }
            let p = banks[bank].patch;
            let fd = hog_dim(p);
            let mut hog = Vec::with_capacity(n * fd);
            for _ in 0..n * fd {
                hog.push(r.f32()?);
            }
            let mut mask_rows = Vec::with_capacity(n * p);
            for _ in 0..n * p {
                if r.1 + 16 > b.len() {
                    bail!("Truncated shortlist job.");
                }
                mask_rows.push(u128::from_le_bytes(b[r.1..r.1 + 16].try_into().unwrap()));
                r.1 += 16;
            }
            sets.push(ScanSet {
                bank,
                n,
                hog,
                mask_rows,
                per_slice,
            });
        }
        Ok(ShortlistJob {
            banks,
            sets,
            topk,
            min_overlap_frac,
            min_mri_mask_frac,
        })
    }
}

impl ShortlistResult {
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut w = W(Vec::new());
        w.u32(RES_MAGIC);
        w.u32(self.bank_counts.len() as u32);
        for &c in &self.bank_counts {
            w.u32(c as u32);
            w.u32((c >> 32) as u32);
        }
        w.u32(self.lists.len() as u32);
        for set in &self.lists {
            w.u32(set.len() as u32);
            for l in set {
                w.u32(l.len() as u32);
                for c in l {
                    w.u32(c.z);
                    w.u32(((c.y0 as u32) << 16) | c.x0 as u32);
                    w.f32(c.score);
                }
            }
        }
        w.0
    }

    pub fn from_bytes(b: &[u8]) -> Result<ShortlistResult> {
        let mut r = R(b, 0);
        if r.u32()? != RES_MAGIC {
            bail!("Not a shortlist result.");
        }
        let nb = r.u32()? as usize;
        let mut bank_counts = Vec::with_capacity(nb);
        for _ in 0..nb {
            let lo = r.u32()? as u64;
            let hi = r.u32()? as u64;
            bank_counts.push(lo | (hi << 32));
        }
        let ns = r.u32()? as usize;
        let mut lists = Vec::with_capacity(ns);
        for _ in 0..ns {
            let nh = r.u32()? as usize;
            let mut set = Vec::with_capacity(nh);
            for _ in 0..nh {
                let n = r.u32()? as usize;
                let mut l = Vec::with_capacity(n);
                for _ in 0..n {
                    let z = r.u32()?;
                    let yx = r.u32()?;
                    let score = r.f32()?;
                    l.push(Cand {
                        z,
                        y0: (yx >> 16) as u16,
                        x0: (yx & 0xFFFF) as u16,
                        score,
                    });
                }
                set.push(l);
            }
            lists.push(set);
        }
        Ok(ShortlistResult { lists, bank_counts })
    }
}

/// Contiguous z shards of the slab, about `per_worker` shards per worker so that the scan stays
/// balanced when tissue is uneven along z.
pub fn shard_ranges(nz: usize, workers: usize, per_worker: usize) -> Vec<(usize, usize)> {
    let n = (workers.max(1) * per_worker.max(1)).min(nz.max(1));
    (0..n)
        .map(|i| (i * nz / n, (i + 1) * nz / n))
        .filter(|(a, b)| b > a)
        .collect()
}

/// The shard covering slices [z0, z1) of a slab.
pub fn shard_of(slab: &crate::preprocess::Slab, z0: usize, z1: usize) -> SlabShard<'_> {
    let plane = slab.ny * slab.nx;
    SlabShard {
        z0,
        nz: z1 - z0,
        ny: slab.ny,
        nx: slab.nx,
        image: &slab.image[z0 * plane..z1 * plane],
        mask: &slab.mask[z0 * plane..z1 * plane],
    }
}

/// Native scan on `workers` threads (one shard queue); the result does not depend on `workers`.
#[cfg(not(target_arch = "wasm32"))]
pub fn scan_threads(
    job: &ShortlistJob,
    slab: &crate::preprocess::Slab,
    workers: usize,
) -> Result<ShortlistResult> {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let ranges = shard_ranges(slab.nz, workers, 4);
    let next = AtomicUsize::new(0);
    let parts: Mutex<Vec<Result<ShortlistResult>>> = Mutex::new(Vec::new());
    std::thread::scope(|sc| {
        for _ in 0..workers.max(1) {
            sc.spawn(|| {
                loop {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    if i >= ranges.len() {
                        break;
                    }
                    let (a, b) = ranges[i];
                    let r = scan(job, &shard_of(slab, a, b));
                    parts.lock().unwrap().push(r);
                }
            });
        }
    });
    let parts: Result<Vec<ShortlistResult>> = parts.into_inner().unwrap().into_iter().collect();
    Ok(merge(job, parts?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_bits_matches_loop() {
        let mask: Vec<bool> = (0..300).map(|i| (i * 7 + i / 5) % 3 == 0).collect();
        let row = row_bits(&mask, 300, 0);
        for x0 in [0usize, 5, 63, 64, 100, 200] {
            let v = extract_bits(&row, x0, 96);
            for c in 0..96 {
                assert_eq!((v >> c) & 1 == 1, mask[x0 + c]);
            }
        }
    }

    #[test]
    fn merge_of_parts_equals_whole() {
        let mk = |z: u32, s: f32| Cand {
            z,
            y0: (z % 7) as u16,
            x0: 3,
            score: s,
        };
        let all: Vec<Cand> = (0..200).map(|i| mk(i, ((i * 37) % 23) as f32)).collect();
        let mut whole = all.clone();
        keep_best(&mut whole, 10);
        let mut a = all[..120].to_vec();
        let mut b = all[120..].to_vec();
        keep_best(&mut a, 10);
        keep_best(&mut b, 10);
        a.extend(b);
        keep_best(&mut a, 10);
        assert_eq!(a, whole);
    }
}
