//! Pure-Rust BOBYQA-style derivative-free bound-constrained minimiser (after Powell 2009,
//! DAMTP 2009/NA06).
//!
//! Uses `npt = 2 * n + 1` quadratic interpolation points in normalised coordinates
//! (`z_i = p_i / scales[i]`), truncated conjugate gradients on the trust-region box (`trsbox`),
//! geometry-improving steps (`altmov`), symmetric rank-2 inverse-KKT updates (`update`), and
//! transactional KKT matrix re-inversion (`rebuild_kkt_for` / `invert_symmetric`) when a rank-2
//! denominator becomes small or non-positive. Departs from Powell's Fortran reference in four
//! ways: uses a 1-D bounded Brent fallback for `n == 1`, maps non-finite objective values to a
//! `1e12` penalty, anchors the best point on the user's true seed before placing `xbase` strictly
//! interior to the box, and re-inverts the KKT matrix rather than moving points via `RESCUE`.
//!
//! Uses only deterministic `f64` arithmetic and `sqrt`, so native and WebAssembly builds produce
//! identical sequences without external C/Fortran dependencies.

#![allow(clippy::needless_range_loop)]

/// Configuration for [`bobyqa`].
#[derive(Debug, Clone, PartialEq)]
pub struct BobyqaOptions {
    /// Initial trust-region radius in normalised coordinates.
    pub rhobeg: f64,
    /// Final trust-region radius in normalised coordinates.
    pub rhoend: f64,
    /// Maximum number of objective evaluations.
    pub max_evals: usize,
}

impl BobyqaOptions {
    /// Default settings for double-precision forward pRF fits of dimension `n`.
    pub fn for_double(n: usize) -> Self {
        Self {
            rhobeg: 0.5,
            rhoend: 1e-4,
            max_evals: 200 * n.max(1),
        }
    }

    /// Default settings for MATLAB single-precision forward pRF fits of dimension `n`.
    pub fn for_single(n: usize) -> Self {
        Self {
            rhobeg: 0.5,
            rhoend: 1e-3,
            max_evals: 200 * n.max(1),
        }
    }
}

/// Reason [`bobyqa`] terminated.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BobyqaStatus {
    Converged,
    MaxEvaluations,
    SmallDenominator,
    InvalidSeed,
    ZeroDimension,
}

/// Result of [`bobyqa`].
#[derive(Debug, Clone, PartialEq)]
pub struct BobyqaResult {
    pub x: Vec<f64>,
    pub fval: f64,
    pub func_count: usize,
    pub status: BobyqaStatus,
}

const PENALTY_NONFINITE: f64 = 1.0e12;

#[inline]
fn tri_index(i: usize, j: usize) -> usize {
    if i <= j {
        j * (j + 1) / 2 + i
    } else {
        i * (i + 1) / 2 + j
    }
}

/// Bounded 1D Brent minimisation (parabolic interpolation + golden section) for `n == 1`.
fn brent_1d<F>(mut f: F, x0: f64, lo: f64, hi: f64, rhobeg: f64, rhoend: f64, max_evals: usize) -> BobyqaResult
where
    F: FnMut(f64) -> f64,
{
    let mut evals = 0usize;
    let mut best_x = x0.clamp(lo, hi);
    let f0 = f(best_x);
    evals += 1;
    if !f0.is_finite() {
        return BobyqaResult { x: vec![best_x], fval: f0, func_count: evals, status: BobyqaStatus::InvalidSeed };
    }
    let mut best_f = f0;
    let mut step = rhobeg.min(0.5 * (hi - lo));
    if step <= rhoend {
        return BobyqaResult { x: vec![best_x], fval: best_f, func_count: evals, status: BobyqaStatus::Converged };
    }

    let mut eval_safe = |x: f64, evals: &mut usize, best_x: &mut f64, best_f: &mut f64| -> Option<f64> {
        if *evals >= max_evals {
            return None;
        }
        let xc = x.clamp(lo, hi);
        let val = f(xc);
        *evals += 1;
        if val.is_finite() && val < *best_f {
            *best_f = val;
            *best_x = xc;
        }
        Some(if val.is_finite() { val } else { PENALTY_NONFINITE })
    };

    let mut cur_x = best_x;
    let mut cur_f = best_f;
    while step > rhoend && evals < max_evals {
        let xp = (cur_x + step).clamp(lo, hi);
        let xm = (cur_x - step).clamp(lo, hi);
        let fp = if (xp - cur_x).abs() > 1e-14 {
            match eval_safe(xp, &mut evals, &mut best_x, &mut best_f) {
                Some(v) => v,
                None => break,
            }
        } else {
            PENALTY_NONFINITE
        };
        let fm = if (xm - cur_x).abs() > 1e-14 {
            match eval_safe(xm, &mut evals, &mut best_x, &mut best_f) {
                Some(v) => v,
                None => break,
            }
        } else {
            PENALTY_NONFINITE
        };

        // Try parabolic fit when all three points are distinct and strictly convex.
        let mut improved = false;
        if (xp - cur_x).abs() > 1e-14 && (cur_x - xm).abs() > 1e-14 {
            let d1 = cur_x - xm;
            let d2 = xp - cur_x;
            let denom = 2.0 * ((fp - cur_f) * d1 - (cur_f - fm) * d2);
            if denom > 1e-18 {
                let num = (fp - cur_f) * d1 * d1 + (cur_f - fm) * d2 * d2;
                let x_par = (cur_x - num / denom).clamp(lo, hi);
                if (x_par - cur_x).abs() > 1e-14 && (x_par - xp).abs() > 1e-14 && (x_par - xm).abs() > 1e-14 {
                    if let Some(f_par) = eval_safe(x_par, &mut evals, &mut best_x, &mut best_f) {
                        if f_par < cur_f {
                            cur_x = x_par;
                            cur_f = f_par;
                            improved = true;
                        }
                    }
                }
            }
        }
        if fp < cur_f && fp <= fm {
            cur_x = xp;
            cur_f = fp;
            improved = true;
        } else if fm < cur_f {
            cur_x = xm;
            cur_f = fm;
            improved = true;
        }
        if !improved {
            step *= 0.5;
        }
    }
    let status = if evals >= max_evals { BobyqaStatus::MaxEvaluations } else { BobyqaStatus::Converged };
    BobyqaResult { x: vec![best_x], fval: best_f, func_count: evals, status }
}

