//! Bounded Levenberg-Marquardt optimizer for variable-projection pRF fine fits.
//!
//! Minimises a scalar objective `f(p)` (specifically `1 - r(p)^2`) coupled to a residual vector
//! `e(p)` whose squared Euclidean norm matches `f(p)` (`e(p) = v - (u(p)·v) u(p)` for unit-norm
//! centred observations `v` and prediction `u(p)`, Golub & Pereyra 1973), subject to box bounds
//! `lower <= p <= upper`.
//!
//! Uses only deterministic `f64` arithmetic and `sqrt` (Householder QR on the augmented damped
//! Jacobian with active-set bound clamping), so native and WebAssembly builds produce bit-identical
//! steps without external C/Fortran dependencies.

#![allow(clippy::needless_range_loop)]

/// Configuration for [`bounded_lm`].
#[derive(Debug, Clone, PartialEq)]
pub struct BoundedLmOptions {
    /// Base finite-difference step in normalised coordinates.
    pub diff_step: f64,
    /// Maximum number of outer iterations.
    pub max_iter: usize,
    /// Maximum number of objective/residual evaluations (including Jacobian probes).
    pub max_evals: usize,
    /// Stop when the infinity norm of the projected gradient `||g_proj||_inf <= grad_tol`.
    pub grad_tol: f64,
    /// Stop when the normalised trust-region radius or step norm falls to `<= step_tol`.
    pub step_tol: f64,
}

impl BoundedLmOptions {
    /// Default settings for double-precision forward pRF fits of dimension `n`.
    pub fn for_double(n: usize) -> Self {
        Self {
            diff_step: 1e-4,
            max_iter: 100,
            max_evals: 200 * n.max(1),
            grad_tol: 1e-6,
            step_tol: 1e-5,
        }
    }

    /// Default settings for MATLAB single-precision forward pRF fits of dimension `n`.
    pub fn for_single(n: usize) -> Self {
        Self {
            diff_step: 1e-2,
            max_iter: 100,
            max_evals: 200 * n.max(1),
            grad_tol: 1e-4,
            step_tol: 1e-3,
        }
    }
}

/// Reason [`bounded_lm`] terminated.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BoundedLmStatus {
    ConvergedGradient,
    SmallStep,
    MaxIterations,
    MaxEvaluations,
    InvalidSeed,
    ZeroDimension,
}

/// Result of [`bounded_lm`].
#[derive(Debug, Clone, PartialEq)]
pub struct BoundedLmResult {
    pub x: Vec<f64>,
    pub fval: f64,
    pub iterations: usize,
    pub func_count: usize,
    pub status: BoundedLmStatus,
}

fn project(x: &[f64], lower: &[f64], upper: &[f64]) -> Vec<f64> {
    x.iter()
        .zip(lower)
        .zip(upper)
        .map(|((&v, &lo), &hi)| {
            if !v.is_finite() {
                if lo.is_finite() && hi.is_finite() {
                    0.5 * (lo + hi)
                } else if lo.is_finite() {
                    lo
                } else if hi.is_finite() {
                    hi
                } else {
                    0.0
                }
            } else {
                v.clamp(lo, hi)
            }
        })
        .collect()
}

fn clamp_norm(z: &[f64], lz: &[f64], uz: &[f64]) -> Vec<f64> {
    z.iter().zip(lz).zip(uz).map(|((&v, &lo), &hi)| v.clamp(lo, hi)).collect()
}

fn to_physical(z: &[f64], scales: &[f64], lower: &[f64], upper: &[f64]) -> Vec<f64> {
    z.iter()
        .zip(scales)
        .zip(lower)
        .zip(upper)
        .map(|(((&zi, &si), &lo), &hi)| (zi * si).clamp(lo, hi))
        .collect()
}

fn dot(a: &[f64], b: &[f64]) -> f64 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

fn norm2(a: &[f64]) -> f64 {
    dot(a, a).sqrt()
}

