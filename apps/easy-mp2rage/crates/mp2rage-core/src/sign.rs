//! The sign of the first SA2RAGE image: port of `restore_sign` in `pipeline.py`,
//! which explains the method. Same thresholds, same order of flooding, same mask.

use std::cmp::Reverse;
use std::collections::BinaryHeap;

use ndarray::Array3;

use crate::filt::{binary_opening, dilate6, gaussian_filter3};
use crate::interp::{np_interp, round_half_even};
use crate::mask::percentile;
use crate::pipeline::median_finite;

type Ix = (usize, usize, usize);

/// The voxels around `p` (and `p`) up to `r` steps along each axis and a squared
/// distance of `r2`, inside the volume, in raster order.
fn around(p: Ix, dim: Ix, r: isize, r2: isize) -> impl Iterator<Item = Ix> {
    let (x, y, z) = (p.0 as isize, p.1 as isize, p.2 as isize);
    let steps = move || -r..=r;
    steps()
        .flat_map(move |i| steps().flat_map(move |j| steps().map(move |k| (i, j, k))))
        .filter(move |&(i, j, k)| i * i + j * j + k * k <= r2)
        .map(move |(i, j, k)| (x + i, y + j, z + k))
        .filter(move |&(i, j, k)| {
            i >= 0 && j >= 0 && k >= 0 && i < dim.0 as isize && j < dim.1 as isize && k < dim.2 as isize
        })
        .map(|(i, j, k)| (i as usize, j as usize, k as usize))
}

/// The largest 6-connected piece of `m` (the first one in raster order if two tie).
fn largest_piece(m: &Array3<bool>) -> Array3<bool> {
    let mut seen = Array3::from_elem(m.dim(), false);
    let mut best: Vec<Ix> = Vec::new();
    for (p, &v) in m.indexed_iter() {
        if !v || seen[p] {
            continue;
        }
        seen[p] = true;
        let mut piece = vec![p];
        let mut next = 0;
        while next < piece.len() {
            for q in around(piece[next], m.dim(), 1, 1) {
                if m[q] && !seen[q] {
                    seen[q] = true;
                    piece.push(q);
                }
            }
            next += 1;
        }
        if piece.len() > best.len() {
            best = piece;
        }
    }
    let mut out = Array3::from_elem(m.dim(), false);
    for p in best {
        out[p] = true;
    }
    out
}

/// Watershed from two markers, the brain's edge and `seeds` (a connected local-minimum
/// plateau): the seeds' side. Lowest voxel first, then first come, each voxel going to
/// the side that reaches it first.
fn basin(height: &Array3<i64>, edge: &Array3<bool>, shore: &[Ix], seeds: &[Ix]) -> Array3<bool> {
    let dim = height.dim();
    let mut side = edge.mapv(u8::from); // 0: free, 1: the edge's, 2: the seed's
    for &seed in seeds {
        side[seed] = 2;
    }
    let mut queue: BinaryHeap<_> = shore.iter().chain(seeds.iter()).map(|&p| Reverse((height[p], 0usize, p))).collect();
    let mut count = 0;
    while let Some(Reverse((_, _, p))) = queue.pop() {
        for q in around(p, dim, 1, 3) {
            if side[q] == 0 {
                side[q] = side[p];
                count += 1;
                queue.push(Reverse((height[q], count, q)));
            }
        }
    }
    side.mapv(|s| s == 2)
}