/// Runs Powell's BOBYQA derivative-free bound-constrained minimiser on `f(p)`.
///
/// `lower[i]` and `upper[i]` must satisfy `lower[i] <= upper[i]`; infinite bounds are replaced
/// internally with a wide box (`seed ± 1e6 * scale`) so every interpolation coordinate is finite.
pub fn bobyqa<F>(
    mut f: F,
    seed: &[f64],
    lower: &[f64],
    upper: &[f64],
    scales: &[f64],
    options: &BobyqaOptions,
) -> BobyqaResult
where
    F: FnMut(&[f64]) -> f64,
{
    let n_total = seed.len();
    debug_assert_eq!(lower.len(), n_total);
    debug_assert_eq!(upper.len(), n_total);
    debug_assert_eq!(scales.len(), n_total);
    if n_total == 0 {
        return BobyqaResult {
            x: Vec::new(),
            fval: f64::NAN,
            func_count: 0,
            status: BobyqaStatus::ZeroDimension,
        };
    }

    let safe_scales: Vec<f64> = scales.iter().map(|&s| if s.is_finite() && s > 0.0 { s } else { 1.0 }).collect();

    // Clamp seed to user bounds and materialise finite internal bounds for unbounded coordinates.
    let mut p_init = vec![0.0; n_total];
    let mut fin_lo = vec![0.0; n_total];
    let mut fin_hi = vec![0.0; n_total];
    for i in 0..n_total {
        let s = safe_scales[i];
        let mut p = seed[i];
        if !p.is_finite() {
            p = if lower[i].is_finite() && upper[i].is_finite() {
                0.5 * (lower[i] + upper[i])
            } else if lower[i].is_finite() {
                lower[i]
            } else if upper[i].is_finite() {
                upper[i]
            } else {
                0.0
            };
        }
        p = p.clamp(lower[i], upper[i]);
        p_init[i] = p;
        fin_lo[i] = if lower[i].is_finite() { lower[i] } else { p - 1.0e6 * s };
        fin_hi[i] = if upper[i].is_finite() { upper[i] } else { p + 1.0e6 * s };
    }

    // Separate free variables from frozen (zero-width box) variables.
    let free: Vec<usize> = (0..n_total)
        .filter(|&i| (fin_hi[i] - fin_lo[i]) / safe_scales[i] > 1e-10)
        .collect();
    if free.is_empty() {
        let val = f(&p_init);
        return BobyqaResult {
            x: p_init,
            fval: val,
            func_count: 1,
            status: if val.is_finite() { BobyqaStatus::Converged } else { BobyqaStatus::InvalidSeed },
        };
    }

    let n = free.len();
    let xl: Vec<f64> = free.iter().map(|&i| fin_lo[i] / safe_scales[i]).collect();
    let xu: Vec<f64> = free.iter().map(|&i| fin_hi[i] / safe_scales[i]).collect();
    let x0: Vec<f64> = free.iter().enumerate().map(|(k, &i)| (p_init[i] / safe_scales[i]).clamp(xl[k], xu[k])).collect();

    let min_half_width = xl.iter().zip(&xu).map(|(&lo, &hi)| 0.5 * (hi - lo)).fold(f64::INFINITY, f64::min);
    let rhobeg = options.rhobeg.min(min_half_width).max(1e-12);
    let rhoend = options.rhoend.min(0.5 * rhobeg).max(1e-14);
    let maxfun = options.max_evals.max(2 * n + 2);

    let expand = |z: &[f64]| -> Vec<f64> {
        let mut p = p_init.clone();
        for (&idx, &zi) in free.iter().zip(z) {
            p[idx] = (zi * safe_scales[idx]).clamp(lower[idx], upper[idx]);
        }
        p
    };

    if n == 1 {
        let r = brent_1d(|z| f(&expand(&[z])), x0[0], xl[0], xu[0], rhobeg, rhoend, maxfun);
        return BobyqaResult {
            x: expand(&r.x),
            fval: r.fval,
            func_count: r.func_count,
            status: r.status,
        };
    }

    // Evaluate the user's actual seed FIRST so best_p/best_f is anchored at the true seed
    // even if BOBYQA's initial xbase adjusts away from a nearby bound (e.g. small Sigma).
    let mut best_p = expand(&x0);
    let seed_val = f(&best_p);
    let mut total_evals = 1usize;
    if !seed_val.is_finite() {
        return BobyqaResult {
            x: best_p,
            fval: seed_val,
            func_count: total_evals,
            status: BobyqaStatus::InvalidSeed,
        };
    }
    let mut best_f = seed_val;

    let status = bobyqb(
        n,
        2 * n + 1,
        &x0,
        &xl,
        &xu,
        rhobeg,
        rhoend,
        maxfun.saturating_sub(1).max(2 * n + 1),
        |z| {
            let p = expand(z);
            let val = f(&p);
            total_evals += 1;
            if val.is_finite() && val < best_f {
                best_f = val;
                best_p = p;
            }
            if val.is_finite() { val } else { PENALTY_NONFINITE }
        },
    );

    BobyqaResult {
        x: best_p,
        fval: best_f,
        func_count: total_evals,
        status,
    }
}

struct State {
    n: usize,
    npt: usize,
    nptm: usize,
    ndim: usize,
    xbase: Vec<f64>,
    sl: Vec<f64>,
    su: Vec<f64>,
    xpt: Vec<Vec<f64>>,
    fval: Vec<f64>,
    xopt: Vec<f64>,
    gopt: Vec<f64>,
    hq: Vec<f64>,
    pq: Vec<f64>,
    bmat: Vec<Vec<f64>>,
    zmat: Vec<Vec<f64>>,
    kopt: usize,
    nf: usize,
}

/// Factors of the KKT inverse: `(bmat, zmat)`.
type KktFactors = (Vec<Vec<f64>>, Vec<Vec<f64>>);

impl State {
    fn new(n: usize, npt: usize, x0: &[f64], xl: &[f64], xu: &[f64], rhobeg: f64) -> Self {
        let nptm = npt - n - 1;
        let ndim = npt + n;
        let mut xbase = x0.to_vec();
        let mut sl = vec![0.0; n];
        let mut su = vec![0.0; n];
        for j in 0..n {
            if xbase[j] < xl[j] + rhobeg && xbase[j] > xl[j] {
                // Keep xbase strictly interior rather than snapping down onto a near-zero floor
                // (e.g. small Sigma seeds where xl is 1e-6 * S and produces a constant prediction).
                xbase[j] = (xl[j] + rhobeg).min(0.5 * (xl[j] + xu[j]));
            }
            if xbase[j] > xu[j] - rhobeg && xbase[j] < xu[j] {
                xbase[j] = (xu[j] - rhobeg).max(0.5 * (xl[j] + xu[j]));
            }
            sl[j] = (xl[j] - xbase[j]).min(0.0);
            su[j] = (xu[j] - xbase[j]).max(0.0);
        }
        Self {
            n,
            npt,
            nptm,
            ndim,
            xbase,
            sl,
            su,
            xpt: vec![vec![0.0; n]; npt],
            fval: vec![0.0; npt],
            xopt: vec![0.0; n],
            gopt: vec![0.0; n],
            hq: vec![0.0; n * (n + 1) / 2],
            pq: vec![0.0; npt],
            bmat: vec![vec![0.0; n]; ndim],
            zmat: vec![vec![0.0; nptm]; npt],
            kopt: 0,
            nf: 0,
        }
    }

