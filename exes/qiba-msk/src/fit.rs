//! Variable-projection 1-D bounded Brent mono-exponential relaxation fitting (`S(t) = S0 * exp(-t / T)`).
//!
//! Because `S0(T) = sum(s_i * e_i) / sum(e_i^2)` has an exact closed form for any candidate
//! relaxation time `T`, the 2-parameter nonlinear least-squares problem collapses to a smooth
//! 1-D bounded minimization over `T` with zero Jacobian/damping tuning. Voxels whose optimum lands
//! on either bound, have non-positive signal, or fall below `min_r2` return `None` (`f32::NAN` in
//! output maps) rather than silently emitting clamped boundary values.

use ndarray::Array3;
use serde::Serialize;

use crate::{QibaError, Result};

const COARSE_GRID_POINTS: usize = 32;
const BRENT_MAX_ITERS: usize = 64;
const BRENT_TOL: f64 = 1e-6;
const DISTINCT_TIME_TOLERANCE_MS: f64 = 1e-6;
const GOLDEN_COMPLEMENT: f64 = 0.381_966_011_250_105_1; // (3 - sqrt(5)) / 2

/// Bounds and goodness-of-fit thresholds for mono-exponential relaxation fitting.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct RelaxationFitConfig {
    /// Strict lower bound on relaxation time `T` in milliseconds.
    pub t_min_ms: f64,
    /// Strict upper bound on relaxation time `T` in milliseconds.
    pub t_max_ms: f64,
    /// Minimum coefficient of determination `R^2` required to accept a voxel fit.
    pub min_r2: f64,
    /// Minimum interior margin (ms) from `t_min_ms` and `t_max_ms`; optima closer than this are
    /// treated as boundary hits and rejected as `NaN` (no silent clamping).
    pub boundary_margin_ms: f64,
}

impl RelaxationFitConfig {
    /// Default QIBA MSK T1rho fit bounds (`[1.0, 200.0] ms`, `R^2 >= 0.70`).
    pub const fn t1rho_default() -> Self {
        Self {
            t_min_ms: 1.0,
            t_max_ms: 200.0,
            min_r2: 0.70,
            boundary_margin_ms: 1e-2,
        }
    }

    /// Default QIBA MSK T2 fit bounds (`[1.0, 150.0] ms`, `R^2 >= 0.70`).
    pub const fn t2_default() -> Self {
        Self {
            t_min_ms: 1.0,
            t_max_ms: 150.0,
            min_r2: 0.70,
            boundary_margin_ms: 1e-2,
        }
    }

    /// Validate that bounds, margin, and `min_r2` are well-formed.
    ///
    /// # Errors
    /// Returns [`QibaError::InvalidFitConfig`] on invalid thresholds.
    pub fn validate(&self) -> Result<()> {
        if !self.t_min_ms.is_finite()
            || !self.t_max_ms.is_finite()
            || self.t_min_ms <= 0.0
            || self.t_max_ms <= self.t_min_ms
        {
            return Err(QibaError::InvalidFitConfig {
                reason: format!(
                    "expected 0 < t_min_ms < t_max_ms, got [{}, {}]",
                    self.t_min_ms, self.t_max_ms
                ),
            });
        }
        if !self.boundary_margin_ms.is_finite()
            || self.boundary_margin_ms <= 0.0
            || self.boundary_margin_ms * 2.0 >= (self.t_max_ms - self.t_min_ms)
        {
            return Err(QibaError::InvalidFitConfig {
                reason: format!(
                    "invalid boundary_margin_ms={} for [{}, {}]",
                    self.boundary_margin_ms, self.t_min_ms, self.t_max_ms
                ),
            });
        }
        if !self.min_r2.is_finite() || !(0.0..=1.0).contains(&self.min_r2) {
            return Err(QibaError::InvalidFitConfig {
                reason: format!("min_r2 must be in [0, 1], got {}", self.min_r2),
            });
        }
        Ok(())
    }
}

/// Fitted mono-exponential parameters for one valid ROI voxel.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct VoxelFitResult {
    /// Fitted relaxation time (`T1rho` or `T2`) in milliseconds.
    pub t_ms: f32,
    /// Fitted equilibrium signal amplitude `S0` in Philips FP signal units.
    pub s0: f32,
    /// Coefficient of determination `R^2` (`1 - SSE / SST`).
    pub r2: f32,
}