/// Give the first SA2RAGE image its sign back where the scanner's magnitude lost it.
/// `vox` is the voxel size in mm; `iv`/`b1v` the ratio to B1 lookup, `iv` ascending.
/// Returns the first image and the mask of voxels whose sign was put back.
pub fn restore_sign(
    s1: &Array3<f64>,
    s2: &Array3<f64>,
    vox: [f64; 3],
    iv: &[f64],
    b1v: &[f64],
) -> (Array3<f64>, Array3<bool>) {
    let dim = s1.dim();
    let mut out = Array3::from_elem(dim, false);
    let to_b1 = |r: f64| np_interp(r, iv, b1v, b1v[0], b1v[b1v.len() - 1]);
    let zero = to_b1(0.0);
    let positive: Vec<f64> = s2.iter().copied().filter(|&v| v > 0.0).collect();
    if positive.is_empty() || s1.iter().any(|&v| v < 0.0) || iv[0] >= 0.0 {
        return (s1.clone(), out);
    }
    let p99 = percentile(&positive, 99.0);
    let strong = s2.mapv(|v| v > 0.15 * p99);
    let core = binary_opening(&strong, 2);
    if !core.iter().any(|&v| v) {
        return (s1.clone(), out);
    }
    let brain = &dilate6(&largest_piece(&core)) & &strong;

    // B1 in whole units of 1e-9, so that voxels that tie in Python tie here too
    let r = Array3::from_shape_fn(dim, |p| match (brain[p], s2[p] > 0.0) {
        (false, _) => 1.0,
        (_, true) => s1[p] / s2[p],
        _ => s1[p],
    });
    let height = gaussian_filter3(&r, 0.7, false).mapv(|v| round_half_even(to_b1(v) * 1e9) as i64);
    let b1 = height.mapv(|v| v as f64 / 1e9);
    let edge = Array3::from_shape_fn(dim, |p| around(p, dim, 2, 4).any(|q| !brain[q])); // outside, and the outer 2 voxels
    let shore: Vec<Ix> = edge.indexed_iter().filter(|(p, &e)| e && around(*p, dim, 1, 3).any(|q| !edge[q])).map(|(p, _)| p).collect();

    let mean = |m: &Array3<bool>| -> [f64; 3] {
        let (mut sum, mut n) = ([0.0; 3], 0.0);
        for ((i, j, k), _) in m.indexed_iter().filter(|(_, &v)| v) {
            sum = [sum[0] + i as f64, sum[1] + j as f64, sum[2] + k as f64];
            n += 1.0;
        }
        sum.map(|s| s / n)
    };
    let centre = mean(&brain);
    let from_centre = |p: [f64; 3]| (0..3).map(|a| ((p[a] - centre[a]) * vox[a]).powi(2)).sum::<f64>().sqrt();

    // Consolidate 26-connected equal-height regional minima so a flat plateau is tested once
    // (and plateaus that spill downhill or touch the edge are rejected outright).
    let mut seen_plateau = Array3::from_elem(dim, false);
    let mut plateaus: Vec<(i64, Vec<Ix>)> = Vec::new();
    for (p, &v) in b1.indexed_iter() {
        if seen_plateau[p]
            || edge[p]
            || !(v < zero - 0.04)
            || from_centre([p.0 as f64, p.1 as f64, p.2 as f64]) >= 40.0
            || !around(p, dim, 1, 3).all(|q| height[q] >= height[p])
        {
            continue;
        }
        let h = height[p];
        seen_plateau[p] = true;
        let mut plateau = vec![p];
        let mut is_min = true;
        let mut next = 0;
        while next < plateau.len() {
            let u = plateau[next];
            if edge[u] {
                is_min = false;
            }
            for q in around(u, dim, 1, 3) {
                if height[q] < h {
                    is_min = false;
                } else if height[q] == h && !seen_plateau[q] {
                    seen_plateau[q] = true;
                    plateau.push(q);
                }
            }
            next += 1;
        }
        if is_min {
            plateau.sort_unstable();
            plateaus.push((h, plateau));
        }
    }
    plateaus.sort_by_key(|(h, _)| *h); // stable, as in Python
    for (h, plateau) in plateaus {
        if plateau.iter().any(|&p| out[p]) {
            continue;
        }
        let dip = basin(&height, &edge, &shore, &plateau);
        let rim: Vec<f64> = b1
            .indexed_iter()
            .filter(|&(q, _)| brain[q] && !dip[q] && around(q, dim, 1, 3).any(|n| dip[n]))
            .map(|(_, &v)| v)
            .collect();
        let size = dip.iter().filter(|&&v| v).count();
        let rim_med = median_finite(&rim);
        let seed_b1 = h as f64 / 1e9;
        // Require a real dip whose rim rises measurably above the minimum (prominence >= 0.04)
        // and reaches near the zero crossing; an empty rim has a NaN median, which fails both.
        if size >= 8
            && zero - rim_med < 0.11
            && rim_med - seed_b1 >= 0.04
            && from_centre(mean(&dip)) < 32.0
        {
            out = &out | &dip;
        }
    }
    (Array3::from_shape_fn(dim, |p| if out[p] { -s1[p] } else { s1[p] }), out)
}