    /// Evaluates the Hessian-vector product `H * v` where `H = hq + sum_k pq[k] xpt[k] xpt[k]^T`.
    fn hessian_vec(&self, v: &[f64]) -> Vec<f64> {
        let mut out = vec![0.0; self.n];
        for k in 0..self.npt {
            let pqk = self.pq[k];
            if pqk != 0.0 {
                let mut dot = 0.0;
                for j in 0..self.n {
                    dot += self.xpt[k][j] * v[j];
                }
                let coeff = pqk * dot;
                for j in 0..self.n {
                    out[j] += coeff * self.xpt[k][j];
                }
            }
        }
        for j in 0..self.n {
            for i in 0..=j {
                let h = self.hq[tri_index(i, j)];
                out[i] += h * v[j];
                if i != j {
                    out[j] += h * v[i];
                }
            }
        }
        out
    }

    /// Shifts `xbase` to `xbase + xopt` to preserve conditioning when `||xopt||` grows.
    /// Caller must call `rebuild_kkt()` immediately afterward to refresh `bmat` and `zmat`.
    fn shift_base(&mut self) {
        let n = self.n;
        let npt = self.npt;
        let xoptsq: f64 = self.xopt.iter().map(|v| v * v).sum();
        if xoptsq <= 0.0 {
            return;
        }
        let sumpq: f64 = self.pq.iter().sum();
        let mut w_sum = vec![0.0; n];
        for k in 0..npt {
            for j in 0..n {
                w_sum[j] += self.pq[k] * self.xpt[k][j];
                self.xpt[k][j] -= 0.5 * self.xopt[j];
            }
        }
        for j in 0..n {
            let xoj = self.xopt[j];
            for i in 0..=j {
                let xoi = self.xopt[i];
                let idx = tri_index(i, j);
                self.hq[idx] += w_sum[i] * xoj + w_sum[j] * xoi - sumpq * xoi * xoj;
            }
        }
        for k in 0..npt {
            for j in 0..n {
                self.xpt[k][j] -= 0.5 * self.xopt[j];
            }
        }
        for j in 0..n {
            self.xbase[j] += self.xopt[j];
            self.sl[j] = (self.sl[j] - self.xopt[j]).min(0.0);
            self.su[j] = (self.su[j] - self.xopt[j]).max(0.0);
            self.xopt[j] = 0.0;
        }
    }

    /// Computes `[vlag; beta]` for step `d` from `xopt` (eq. 4.4 of Powell 2009).
    fn compute_vlag_beta(&self, d: &[f64]) -> (Vec<f64>, f64) {
        let n = self.n;
        let npt = self.npt;
        let ndim = self.ndim;
        let mut dsq = 0.0;
        let mut dx = 0.0;
        for j in 0..n {
            dsq += d[j] * d[j];
            dx += d[j] * self.xopt[j];
        }
        // Shift-invariant form using w_diff = w(xopt + d) - w(xopt).
        let mut w_diff = vec![0.0; ndim];
        for k in 0..npt {
            let mut dot_new = 0.0;
            let mut dot_opt = 0.0;
            for j in 0..n {
                dot_new += self.xpt[k][j] * (self.xopt[j] + d[j]);
                dot_opt += self.xpt[k][j] * self.xopt[j];
            }
            w_diff[k] = 0.5 * (dot_new * dot_new - dot_opt * dot_opt);
        }
        w_diff[npt..(npt + n)].copy_from_slice(&d[..n]);
        let mut vl = vec![0.0; ndim];
        let mut b_val = 0.0;
        for m in 0..self.nptm {
            let mut sum = 0.0;
            for k in 0..npt {
                sum += self.zmat[k][m] * w_diff[k];
            }
            b_val -= sum * sum;
            for k in 0..npt {
                vl[k] += sum * self.zmat[k][m];
            }
        }
        for k in 0..npt {
            let mut s = 0.0;
            for j in 0..n {
                s += self.bmat[k][j] * d[j];
            }
            vl[k] += s;
        }
        let mut b_quad = 0.0;
        for j in 0..n {
            let mut s = 0.0;
            for k in 0..npt {
                s += self.bmat[k][j] * w_diff[k];
            }
            let mut s2 = 0.0;
            for i in 0..n {
                s2 += self.bmat[npt + j][i] * d[i];
            }
            vl[npt + j] = s + s2;
            b_quad += (2.0 * s + s2) * d[j];
        }
        let xoptsq: f64 = self.xopt.iter().map(|v| v * v).sum();
        let beta_final = dx * dx + dsq * (xoptsq + dx + dx + 0.5 * dsq) - b_quad + b_val;
        vl[self.kopt] += 1.0;
        (vl, beta_final)
    }

    /// Rank-2 inverse KKT update replacing interpolation point `knew` (Powell 2009 `UPDATE`).
    fn update(&mut self, knew: usize, vlag: &[f64], beta: f64) -> bool {
        let n = self.n;
        let npt = self.npt;
        let nptm = self.nptm;
        let ndim = self.ndim;

        // Apply Givens rotations to zero zmat[knew][1..nptm].
        for j in 1..nptm {
            let z0 = self.zmat[knew][0];
            let zj = self.zmat[knew][j];
            if zj == 0.0 {
                continue;
            }
            let temp = (z0 * z0 + zj * zj).sqrt();
            if temp == 0.0 {
                continue;
            }
            let c = z0 / temp;
            let s = zj / temp;
            for i in 0..npt {
                let a = self.zmat[i][0];
                let b = self.zmat[i][j];
                self.zmat[i][0] = c * a + s * b;
                self.zmat[i][j] = -s * a + c * b;
            }
            self.zmat[knew][j] = 0.0;
        }

        let ztest = self.zmat[knew][0];
        let alpha = ztest * ztest;
        let tau = vlag[knew];
        let denom = alpha * beta + tau * tau;
        if !denom.is_finite() || denom <= 1e-30 {
            return false;
        }

        // Work vectors: w1 = H * e_knew, w2 = vlag - e_knew.
        let mut w1 = vec![0.0; ndim];
        for i in 0..npt {
            w1[i] = ztest * self.zmat[i][0];
        }
        w1[npt..(npt + n)].copy_from_slice(&self.bmat[knew][..n]);
        let mut w2 = vlag.to_vec();
        w2[knew] -= 1.0;

        let scala = 1.0 / denom.sqrt();
        let z_new_scale = tau * scala;
        let z_old_scale = ztest * scala;
        for i in 0..npt {
            self.zmat[i][0] = z_new_scale * self.zmat[i][0] - z_old_scale * w2[i];
        }

        for j in 0..n {
            let jp = npt + j;
            let b_knew_j = w1[jp];
            let v_jp = w2[jp];
            let c1 = (-beta * b_knew_j - tau * v_jp) / denom;
            let c2 = (-tau * b_knew_j + alpha * v_jp) / denom;
            for i in 0..npt {
                self.bmat[i][j] += c1 * w1[i] + c2 * w2[i];
            }
            for i in 0..=j {
                let ip = npt + i;
                let upd = c1 * w1[ip] + c2 * w2[ip];
                self.bmat[ip][j] += upd;
                if i != j {
                    self.bmat[npt + j][i] = self.bmat[ip][j];
                }
            }
        }
        true
    }