/// Full 3D relaxation fitting output on the MAPSS grid (`(columns, rows, slices)`).
#[derive(Debug, Clone)]
pub struct RelaxationMapResult {
    /// Fitted `T` map in milliseconds (`f32::NAN` outside ROI or on rejected fits).
    pub t_map_ms: Array3<f32>,
    /// Fitted `S0` map in FP units (`f32::NAN` outside ROI or on rejected fits).
    pub s0_map: Array3<f32>,
    /// Goodness-of-fit `R^2` map (`f32::NAN` outside ROI or on rejected fits).
    pub r2_map: Array3<f32>,
    /// Total positive ROI voxels attempted.
    pub roi_voxels: usize,
    /// Voxels passing positive-signal, strict-interior, and `R^2` gates.
    pub valid_fit_voxels: usize,
}

/// Fit `S(t) = S0 * exp(-t / T)` at one voxel using variable projection + bounded 1-D Brent search.
///
/// Returns `None` if `cfg` is invalid, fewer than 3 distinct timing points are supplied, any
/// signal is non-positive/non-finite, the optimum lands on a boundary (no silent clamping),
/// `S0 <= 0`, or `R^2 < cfg.min_r2`.
pub fn fit_monoexponential_voxel(
    times_ms: &[f64],
    signals: &[f64],
    cfg: &RelaxationFitConfig,
) -> Option<VoxelFitResult> {
    cfg.validate().ok()?;
    if times_ms.len() < 3 || times_ms.len() != signals.len() {
        return None;
    }
    if !times_ms.iter().all(|t| t.is_finite() && *t >= 0.0)
        || !signals.iter().all(|s| s.is_finite() && *s > 0.0)
    {
        return None;
    }
    if count_distinct_times(times_ms) < 3 {
        return None;
    }

    let mean_s = signals.iter().sum::<f64>() / (signals.len() as f64);
    let sst: f64 = signals.iter().map(|s| (s - mean_s).powi(2)).sum();
    if !sst.is_finite() || sst <= 0.0 {
        return None;
    }

    // Build log-spaced coarse grid plus optional weighted log-linear seed so global minimum is
    // reliably bracketed across 2+ orders of magnitude in T.
    let log_min = cfg.t_min_ms.ln();
    let log_max = cfg.t_max_ms.ln();
    let mut grid = Vec::with_capacity(COARSE_GRID_POINTS + 1);
    for idx in 0..COARSE_GRID_POINTS {
        let frac = (idx as f64) / ((COARSE_GRID_POINTS - 1) as f64);
        grid.push((log_min + frac * (log_max - log_min)).exp());
    }
    if let Some(seed_t) = weighted_log_linear_seed(times_ms, signals) {
        if seed_t > cfg.t_min_ms && seed_t < cfg.t_max_ms {
            grid.push(seed_t);
            grid.sort_by(f64::total_cmp);
        }
    }

    let mut best_idx = 0usize;
    let mut best_sse = f64::INFINITY;
    for (idx, &t_cand) in grid.iter().enumerate() {
        let sse = varproj_sse(times_ms, signals, t_cand);
        if sse < best_sse {
            best_sse = sse;
            best_idx = idx;
        }
    }
    if !best_sse.is_finite() {
        return None;
    }

    let left = grid[best_idx.saturating_sub(1)];
    let right = grid[(best_idx + 1).min(grid.len() - 1)];
    let (t_opt, sse_opt) = brent_minimize(left, right, |t| varproj_sse(times_ms, signals, t));

    // Reject boundary hits instead of emitting silently clamped boundary values.
    if !t_opt.is_finite()
        || t_opt <= cfg.t_min_ms + cfg.boundary_margin_ms
        || t_opt >= cfg.t_max_ms - cfg.boundary_margin_ms
    {
        return None;
    }

    let s0 = optimal_s0(times_ms, signals, t_opt)?;
    let r2 = 1.0 - (sse_opt / sst);
    if !r2.is_finite() || r2 < cfg.min_r2 {
        return None;
    }

    Some(VoxelFitResult {
        t_ms: t_opt as f32,
        s0: s0 as f32,
        r2: r2 as f32,
    })
}

