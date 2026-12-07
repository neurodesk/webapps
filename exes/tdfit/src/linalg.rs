//! Linear algebra and FFT primitives for time-domain MRS fitting:
//! - Unitary forward/inverse FFTs (`rustfft`)
//! - Lawson-Hanson non-negative least squares (`nnls`)
//! - Symmetric Jacobi eigendecomposition (`sym_eig`) and rank-revealing pseudoinverse
//! - Cholesky / regularized symmetric linear solver for Levenberg-Marquardt

use num_complex::Complex64 as C;
use rustfft::{Fft, FftPlanner};
use std::cell::RefCell;
use std::sync::Arc;

thread_local! {
    static PLANNER: RefCell<FftPlanner<f64>> = RefCell::new(FftPlanner::new());
}

fn plan(n: usize, inverse: bool) -> Arc<dyn Fft<f64>> {
    PLANNER.with(|p| {
        let mut p = p.borrow_mut();
        if inverse {
            p.plan_fft_inverse(n)
        } else {
            p.plan_fft_forward(n)
        }
    })
}

/// Forward FFT in place: `X[k] = sum_n x[n] exp(-i 2 pi n k / N)`.
pub fn fft_forward(x: &mut [C]) {
    if x.len() > 1 {
        plan(x.len(), false).process(x);
    }
}

/// Inverse FFT in place (scaled by 1/N): `x[n] = (1/N) sum_k X[k] exp(+i 2 pi n k / N)`.
pub fn fft_inverse(x: &mut [C]) {
    let n = x.len();
    if n > 1 {
        plan(n, true).process(x);
    }
    if n > 0 {
        let inv = 1.0 / n as f64;
        for v in x.iter_mut() {
            *v *= inv;
        }
    }
}

/// Unitary forward FFT: `X[k] = (1/sqrt(N)) sum_n x[n] exp(-i 2 pi n k / N)`.
/// Preserves L2 norm: `||F x||_2 = ||x||_2`.
pub fn fft_unitary(x: &[C]) -> Vec<C> {
    let n = x.len();
    let mut out = x.to_vec();
    if n > 1 {
        plan(n, false).process(&mut out);
        let s = 1.0 / (n as f64).sqrt();
        for v in out.iter_mut() {
            *v *= s;
        }
    }
    out
}

/// Signed frequency (Hz) of natural-order FFT bin `k` of length `n` with dwell `dt`.
pub fn bin_freq_hz(k: usize, n: usize, dt: f64) -> f64 {
    let sw = 1.0 / dt;
    let pos_max = (n.saturating_sub(1)) / 2;
    let signed = if k <= pos_max { k as isize } else { k as isize - n as isize };
    signed as f64 * sw / n as f64
}

/// Chemical shift (ppm) of natural-order FFT bin `k` in LCModel `.RAW`/`.BASIS` convention.
pub fn bin_ppm(k: usize, n: usize, dt: f64, hzpppm: f64, ref_ppm: f64) -> f64 {
    ref_ppm - bin_freq_hz(k, n, dt) / hzpppm
}

/// Solve symmetric positive-definite system `A x = b` (n x n row-major) using
/// Cholesky with small diagonal fallback if nearly singular.
pub fn solve_spd(a: &[f64], b: &[f64], n: usize) -> Option<Vec<f64>> {
    if n == 0 {
        return Some(Vec::new());
    }
    let mut l = vec![0.0; n * n];
    for i in 0..n {
        for j in 0..=i {
            let mut sum = a[i * n + j];
            for k in 0..j {
                sum -= l[i * n + k] * l[j * n + k];
            }
            if i == j {
                if !sum.is_finite() || sum <= 1e-30 {
                    return None;
                }
                l[i * n + j] = sum.sqrt();
            } else {
                l[i * n + j] = sum / l[j * n + j];
            }
        }
    }
    let mut y = vec![0.0; n];
    for i in 0..n {
        let mut sum = b[i];
        for k in 0..i {
            sum -= l[i * n + k] * y[k];
        }
        y[i] = sum / l[i * n + i];
    }
    let mut x = vec![0.0; n];
    for i in (0..n).rev() {
        let mut sum = y[i];
        for k in (i + 1)..n {
            sum -= l[k * n + i] * x[k];
        }
        x[i] = sum / l[i * n + i];
    }
    Some(x)
}