    /// Computes candidate `(bmat, zmat)` for an interpolation point set without mutating `self`.
    fn rebuild_kkt_for(&self, xpt: &[Vec<f64>]) -> Option<KktFactors> {
        let n = self.n;
        let npt = self.npt;
        let dim = npt + n + 1;
        // Build full symmetric KKT matrix W:
        // [ A    1   X ]
        // [ 1^T  0   0 ]
        // [ X^T  0   0 ]
        // where A_{kl} = 0.5 * (xpt[k] · xpt[l])^2.
        let mut mat = vec![vec![0.0; dim]; dim];
        for k in 0..npt {
            for l in 0..=k {
                let mut dot = 0.0;
                for j in 0..n {
                    dot += xpt[k][j] * xpt[l][j];
                }
                let a = 0.5 * dot * dot;
                mat[k][l] = a;
                mat[l][k] = a;
            }
            mat[k][npt] = 1.0;
            mat[npt][k] = 1.0;
            for j in 0..n {
                let x = xpt[k][j];
                mat[k][npt + 1 + j] = x;
                mat[npt + 1 + j][k] = x;
            }
        }
        let inv = invert_symmetric(&mut mat)?;
        // Extract bmat (rows 0..npt and trailing n x n) from inv columns npt+1..dim.
        let mut bmat = vec![vec![0.0; n]; self.ndim];
        for k in 0..npt {
            for j in 0..n {
                bmat[k][j] = inv[k][npt + 1 + j];
            }
        }
        for i in 0..n {
            for j in 0..n {
                bmat[npt + i][j] = inv[npt + 1 + i][npt + 1 + j];
            }
        }
        // Extract Z * Z^T = inv[0..npt][0..npt] via pivoted Cholesky for rank nptm = npt - n - 1.
        let mut omega = vec![vec![0.0; npt]; npt];
        for i in 0..npt {
            for j in 0..npt {
                omega[i][j] = inv[i][j];
            }
        }
        let mut zmat = vec![vec![0.0; self.nptm]; npt];
        let mut used = vec![false; npt];
        for m in 0..self.nptm {
            let mut piv = None;
            let mut max_diag = 0.0;
            for i in 0..npt {
                if !used[i] && omega[i][i] > max_diag {
                    max_diag = omega[i][i];
                    piv = Some(i);
                }
            }
            let p = piv?;
            if max_diag <= 1e-24 || !max_diag.is_finite() {
                return None;
            }
            used[p] = true;
            let inv_sqrt = 1.0 / max_diag.sqrt();
            for i in 0..npt {
                zmat[i][m] = omega[i][p] * inv_sqrt;
            }
            for i in 0..npt {
                let zi = zmat[i][m];
                for j in 0..npt {
                    omega[i][j] -= zi * zmat[j][m];
                }
            }
        }
        Some((bmat, zmat))
    }

    /// Rebuilds the KKT inverse (`bmat`, `zmat`) directly via exact linear solve if updates lose precision.
    fn rebuild_kkt(&mut self) -> bool {
        let Some((bmat, zmat)) = self.rebuild_kkt_for(&self.xpt) else {
            return false;
        };
        self.bmat = bmat;
        self.zmat = zmat;
        true
    }
}

/// Gauss-Jordan inversion with partial pivoting for small dense matrices (`dim <= 30`).
fn invert_symmetric(a: &mut [Vec<f64>]) -> Option<Vec<Vec<f64>>> {
    let n = a.len();
    let mut inv = vec![vec![0.0; n]; n];
    for i in 0..n {
        inv[i][i] = 1.0;
    }
    for col in 0..n {
        let mut piv = col;
        let mut max_val = a[col][col].abs();
        for row in (col + 1)..n {
            let v = a[row][col].abs();
            if v > max_val {
                max_val = v;
                piv = row;
            }
        }
        if !max_val.is_finite() || max_val <= 1e-24 {
            return None;
        }
        if piv != col {
            a.swap(col, piv);
            inv.swap(col, piv);
        }
        let diag = a[col][col];
        for j in col..n {
            a[col][j] /= diag;
        }
        for j in 0..n {
            inv[col][j] /= diag;
        }
        for row in 0..n {
            if row == col {
                continue;
            }
            let factor = a[row][col];
            if factor != 0.0 {
                for j in col..n {
                    a[row][j] -= factor * a[col][j];
                }
                for j in 0..n {
                    inv[row][j] -= factor * inv[col][j];
                }
            }
        }
    }
    Some(inv)
}

/// Truncated conjugate-gradient solver on the box-constrained trust region (Powell `TRSBOX`).
fn trsbox(state: &State, delta: f64) -> (Vec<f64>, f64) {
    let n = state.n;
    let delsq = delta * delta;
    let mut d = vec![0.0; n];
    let mut gnew = state.gopt.clone();
    // xbdi[j]: -1 fixed at lower bound, +1 fixed at upper bound, 0 free.
    let mut xbdi = vec![0i8; n];
    let mut nact = 0usize;
    for j in 0..n {
        if state.xopt[j] <= state.sl[j] + 1e-14 && gnew[j] >= 0.0 {
            xbdi[j] = -1;
            nact += 1;
        } else if state.xopt[j] >= state.su[j] - 1e-14 && gnew[j] <= 0.0 {
            xbdi[j] = 1;
            nact += 1;
        }
    }

    let mut qred = 0.0_f64;
    let mut dsq = 0.0;
    let mut s = vec![0.0; n];
    let mut beta = 0.0;
    let mut gredsq_prev = 0.0;
    let mut restart_cg = true;

    for _iter in 0..(10 * n + 20) {
        if nact >= n {
            break;
        }
        let mut gredsq = 0.0;
        for j in 0..n {
            if xbdi[j] == 0 {
                gredsq += gnew[j] * gnew[j];
            }
        }
        if gredsq <= 1e-20 * (1.0 + qred.abs()) {
            break;
        }
        if restart_cg {
            beta = 0.0;
            restart_cg = false;
        } else if gredsq_prev > 0.0 {
            beta = gredsq / gredsq_prev;
        }
        gredsq_prev = gredsq;

        let mut stepsq = 0.0;
        for j in 0..n {
            if xbdi[j] == 0 {
                s[j] = beta * s[j] - gnew[j];
                stepsq += s[j] * s[j];
            } else {
                s[j] = 0.0;
            }
        }
        if stepsq <= 1e-30 {
            break;
        }

        // Maximum step along `s` to the trust-region boundary `||d + alpha*s|| = delta`.
        let mut d_dot_s = 0.0;
        for j in 0..n {
            d_dot_s += d[j] * s[j];
        }
        let resid = (delsq - dsq).max(0.0);
        let disc = (d_dot_s * d_dot_s + stepsq * resid).max(0.0).sqrt();
        let blen = if d_dot_s <= 0.0 {
            (disc - d_dot_s) / stepsq
        } else {
            resid / (disc + d_dot_s)
        };
        if blen <= 1e-14 {
            break;
        }

        // Maximum step along `s` to any box bound.
        let mut stplen = blen;
        let mut iact: Option<(usize, i8)> = None;
        for j in 0..n {
            if xbdi[j] != 0 || s[j] == 0.0 {
                continue;
            }
            if s[j] < 0.0 {
                let dist = state.sl[j] - (state.xopt[j] + d[j]);
                let t = (dist / s[j]).max(0.0);
                if t < stplen {
                    stplen = t;
                    iact = Some((j, -1));
                }
            } else {
                let dist = state.su[j] - (state.xopt[j] + d[j]);
                let t = (dist / s[j]).max(0.0);
                if t < stplen {
                    stplen = t;
                    iact = Some((j, 1));
                }
            }
        }

        let hs = state.hessian_vec(&s);
        let mut shs = 0.0;
        let mut s_dot_g = 0.0;
        for j in 0..n {
            shs += s[j] * hs[j];
            s_dot_g += s[j] * gnew[j];
        }
        if s_dot_g >= 0.0 {
            // Non-descent direction (rounding): restart steepest descent once.
            if beta != 0.0 {
                restart_cg = true;
                continue;
            }
            break;
        }

        let alpha = if shs > 0.0 {
            (-s_dot_g / shs).min(stplen)
        } else {
            stplen
        };
        if alpha <= 1e-15 {
            if let Some((j, side)) = iact {
                xbdi[j] = side;
                nact += 1;
                restart_cg = true;
                continue;
            }
            break;
        }

        for j in 0..n {
            d[j] = (d[j] + alpha * s[j]).clamp(state.sl[j] - state.xopt[j], state.su[j] - state.xopt[j]);
            gnew[j] += alpha * hs[j];
        }
        dsq = d.iter().map(|v| v * v).sum();
        qred += -alpha * s_dot_g - 0.5 * alpha * alpha * shs;

        if let Some((j, side)) = iact {
            if (alpha - stplen).abs() <= 1e-12 * stplen.max(1.0) {
                xbdi[j] = side;
                nact += 1;
                restart_cg = true;
                continue;
            }
        }
        if dsq >= 0.999999 * delsq {
            break;
        }
    }

    (d, qred.max(0.0))
}