/// Fit mono-exponential relaxation maps across every positive voxel of `roi_labels`.
///
/// # Errors
/// Returns [`QibaError::InvalidFitConfig`] or [`QibaError::DimensionMismatch`].
pub fn fit_relaxation_volume(
    times_ms: &[f64],
    volumes: &[Array3<f32>],
    roi_labels: &Array3<u16>,
    cfg: &RelaxationFitConfig,
) -> Result<RelaxationMapResult> {
    cfg.validate()?;
    if times_ms.len() < 3 {
        return Err(QibaError::InvalidFitConfig {
            reason: format!(
                "mono-exponential fit requires at least 3 contrast times, got {}",
                times_ms.len()
            ),
        });
    }
    if times_ms.len() != volumes.len() {
        return Err(QibaError::DimensionMismatch {
            reason: format!(
                "times_ms length ({}) does not match volumes length ({})",
                times_ms.len(),
                volumes.len()
            ),
        });
    }
    if !times_ms.iter().all(|t| t.is_finite() && *t >= 0.0) {
        return Err(QibaError::InvalidFitConfig {
            reason: "times_ms must contain finite non-negative values".to_string(),
        });
    }
    let distinct_times = count_distinct_times(times_ms);
    if distinct_times < 3 {
        return Err(QibaError::InvalidFitConfig {
            reason: format!(
                "mono-exponential fit requires at least 3 distinct contrast times, got {distinct_times}"
            ),
        });
    }
    let shape = roi_labels.dim();
    for (idx, vol) in volumes.iter().enumerate() {
        if vol.dim() != shape {
            return Err(QibaError::DimensionMismatch {
                reason: format!(
                    "contrast volume {idx} shape {:?} does not match ROI label shape {:?}",
                    vol.dim(),
                    shape
                ),
            });
        }
    }

    let mut t_map_ms = Array3::from_elem(shape, f32::NAN);
    let mut s0_map = Array3::from_elem(shape, f32::NAN);
    let mut r2_map = Array3::from_elem(shape, f32::NAN);
    let mut roi_voxels = 0usize;
    let mut valid_fit_voxels = 0usize;
    let mut signal_buf = vec![0.0_f64; volumes.len()];

    let (nx, ny, nz) = shape;
    for k in 0..nz {
        for r in 0..ny {
            for c in 0..nx {
                if roi_labels[[c, r, k]] == 0 {
                    continue;
                }
                roi_voxels += 1;
                for (i, vol) in volumes.iter().enumerate() {
                    signal_buf[i] = f64::from(vol[[c, r, k]]);
                }
                if let Some(fit) = fit_monoexponential_voxel(times_ms, &signal_buf, cfg) {
                    t_map_ms[[c, r, k]] = fit.t_ms;
                    s0_map[[c, r, k]] = fit.s0;
                    r2_map[[c, r, k]] = fit.r2;
                    valid_fit_voxels += 1;
                }
            }
        }
    }

    Ok(RelaxationMapResult {
        t_map_ms,
        s0_map,
        r2_map,
        roi_voxels,
        valid_fit_voxels,
    })
}

fn count_distinct_times(times_ms: &[f64]) -> usize {
    let mut sorted: Vec<f64> = times_ms.to_vec();
    sorted.sort_by(f64::total_cmp);
    let mut count = 0usize;
    let mut prev: Option<f64> = None;
    for t in sorted {
        if prev.is_none_or(|p| (t - p).abs() > DISTINCT_TIME_TOLERANCE_MS) {
            count += 1;
            prev = Some(t);
        }
    }
    count
}

fn optimal_s0(times_ms: &[f64], signals: &[f64], t_ms: f64) -> Option<f64> {
    if !t_ms.is_finite() || t_ms <= 0.0 {
        return None;
    }
    let mut num = 0.0_f64;
    let mut den = 0.0_f64;
    for (&t, &s) in times_ms.iter().zip(signals.iter()) {
        let e = (-t / t_ms).exp();
        num += s * e;
        den += e * e;
    }
    if !den.is_finite() || den <= 0.0 {
        return None;
    }
    let s0 = num / den;
    (s0.is_finite() && s0 > 0.0).then_some(s0)
}

