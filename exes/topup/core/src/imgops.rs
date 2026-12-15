// Rust port of FSL topup. Translated from topup/topup_costfunctions.cpp (TopupScan::ReGrid,
// SubSample, Smooth) and newimage/newimagefns (smooth, gaussian_kernel1D, convolve) of FSL
// 6.0.7.20, by Jesper Andersson and the FMRIB Image Analysis Group.
// Copyright (C) 2000-2014 University of Oxford.
// Distributed under the FSL licence, solely for non-commercial use; see LICENCE.FSL.

use crate::par;
use crate::splinterp::SplineInterp;
use crate::volume::{periodic, Vol};

/// `TopupScan::ReGrid`: resamples `orig` (spline interpolation, periodic) onto `size` voxels
/// spanning the same field of view.
pub fn regrid(orig: &Vol, interp: &SplineInterp, size: [usize; 3]) -> Vol {
    let fov: [f64; 3] = std::array::from_fn(|a| ((orig.dims[a] - 1) as f32 * orig.vxs[a]) as f64 - 1e-6);
    let vxs: [f32; 3] = std::array::from_fn(|a| (fov[a] / (size[a] - 1) as f64) as f32);
    let mut out = Vol::zeros(size, vxs);
    let xfac = (vxs[0] / orig.vxs[0]) as f64;
    let [nx, ny, _] = size;
    par::for_chunks(&mut out.data, nx * ny, |k, slab| {
        let z = ((k as f32 * vxs[2]) / orig.vxs[2]) as f64;
        for j in 0..ny {
            let y = ((j as f32 * vxs[1]) / orig.vxs[1]) as f64;
            for i in 0..nx {
                let x = (i as f64 * xfac) as f32;
                slab[j * nx + i] = interp.value(x as f64, y as f32 as f64, z as f32 as f64) as f32;
            }
        }
    });
    out
}

/// `TopupScan::SubSample`: averages ss^3 blocks.
pub fn subsample(src: &Vol, ss: usize) -> Vol {
    if ss == 1 {
        return src.clone();
    }
    let dims = [src.dims[0] / ss, src.dims[1] / ss, src.dims[2] / ss];
    let vxs = std::array::from_fn(|a| ss as f32 * src.vxs[a]);
    let mut out = Vol::zeros(dims, vxs);
    let div = (ss * ss * ss) as f64;
    par::for_chunks(&mut out.data, dims[0] * dims[1], |k, slab| {
        for j in 0..dims[1] {
            for i in 0..dims[0] {
                let mut s = 0.0f32;
                for kk in 0..ss {
                    for jj in 0..ss {
                        for ii in 0..ss {
                            s += src.data[src.idx(i * ss + ii, j * ss + jj, k * ss + kk)];
                        }
                    }
                }
                slab[j * dims[0] + i] = (s as f64 / div) as f32;
            }
        }
    });
    out
}

/// `gaussian_kernel1D(sigma, radius)`.
fn gaussian_kernel(sigma: f32, radius: i32) -> Vec<f64> {
    let mut vals = Vec::with_capacity((2 * radius + 1) as usize);
    let mut sum = 0.0f32;
    for j in -radius..=radius {
        let v = if sigma > 1e-6 {
            (-((j * j) as f64) / (2.0 * sigma as f64 * sigma as f64)).exp() as f32
        } else if j == 0 {
            1.0
        } else {
            0.0
        };
        vals.push(v as f64);
        sum += v;
    }
    let s = 1.0 / sum as f64;
    vals.iter().map(|v| v * s).collect()
}

/// 1D periodic convolution along `axis` (`convolve` with a 1D kernel volume).
fn convolve_axis(src: &Vol, k: &[f64], axis: usize) -> Vol {
    let mid = ((k.len() - 1) / 2) as isize;
    let [nx, ny, _] = src.dims;
    let n = src.dims[axis];
    let mut out = src.clone();
    par::for_chunks(&mut out.data, nx * ny, |z, slab| {
        for y in 0..ny {
            for x in 0..nx {
                let p = [x, y, z];
                let mut val = 0.0f32;
                for (m, &kv) in k.iter().enumerate() {
                    let mut q = p;
                    q[axis] = periodic(p[axis] as isize + m as isize - mid, n);
                    val = (val as f64 + src.data[src.idx(q[0], q[1], q[2])] as f64 * kv) as f32;
                }
                slab[y * nx + x] = val;
            }
        }
    });
    out
}

/// `NEWIMAGE::smooth(src, sigma_mm)` with periodic extrapolation.
pub fn smooth(src: &Vol, fwhm: f64) -> Vol {
    let sigma_mm = (fwhm / (8.0 * 2.0f64.ln()).sqrt()) as f32;
    let mut cur = src.clone();
    for a in 0..3 {
        let sigma = sigma_mm / src.vxs[a];
        let radius = ((sigma as f64 - 0.001) as i32) * 2 + 3;
        cur = convolve_axis(&cur, &gaussian_kernel(sigma, radius), a);
    }
    cur
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smoothing_keeps_the_mean_of_a_periodic_image() {
        let mut v = Vol::zeros([10, 8, 6], [2.0, 2.0, 2.0]);
        for (i, x) in v.data.iter_mut().enumerate() {
            *x = ((i * 13) % 7) as f32;
        }
        let s = smooth(&v, 6.0);
        assert!((s.mean() - v.mean()).abs() < 1e-4);
    }

    #[test]
    fn subsample_averages_blocks() {
        let mut v = Vol::zeros([4, 4, 4], [1.0, 1.0, 1.0]);
        for (i, x) in v.data.iter_mut().enumerate() {
            *x = i as f32;
        }
        let s = subsample(&v, 2);
        assert_eq!(s.dims, [2, 2, 2]);
        assert_eq!(s.vxs, [2.0, 2.0, 2.0]);
        // Voxel (0,0,0) averages indices {0,1,4,5,16,17,20,21}.
        assert!((s.data[0] - 10.5).abs() < 1e-6);
    }
}