/// Geometry-improving alternative step maximising `|Lagrange_knew(xopt + d)|` inside the
/// intersection of the trust region `||d|| <= adelt` and the box (Powell `ALTMOV`).
fn altmov(state: &State, knew: usize, adelt: f64) -> Vec<f64> {
    let n = state.n;
    let npt = state.npt;
    // Gradient of Lagrange function L_knew at xopt:
    // glag[j] = bmat[knew][j] + sum_k (sum_m zmat[knew][m] * zmat[k][m]) * (xpt[k]·xopt) * xpt[k][j].
    let mut hcol = vec![0.0; npt];
    for m in 0..state.nptm {
        let zkm = state.zmat[knew][m];
        for k in 0..npt {
            hcol[k] += zkm * state.zmat[k][m];
        }
    }
    let mut glag = state.bmat[knew].clone();
    for k in 0..npt {
        let mut dot = 0.0;
        for j in 0..n {
            dot += state.xpt[k][j] * state.xopt[j];
        }
        let coeff = hcol[k] * dot;
        for j in 0..n {
            glag[j] += coeff * state.xpt[k][j];
        }
    }

    // Evaluate straight-line moves toward every interpolation point xpt[k] (k != kopt) and
    // along ±glag (Cauchy step), picking the step with the largest |L_knew(xopt + d)|.
    let eval_lag = |d: &[f64]| -> f64 {
        let mut val = 0.0;
        for j in 0..n {
            val += glag[j] * d[j];
        }
        for k in 0..npt {
            let mut dot = 0.0;
            for j in 0..n {
                dot += state.xpt[k][j] * d[j];
            }
            val += 0.5 * hcol[k] * dot * dot;
        }
        if knew == state.kopt { val + 1.0 } else { val }
    };

    let mut best_d = vec![0.0; n];
    let mut best_val = -1.0_f64;

    // 1. Cauchy steps in +glag and -glag directions clamped to box and radius `adelt`.
    for sign in [1.0_f64, -1.0_f64] {
        let mut dir = vec![0.0; n];
        let mut norm_sq = 0.0;
        for j in 0..n {
            let g = sign * glag[j];
            let can_move = if g > 0.0 {
                state.su[j] - state.xopt[j] > 1e-14
            } else if g < 0.0 {
                state.xopt[j] - state.sl[j] > 1e-14
            } else {
                false
            };
            if can_move {
                dir[j] = g;
                norm_sq += g * g;
            }
        }
        if norm_sq > 1e-30 {
            let scale = adelt / norm_sq.sqrt();
            let mut d = vec![0.0; n];
            for j in 0..n {
                d[j] = (dir[j] * scale).clamp(state.sl[j] - state.xopt[j], state.su[j] - state.xopt[j]);
            }
            let v = eval_lag(&d).abs();
            if v > best_val {
                best_val = v;
                best_d = d;
            }
        }
    }

    // 2. Moves along rays from xopt through xpt[k] (including opposite direction).
    for k in 0..npt {
        if k == state.kopt {
            continue;
        }
        let mut diff = vec![0.0; n];
        let mut norm_sq = 0.0;
        for j in 0..n {
            diff[j] = state.xpt[k][j] - state.xopt[j];
            norm_sq += diff[j] * diff[j];
        }
        if norm_sq <= 1e-30 {
            continue;
        }
        let norm = norm_sq.sqrt();
        for mult in [1.0_f64, -1.0_f64] {
            let scale = mult * adelt / norm;
            let mut d = vec![0.0; n];
            for j in 0..n {
                d[j] = (diff[j] * scale).clamp(state.sl[j] - state.xopt[j], state.su[j] - state.xopt[j]);
            }
            let v = eval_lag(&d).abs();
            if v > best_val {
                best_val = v;
                best_d = d;
            }
        }
    }

    // 3. Fallback coordinate steps if all rays collapsed.
    if best_val <= 1e-14 {
        for j in 0..n {
            for sign in [1.0_f64, -1.0_f64] {
                let mut d = vec![0.0; n];
                d[j] = (sign * adelt).clamp(state.sl[j] - state.xopt[j], state.su[j] - state.xopt[j]);
                if d[j].abs() > 1e-14 {
                    let v = eval_lag(&d).abs();
                    if v > best_val {
                        best_val = v;
                        best_d = d;
                    }
                }
            }
        }
    }

    best_d
}

