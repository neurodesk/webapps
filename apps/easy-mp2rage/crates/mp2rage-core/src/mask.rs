//! Brain mask + percentile, matching the Python `brain_mask` and `np.percentile`.

use ndarray::{s, Array3};

use crate::filt::{binary_closing, binary_fill_holes, count_around};

/// `np.percentile(values, q)` with the default 'linear' method.
pub fn percentile(values: &[f64], q: f64) -> f64 {
    let mut v: Vec<f64> = values.to_vec();
    // total_cmp never panics (partial_cmp().unwrap() panics on a NaN voxel); for
    // NaN-free inputs it orders identically, so golden parity is preserved.
    v.sort_by(|a, b| a.total_cmp(b));
    let n = v.len();
    if n == 0 {
        return f64::NAN;
    }
    if n == 1 {
        return v[0];
    }
    let rank = q / 100.0 * ((n - 1) as f64);
    let lo = rank.floor() as usize;
    let hi = rank.ceil() as usize;
    let frac = rank - lo as f64;
    v[lo] + frac * (v[hi] - v[lo])
}

/// Crude head/brain mask from a magnitude image (port of `brain_mask`):
/// threshold at `frac * p99.5`, close (2 iters), fill holes, then fill holes that are
/// open to the outside (dark vessels, sinuses) where over 80% of the 15 x 15 x 15
/// voxels around (over 2700 of 3375) are in the mask.
pub fn brain_mask(vol: &Array3<f64>, frac: f64) -> Array3<bool> {
    let vol = vol.mapv(|v| if v.is_nan() { 0.0 } else { v });
    let flat: Vec<f64> = vol.iter().copied().collect();
    let thr = frac * percentile(&flat, 99.5);
    // padded by 2 voxels for the closing: heads reach the edge of the volume
    let (nx, ny, nz) = vol.dim();
    let mut m = Array3::from_elem((nx + 4, ny + 4, nz + 4), false);
    m.slice_mut(s![2..nx + 2, 2..ny + 2, 2..nz + 2]).assign(&vol.mapv(|x| x > thr));
    let m = binary_closing(&m, 2).slice(s![2..nx + 2, 2..ny + 2, 2..nz + 2]).to_owned();
    let m = binary_fill_holes(&m);
    let around = count_around(&m, 7);
    Array3::from_shape_fn(m.dim(), |p| m[p] || around[p] > 2700)
}