/// Solves `min ||A x - b||_2` for an `rows x cols` (`rows >= cols`) column-major matrix `a`
/// via Householder QR factorization. Returns `None` if a diagonal pivot is degenerate.
fn solve_householder_qr(rows: usize, cols: usize, a_cols: &[Vec<f64>], rhs: &[f64]) -> Option<Vec<f64>> {
    if cols == 0 {
        return Some(Vec::new());
    }
    debug_assert_eq!(a_cols.len(), cols);
    debug_assert_eq!(rhs.len(), rows);
    let mut r: Vec<Vec<f64>> = a_cols.to_vec();
    let mut b: Vec<f64> = rhs.to_vec();

    for k in 0..cols {
        let mut ssq = 0.0;
        for row in k..rows {
            let v = r[k][row];
            ssq += v * v;
        }
        let norm = ssq.sqrt();
        if !norm.is_finite() || norm <= 1e-30 {
            return None;
        }
        let x0 = r[k][k];
        let alpha = if x0 >= 0.0 { -norm } else { norm };
        let v0 = x0 - alpha;
        let mut v_norm_sq = v0 * v0;
        for row in (k + 1)..rows {
            let v = r[k][row];
            v_norm_sq += v * v;
        }
        if v_norm_sq <= 1e-60 {
            continue;
        }
        let beta = 2.0 / v_norm_sq;
        r[k][k] = alpha;
        for col in (k + 1)..cols {
            let mut d = v0 * r[col][k];
            for row in (k + 1)..rows {
                d += r[k][row] * r[col][row];
            }
            let factor = beta * d;
            r[col][k] -= factor * v0;
            for row in (k + 1)..rows {
                r[col][row] -= factor * r[k][row];
            }
        }
        let mut db = v0 * b[k];
        for row in (k + 1)..rows {
            db += r[k][row] * b[row];
        }
        let factor = beta * db;
        b[k] -= factor * v0;
        for row in (k + 1)..rows {
            b[row] -= factor * r[k][row];
        }
    }

    let mut x = vec![0.0; cols];
    for k in (0..cols).rev() {
        let mut sum = b[k];
        for j in (k + 1)..cols {
            sum -= r[j][k] * x[j];
        }
        let diag = r[k][k];
        if !diag.is_finite() || diag.abs() <= 1e-30 {
            return None;
        }
        x[k] = sum / diag;
        if !x[k].is_finite() {
            return None;
        }
    }
    Some(x)
}

/// Scales `candidate` so `||candidate||_2 <= radius`, preserving fixed bound coordinates whenever
/// they fit inside the trust-region ball and scaling the whole feasible step otherwise.
fn scale_candidate_to_radius(candidate: &mut [f64], fixed: &[bool], radius: f64) {
    let n = candidate.len();
    let fixed_sq: f64 = (0..n).filter(|&j| fixed[j]).map(|j| candidate[j] * candidate[j]).sum();
    let free_sq: f64 = (0..n).filter(|&j| !fixed[j]).map(|j| candidate[j] * candidate[j]).sum();
    let cand_sq = fixed_sq + free_sq;
    let rad_sq = radius * radius;
    if cand_sq > rad_sq && cand_sq > 0.0 {
        if fixed_sq < rad_sq && free_sq > 0.0 {
            let free_factor = ((rad_sq - fixed_sq) / free_sq).sqrt();
            for j in 0..n {
                if !fixed[j] {
                    candidate[j] *= free_factor;
                }
            }
        } else {
            // Fixed displacements alone meet/exceed radius; shrinking the entire feasible step
            // preserves box feasibility by convexity and stays within the trust-region ball.
            let factor = radius / cand_sq.sqrt();
            for val in candidate.iter_mut() {
                *val *= factor;
            }
        }
    }
}