/// Core BOBYQA loop (`BOBYQB`, Powell 2009) in normalised box coordinates `xl <= x <= xu`.
#[allow(clippy::too_many_arguments)]
fn bobyqb<F>(
    n: usize,
    npt: usize,
    x0: &[f64],
    xl: &[f64],
    xu: &[f64],
    rhobeg: f64,
    rhoend: f64,
    maxfun: usize,
    mut f: F,
) -> BobyqaStatus
where
    F: FnMut(&[f64]) -> f64,
{
    let mut state = State::new(n, npt, x0, xl, xu, rhobeg);

    // ---- PRELIM: build initial 2n + 1 interpolation set ----
    // Point 0 is xbase; points 1..=n are +step_j; points n+1..=2n are -step_j (or +2*step_j at lower bound).
    let mut stepa = vec![0.0; n];
    let mut stepb = vec![0.0; n];
    for j in 0..n {
        if state.su[j] >= rhobeg {
            stepa[j] = rhobeg;
            if state.sl[j] <= -rhobeg {
                stepb[j] = -rhobeg;
            } else {
                stepb[j] = (2.0 * rhobeg).min(state.su[j]);
            }
        } else {
            stepa[j] = -rhobeg;
            if state.su[j] >= rhobeg {
                stepb[j] = rhobeg;
            } else {
                stepb[j] = (-2.0 * rhobeg).max(state.sl[j]);
            }
        }
    }

    // Evaluate point 0 (base).
    let f0 = f(&state.xbase);
    state.nf += 1;
    if !f0.is_finite() {
        return BobyqaStatus::InvalidSeed;
    }
    state.fval[0] = f0;
    state.kopt = 0;

    // Evaluate points 1..=2n.
    for j in 0..n {
        let k1 = j + 1;
        state.xpt[k1][j] = stepa[j];
        let mut x_eval = state.xbase.clone();
        x_eval[j] = (state.xbase[j] + stepa[j]).clamp(xl[j], xu[j]);
        state.xpt[k1][j] = x_eval[j] - state.xbase[j];
        let f1 = f(&x_eval);
        state.nf += 1;
        state.fval[k1] = f1;
        if f1 < state.fval[state.kopt] {
            state.kopt = k1;
        }
        if state.nf >= maxfun {
            return BobyqaStatus::MaxEvaluations;
        }

        let k2 = n + j + 1;
        state.xpt[k2][j] = stepb[j];
        let mut x_eval2 = state.xbase.clone();
        x_eval2[j] = (state.xbase[j] + stepb[j]).clamp(xl[j], xu[j]);
        state.xpt[k2][j] = x_eval2[j] - state.xbase[j];
        let f2 = f(&x_eval2);
        state.nf += 1;
        state.fval[k2] = f2;
        if f2 < state.fval[state.kopt] {
            state.kopt = k2;
        }
        if state.nf >= maxfun {
            return BobyqaStatus::MaxEvaluations;
        }

        // Initialise diagonal quadratic model at xbase from the 3 points on coordinate j.
        let s1 = state.xpt[k1][j];
        let s2 = state.xpt[k2][j];
        let denom = s1 * s2 * (s2 - s1);
        if denom.abs() > 1e-24 {
            state.gopt[j] = ((f1 - f0) * s2 * s2 - (f2 - f0) * s1 * s1) / denom;
            let hjj = 2.0 * ((f2 - f0) * s1 - (f1 - f0) * s2) / denom;
            state.hq[tri_index(j, j)] = hjj;
        } else if s1.abs() > 1e-14 {
            state.gopt[j] = (f1 - f0) / s1;
        }
    }

    // Set xopt to best initial point and shift gradient gopt from xbase to xopt.
    state.xopt = state.xpt[state.kopt].clone();
    let hx = state.hessian_vec(&state.xopt);
    for j in 0..n {
        state.gopt[j] += hx[j];
    }

    // Build exact initial inverse KKT (bmat, zmat) for the 2n + 1 initial points.
    if !state.rebuild_kkt() {
        return BobyqaStatus::SmallDenominator;
    }

    let mut rho = rhobeg;
    let mut delta = rho;
    let mut ntrits = 0usize;
    let mut diffa = 0.0_f64;
    let mut diffb = 0.0_f64;
    let mut diffc: f64;
    let mut rescue_count = 0usize;

    // ---- Main BOBYQA trust-region loop ----
    loop {
        if state.nf >= maxfun {
            return BobyqaStatus::MaxEvaluations;
        }

        // Shift xbase whenever ||xopt||^2 becomes large compared to delta^2.
        let xoptsq: f64 = state.xopt.iter().map(|v| v * v).sum();
        if xoptsq > 1.0e4 * delta * delta {
            state.shift_base();
            if !state.rebuild_kkt() {
                return BobyqaStatus::SmallDenominator;
            }
        }

        let (d, qred) = trsbox(&state, delta);
        let dnorm = d.iter().map(|v| v * v).sum::<f64>().sqrt().min(delta);

        // Decide whether to take the trust-region step or perform a geometry step / reduce rho.
        if dnorm < 0.5 * rho {
            // Trust-region step too short: check if any interpolation point is far away.
            let mut farthest = None;
            let mut distsq = (2.0 * rho).max(10.0 * delta).powi(2);
            for k in 0..npt {
                if k == state.kopt {
                    continue;
                }
                let d2: f64 = (0..n).map(|j| (state.xpt[k][j] - state.xopt[j]).powi(2)).sum();
                if d2 > distsq {
                    distsq = d2;
                    farthest = Some(k);
                }
            }
            if let Some(knew) = farthest {
                let adelt = (0.1 * distsq.sqrt()).max(rho).min(delta);
                let d_alt = altmov(&state, knew, adelt);
                let d_alt_norm = d_alt.iter().map(|v| v * v).sum::<f64>().sqrt();
                if d_alt_norm > 0.25 * rho {
                    if !apply_step(&mut state, &d_alt, Some(knew), xl, xu, &mut f, &mut rescue_count) {
                        return BobyqaStatus::SmallDenominator;
                    }
                    ntrits = 0;
                    continue;
                }
            }
            // Reduce rho or converge.
            if rho > rhoend {
                delta = 0.5 * rho;
                let ratio = rho / rhoend;
                rho = if ratio <= 16.0 {
                    rhoend
                } else if ratio <= 250.0 {
                    ratio.sqrt() * rhoend
                } else {
                    0.1 * rho
                };
                delta = delta.max(rho);
                ntrits = 0;
                continue;
            }
            return BobyqaStatus::Converged;
        }

        ntrits += 1;

        // Evaluate the trust-region trial point.
        let mut xnew = vec![0.0; n];
        let mut x_eval = vec![0.0; n];
        for j in 0..n {
            x_eval[j] = (state.xbase[j] + state.xopt[j] + d[j]).clamp(xl[j], xu[j]);
            xnew[j] = x_eval[j] - state.xbase[j];
        }
        let d_eff: Vec<f64> = (0..n).map(|j| xnew[j] - state.xopt[j]).collect();
        let d_eff_norm = d_eff.iter().map(|v| v * v).sum::<f64>().sqrt();
        if d_eff_norm <= 1e-14 {
            if rho > rhoend {
                rho = (0.1 * rho).max(rhoend);
                delta = rho;
                continue;
            }
            return BobyqaStatus::Converged;
        }

        let f_new = f(&x_eval);
        state.nf += 1;
        let fopt = state.fval[state.kopt];
        let vquad = {
            let hd = state.hessian_vec(&d_eff);
            let mut q = 0.0;
            for j in 0..n {
                q += d_eff[j] * (state.gopt[j] + 0.5 * hd[j]);
            }
            q
        };
        let pred = (-vquad).max(qred).max(1e-30);
        let diff = f_new - fopt - vquad;
        diffc = diffb;
        diffb = diffa;
        diffa = diff.abs();
        let ratio = (fopt - f_new) / pred;

        // Update trust-region radius `delta`.
        if ratio <= 0.1 {
            delta = (0.5 * d_eff_norm).min(delta);
        } else if ratio <= 0.7 {
            delta = (0.5 * delta).max(d_eff_norm);
        } else {
            delta = (0.5 * delta).max(2.0 * d_eff_norm);
        }
        if delta <= 1.5 * rho {
            delta = rho;
        }

        // Choose interpolation point `knew` to replace using Powell's weighted denominator criterion.
        let (vlag, beta) = state.compute_vlag_beta(&d_eff);
        let delsq = delta.max(rho).powi(2);
        let mut knew = None;
        let mut scaden = -1.0_f64;
        for k in 0..npt {
            if k == state.kopt && f_new >= fopt {
                continue;
            }
            let hdiag: f64 = (0..state.nptm).map(|m| state.zmat[k][m].powi(2)).sum();
            let den = beta * hdiag + vlag[k] * vlag[k];
            let distsq: f64 = (0..n).map(|j| (state.xpt[k][j] - state.xopt[j]).powi(2)).sum();
            let weight = (distsq / delsq).max(1.0).powi(2);
            let score = weight * den;
            if den.is_finite() && den > 1e-24 && score > scaden {
                scaden = score;
                knew = Some(k);
            }
        }

        let Some(knew_idx) = knew else {
            if rescue_count < 3 && state.rebuild_kkt() {
                rescue_count += 1;
                continue;
            }
            if rho > rhoend {
                rho = (0.1 * rho).max(rhoend);
                delta = rho;
                continue;
            }
            return BobyqaStatus::SmallDenominator;
        };

        // Update interpolation set and quadratic model with the new point.
        if !commit_point(&mut state, knew_idx, &xnew, f_new, diff, &vlag, beta, &mut rescue_count) {
            if rho > rhoend {
                rho = (0.1 * rho).max(rhoend);
                delta = rho;
                continue;
            }
            return BobyqaStatus::SmallDenominator;
        }

        // After poor trust-region step, check if geometry improvement is needed before reducing rho.
        if ratio < 0.1 {
            let mut farthest = None;
            let mut max_d2 = (2.0 * delta).max(10.0 * rho).powi(2);
            for k in 0..npt {
                if k == state.kopt {
                    continue;
                }
                let d2: f64 = (0..n).map(|j| (state.xpt[k][j] - state.xopt[j]).powi(2)).sum();
                if d2 > max_d2 {
                    max_d2 = d2;
                    farthest = Some(k);
                }
            }
            if let Some(k_far) = farthest {
                if state.nf < maxfun {
                    let adelt = (0.1 * max_d2.sqrt()).max(rho).min(delta);
                    let d_alt = altmov(&state, k_far, adelt);
                    if d_alt.iter().map(|v| v * v).sum::<f64>().sqrt() > 0.25 * rho
                        && !apply_step(&mut state, &d_alt, Some(k_far), xl, xu, &mut f, &mut rescue_count)
                    {
                        if rho > rhoend {
                            rho = (0.1 * rho).max(rhoend);
                            delta = rho;
                            continue;
                        }
                        return BobyqaStatus::SmallDenominator;
                    }
                }
            } else if ntrits >= 2 && diffa.max(diffb).max(diffc) <= 1e-12 * (1.0 + fopt.abs()) && delta <= rho {
                if rho > rhoend {
                    delta = 0.5 * rho;
                    let r = rho / rhoend;
                    rho = if r <= 16.0 {
                        rhoend
                    } else if r <= 250.0 {
                        r.sqrt() * rhoend
                    } else {
                        0.1 * rho
                    };
                    delta = delta.max(rho);
                    ntrits = 0;
                } else {
                    return BobyqaStatus::Converged;
                }
            }
        }
    }
}