/// Solve dense linear system `A x = b` via Gaussian elimination with partial pivoting.
pub fn solve_linear(a_in: &[f64], b_in: &[f64], n: usize) -> Option<Vec<f64>> {
    if n == 0 {
        return Some(Vec::new());
    }
    let mut a = a_in.to_vec();
    let mut b = b_in.to_vec();
    for col in 0..n {
        let mut piv = col;
        let mut best = a[col * n + col].abs();
        for row in (col + 1)..n {
            let v = a[row * n + col].abs();
            if v > best {
                best = v;
                piv = row;
            }
        }
        if !best.is_finite() || best <= 1e-18 {
            return None;
        }
        if piv != col {
            for k in col..n {
                a.swap(col * n + k, piv * n + k);
            }
            b.swap(col, piv);
        }
        let diag = a[col * n + col];
        for row in (col + 1)..n {
            let factor = a[row * n + col] / diag;
            a[row * n + col] = 0.0;
            for k in (col + 1)..n {
                a[row * n + k] -= factor * a[col * n + k];
            }
            b[row] -= factor * b[col];
        }
    }
    let mut x = vec![0.0; n];
    for i in (0..n).rev() {
        let mut sum = b[i];
        for k in (i + 1)..n {
            sum -= a[i * n + k] * x[k];
        }
        x[i] = sum / a[i * n + i];
    }
    Some(x)
}

/// Lawson-Hanson Non-Negative Least Squares:
/// minimize `|| A x - b ||_2^2` subject to `x >= 0`.
/// `cols` is a slice of `m` column vectors, each of length `rows`.
/// Precomputes Gram matrix `G = A^T A` and `g = A^T b` so inner iterations are O(k^3)
/// with `k <= m` (for MRS, `m <= 30`, so NNLS completes in microseconds).
pub fn nnls(cols: &[&[f64]], b: &[f64]) -> Vec<f64> {
    let m = cols.len();
    if m == 0 {
        return Vec::new();
    }
    let rows = b.len();
    // Precompute Gram matrix G = A^T A and rhs c = A^T b.
    let mut gram = vec![0.0; m * m];
    let mut atb = vec![0.0; m];
    let mut max_diag = 0.0_f64;
    for i in 0..m {
        let ci = cols[i];
        let mut dot_b = 0.0;
        for r in 0..rows {
            dot_b += ci[r] * b[r];
        }
        atb[i] = dot_b;
        for j in i..m {
            let cj = cols[j];
            let mut dot = 0.0;
            for r in 0..rows {
                dot += ci[r] * cj[r];
            }
            gram[i * m + j] = dot;
            gram[j * m + i] = dot;
            if i == j && dot > max_diag {
                max_diag = dot;
            }
        }
    }
    if max_diag <= 1e-30 {
        return vec![0.0; m];
    }
    let ridge = max_diag * 1e-14;
    let tol = 1e-11 * max_diag.sqrt() * b.iter().map(|v| v * v).sum::<f64>().sqrt().max(1e-30);

    let mut x = vec![0.0; m];
    let mut passive = vec![false; m];
    let max_iter = 6 * m + 30;
    let mut iter = 0;

    loop {
        // Compute dual vector w = A^T (b - A x) = atb - gram * x.
        let mut best_j = None;
        let mut best_w = tol;
        for j in 0..m {
            if passive[j] {
                continue;
            }
            let mut gx = 0.0;
            for k in 0..m {
                if passive[k] {
                    gx += gram[j * m + k] * x[k];
                }
            }
            let wj = atb[j] - gx;
            if wj > best_w {
                best_w = wj;
                best_j = Some(j);
            }
        }
        let Some(j_add) = best_j else {
            break;
        };
        passive[j_add] = true;

        // Inner loop: solve unconstrained LS on passive set and move toward feasibility.
        loop {
            iter += 1;
            if iter > max_iter {
                return x;
            }
            let p_idx: Vec<usize> = (0..m).filter(|&i| passive[i]).collect();
            let k = p_idx.len();
            if k == 0 {
                break;
            }
            let mut sub_g = vec![0.0; k * k];
            let mut sub_b = vec![0.0; k];
            for (r, &ir) in p_idx.iter().enumerate() {
                sub_b[r] = atb[ir];
                for (c, &ic) in p_idx.iter().enumerate() {
                    let mut v = gram[ir * m + ic];
                    if r == c {
                        v += ridge;
                    }
                    sub_g[r * k + c] = v;
                }
            }
            let Some(s_sub) = solve_spd(&sub_g, &sub_b, k).or_else(|| solve_linear(&sub_g, &sub_b, k)) else {
                // Singular passive subset; drop the newly added variable and stop.
                passive[j_add] = false;
                break;
            };
            let mut min_s = f64::INFINITY;
            for &v in &s_sub {
                if v < min_s {
                    min_s = v;
                }
            }
            if min_s > 0.0 {
                for v in x.iter_mut() {
                    *v = 0.0;
                }
                for (r, &ir) in p_idx.iter().enumerate() {
                    x[ir] = s_sub[r];
                }
                break;
            }
            let mut alpha = f64::INFINITY;
            for (r, &ir) in p_idx.iter().enumerate() {
                if s_sub[r] <= 0.0 {
                    let denom = x[ir] - s_sub[r];
                    if denom > 0.0 {
                        let ratio = x[ir] / denom;
                        if ratio < alpha {
                            alpha = ratio;
                        }
                    }
                }
            }
            if !alpha.is_finite() {
                alpha = 0.0;
            }
            for (r, &ir) in p_idx.iter().enumerate() {
                x[ir] += alpha * (s_sub[r] - x[ir]);
                if x[ir] <= 1e-15 {
                    x[ir] = 0.0;
                    passive[ir] = false;
                }
            }
        }
    }
    for v in x.iter_mut() {
        if *v < 0.0 || !v.is_finite() {
            *v = 0.0;
        }
    }
    x
}