/// Computes an active-set box-constrained damped Gauss-Newton step `dz` in normalised coordinates.
#[allow(clippy::too_many_arguments)]
fn solve_active_set_step(
    z: &[f64],
    lz: &[f64],
    uz: &[f64],
    jac: &[Vec<f64>],
    res: &[f64],
    col_scales: &[f64],
    lambda: f64,
    radius: f64,
) -> Option<Vec<f64>> {
    let n = z.len();
    let m = res.len();
    let sqrt_lam = lambda.sqrt();
    let mut fixed = vec![false; n];
    let mut dz = vec![0.0; n];

    // Pre-fix variables already at a bound whose steepest-descent direction points strictly outward.
    for j in 0..n {
        let gj = dot(&jac[j], res);
        let at_lo = lz[j].is_finite() && z[j] <= lz[j] + 1e-12;
        let at_hi = uz[j].is_finite() && z[j] >= uz[j] - 1e-12;
        if (at_lo && gj >= 0.0) || (at_hi && gj <= 0.0) || (lz[j].is_finite() && uz[j].is_finite() && uz[j] - lz[j] <= 1e-12) {
            fixed[j] = true;
            dz[j] = 0.0;
        }
    }

    for _pass in 0..=n {
        let free: Vec<usize> = (0..n).filter(|&j| !fixed[j]).collect();
        if free.is_empty() {
            return Some(dz);
        }
        let k = free.len();
        let rows = m + k;
        let mut rhs = vec![0.0; rows];
        for r in 0..m {
            let mut val = -res[r];
            for j in 0..n {
                if fixed[j] && dz[j] != 0.0 {
                    val -= jac[j][r] * dz[j];
                }
            }
            rhs[r] = val;
        }
        let mut a_cols: Vec<Vec<f64>> = Vec::with_capacity(k);
        for (col_idx, &j) in free.iter().enumerate() {
            let mut col = vec![0.0; rows];
            col[..m].copy_from_slice(&jac[j]);
            col[m + col_idx] = sqrt_lam * col_scales[j];
            a_cols.push(col);
        }
        let sub = solve_householder_qr(rows, k, &a_cols, &rhs)?;

        let mut candidate = dz.clone();
        for (&j, &s) in free.iter().zip(&sub) {
            candidate[j] = s;
        }
        // Enforce trust-region ball ||candidate||_2 <= radius in normalised coordinates
        // before checking bound hits, accounting for coordinates already fixed on bounds.
        scale_candidate_to_radius(&mut candidate, &fixed, radius);

        // Check if any free variable exceeds its box bound; if so, clamp and fix it, then re-solve.
        let mut newly_fixed = false;
        for &j in &free {
            let next = z[j] + candidate[j];
            if lz[j].is_finite() && next < lz[j] {
                fixed[j] = true;
                dz[j] = lz[j] - z[j];
                newly_fixed = true;
            } else if uz[j].is_finite() && next > uz[j] {
                fixed[j] = true;
                dz[j] = uz[j] - z[j];
                newly_fixed = true;
            }
        }
        if !newly_fixed {
            return Some(candidate);
        }
    }
    Some(dz)
}