fn apply_step<F>(
    state: &mut State,
    d: &[f64],
    forced_knew: Option<usize>,
    xl: &[f64],
    xu: &[f64],
    f: &mut F,
    rescue_count: &mut usize,
) -> bool
where
    F: FnMut(&[f64]) -> f64,
{
    let n = state.n;
    let mut xnew = vec![0.0; n];
    let mut x_eval = vec![0.0; n];
    for j in 0..n {
        x_eval[j] = (state.xbase[j] + state.xopt[j] + d[j]).clamp(xl[j], xu[j]);
        xnew[j] = x_eval[j] - state.xbase[j];
    }
    let d_eff: Vec<f64> = (0..n).map(|j| xnew[j] - state.xopt[j]).collect();
    let f_new = f(&x_eval);
    state.nf += 1;
    let fopt = state.fval[state.kopt];
    let hd = state.hessian_vec(&d_eff);
    let mut vquad = 0.0;
    for j in 0..n {
        vquad += d_eff[j] * (state.gopt[j] + 0.5 * hd[j]);
    }
    let diff = f_new - fopt - vquad;
    let (vlag, beta) = state.compute_vlag_beta(&d_eff);
    let knew = forced_knew.unwrap_or(0);
    commit_point(state, knew, &xnew, f_new, diff, &vlag, beta, rescue_count)
}

