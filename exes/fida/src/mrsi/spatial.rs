//! Optional spatial k-space Hamming apodization for MRSI / CSI grids.
//!
//! Disabled by default so pre-filtered scanner reconstructions are not
//! double-apodized. When enabled, applies a separable centered Hamming window
//! `w(k) = 0.54 + 0.46 * cos(2 * pi * k / N)` (with `w(0) = 1.0`, preserving DC
//! mean signal exactly) along every spatial axis with `dim > 1`.

use super::MrGrid;
use num_complex::Complex64;
use rustfft::FftPlanner;
use std::f64::consts::PI;

fn hamming_weights(n: usize) -> Vec<f64> {
    if n <= 1 {
        return vec![1.0; n];
    }
    // Centered in unshifted FFT bin order: bin k in 0..n maps to signed
    // frequency index m in [-floor(n/2), ceil(n/2)-1], so m=0 -> w=1.0.
    (0..n)
        .map(|k| {
            let m = if k <= n / 2 { k as f64 } else { k as f64 - n as f64 };
            0.54 + 0.46 * (2.0 * PI * m / n as f64).cos()
        })
        .collect()
}

/// Apply separable spatial k-space Hamming filtering in-place across all time
/// points along every spatial axis with size > 1.
pub fn apply_hamming_filter(grid: &mut MrGrid) {
    let [nx, ny, nz] = grid.dims;
    let nt = grid.n_pts;
    if nx <= 1 && ny <= 1 && nz <= 1 {
        return;
    }
    let mut planner = FftPlanner::<f64>::new();
    let wx = hamming_weights(nx);
    let wy = hamming_weights(ny);
    let wz = hamming_weights(nz);

    let filter_1d = |planner: &mut FftPlanner<f64>, buf: &mut [Complex64], w: &[f64]| {
        let n = buf.len();
        if n <= 1 {
            return;
        }
        let fwd = planner.plan_fft_forward(n);
        let inv = planner.plan_fft_inverse(n);
        fwd.process(buf);
        let scale = 1.0 / n as f64;
        for (v, &wk) in buf.iter_mut().zip(w.iter()) {
            *v *= wk * scale;
        }
        inv.process(buf);
    };

    // Filter each time slice independently across x, then y, then z.
    let mut line_x = vec![Complex64::new(0.0, 0.0); nx];
    let mut line_y = vec![Complex64::new(0.0, 0.0); ny];
    let mut line_z = vec![Complex64::new(0.0, 0.0); nz];

    for t in 0..nt {
        if nx > 1 {
            for z in 0..nz {
                for y in 0..ny {
                    for x in 0..nx {
                        line_x[x] = grid.fids[grid.voxel_index(x, y, z) * nt + t];
                    }
                    filter_1d(&mut planner, &mut line_x, &wx);
                    for x in 0..nx {
                        let idx = grid.voxel_index(x, y, z) * nt + t;
                        grid.fids[idx] = line_x[x];
                    }
                }
            }
        }
        if ny > 1 {
            for z in 0..nz {
                for x in 0..nx {
                    for y in 0..ny {
                        line_y[y] = grid.fids[grid.voxel_index(x, y, z) * nt + t];
                    }
                    filter_1d(&mut planner, &mut line_y, &wy);
                    for y in 0..ny {
                        let idx = grid.voxel_index(x, y, z) * nt + t;
                        grid.fids[idx] = line_y[y];
                    }
                }
            }
        }
        if nz > 1 {
            for y in 0..ny {
                for x in 0..nx {
                    for z in 0..nz {
                        line_z[z] = grid.fids[grid.voxel_index(x, y, z) * nt + t];
                    }
                    filter_1d(&mut planner, &mut line_z, &wz);
                    for z in 0..nz {
                        let idx = grid.voxel_index(x, y, z) * nt + t;
                        grid.fids[idx] = line_z[z];
                    }
                }
            }
        }
    }
    grid.hamming_applied = true;
}
