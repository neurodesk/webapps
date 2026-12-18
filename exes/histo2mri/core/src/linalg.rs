//! Small dense linear algebra in float64: LU solve with partial pivoting (as LAPACK `gesv`
//! fails only on an exactly zero pivot), a one-sided Jacobi SVD, and minimum-norm least squares
//! with NumPy's default cut-off (`rcond = eps * max(m, n)`), which is what `np.linalg.lstsq`
//! returns through `gelsd`.

use crate::{Result, bail};

/// Solve `a x = b` in place; `a` is n x n row-major, `b` is n x m row-major (overwritten by x).
pub fn lu_solve(a: &mut [f64], n: usize, b: &mut [f64], m: usize) -> Result<()> {
    for k in 0..n {
        let mut p = k;
        let mut best = a[k * n + k].abs();
        for i in k + 1..n {
            let v = a[i * n + k].abs();
            if v > best {
                best = v;
                p = i;
            }
        }
        if a[p * n + k] == 0.0 || !a[p * n + k].is_finite() {
            bail!("Singular matrix (zero pivot at {k}).");
        }
        if p != k {
            for j in 0..n {
                a.swap(k * n + j, p * n + j);
            }
            for j in 0..m {
                b.swap(k * m + j, p * m + j);
            }
        }
        let piv = a[k * n + k];
        for i in k + 1..n {
            let f = a[i * n + k] / piv;
            a[i * n + k] = f;
            if f != 0.0 {
                for j in k + 1..n {
                    a[i * n + j] -= f * a[k * n + j];
                }
                for j in 0..m {
                    b[i * m + j] -= f * b[k * m + j];
                }
            }
        }
    }
    for k in (0..n).rev() {
        for j in 0..m {
            let mut s = b[k * m + j];
            for i in k + 1..n {
                s -= a[k * n + i] * b[i * m + j];
            }
            b[k * m + j] = s / a[k * n + k];
        }
    }
    Ok(())
}

/// LU factorisation with partial pivoting (row-major n x n), as LAPACK `getrf`; fails only on an
/// exactly zero (or non-finite) pivot, as `torch.linalg.solve` does.
pub fn lu_factor(a: &[f64], n: usize) -> Result<(Vec<f64>, Vec<usize>)> {
    let mut lu = a.to_vec();
    let mut piv: Vec<usize> = (0..n).collect();
    for k in 0..n {
        let mut p = k;
        let mut best = lu[k * n + k].abs();
        for i in k + 1..n {
            let v = lu[i * n + k].abs();
            if v > best {
                best = v;
                p = i;
            }
        }
        if lu[p * n + k] == 0.0 || !lu[p * n + k].is_finite() {
            bail!("Singular matrix (zero pivot at {k}).");
        }
        if p != k {
            for j in 0..n {
                lu.swap(k * n + j, p * n + j);
            }
            piv.swap(k, p);
        }
        let d = lu[k * n + k];
        for i in k + 1..n {
            let f = lu[i * n + k] / d;
            lu[i * n + k] = f;
            for j in k + 1..n {
                lu[i * n + j] -= f * lu[k * n + j];
            }
        }
    }
    Ok((lu, piv))
}

/// Solve with a factorisation from `lu_factor`; `b` is n x m row-major.
pub fn lu_apply(lu: &[f64], piv: &[usize], n: usize, b: &[f64], m: usize) -> Vec<f64> {
    let mut x = vec![0.0; n * m];
    for i in 0..n {
        x[i * m..(i + 1) * m].copy_from_slice(&b[piv[i] * m..(piv[i] + 1) * m]);
    }
    for i in 0..n {
        for k in 0..i {
            let f = lu[i * n + k];
            for j in 0..m {
                x[i * m + j] -= f * x[k * m + j];
            }
        }
    }
    for i in (0..n).rev() {
        for k in i + 1..n {
            let f = lu[i * n + k];
            for j in 0..m {
                x[i * m + j] -= f * x[k * m + j];
            }
        }
        for j in 0..m {
            x[i * m + j] /= lu[i * n + i];
        }
    }
    x
}