#[allow(clippy::too_many_arguments)]
fn commit_point(
    state: &mut State,
    knew: usize,
    xnew: &[f64],
    f_new: f64,
    diff: f64,
    vlag: &[f64],
    beta: f64,
    rescue_count: &mut usize,
) -> bool {
    let n = state.n;
    let npt = state.npt;
    let old_kopt = state.kopt;
    let fopt_old = state.fval[old_kopt];

    // Transactional inverse-KKT update: never mutate `xpt`/`fval`/`hq`/`pq`/`gopt`
    // unless the rank-2 update or exact KKT rebuild succeeds for the candidate point set.
    if !state.update(knew, vlag, beta) {
        if *rescue_count >= 3 {
            return false;
        }
        let mut xpt_cand = state.xpt.clone();
        xpt_cand[knew].copy_from_slice(xnew);
        let Some((bmat, zmat)) = state.rebuild_kkt_for(&xpt_cand) else {
            return false;
        };
        state.bmat = bmat;
        state.zmat = zmat;
        *rescue_count += 1;
    }

    // Move pq[knew] * xpt[knew] * xpt[knew]^T into explicit hq before overwriting xpt[knew].
    let pqold = state.pq[knew];
    state.pq[knew] = 0.0;
    if pqold != 0.0 {
        for j in 0..n {
            let temp = pqold * state.xpt[knew][j];
            for i in 0..=j {
                state.hq[tri_index(i, j)] += temp * state.xpt[knew][i];
            }
        }
    }

    // Replace point `knew`.
    state.xpt[knew].copy_from_slice(xnew);
    state.fval[knew] = f_new;

    // Update quadratic model parameters (gopt at old xopt, pq) to interpolate f_new at xnew.
    let mut delta_pq = vec![0.0; npt];
    for m in 0..state.nptm {
        let temp = diff * state.zmat[knew][m];
        for k in 0..npt {
            let dpq = temp * state.zmat[k][m];
            state.pq[k] += dpq;
            delta_pq[k] += dpq;
        }
    }
    let mut xopt_diff = vec![0.0; n];
    for j in 0..n {
        state.gopt[j] += diff * state.bmat[knew][j];
        xopt_diff[j] = xnew[j] - state.xopt[j];
    }
    // Because gopt is the gradient at xopt (not xbase), adding delta_pq shifts gopt by delta_H * xopt.
    for k in 0..npt {
        let dpq = delta_pq[k];
        if dpq != 0.0 {
            let mut dot = 0.0;
            for j in 0..n {
                dot += state.xpt[k][j] * state.xopt[j];
            }
            let coeff = dpq * dot;
            for j in 0..n {
                state.gopt[j] += coeff * state.xpt[k][j];
            }
        }
    }

    // If the new point is strictly better than the previous best, shift gopt to the new xopt.
    if f_new < fopt_old {
        state.kopt = knew;
        let hs = state.hessian_vec(&xopt_diff);
        for j in 0..n {
            state.gopt[j] += hs[j];
        }
        state.xopt.copy_from_slice(xnew);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rosenbrock_2d_and_5d_converge_inside_box() {
        let rose = |p: &[f64]| -> f64 {
            let mut sum = 0.0;
            for i in 0..(p.len() - 1) {
                let a = p[i + 1] - p[i] * p[i];
                let b = 1.0 - p[i];
                sum += 100.0 * a * a + b * b;
            }
            sum
        };
        let r2 = bobyqa(rose, &[-1.2, 1.0], &[-5.0, -5.0], &[5.0, 5.0], &[1.0, 1.0], &BobyqaOptions { rhobeg: 0.5, rhoend: 1e-6, max_evals: 600 });
        assert!(r2.fval < 1e-6, "r2={r2:?}");
        assert!((r2.x[0] - 1.0).abs() < 1e-3 && (r2.x[1] - 1.0).abs() < 1e-3, "{:?}", r2.x);

        let r5 = bobyqa(
            rose,
            &[0.5, 0.5, 0.5, 0.5, 0.5],
            &[-3.0; 5],
            &[3.0; 5],
            &[1.0; 5],
            &BobyqaOptions { rhobeg: 0.4, rhoend: 1e-5, max_evals: 1500 },
        );
        assert!(r5.fval < 1e-3, "r5={r5:?}");
    }

    #[test]
    fn coupled_8d_quadratic_with_active_bounds_stays_feasible() {
        let target = [1.5, -2.0, 0.8, 0.4, 5.5, 14.0, 1.2, 0.8];
        let lo = [-10.0, -10.0, 0.1, 0.01, 3.0, 10.0, 0.5, 0.5];
        let hi = [10.0, 10.0, 10.0, 5.0, 9.0, 18.0, 3.0, 3.0];
        let scales = [1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 0.5, 0.5];
        // Add an active bound at index 2 (true unconstrained minimum at -0.5, clamped to 0.1).
        let obj = |p: &[f64]| -> f64 {
            let mut s = 0.0;
            for i in 0..8 {
                let d = p[i] - if i == 2 { -0.5 } else { target[i] };
                s += (1.0 + i as f64) * d * d;
            }
            // Add strong off-diagonal coupling between (0, 3) and (4, 6).
            s += 2.0 * (p[0] - target[0]) * (p[3] - target[3]);
            s += 1.5 * (p[4] - target[4]) * (p[6] - target[6]);
            s
        };
        let seed = [0.0, 0.0, 2.0, 1.0, 6.0, 16.0, 1.0, 1.0];
        let res = bobyqa(obj, &seed, &lo, &hi, &scales, &BobyqaOptions::for_double(8));
        assert!((res.x[2] - 0.1).abs() < 1e-3, "active lower bound: {:?}", res.x);
        assert!((res.x[0] - target[0]).abs() < 1e-2, "{:?}", res.x);
        assert!((res.x[4] - target[4]).abs() < 1e-2, "{:?}", res.x);
        for i in 0..8 {
            assert!(res.x[i] >= lo[i] && res.x[i] <= hi[i]);
        }
    }

    #[test]
    fn handles_1d_and_invalid_seed_safely() {
        let r1 = bobyqa(|p| (p[0] - 2.3).powi(2), &[0.5], &[0.0], &[5.0], &[1.0], &BobyqaOptions::for_double(1));
        assert!((r1.x[0] - 2.3).abs() < 1e-3, "{r1:?}");

        let bad = bobyqa(|_| f64::NAN, &[0.5, 0.5], &[0.0, 0.0], &[1.0, 1.0], &[1.0, 1.0], &BobyqaOptions::for_double(2));
        assert_eq!(bad.status, BobyqaStatus::InvalidSeed);
    }

    #[test]
    fn commit_point_is_transactional_and_rejects_negative_denominators() {
        let mut state = State::new(2, 5, &[0.0, 0.0], &[-5.0, -5.0], &[5.0, 5.0], 0.5);
        state.xpt = vec![vec![0.0, 0.0], vec![0.5, 0.0], vec![0.0, 0.5], vec![-0.5, 0.0], vec![0.0, -0.5]];
        state.fval = state.xpt.iter().map(|x| x[0] * x[0] + x[1] * x[1]).collect();
        assert!(state.rebuild_kkt(), "initial 2n+1 stencil must have invertible KKT");
        let orig_xpt = state.xpt.clone();
        let orig_fval = state.fval.clone();
        let orig_hq = state.hq.clone();
        let orig_pq = state.pq.clone();
        let orig_gopt = state.gopt.clone();

        // Negative denominator must be rejected by `update`.
        let bad_vlag = vec![0.0; state.ndim];
        assert!(!state.update(1, &bad_vlag, -10.0), "negative denominator must be rejected");

        // Attempting to commit a duplicate interpolation point (singular KKT) with rescues exhausted
        // or singular rebuild must leave the entire interpolation state untouched.
        let dup_xnew = state.xpt[0].clone();
        let mut rescues = 0;
        let committed = commit_point(&mut state, 1, &dup_xnew, 0.123, 0.5, &bad_vlag, -10.0, &mut rescues);
        assert!(!committed, "duplicate point cannot produce a valid KKT inverse");
        assert_eq!(state.xpt, orig_xpt);
        assert_eq!(state.fval, orig_fval);
        assert_eq!(state.hq, orig_hq);
        assert_eq!(state.pq, orig_pq);
        assert_eq!(state.gopt, orig_gopt);
    }
}