/// Runs bounded Levenberg-Marquardt on `eval(p) -> Option<(scalar_err, residual_vec)>`.
///
/// `eval` returns `None` when a trial is numerically degenerate (e.g. constant prediction or NaN),
/// or `Some((err, residual))` where `err` is the exact reference objective (used for step
/// acceptance and best-point tracking) and `residual` is the `f64` variable-projection vector
/// whose squared norm approximates `err`.
pub fn bounded_lm<F>(
    mut eval: F,
    seed: &[f64],
    lower: &[f64],
    upper: &[f64],
    scales: &[f64],
    options: &BoundedLmOptions,
) -> BoundedLmResult
where
    F: FnMut(&[f64]) -> Option<(f64, Vec<f64>)>,
{
    let n = seed.len();
    debug_assert_eq!(lower.len(), n);
    debug_assert_eq!(upper.len(), n);
    debug_assert_eq!(scales.len(), n);
    if n == 0 {
        return BoundedLmResult {
            x: Vec::new(),
            fval: f64::NAN,
            iterations: 0,
            func_count: 0,
            status: BoundedLmStatus::ZeroDimension,
        };
    }

    let safe_scales: Vec<f64> = scales.iter().map(|&s| if s.is_finite() && s > 0.0 { s } else { 1.0 }).collect();
    let lz: Vec<f64> = lower.iter().zip(&safe_scales).map(|(&lo, &s)| if lo.is_finite() { lo / s } else { f64::NEG_INFINITY }).collect();
    let uz: Vec<f64> = upper.iter().zip(&safe_scales).map(|(&hi, &s)| if hi.is_finite() { hi / s } else { f64::INFINITY }).collect();

    let p0 = project(seed, lower, upper);
    let mut z: Vec<f64> = p0.iter().zip(&safe_scales).map(|(&p, &s)| p / s).collect();
    z = clamp_norm(&z, &lz, &uz);
    let p0 = to_physical(&z, &safe_scales, lower, upper);

    let mut evals = 1usize;
    let Some((seed_err, seed_res)) = eval(&p0) else {
        return BoundedLmResult {
            x: p0,
            fval: f64::NAN,
            iterations: 0,
            func_count: evals,
            status: BoundedLmStatus::InvalidSeed,
        };
    };
    if !seed_err.is_finite() || seed_res.is_empty() || seed_res.iter().any(|v| !v.is_finite()) {
        return BoundedLmResult {
            x: p0,
            fval: seed_err,
            iterations: 0,
            func_count: evals,
            status: BoundedLmStatus::InvalidSeed,
        };
    }

    let m = seed_res.len();
    let mut cur_err = seed_err;
    let mut cur_res = seed_res;
    let mut best_p = p0;
    let mut best_err = cur_err;
    let mut best_z = z.clone();
    let mut best_res = cur_res.clone();

    let mut radius = 1.0_f64;
    let mut lambda = 1e-3_f64;
    let mut iterations = 0usize;
    let mut status = BoundedLmStatus::MaxIterations;

    let mut try_eval = |z_cand: &[f64], evals: &mut usize, best_p: &mut Vec<f64>, best_z: &mut Vec<f64>, best_err: &mut f64, best_res: &mut Vec<f64>| -> Option<(f64, Vec<f64>)> {
        if *evals >= options.max_evals {
            return None;
        }
        *evals += 1;
        let p_cand = to_physical(z_cand, &safe_scales, lower, upper);
        let (err, res) = eval(&p_cand)?;
        if !err.is_finite() || res.len() != m || res.iter().any(|v| !v.is_finite()) {
            return None;
        }
        if err < *best_err {
            *best_err = err;
            *best_p = p_cand;
            *best_z = z_cand.to_vec();
            *best_res = res.clone();
        }
        Some((err, res))
    };

    while iterations < options.max_iter {
        if evals >= options.max_evals {
            status = BoundedLmStatus::MaxEvaluations;
            break;
        }

        // Build finite-difference Jacobian in normalised coordinates (centred in interior,
        // inward at bounds, with 4h and 16h fallback on numerically flat columns).
        let mut jac = vec![vec![0.0; m]; n];
        let mut out_of_evals = false;
        let base_h = options.diff_step.max(1e-8);
        for j in 0..n {
            let width = uz[j] - lz[j];
            if width <= 1e-12 {
                continue;
            }
            let max_h = radius.max(base_h).min(0.5 * width.min(1e6));
            let mut computed = false;
            for mult in [1.0_f64, 4.0, 16.0] {
                let h = (base_h * mult).min(max_h);
                if h <= 1e-14 {
                    break;
                }
                let can_plus = !uz[j].is_finite() || z[j] + h <= uz[j];
                let can_minus = !lz[j].is_finite() || z[j] - h >= lz[j];
                let mut col = vec![0.0; m];
                if can_plus && can_minus {
                    let mut zp = z.clone();
                    zp[j] += h;
                    let mut zm = z.clone();
                    zm[j] -= h;
                    let rp = try_eval(&zp, &mut evals, &mut best_p, &mut best_z, &mut best_err, &mut best_res);
                    if evals >= options.max_evals && rp.is_none() {
                        out_of_evals = true;
                        break;
                    }
                    let rm = try_eval(&zm, &mut evals, &mut best_p, &mut best_z, &mut best_err, &mut best_res);
                    if evals >= options.max_evals && rm.is_none() {
                        out_of_evals = true;
                        break;
                    }
                    match (rp, rm) {
                        (Some((_, vp)), Some((_, vm))) => {
                            let inv = 1.0 / (2.0 * h);
                            for r in 0..m {
                                col[r] = (vp[r] - vm[r]) * inv;
                            }
                            computed = true;
                        }
                        (Some((_, vp)), None) => {
                            let inv = 1.0 / h;
                            for r in 0..m {
                                col[r] = (vp[r] - cur_res[r]) * inv;
                            }
                            computed = true;
                        }
                        (None, Some((_, vm))) => {
                            let inv = 1.0 / h;
                            for r in 0..m {
                                col[r] = (cur_res[r] - vm[r]) * inv;
                            }
                            computed = true;
                        }
                        (None, None) => {}
                    }
                } else if can_plus {
                    let mut zp = z.clone();
                    zp[j] += h;
                    let rp = try_eval(&zp, &mut evals, &mut best_p, &mut best_z, &mut best_err, &mut best_res);
                    if let Some((_, vp)) = rp {
                        let inv = 1.0 / h;
                        for r in 0..m {
                            col[r] = (vp[r] - cur_res[r]) * inv;
                        }
                        computed = true;
                    } else if evals >= options.max_evals {
                        out_of_evals = true;
                        break;
                    }
                } else if can_minus {
                    let mut zm = z.clone();
                    zm[j] -= h;
                    let rm = try_eval(&zm, &mut evals, &mut best_p, &mut best_z, &mut best_err, &mut best_res);
                    if let Some((_, vm)) = rm {
                        let inv = 1.0 / h;
                        for r in 0..m {
                            col[r] = (cur_res[r] - vm[r]) * inv;
                        }
                        computed = true;
                    } else if evals >= options.max_evals {
                        out_of_evals = true;
                        break;
                    }
                }
                if computed {
                    let col_norm = norm2(&col);
                    jac[j] = col;
                    if col_norm > 1e-12 || h >= max_h {
                        break;
                    }
                }
            }
            if out_of_evals {
                break;
            }
        }
        if out_of_evals {
            status = BoundedLmStatus::MaxEvaluations;
            break;
        }

        // Gradient of 0.5 * ||e||^2 is J^T e; projected gradient checks stationarity at bounds.
        let mut grad = vec![0.0; n];
        let mut proj_grad_inf = 0.0_f64;
        for j in 0..n {
            let gj = dot(&jac[j], &cur_res);
            grad[j] = gj;
            let at_lo = lz[j].is_finite() && z[j] <= lz[j] + 1e-12;
            let at_hi = uz[j].is_finite() && z[j] >= uz[j] - 1e-12;
            let pg = if (at_lo && gj > 0.0) || (at_hi && gj < 0.0) { 0.0 } else { gj.abs() };
            if pg > proj_grad_inf {
                proj_grad_inf = pg;
            }
        }
        if proj_grad_inf <= options.grad_tol {
            // If a finite-difference probe already improved on cur_err, step to it first.
            if best_err < cur_err {
                z = best_z.clone();
                cur_err = best_err;
                cur_res = best_res.clone();
                iterations += 1;
                continue;
            }
            status = BoundedLmStatus::ConvergedGradient;
            break;
        }

        let col_scales: Vec<f64> = jac.iter().map(|col| norm2(col).max(1e-3)).collect();
        let mut accepted = false;
        let mut small_step = false;

        for _inner in 0..12 {
            if evals >= options.max_evals {
                status = BoundedLmStatus::MaxEvaluations;
                break;
            }
            let Some(dz) = solve_active_set_step(&z, &lz, &uz, &jac, &cur_res, &col_scales, lambda, radius) else {
                lambda = (lambda * 10.0).min(1e12);
                radius *= 0.5;
                if radius <= options.step_tol {
                    small_step = true;
                    break;
                }
                continue;
            };
            let z_trial = clamp_norm(
                &z.iter().zip(&dz).map(|(&zi, &di)| zi + di).collect::<Vec<_>>(),
                &lz,
                &uz,
            );
            let actual_step: Vec<f64> = z_trial.iter().zip(&z).map(|(&zt, &zi)| zt - zi).collect();
            let step_norm = norm2(&actual_step);
            if step_norm <= options.step_tol {
                small_step = true;
                break;
            }

            // Predicted reduction of ||e||^2: -(2 (J^T e)·s + ||J s||^2).
            let mut j_s = vec![0.0; m];
            for j in 0..n {
                let sj = actual_step[j];
                if sj != 0.0 {
                    for r in 0..m {
                        j_s[r] += jac[j][r] * sj;
                    }
                }
            }
            let pred = -(2.0 * dot(&grad, &actual_step) + dot(&j_s, &j_s));
            let trial = try_eval(&z_trial, &mut evals, &mut best_p, &mut best_z, &mut best_err, &mut best_res);
            if let Some((trial_err, trial_res)) = trial {
                let actual = cur_err - trial_err;
                if actual > 0.0 && pred > 0.0 {
                    let ratio = actual / pred;
                    if ratio > 1e-4 {
                        z = z_trial;
                        cur_err = trial_err;
                        cur_res = trial_res;
                        if ratio > 0.75 {
                            lambda = (lambda / 3.0).max(1e-12);
                            if step_norm >= 0.85 * radius {
                                radius = (radius * 2.0).min(100.0);
                            }
                        } else if ratio < 0.25 {
                            lambda = (lambda * 2.0).min(1e12);
                            radius *= 0.5;
                        }
                        accepted = true;
                        break;
                    }
                }
            }
            lambda = (lambda * 4.0).min(1e12);
            radius *= 0.5;
            if radius <= options.step_tol {
                small_step = true;
                break;
            }
        }

        iterations += 1;
        if evals >= options.max_evals {
            status = BoundedLmStatus::MaxEvaluations;
            break;
        }
        if !accepted {
            if best_err < cur_err {
                z = best_z.clone();
                cur_err = best_err;
                cur_res = best_res.clone();
                radius = radius.max(options.diff_step * 4.0);
                lambda = (lambda * 0.5).max(1e-6);
                continue;
            }
            status = if small_step || radius <= options.step_tol {
                BoundedLmStatus::SmallStep
            } else {
                BoundedLmStatus::MaxIterations
            };
            break;
        }
    }

    BoundedLmResult {
        x: best_p,
        fval: best_err,
        iterations,
        func_count: evals,
        status,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rosenbrock_converges_inside_box() {
        let eval = |p: &[f64]| {
            let r0 = 10.0 * (p[1] - p[0] * p[0]);
            let r1 = 1.0 - p[0];
            Some((r0 * r0 + r1 * r1, vec![r0, r1]))
        };
        let res = bounded_lm(eval, &[-1.2, 1.0], &[-5.0, -5.0], &[5.0, 5.0], &[1.0, 1.0], &BoundedLmOptions::for_double(2));
        assert!(res.fval < 1e-10, "res={res:?}");
        assert!((res.x[0] - 1.0).abs() < 1e-5 && (res.x[1] - 1.0).abs() < 1e-5, "{:?}", res.x);
    }

    #[test]
    fn optimum_on_active_bound_stays_feasible() {
        let eval = |p: &[f64]| {
            let r0 = p[0] + 2.0;
            let r1 = p[1] - 5.0;
            Some((r0 * r0 + r1 * r1, vec![r0, r1]))
        };
        let res = bounded_lm(eval, &[1.0, 1.0], &[0.1, 0.0], &[10.0, 3.0], &[1.0, 1.0], &BoundedLmOptions::for_double(2));
        assert!((res.x[0] - 0.1).abs() < 1e-5, "{:?}", res.x);
        assert!((res.x[1] - 3.0).abs() < 1e-5, "{:?}", res.x);
        assert!(res.x[0] >= 0.1 && res.x[1] <= 3.0);
    }

    #[test]
    fn handles_invalid_seed_and_plateaus_without_worsening() {
        let bad = bounded_lm(|_| None, &[0.5], &[0.0], &[1.0], &[1.0], &BoundedLmOptions::for_double(1));
        assert_eq!(bad.status, BoundedLmStatus::InvalidSeed);

        let flat = bounded_lm(|_| Some((0.25, vec![0.5])), &[0.5], &[0.0], &[1.0], &[1.0], &BoundedLmOptions::for_double(1));
        assert_eq!(flat.fval, 0.25);
        assert_eq!(flat.x, vec![0.5]);
    }

    #[test]
    fn active_set_step_respects_trust_region_radius_with_fixed_bounds() {
        // Pass 0 unconstrained solution is dz = [0.9, 0.0] (within radius 1.0), so coordinate 0 hits
        // its upper bound at +0.6 and becomes fixed. Pass 1 then proposes dz[1] = -12.0 on the free
        // coordinate; scaling must leave dz[0] = 0.6 and clamp dz[1] to -0.8 so ||dz||_2 == 1.0.
        let z = [0.0, 0.0];
        let lz = [-50.0, -50.0];
        let uz = [0.6, 50.0];
        let jac = vec![vec![1.0, -40.0], vec![0.0, 1.0]];
        let res = [-0.9, 36.0];
        let col_scales = [1.0, 1.0];
        let dz = solve_active_set_step(&z, &lz, &uz, &jac, &res, &col_scales, 1e-12, 1.0).unwrap();
        assert!((dz[0] - 0.6).abs() < 1e-9, "fixed coordinate stays at bound: {dz:?}");
        assert!(norm2(&dz) <= 1.0 + 1e-12, "step exceeded trust-region radius: norm={} dz={dz:?}", norm2(&dz));
        assert!((dz[1] + 0.8).abs() < 1e-6, "free coordinate uses remaining radius: {dz:?}");
        assert!(z[0] + dz[0] <= uz[0] + 1e-12 && z[1] + dz[1] >= lz[1] - 1e-12);

        // Exercise the fallback branch directly when fixed coordinates alone exceed the radius:
        // both fixed and free entries must be scaled proportionally into the ball.
        let mut over_fixed = vec![0.6, 0.8];
        scale_candidate_to_radius(&mut over_fixed, &[true, false], 0.5);
        assert!(norm2(&over_fixed) <= 0.5 + 1e-12, "fallback exceeded radius: {over_fixed:?}");
        assert!((over_fixed[0] - 0.3).abs() < 1e-12 && (over_fixed[1] - 0.4).abs() < 1e-12, "{over_fixed:?}");
    }
}