/// Cyclic Jacobi eigendecomposition of an `n x n` real symmetric matrix.
/// Returns `(eigenvalues, eigenvectors_row_major)` where column `j` of `v` is the
/// eigenvector for `eigenvalues[j]` (i.e. `v[i * n + j]`).
pub fn sym_eig(a_in: &[f64], n: usize) -> (Vec<f64>, Vec<f64>) {
    if n == 0 {
        return (Vec::new(), Vec::new());
    }
    let mut a = a_in.to_vec();
    let mut v = vec![0.0; n * n];
    for i in 0..n {
        v[i * n + i] = 1.0;
    }
    let max_sweeps = 80;
    for _ in 0..max_sweeps {
        let mut off_norm = 0.0;
        for p in 0..n {
            for q in (p + 1)..n {
                off_norm += a[p * n + q] * a[p * n + q];
            }
        }
        if off_norm.sqrt() <= 1e-15 {
            break;
        }
        for p in 0..n {
            for q in (p + 1)..n {
                let apq = a[p * n + q];
                if apq.abs() <= 1e-18 {
                    continue;
                }
                let app = a[p * n + p];
                let aqq = a[q * n + q];
                let tau = (aqq - app) / (2.0 * apq);
                let t = if tau >= 0.0 {
                    1.0 / (tau + (1.0 + tau * tau).sqrt())
                } else {
                    -1.0 / (-tau + (1.0 + tau * tau).sqrt())
                };
                let c = 1.0 / (1.0 + t * t).sqrt();
                let s = t * c;
                a[p * n + p] = app - t * apq;
                a[q * n + q] = aqq + t * apq;
                a[p * n + q] = 0.0;
                a[q * n + p] = 0.0;
                for r in 0..n {
                    if r != p && r != q {
                        let arp = a[r * n + p];
                        let arq = a[r * n + q];
                        a[r * n + p] = c * arp - s * arq;
                        a[p * n + r] = a[r * n + p];
                        a[r * n + q] = s * arp + c * arq;
                        a[q * n + r] = a[r * n + q];
                    }
                    let vrp = v[r * n + p];
                    let vrq = v[r * n + q];
                    v[r * n + p] = c * vrp - s * vrq;
                    v[r * n + q] = s * vrp + c * vrq;
                }
            }
        }
    }
    let vals: Vec<f64> = (0..n).map(|i| a[i * n + i]).collect();
    (vals, v)
}