/// Dot product with an error-free transformation (TwoProduct / TwoSum), about twice the
/// working precision.
fn dot_compensated(a: impl Iterator<Item = (f64, f64)>) -> f64 {
    let (mut s, mut c) = (0.0f64, 0.0f64);
    for (x, y) in a {
        let p = x * y;
        let pe = x.mul_add(y, -p);
        let t = s + p;
        let z = t - s;
        let se = (s - (t - z)) + (p - z);
        s = t;
        c += se + pe;
    }
    s + c
}

/// `solve(a, b)` in float64 with a few steps of iterative refinement (residual in about twice
/// the working precision), so that the result is close to the exact solution of the given system.
pub fn solve_refined(a: &[f64], n: usize, b: &[f64], m: usize) -> Result<Vec<f64>> {
    let (lu, piv) = lu_factor(a, n)?;
    let mut x = lu_apply(&lu, &piv, n, b, m);
    for _ in 0..3 {
        let mut r = vec![0.0; n * m];
        for i in 0..n {
            for j in 0..m {
                let it = (0..n)
                    .map(|k| (a[i * n + k], x[k * m + j]))
                    .chain(std::iter::once((-1.0, b[i * m + j])));
                r[i * m + j] = -dot_compensated(it);
            }
        }
        let d = lu_apply(&lu, &piv, n, &r, m);
        for (xi, di) in x.iter_mut().zip(&d) {
            *xi += di;
        }
    }
    Ok(x)
}

/// Thin SVD of an m x n row-major matrix with m >= n: returns (U m x n, s n, V n x n), with
/// singular values sorted in decreasing order (A = U diag(s) V^T).
pub fn svd(a: &[f64], m: usize, n: usize) -> (Vec<f64>, Vec<f64>, Vec<f64>) {
    if m < n {
        // SVD of the transpose, swapped back.
        let mut t = vec![0.0; m * n];
        for i in 0..m {
            for j in 0..n {
                t[j * m + i] = a[i * n + j];
            }
        }
        let (u, s, v) = svd(&t, n, m);
        // A^T = U S V^T -> A = V S U^T; here U is n x m, V is m x m.
        return (v, s, u);
    }
    let mut u = a.to_vec();
    let mut v = vec![0.0; n * n];
    for i in 0..n {
        v[i * n + i] = 1.0;
    }
    for _sweep in 0..80 {
        let mut off = 0.0f64;
        for p in 0..n {
            for q in p + 1..n {
                let (mut alpha, mut beta, mut gamma) = (0.0, 0.0, 0.0);
                for i in 0..m {
                    let up = u[i * n + p];
                    let uq = u[i * n + q];
                    alpha += up * up;
                    beta += uq * uq;
                    gamma += up * uq;
                }
                if gamma == 0.0 {
                    continue;
                }
                let c0 = gamma.abs() / (alpha * beta).sqrt();
                if !c0.is_finite() {
                    continue;
                }
                off = off.max(c0);
                if c0 < 1e-17 {
                    continue;
                }
                let zeta = (beta - alpha) / (2.0 * gamma);
                let t = zeta.signum() / (zeta.abs() + (1.0 + zeta * zeta).sqrt());
                let t = if zeta == 0.0 { 1.0 } else { t };
                let c = 1.0 / (1.0 + t * t).sqrt();
                let s = c * t;
                for i in 0..m {
                    let up = u[i * n + p];
                    let uq = u[i * n + q];
                    u[i * n + p] = c * up - s * uq;
                    u[i * n + q] = s * up + c * uq;
                }
                for i in 0..n {
                    let vp = v[i * n + p];
                    let vq = v[i * n + q];
                    v[i * n + p] = c * vp - s * vq;
                    v[i * n + q] = s * vp + c * vq;
                }
            }
        }
        if off < 1e-16 {
            break;
        }
    }
    let mut s: Vec<f64> = (0..n)
        .map(|j| {
            (0..m)
                .map(|i| u[i * n + j] * u[i * n + j])
                .sum::<f64>()
                .sqrt()
        })
        .collect();
    for j in 0..n {
        if s[j] > 0.0 {
            for i in 0..m {
                u[i * n + j] /= s[j];
            }
        }
    }
    // Sort by decreasing singular value.
    let mut order: Vec<usize> = (0..n).collect();
    order.sort_by(|&a, &b| s[b].total_cmp(&s[a]));
    let (mut u2, mut v2, mut s2) = (vec![0.0; m * n], vec![0.0; n * n], vec![0.0; n]);
    for (k, &j) in order.iter().enumerate() {
        s2[k] = s[j];
        for i in 0..m {
            u2[i * n + k] = u[i * n + j];
        }
        for i in 0..n {
            v2[i * n + k] = v[i * n + j];
        }
    }
    s = s2;
    (u2, s, v2)
}