fn varproj_sse(times_ms: &[f64], signals: &[f64], t_ms: f64) -> f64 {
    let Some(s0) = optimal_s0(times_ms, signals, t_ms) else {
        return f64::INFINITY;
    };
    let mut sse = 0.0_f64;
    for (&t, &s) in times_ms.iter().zip(signals.iter()) {
        let pred = s0 * (-t / t_ms).exp();
        let diff = s - pred;
        sse += diff * diff;
    }
    if sse.is_finite() {
        sse
    } else {
        f64::INFINITY
    }
}

/// Signal-squared-weighted log-linear regression seed for `ln(S) = ln(S0) - t / T`.
fn weighted_log_linear_seed(times_ms: &[f64], signals: &[f64]) -> Option<f64> {
    let mut sw = 0.0_f64;
    let mut swt = 0.0_f64;
    let mut swy = 0.0_f64;
    let mut swtt = 0.0_f64;
    let mut swty = 0.0_f64;
    for (&t, &s) in times_ms.iter().zip(signals.iter()) {
        let w = s * s;
        let y = s.ln();
        sw += w;
        swt += w * t;
        swy += w * y;
        swtt += w * t * t;
        swty += w * t * y;
    }
    let denom = sw * swtt - swt * swt;
    if !denom.is_finite() || denom.abs() <= 1e-18 {
        return None;
    }
    let slope = (sw * swty - swt * swy) / denom;
    if !slope.is_finite() || slope >= 0.0 {
        return None;
    }
    let t_est = -1.0 / slope;
    t_est.is_finite().then_some(t_est)
}