/// Rank-revealing pseudoinverse of symmetric PSD matrix `F` (n x n).
/// Returns `(F_pinv, rank, null_basis)` where singular values below
/// `rel_tol * max_eig` are truncated and `null_basis` holds an orthonormal
/// basis for the discarded nullspace in the original parameter coordinates.
pub fn sym_pinv(f: &[f64], n: usize, rel_tol: f64) -> (Vec<f64>, usize, Vec<Vec<f64>>) {
    if n == 0 {
        return (Vec::new(), 0, Vec::new());
    }
    // Scale by diagonal norms first so wildly different parameter units (amplitudes
    // vs radians vs Hz) do not trigger false rank truncation.
    let mut scale = vec![1.0; n];
    let mut zero_diag = vec![false; n];
    for i in 0..n {
        let d = f[i * n + i];
        if d > 1e-30 {
            scale[i] = d.sqrt();
        } else {
            scale[i] = 1.0;
            zero_diag[i] = true;
        }
    }
    let mut f_norm = vec![0.0; n * n];
    for i in 0..n {
        if zero_diag[i] {
            continue;
        }
        for j in 0..n {
            if zero_diag[j] {
                continue;
            }
            f_norm[i * n + j] = f[i * n + j] / (scale[i] * scale[j]);
        }
    }
    let (vals, vecs) = sym_eig(&f_norm, n);
    let max_eig = vals.iter().copied().fold(0.0_f64, f64::max);
    let cutoff = max_eig * rel_tol;
    let mut rank = 0usize;
    let mut pinv_norm = vec![0.0; n * n];
    let mut null_raw: Vec<Vec<f64>> = Vec::new();
    for k in 0..n {
        if vals[k] > cutoff {
            rank += 1;
            let inv_l = 1.0 / vals[k];
            for i in 0..n {
                let vik = vecs[i * n + k];
                for j in 0..n {
                    pinv_norm[i * n + j] += inv_l * vik * vecs[j * n + k];
                }
            }
        } else {
            // Map normalized null vector v back to original coordinates: F (D^{-1/2} v) = 0.
            let mut u = vec![0.0; n];
            for i in 0..n {
                u[i] = if zero_diag[i] { vecs[i * n + k] } else { vecs[i * n + k] / scale[i] };
            }
            null_raw.push(u);
        }
    }
    // Orthonormalize nullspace vectors in original coordinates via modified Gram-Schmidt.
    let mut null_basis: Vec<Vec<f64>> = Vec::with_capacity(null_raw.len());
    for mut u in null_raw {
        for q in &null_basis {
            let dot: f64 = u.iter().zip(q).map(|(a, b)| a * b).sum();
            for (ui, qi) in u.iter_mut().zip(q) {
                *ui -= dot * qi;
            }
        }
        let norm: f64 = u.iter().map(|x| x * x).sum::<f64>().sqrt();
        if norm > 1e-12 {
            for ui in &mut u {
                *ui /= norm;
            }
            null_basis.push(u);
        }
    }
    let mut pinv = vec![0.0; n * n];
    for i in 0..n {
        if zero_diag[i] {
            continue;
        }
        for j in 0..n {
            if zero_diag[j] {
                continue;
            }
            pinv[i * n + j] = pinv_norm[i * n + j] / (scale[i] * scale[j]);
        }
    }
    (pinv, rank, null_basis)
}

/// Returns true iff a linear contrast `c` (specified as `(coord_index, weight)` pairs)
/// is orthogonal to the discarded nullspace `null_basis` (i.e. estimable / identifiable).
pub fn is_contrast_identifiable(contrast: &[(usize, f64)], null_basis: &[Vec<f64>]) -> bool {
    let c_norm_sq: f64 = contrast.iter().map(|&(_, w)| w * w).sum();
    if c_norm_sq <= 1e-30 {
        return false;
    }
    let mut proj_sq = 0.0;
    for u in null_basis {
        let dot: f64 = contrast
            .iter()
            .filter_map(|&(idx, w)| u.get(idx).map(|&ui| ui * w))
            .sum();
        proj_sq += dot * dot;
    }
    proj_sq <= 1e-6 * c_norm_sq
}