/// `np.linalg.lstsq(a, b, rcond=None)[0]` for one right-hand side (m x n system, m >= n).
pub fn lstsq(a: &[f64], m: usize, n: usize, b: &[f64]) -> Vec<f64> {
    assert!(m >= n, "lstsq: underdetermined systems are not used");
    let (u, s, v) = svd(a, m, n);
    let smax = s.iter().cloned().fold(0.0, f64::max);
    let cut = f64::EPSILON * (m.max(n) as f64) * smax;
    let mut x = vec![0.0; n];
    for j in 0..n {
        if s[j] <= cut {
            continue;
        }
        let ub: f64 = (0..m).map(|i| u[i * n + j] * b[i]).sum();
        let f = ub / s[j];
        for i in 0..n {
            x[i] += f * v[i * n + j];
        }
    }
    x
}

/// Determinant of a 2x2 row-major matrix.
pub fn det2(a: &[f64; 4]) -> f64 {
    a[0] * a[3] - a[1] * a[2]
}

/// Inverse of a 2x2 row-major matrix.
pub fn inv2(a: &[f64; 4]) -> [f64; 4] {
    let d = det2(a);
    [a[3] / d, -a[1] / d, -a[2] / d, a[0] / d]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lstsq_matches_exact_solution() {
        let a = [1.0, 1.0, 1.0, 2.0, 1.0, 3.0, 1.0, 4.0];
        let b = [6.0, 5.0, 7.0, 10.0];
        let x = lstsq(&a, 4, 2, &b);
        assert!((x[0] - 3.5).abs() < 1e-12 && (x[1] - 1.4).abs() < 1e-12);
    }

    #[test]
    fn svd_reconstructs() {
        let a = [3.0, 1.0, 2.0, -1.0, 0.5, 4.0, 2.0, 2.0, 2.0, 1.0, 0.0, -3.0];
        let (u, s, v) = svd(&a, 4, 3);
        for i in 0..4 {
            for j in 0..3 {
                let r: f64 = (0..3).map(|k| u[i * 3 + k] * s[k] * v[j * 3 + k]).sum();
                assert!((r - a[i * 3 + j]).abs() < 1e-12);
            }
        }
        assert!(s[0] >= s[1] && s[1] >= s[2]);
    }

    #[test]
    fn lu_solves() {
        let mut a = vec![0.0, 2.0, 1.0, 1.0, 1.0, 0.0, 3.0, 0.0, 1.0];
        let mut b = vec![3.0, 2.0, 4.0];
        lu_solve(&mut a, 3, &mut b, 1).unwrap();
        assert!(
            (b[0] - 1.0).abs() < 1e-12 && (b[1] - 1.0).abs() < 1e-12 && (b[2] - 1.0).abs() < 1e-12
        );
    }
}