/// Standard bounded 1-D Brent's minimization (parabolic interpolation with golden-section fallback).
fn brent_minimize<F: Fn(f64) -> f64>(ax: f64, bx: f64, f: F) -> (f64, f64) {
    let mut a = ax.min(bx);
    let mut b = ax.max(bx);
    let mut x = a + GOLDEN_COMPLEMENT * (b - a);
    let mut w = x;
    let mut v = x;
    let mut fx = f(x);
    let mut fw = fx;
    let mut fv = fx;
    let mut d = 0.0_f64;
    let mut e = 0.0_f64;

    for _ in 0..BRENT_MAX_ITERS {
        let xm = 0.5 * (a + b);
        let tol1 = BRENT_TOL * x.abs() + 1e-10;
        let tol2 = 2.0 * tol1;
        if (x - xm).abs() <= tol2 - 0.5 * (b - a) {
            break;
        }

        let mut use_golden = true;
        if e.abs() > tol1 {
            let r = (x - w) * (fx - fv);
            let mut q = (x - v) * (fx - fw);
            let mut p = (x - v) * q - (x - w) * r;
            q = 2.0 * (q - r);
            if q > 0.0 {
                p = -p;
            }
            q = q.abs();
            let etemp = e;
            e = d;
            if p.abs() < (0.5 * q * etemp).abs() && p > q * (a - x) && p < q * (b - x) {
                d = p / q;
                let u = x + d;
                if (u - a) < tol2 || (b - u) < tol2 {
                    d = if xm >= x { tol1 } else { -tol1 };
                }
                use_golden = false;
            }
        }
        if use_golden {
            e = if x >= xm { a - x } else { b - x };
            d = GOLDEN_COMPLEMENT * e;
        }

        let u = if d.abs() >= tol1 {
            x + d
        } else if d > 0.0 {
            x + tol1
        } else {
            x - tol1
        };
        let fu = f(u);

        if fu <= fx {
            if u >= x {
                a = x;
            } else {
                b = x;
            }
            v = w;
            fv = fw;
            w = x;
            fw = fx;
            x = u;
            fx = fu;
        } else {
            if u < x {
                a = u;
            } else {
                b = u;
            }
            if fu <= fw || w == x {
                v = w;
                fv = fw;
                w = u;
                fw = fu;
            } else if fu <= fv || v == x || v == w {
                v = u;
                fv = fu;
            }
        }
    }

    (x, fx)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovers_exact_t1rho_and_t2_within_half_millisecond() {
        let tsl = [0.0, 10.0, 40.0, 80.0];
        let true_t1rho = 42.7_f64;
        let s0 = 850.0_f64;
        let signals: Vec<f64> = tsl.iter().map(|&t| s0 * (-t / true_t1rho).exp()).collect();

        let fit = fit_monoexponential_voxel(&tsl, &signals, &RelaxationFitConfig::t1rho_default())
            .expect("synthetic decay should fit cleanly");
        assert!((f64::from(fit.t_ms) - true_t1rho).abs() < 1e-3);
        assert!((f64::from(fit.s0) - s0).abs() < 1e-2);
        assert!(fit.r2 > 0.9999);

        let te = [0.0, 13.7, 27.3, 54.7];
        let true_t2 = 31.4_f64;
        let t2_signals: Vec<f64> = te.iter().map(|&t| 600.0 * (-t / true_t2).exp()).collect();
        let t2_fit =
            fit_monoexponential_voxel(&te, &t2_signals, &RelaxationFitConfig::t2_default())
                .expect("synthetic T2 decay should fit cleanly");
        assert!((f64::from(t2_fit.t_ms) - true_t2).abs() < 1e-3);
    }

    #[test]
    fn rejects_boundary_hits_non_decaying_and_low_r2_voxels_as_none() {
        let cfg = RelaxationFitConfig::t1rho_default();
        let tsl = [0.0_f64, 10.0, 40.0, 80.0];

        // True T = 500 ms exceeds t_max = 200 ms -> boundary hit must return None (never clamp to 200).
        let slow: Vec<f64> = tsl.iter().map(|&t| 500.0 * (-t / 500.0).exp()).collect();
        assert!(fit_monoexponential_voxel(&tsl, &slow, &cfg).is_none());

        // Rising / non-decaying signal -> boundary hit -> None.
        assert!(fit_monoexponential_voxel(&tsl, &[100.0, 120.0, 140.0, 160.0], &cfg).is_none());

        // Zero / negative signal -> None.
        assert!(fit_monoexponential_voxel(&tsl, &[100.0, 50.0, 0.0, 10.0], &cfg).is_none());

        // High-noise oscillatory curve -> fails R^2 >= 0.70 gate -> None.
        assert!(fit_monoexponential_voxel(&tsl, &[100.0, 40.0, 95.0, 35.0], &cfg).is_none());

        // Underdetermined repeated timing [0, 0, 40] (only 2 distinct times) -> None / Err.
        let s0_40 = 500.0 * (-40.0 / 40.0_f64).exp();
        assert!(
            fit_monoexponential_voxel(&[0.0, 0.0, 40.0], &[500.0, 500.0, s0_40], &cfg).is_none()
        );
        let dummy_vols = vec![Array3::from_elem((1, 1, 1), 100.0_f32); 3];
        let dummy_roi = Array3::from_elem((1, 1, 1), 1_u16);
        assert!(fit_relaxation_volume(&[0.0, 0.0, 40.0], &dummy_vols, &dummy_roi, &cfg).is_err());

        // Invalid config (min_r2 = NaN) must be rejected even at the public voxel boundary.
        let mut nan_cfg = cfg;
        nan_cfg.min_r2 = f64::NAN;
        let valid_sig: Vec<f64> = tsl.iter().map(|&t| 500.0 * (-t / 40.0).exp()).collect();
        assert!(fit_monoexponential_voxel(&tsl, &valid_sig, &nan_cfg).is_none());
    }

    #[test]
    fn volume_fit_fits_only_positive_roi_voxels_and_leaves_background_nan() {
        let times = [0.0, 10.0, 40.0, 80.0];
        let volumes: Vec<Array3<f32>> = times
            .iter()
            .map(|&t| Array3::from_elem((3, 3, 2), (500.0 * (-t / 38.5_f64).exp()) as f32))
            .collect();
        let mut roi = Array3::<u16>::zeros((3, 3, 2));
        roi[[1, 1, 0]] = 1;
        roi[[2, 2, 1]] = 2;

        let res = fit_relaxation_volume(
            &times,
            &volumes,
            &roi,
            &RelaxationFitConfig::t1rho_default(),
        )
        .unwrap();
        assert_eq!(res.roi_voxels, 2);
        assert_eq!(res.valid_fit_voxels, 2);
        assert!(res.t_map_ms[[0, 0, 0]].is_nan());
        assert!((res.t_map_ms[[1, 1, 0]] - 38.5).abs() < 0.05);
        assert!((res.t_map_ms[[2, 2, 1]] - 38.5).abs() < 0.05);
    }
}
