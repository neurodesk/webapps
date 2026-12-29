//! QUEST variable-projection time-domain solver with AQSES-style frequency selection,
//! Subtract-QUEST macromolecule background handling, Fisher-information CRLB, and
//! LCModel-compatible water scaling.

use num_complex::Complex64 as C;
use serde_json::{json, Value};
use std::f64::consts::PI;

use crate::background::{
    estimate_background_hsvd, estimate_water_amp_t0, klose_ecc, refit_background_amplitudes,
    remove_water_hlsvd, BackgroundModel,
};
use crate::io::{calibrate_basis_per_proton, parse_basis, parse_raw, resample_basis_fid, BasisSet};
use crate::linalg::{bin_ppm, fft_forward, fft_inverse, fft_unitary, is_contrast_identifiable, nnls, solve_linear, solve_spd, sym_pinv};

/// LCModel unedited water-scaling constants (matching `packages/lcmodel/src/tissue.js`).
const WCONC_DEFAULT: f64 = 35880.0;
const ATTH2O_DEFAULT: f64 = 0.7;

/// Standard metabolite combinations reported alongside individuals (matching LCModel).
const COMBINATIONS: &[(&str, &[&str])] = &[
    ("GPC+PCh", &["GPC", "PCh"]),
    ("NAA+NAAG", &["NAA", "NAAG"]),
    ("Cr+PCr", &["Cr", "PCr"]),
    ("Glu+Gln", &["Glu", "Gln"]),
    ("Glc+Tau", &["Glc", "Tau"]),
];

/// Background handling mode.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BackgroundMode {
    Subtract,
    None,
}

/// Request options for a QUEST time-domain fit.
#[derive(Clone, Debug)]
pub struct QuestOptions {
    pub raw: String,
    pub h2o: Option<String>,
    pub basis: String,
    pub hzpppm: Option<f64>,
    pub deltat: Option<f64>,
    pub ppm_start: f64,
    pub ppm_end: f64,
    pub scale_water: bool,
    pub ecc: bool,
    pub background: BackgroundMode,
    pub truncation_ms: f64,
    pub remove_water: bool,
    pub max_shift_ppm: f64,
    pub max_damp_hz: f64,
}

impl Default for QuestOptions {
    fn default() -> Self {
        Self {
            raw: String::new(),
            h2o: None,
            basis: String::new(),
            hzpppm: None,
            deltat: None,
            ppm_start: 4.0,
            ppm_end: 0.2,
            scale_water: true,
            ecc: true,
            background: BackgroundMode::Subtract,
            truncation_ms: 25.0,
            remove_water: true,
            max_shift_ppm: 0.05,
            max_damp_hz: 5.0,
        }
    }
}

/// Nonlinear parameter state for QUEST.
#[derive(Clone, Debug)]
struct NonlinearState {
    phi0: f64,
    /// First-order (linear) phase in radians per ppm around 2.01 ppm (dead-time / begin-time shift).
    phi1: f64,
    df_c: f64,
    d_c: f64,
    g_c: f64,
    delta_f: Vec<f64>,
    delta_d: Vec<f64>,
}

/// Frequency-domain window bins sorted in descending ppm (matching LCModel `.COORD`).
struct FitWindow {
    bins: Vec<usize>,
    ppm: Vec<f64>,
    usable_len: usize,
    dt: f64,
    hzpppm: f64,
}

fn build_fit_window(n: usize, usable_len: usize, dt: f64, hzpppm: f64, ppm_start: f64, ppm_end: f64) -> Result<FitWindow, String> {
    if !(ppm_start > ppm_end) {
        return Err(format!("Fit range must have ppmStart ({ppm_start}) > ppmEnd ({ppm_end})."));
    }
    let mut pairs: Vec<(f64, usize)> = (0..n)
        .map(|k| (bin_ppm(k, n, dt, hzpppm, 4.65), k))
        .filter(|&(p, _)| p <= ppm_start && p >= ppm_end)
        .collect();
    if pairs.len() < 16 {
        return Err(format!(
            "Too few frequency bins ({}) inside {ppm_start}..{ppm_end} ppm.",
            pairs.len()
        ));
    }
    // Descending ppm order (4.0 -> 0.2).
    pairs.sort_by(|a, b| b.0.total_cmp(&a.0));
    let ppm = pairs.iter().map(|&(p, _)| p).collect();
    let bins = pairs.iter().map(|&(_, k)| k).collect();
    Ok(FitWindow { bins, ppm, usable_len: usable_len.min(n), dt, hzpppm })
}

/// Apply acquisition linear phase `phi1` (rad/ppm around 2.01 ppm), time-domain truncation
/// (`0..n0` and zero-fill mask `usable_len..n`), unitary FFT, and frequency mask `window.bins`,
/// returning real-stacked vector `[Re(z_0..z_B-1), Im(z_0..z_B-1)]`.
/// When `n0 > 0 && phi1 != 0`, `phi1` is applied to the full un-truncated FID BEFORE zeroing `0..n0`
/// so Stage-1 truncation commutes identically with the physical acquisition phase.
fn project_to_window_phased(fid: &[C], n0: usize, window: &FitWindow, phi1: f64) -> Vec<f64> {
    let n = fid.len();
    let mut buf = fid.to_vec();
    let usable = window.usable_len.min(n);
    for v in buf.iter_mut().skip(usable) {
        *v = C::new(0.0, 0.0);
    }
    let b = window.bins.len();
    let mut out = vec![0.0; 2 * b];
    if n0 > 0 && phi1.abs() > 1e-12 {
        fft_forward(&mut buf);
        for k in 0..n {
            let p = bin_ppm(k, n, window.dt, window.hzpppm, 4.65);
            buf[k] *= C::from_polar(1.0, phi1 * (p - 2.01));
        }
        fft_inverse(&mut buf);
        for v in buf.iter_mut().take(n0.min(n)) {
            *v = C::new(0.0, 0.0);
        }
        for v in buf.iter_mut().skip(usable) {
            *v = C::new(0.0, 0.0);
        }
        let spec = fft_unitary(&buf);
        for (i, &k) in window.bins.iter().enumerate() {
            out[i] = spec[k].re;
            out[b + i] = spec[k].im;
        }
        return out;
    }
    for v in buf.iter_mut().take(n0.min(n)) {
        *v = C::new(0.0, 0.0);
    }
    let spec = fft_unitary(&buf);
    if phi1.abs() <= 1e-12 {
        for (i, &k) in window.bins.iter().enumerate() {
            out[i] = spec[k].re;
            out[b + i] = spec[k].im;
        }
    } else {
        for (i, &k) in window.bins.iter().enumerate() {
            let rot = C::from_polar(1.0, phi1 * (window.ppm[i] - 2.01));
            let z = spec[k] * rot;
            out[i] = z.re;
            out[b + i] = z.im;
        }
    }
    out
}

fn project_to_window(fid: &[C], n0: usize, window: &FitWindow) -> Vec<f64> {
    project_to_window_phased(fid, n0, window, 0.0)
}

/// Build the modified time-domain basis signal `b_m(t)` under `state`.
fn eval_basis_fid(
    base_fid: &[C],
    t: &[f64],
    phi0: f64,
    df_hz: f64,
    d_hz: f64,
    g_hz: f64,
) -> Vec<C> {
    let n = base_fid.len();
    let mut out = Vec::with_capacity(n);
    let g_coeff = if g_hz > 0.0 {
        (PI * g_hz).powi(2) / (4.0 * 2.0_f64.ln())
    } else {
        0.0
    };
    let d_coeff = PI * d_hz.max(0.0);
    let w_coeff = 2.0 * PI * df_hz;
    let ph = C::from_polar(1.0, phi0);
    for j in 0..n {
        let tj = t[j];
        let damp = (-d_coeff * tj - g_coeff * tj * tj).exp();
        let rot = C::from_polar(damp, w_coeff * tj) * ph;
        out.push(base_fid[j] * rot);
    }
    out
}

/// Build real-stacked windowed columns `A(state)` and solve `min_{a >= 0} || A a - y_win ||^2`.
/// Returns `(amplitudes, residual_vector, cost)`.
fn solve_varpro(
    basis_fids: &[Vec<C>],
    t: &[f64],
    y_win: &[f64],
    n0: usize,
    window: &FitWindow,
    state: &NonlinearState,
) -> (Vec<f64>, Vec<f64>, f64) {
    let m = basis_fids.len();
    let mut cols_owned: Vec<Vec<f64>> = Vec::with_capacity(m);
    for i in 0..m {
        let d_eff = (state.d_c + state.delta_d[i]).max(0.0);
        let f_eff = state.df_c + state.delta_f[i];
        let mod_fid = eval_basis_fid(&basis_fids[i], t, state.phi0, f_eff, d_eff, state.g_c);
        cols_owned.push(project_to_window_phased(&mod_fid, n0, window, state.phi1));
    }
    let col_refs: Vec<&[f64]> = cols_owned.iter().map(|c| c.as_slice()).collect();
    let amps = nnls(&col_refs, y_win);
    let mut res = y_win.to_vec();
    for i in 0..m {
        let a = amps[i];
        if a > 0.0 {
            let col = &cols_owned[i];
            for r in 0..res.len() {
                res[r] -= a * col[r];
            }
        }
    }
    let cost: f64 = res.iter().map(|v| v * v).sum();
    (amps, res, cost)
}

/// Evaluate exact residual `y_win - A(state) * amps` for fixed `amps` (used in LM Jacobian).
fn eval_residual_fixed(
    basis_fids: &[Vec<C>],
    t: &[f64],
    y_win: &[f64],
    n0: usize,
    window: &FitWindow,
    state: &NonlinearState,
    amps: &[f64],
) -> Vec<f64> {
    let n = t.len();
    let mut sum_fid = vec![C::new(0.0, 0.0); n];
    for i in 0..basis_fids.len() {
        let a = amps[i];
        if a <= 0.0 {
            continue;
        }
        let d_eff = (state.d_c + state.delta_d[i]).max(0.0);
        let f_eff = state.df_c + state.delta_f[i];
        let mod_fid = eval_basis_fid(&basis_fids[i], t, state.phi0, f_eff, d_eff, state.g_c);
        for j in 0..n {
            sum_fid[j] += mod_fid[j] * a;
        }
    }
    let model_win = project_to_window_phased(&sum_fid, n0, window, state.phi1);
    y_win
        .iter()
        .zip(&model_win)
        .map(|(y, m)| *y - *m)
        .collect()
}

/// Rotate real-stacked `[Re(0..B), Im(0..B)]` spectrum vector by angle `theta` (rad).
fn rotate_window_vec(y_win: &[f64], theta: f64) -> Vec<f64> {
    let b = y_win.len() / 2;
    let (s, c) = theta.sin_cos();
    let mut out = vec![0.0; 2 * b];
    for i in 0..b {
        let re = y_win[i];
        let im = y_win[b + i];
        out[i] = c * re - s * im;
        out[b + i] = s * re + c * im;
    }
    out
}

/// Evaluate NNLS cost for a precomputed `phi0 = 0` basis matrix `cols` against `y_rot`.
fn eval_precomputed_varpro_cost(cols: &[Vec<f64>], y_rot: &[f64]) -> f64 {
    let m = cols.len();
    let col_refs: Vec<&[f64]> = cols.iter().map(|c| c.as_slice()).collect();
    let amps = nnls(&col_refs, y_rot);
    let mut res = y_rot.to_vec();
    for i in 0..m {
        let a = amps[i];
        if a > 0.0 {
            let col = &cols[i];
            for r in 0..res.len() {
                res[r] -= a * col[r];
            }
        }
    }
    res.iter().map(|v| v * v).sum()
}

/// Precomputed basis matrices for the 17-point coarse global frequency grid at `phi0 = 0`.
#[derive(Clone)]
struct CoarseGridCache {
    n0: usize,
    usable_len: usize,
    bins: Vec<usize>,
    init_d: f64,
    shifts: Vec<(f64, Vec<Vec<f64>>)>,
}

fn build_coarse_grid(
    basis_fids: &[Vec<C>],
    t: &[f64],
    n0: usize,
    window: &FitWindow,
    hzpppm: f64,
    base_lw_hz: f64,
) -> CoarseGridCache {
    let m = basis_fids.len();
    let max_shift_hz = 0.16 * hzpppm;
    let steps = 17usize;
    let init_d = (4.0_f64).max(base_lw_hz * 0.5);
    let mut shifts = Vec::with_capacity(steps);
    for s in 0..steps {
        let frac = -1.0 + 2.0 * (s as f64) / ((steps - 1) as f64);
        let df_c = frac * max_shift_hz;
        let mut cols = Vec::with_capacity(m);
        for fid in basis_fids {
            let mod_fid = eval_basis_fid(fid, t, 0.0, df_c, init_d, 0.0);
            cols.push(project_to_window_phased(&mod_fid, n0, window, 0.0));
        }
        shifts.push((df_c, cols));
    }
    CoarseGridCache {
        n0,
        usable_len: window.usable_len,
        bins: window.bins.clone(),
        init_d,
        shifts,
    }
}

fn coarse_global_init_from_cache(cache: &CoarseGridCache, m: usize, y_win: &[f64]) -> NonlinearState {
    // Rotate y_win by -phi0 for each of the 8 phase angles; mathematically
    // identical to rotating every basis column by +phi0 (8x fewer FFTs, or 0 FFTs when cached!).
    let y_rots: Vec<(f64, Vec<f64>)> = (0..8)
        .map(|p| {
            let phi0 = -PI + (p as f64) * (PI / 4.0);
            (phi0, rotate_window_vec(y_win, -phi0))
        })
        .collect();
    let mut best_cost = f64::INFINITY;
    let mut best_phi0 = 0.0;
    let mut best_df = 0.0;
    for (df_c, cols) in &cache.shifts {
        for (phi0, y_rot) in &y_rots {
            let cost = eval_precomputed_varpro_cost(cols, y_rot);
            if cost < best_cost {
                best_cost = cost;
                best_phi0 = *phi0;
                best_df = *df_c;
            }
        }
    }
    NonlinearState {
        phi0: best_phi0,
        phi1: 0.0,
        df_c: best_df,
        d_c: cache.init_d,
        g_c: 0.0,
        delta_f: vec![0.0; m],
        delta_d: vec![0.0; m],
    }
}

/// Coarse global grid search over frequency shift `df_c` and zero-order phase `phi0`
/// (with moderate initial Lorentzian linewidth) to guarantee global convergence even for
/// shifted or phase-inverted spectra.
fn coarse_global_init(
    basis_fids: &[Vec<C>],
    t: &[f64],
    y_win: &[f64],
    n0: usize,
    window: &FitWindow,
    hzpppm: f64,
    base_lw_hz: f64,
) -> NonlinearState {
    let cache = build_coarse_grid(basis_fids, t, n0, window, hzpppm, base_lw_hz);
    coarse_global_init_from_cache(&cache, basis_fids.len(), y_win)
}

fn wrap_angle(mut a: f64) -> f64 {
    while a > PI {
        a -= 2.0 * PI;
    }
    while a < -PI {
        a += 2.0 * PI;
    }
    a
}

/// Bounded Levenberg-Marquardt optimization over global `(phi0, phi1, df_c, d_c, g_c)` using
/// Variable Projection (exact inner NNLS at every evaluation).
fn optimize_global(
    basis_fids: &[Vec<C>],
    t: &[f64],
    y_win: &[f64],
    n0: usize,
    window: &FitWindow,
    hzpppm: f64,
    mut state: NonlinearState,
    max_iter: usize,
) -> (NonlinearState, Vec<f64>, f64, bool, usize) {
    let max_shift_hz = 0.25 * hzpppm;
    let max_d_hz = (45.0_f64).max(0.25 * hzpppm);
    let max_g_hz = (35.0_f64).max(0.20 * hzpppm);
    let max_phi1 = 15.0 * PI / 180.0; // ±15 deg/ppm linear phase bound

    let clamp_global = |st: &mut NonlinearState| {
        st.phi0 = wrap_angle(st.phi0);
        st.phi1 = st.phi1.clamp(-max_phi1, max_phi1);
        st.df_c = st.df_c.clamp(-max_shift_hz, max_shift_hz);
        st.d_c = st.d_c.clamp(0.0, max_d_hz);
        st.g_c = st.g_c.clamp(0.0, max_g_hz);
    };
    clamp_global(&mut state);

    let (mut amps, mut res, mut cost) = solve_varpro(basis_fids, t, y_win, n0, window, &state);
    let mut lambda = 1e-2_f64;
    let mut converged = false;
    let mut iters = 0usize;
    let rows = y_win.len();
    const NP: usize = 5;
    let eps = [1e-4, 1e-4, 1e-3 * (hzpppm / 127.7).max(0.5), 1e-3, 1e-3];

    for iter in 0..max_iter {
        iters = iter + 1;
        let mut jac = vec![vec![0.0; rows]; NP];
        for p in 0..NP {
            let mut st_p = state.clone();
            let h = eps[p];
            match p {
                0 => st_p.phi0 += h,
                1 => st_p.phi1 += h,
                2 => st_p.df_c += h,
                3 => st_p.d_c += h,
                // Gaussian damping depends on width squared. Differentiate in
                // Hz² so the column remains identifiable at zero width.
                4 => st_p.g_c = (state.g_c.powi(2) + h).sqrt(),
                _ => unreachable!(),
            }
            let r_p = eval_residual_fixed(basis_fids, t, y_win, n0, window, &st_p, &amps);
            for k in 0..rows {
                jac[p][k] = -(r_p[k] - res[k]) / h;
            }
        }
        let mut jtj = [0.0; NP * NP];
        let mut jtr = [0.0; NP];
        for i in 0..NP {
            let mut dot_r = 0.0;
            for k in 0..rows {
                dot_r += jac[i][k] * res[k];
            }
            jtr[i] = dot_r;
            for j in i..NP {
                let mut dot = 0.0;
                for k in 0..rows {
                    dot += jac[i][k] * jac[j][k];
                }
                jtj[i * NP + j] = dot;
                jtj[j * NP + i] = dot;
            }
        }

        let at_lo = [
            false,
            state.phi1 <= -max_phi1 + 1e-12,
            state.df_c <= -max_shift_hz + 1e-12,
            state.d_c <= 1e-12,
            state.g_c <= 1e-12,
        ];
        let at_hi = [
            false,
            state.phi1 >= max_phi1 - 1e-12,
            state.df_c >= max_shift_hz - 1e-12,
            state.d_c >= max_d_hz - 1e-12,
            state.g_c >= max_g_hz - 1e-12,
        ];
        // Solve on the free variables. Clipping an outward step after the
        // solve leaves correlated parameters compensating for a move that
        // never happens (especially Lorentzian vs Gaussian broadening).
        for i in 0..NP {
            if (at_lo[i] && jtr[i] <= 0.0) || (at_hi[i] && jtr[i] >= 0.0) {
                for j in 0..NP {
                    jtj[i * NP + j] = 0.0;
                    jtj[j * NP + i] = 0.0;
                }
                jtj[i * NP + i] = 1.0;
                jtr[i] = 0.0;
            }
        }

        let mut accepted = false;
        for _ in 0..10 {
            let mut lhs = jtj;
            for i in 0..NP {
                let d = lhs[i * NP + i].max(1e-8);
                lhs[i * NP + i] += lambda * d;
            }
            let Some(step) = solve_spd(&lhs, &jtr, NP).or_else(|| solve_linear(&lhs, &jtr, NP)) else {
                lambda *= 10.0;
                continue;
            };
            let mut cand = state.clone();
            cand.phi0 += step[0].clamp(-0.8, 0.8);
            cand.phi1 += step[1].clamp(-0.15, 0.15);
            cand.df_c += step[2].clamp(-0.08 * hzpppm, 0.08 * hzpppm);
            cand.d_c += step[3].clamp(-10.0, 10.0);
            cand.g_c = (state.g_c.powi(2) + step[4]).max(0.0).sqrt()
                .clamp(state.g_c - 10.0, state.g_c + 10.0);
            clamp_global(&mut cand);

            let cand_step_norm = (cand.phi0 - state.phi0).hypot(cand.phi1 - state.phi1)
                + ((cand.df_c - state.df_c) / hzpppm.max(1.0)).abs()
                + ((cand.d_c - state.d_c) / 10.0).abs()
                + ((cand.g_c - state.g_c) / 10.0).abs();

            let (c_amps, c_res, c_cost) = solve_varpro(basis_fids, t, y_win, n0, window, &cand);
            if c_cost < cost {
                let rel_improv = (cost - c_cost) / cost.max(1e-30);
                state = cand;
                amps = c_amps;
                res = c_res;
                cost = c_cost;
                lambda = (lambda * 0.3).max(1e-7);
                accepted = true;
                if rel_improv < 1e-8 || cand_step_norm < 1e-6 {
                    converged = true;
                }
                break;
            } else {
                lambda = (lambda * 5.0).min(1e8);
            }
        }
        if converged {
            break;
        }
        if !accepted {
            // Only declare convergence on a rejected step if the projected gradient
            // (ignoring components pointing outward against an active box bound) is tiny.
            let mut max_diag = 0.0_f64;
            let mut max_pgrad = 0.0_f64;
            for i in 0..NP {
                if (at_lo[i] && jtr[i] <= 0.0) || (at_hi[i] && jtr[i] >= 0.0) {
                    continue;
                }
                max_diag = max_diag.max(jtj[i * NP + i]);
                max_pgrad = max_pgrad.max(jtr[i].abs());
            }
            if max_diag <= 1e-30 || max_pgrad <= 1e-5 * max_diag.sqrt() * cost.sqrt().max(1e-30) {
                converged = true;
            }
            break;
        }
    }
    (state, amps, cost, converged, iters)
}

/// Shared MAP prior precisions `(prior_df_w, prior_dd_w)` for per-metabolite frequency
/// shift and Lorentzian damping deviations, used identically in `refine_per_metabolite`
/// and `compute_crlb`. Tightens the Gaussian prior SD to physiological bounds
/// (`tau_f <= 0.004 ppm`, `tau_d <= 2*sqrt(f0/85.16)/pi Hz`) while preserving user
/// hard bounds and zero-disable semantics.
fn per_met_prior_weights(hzpppm: f64, max_shift_ppm: f64, max_damp_hz: f64, noise_var: f64) -> (f64, f64) {
    let max_df = (max_shift_ppm * hzpppm).max(0.0);
    let max_dd = max_damp_hz.max(0.0);
    let tau_f = (0.5 * max_df).min(0.004 * hzpppm);
    let tau_d = (0.5 * max_dd).min(2.0 * (hzpppm / 85.16).sqrt() / PI);
    let prior_df_w = if max_df > 1e-9 && tau_f > 1e-9 {
        noise_var / (tau_f * tau_f)
    } else {
        0.0
    };
    let prior_dd_w = if max_dd > 1e-9 && tau_d > 1e-9 {
        noise_var / (tau_d * tau_d)
    } else {
        0.0
    };
    (prior_df_w, prior_dd_w)
}

/// Optional bounded per-metabolite frequency shift and Lorentzian damping refinement
/// (jMRUI QUEST soft constraints) over active metabolites (`a_m > 0`).
/// Uses damped Gauss-Newton with a mild quadratic Tikhonov prior toward zero deviation
/// so low-SNR metabolites cannot overfit noise.
fn refine_per_metabolite(
    basis_fids: &[Vec<C>],
    t: &[f64],
    y_win: &[f64],
    n0: usize,
    window: &FitWindow,
    hzpppm: f64,
    mut state: NonlinearState,
    max_shift_ppm: f64,
    max_damp_hz: f64,
    noise_var: f64,
) -> (NonlinearState, Vec<f64>, f64) {
    let max_df = (max_shift_ppm * hzpppm).max(0.0);
    let max_dd = max_damp_hz.max(0.0);
    if max_df <= 1e-9 && max_dd <= 1e-9 {
        let (amps, _, cost) = solve_varpro(basis_fids, t, y_win, n0, window, &state);
        return (state, amps, cost);
    }

    let (mut amps, mut res, mut data_cost) = solve_varpro(basis_fids, t, y_win, n0, window, &state);
    let active: Vec<usize> = (0..basis_fids.len()).filter(|&i| amps[i] > 0.0).collect();
    if active.is_empty() {
        return (state, amps, data_cost);
    }

    let (prior_df_w, prior_dd_w) = per_met_prior_weights(hzpppm, max_shift_ppm, max_damp_hz, noise_var);

    let pen_of = |st: &NonlinearState| -> f64 {
        let mut p = 0.0;
        for &i in &active {
            p += prior_df_w * st.delta_f[i] * st.delta_f[i] + prior_dd_w * st.delta_d[i] * st.delta_d[i];
        }
        p
    };
    let mut obj = data_cost + pen_of(&state);
    let rows = y_win.len();
    let use_f = max_df > 1e-9;
    let use_d = max_dd > 1e-9;
    let per_met = (use_f as usize) + (use_d as usize);
    let p_dim = active.len() * per_met;
    let mut lambda = 1e-1_f64;

    for _ in 0..8 {
        let mut jac: Vec<Vec<f64>> = Vec::with_capacity(p_dim);
        for &m_idx in &active {
            let a_m = amps[m_idx];
            if use_f {
                let h = 1e-3 * (hzpppm / 127.7).max(0.5);
                let d_eff = (state.d_c + state.delta_d[m_idx]).max(0.0);
                let f0 = state.df_c + state.delta_f[m_idx];
                let fid0 = eval_basis_fid(&basis_fids[m_idx], t, state.phi0, f0, d_eff, state.g_c);
                let fid1 = eval_basis_fid(&basis_fids[m_idx], t, state.phi0, f0 + h, d_eff, state.g_c);
                let w0 = project_to_window_phased(&fid0, n0, window, state.phi1);
                let w1 = project_to_window_phased(&fid1, n0, window, state.phi1);
                let mut col = vec![0.0; rows];
                for r in 0..rows {
                    col[r] = a_m * (w1[r] - w0[r]) / h;
                }
                jac.push(col);
            }
            if use_d {
                let h = 1e-3;
                let d0 = (state.d_c + state.delta_d[m_idx]).max(0.0);
                let f_eff = state.df_c + state.delta_f[m_idx];
                let fid0 = eval_basis_fid(&basis_fids[m_idx], t, state.phi0, f_eff, d0, state.g_c);
                let fid1 = eval_basis_fid(&basis_fids[m_idx], t, state.phi0, f_eff, d0 + h, state.g_c);
                let w0 = project_to_window_phased(&fid0, n0, window, state.phi1);
                let w1 = project_to_window_phased(&fid1, n0, window, state.phi1);
                let mut col = vec![0.0; rows];
                for r in 0..rows {
                    col[r] = a_m * (w1[r] - w0[r]) / h;
                }
                jac.push(col);
            }
        }

        let mut jtj = vec![0.0; p_dim * p_dim];
        let mut jtr = vec![0.0; p_dim];
        for i in 0..p_dim {
            let mut dot_r = 0.0;
            for r in 0..rows {
                dot_r += jac[i][r] * res[r];
            }
            jtr[i] = dot_r;
            for j in i..p_dim {
                let mut dot = 0.0;
                for r in 0..rows {
                    dot += jac[i][r] * jac[j][r];
                }
                jtj[i * p_dim + j] = dot;
                jtj[j * p_dim + i] = dot;
            }
        }
        // Add prior gradient & Hessian
        for (ai, &m_idx) in active.iter().enumerate() {
            let mut off = ai * per_met;
            if use_f {
                jtj[off * p_dim + off] += prior_df_w;
                jtr[off] -= prior_df_w * state.delta_f[m_idx];
                off += 1;
            }
            if use_d {
                jtj[off * p_dim + off] += prior_dd_w;
                jtr[off] -= prior_dd_w * state.delta_d[m_idx];
            }
        }

        let mut accepted = false;
        for _ in 0..6 {
            let mut lhs = jtj.clone();
            for i in 0..p_dim {
                let d = lhs[i * p_dim + i].max(1e-8);
                lhs[i * p_dim + i] += lambda * d;
            }
            let Some(step) = solve_spd(&lhs, &jtr, p_dim).or_else(|| solve_linear(&lhs, &jtr, p_dim)) else {
                lambda *= 10.0;
                continue;
            };
            let mut cand = state.clone();
            for (ai, &m_idx) in active.iter().enumerate() {
                let mut off = ai * per_met;
                if use_f {
                    cand.delta_f[m_idx] = (cand.delta_f[m_idx] + step[off]).clamp(-max_df, max_df);
                    off += 1;
                }
                if use_d {
                    let lo_d = (-state.d_c).max(-max_dd);
                    cand.delta_d[m_idx] = (cand.delta_d[m_idx] + step[off]).clamp(lo_d, max_dd);
                }
            }
            let (c_amps, c_res, c_data) = solve_varpro(basis_fids, t, y_win, n0, window, &cand);
            let c_obj = c_data + pen_of(&cand);
            if c_obj < obj {
                let rel = (obj - c_obj) / obj.max(1e-30);
                state = cand;
                amps = c_amps;
                res = c_res;
                data_cost = c_data;
                obj = c_obj;
                lambda = (lambda * 0.4).max(1e-5);
                accepted = true;
                if rel < 1e-6 {
                    return (state, amps, data_cost);
                }
                break;
            } else {
                lambda = (lambda * 5.0).min(1e7);
            }
        }
        if !accepted {
            break;
        }
    }
    (state, amps, data_cost)
}

/// Detect the usable (non-zero-padded) tail length of an FID (important for Bruker leftshifted scans).
fn usable_fid_length(fid: &[C]) -> usize {
    let peak = fid.iter().map(|z| z.norm()).fold(0.0_f64, f64::max);
    if peak <= 1e-30 {
        return fid.len();
    }
    let thresh = peak * 1e-12;
    let mut last = fid.len();
    while last > 16 && fid[last - 1].norm() <= thresh {
        last -= 1;
    }
    last
}

/// Estimate real/imaginary per-component noise variance `sigma^2` from the unpadded FID tail
/// (last eighth of usable samples, matching jMRUI's tail noise estimator).
fn estimate_noise_variance(fid: &[C], usable_len: usize) -> f64 {
    let start = usable_len - (usable_len / 8).max(32).min(usable_len);
    let slice = &fid[start..usable_len];
    let k = slice.len();
    if k < 4 {
        return 1e-12;
    }
    let mean_re = slice.iter().map(|z| z.re).sum::<f64>() / k as f64;
    let mean_im = slice.iter().map(|z| z.im).sum::<f64>() / k as f64;
    let sum_sq: f64 = slice
        .iter()
        .map(|z| (z.re - mean_re).powi(2) + (z.im - mean_im).powi(2))
        .sum();
    // 2*k real observations, 2 mean degrees of freedom.
    (sum_sq / (2 * k - 2).max(1) as f64).max(1e-30)
}

/// Compute Fisher-information CRLB covariance matrix on the unpadded `usable_len`-point
/// unitary FFT grid (avoiding zero-fill bin-correlation inflation) over:
/// - ALL `m` basis amplitude columns (so collinear templates such as identical NAA/NAAG
///   produce a true nullspace direction and are flagged unidentifiable individually while
///   their sum remains identifiable)
/// - free global nonlinear parameters `(phi0, phi1, df_c, d_c, g_c)`
/// - free per-metabolite `(delta_f, delta_d)` with their exact MAP prior precision
///   matching `refine_per_metabolite`
/// - Subtract-QUEST background nuisance parameters (complex amplitudes, frequencies,
///   and dampings of retained broad HSVD poles) so background correlation propagates
///   into overlapping metabolite uncertainties.
/// Returns `(amp_cov_full_MxM, amp_null_basis_over_M, fisher_rank, sigma2_crlb)`.
#[allow(clippy::too_many_arguments)]
fn compute_crlb(
    basis_fids: &[Vec<C>],
    y_work: &[C],
    bg_model: &BackgroundModel,
    t: &[f64],
    usable_len: usize,
    dt: f64,
    hzpppm: f64,
    ppm_start: f64,
    ppm_end: f64,
    state: &NonlinearState,
    amps: &[f64],
    max_shift_ppm: f64,
    max_damp_hz: f64,
    sigma2_time: f64,
) -> (Vec<f64>, Vec<Vec<f64>>, usize, f64) {
    let m = basis_fids.len();
    if m == 0 || amps.iter().all(|&a| a <= 0.0) {
        return (vec![0.0; m * m], Vec::new(), 0, sigma2_time);
    }
    let u_len = usable_len.min(t.len()).max(16);
    let crlb_window = match build_fit_window(u_len, u_len, dt, hzpppm, ppm_start, ppm_end) {
        Ok(w) => w,
        Err(_) => return (vec![0.0; m * m], Vec::new(), 0, sigma2_time),
    };
    let rows = 2 * crlb_window.bins.len();
    let t_u = &t[..u_len];
    let basis_u: Vec<&[C]> = basis_fids.iter().map(|b| &b[..u_len]).collect();
    let active: Vec<usize> = (0..m).filter(|&i| amps[i] > 0.0).collect();

    // 1. Amplitude Jacobian columns for ALL `m` metabolites (indices 0..m).
    let n_bg = bg_model.poles.len();
    let mut cols: Vec<Vec<f64>> = Vec::with_capacity(m + 5 + 2 * active.len() + 4 * n_bg);
    let mut prior_diag: Vec<f64> = Vec::with_capacity(m + 5 + 2 * active.len() + 4 * n_bg);
    for idx in 0..m {
        let d_eff = (state.d_c + state.delta_d[idx]).max(0.0);
        let f_eff = state.df_c + state.delta_f[idx];
        let mod_fid = eval_basis_fid(basis_u[idx], t_u, state.phi0, f_eff, d_eff, state.g_c);
        cols.push(project_to_window_phased(&mod_fid, 0, &crlb_window, state.phi1));
        prior_diag.push(0.0);
    }

    // Reference model in unpadded window for finite-difference derivatives w.r.t. global params
    // and exact unpadded residual variance calculation.
    let eval_model_win = |st: &NonlinearState| -> Vec<f64> {
        let mut sum_fid = vec![C::new(0.0, 0.0); u_len];
        for &idx in &active {
            let a = amps[idx];
            let d_eff = (st.d_c + st.delta_d[idx]).max(0.0);
            let f_eff = st.df_c + st.delta_f[idx];
            let mod_fid = eval_basis_fid(basis_u[idx], t_u, st.phi0, f_eff, d_eff, st.g_c);
            for j in 0..u_len {
                sum_fid[j] += mod_fid[j] * a;
            }
        }
        project_to_window_phased(&sum_fid, 0, &crlb_window, st.phi1)
    };
    let base_win = eval_model_win(state);

    // 2. Global nonlinear parameter derivatives.
    {
        let h = 1e-4;
        let mut st_p = state.clone();
        st_p.phi0 += h;
        let w_p = eval_model_win(&st_p);
        cols.push((0..rows).map(|r| (w_p[r] - base_win[r]) / h).collect());
        prior_diag.push(0.0);
    }
    let max_phi1 = 15.0 * PI / 180.0;
    if state.phi1.abs() < max_phi1 - 1e-4 {
        let h = 1e-4;
        let mut st_p = state.clone();
        st_p.phi1 += h;
        let w_p = eval_model_win(&st_p);
        cols.push((0..rows).map(|r| (w_p[r] - base_win[r]) / h).collect());
        prior_diag.push(0.0);
    }
    {
        let h = 1e-3 * (hzpppm / 127.7).max(0.5);
        let mut st_p = state.clone();
        st_p.df_c += h;
        let w_p = eval_model_win(&st_p);
        cols.push((0..rows).map(|r| (w_p[r] - base_win[r]) / h).collect());
        prior_diag.push(0.0);
    }
    if state.d_c > 1e-4 {
        let h = 1e-3;
        let mut st_p = state.clone();
        st_p.d_c += h;
        let w_p = eval_model_win(&st_p);
        cols.push((0..rows).map(|r| (w_p[r] - base_win[r]) / h).collect());
        prior_diag.push(0.0);
    }
    if state.g_c > 1e-4 {
        let h = 1e-3;
        let mut st_p = state.clone();
        st_p.g_c += h;
        let w_p = eval_model_win(&st_p);
        cols.push((0..rows).map(|r| (w_p[r] - base_win[r]) / h).collect());
        prior_diag.push(0.0);
    }

    // 3. Per-metabolite (delta_f, delta_d) derivatives with exact MAP prior precision.
    let max_df = (max_shift_ppm * hzpppm).max(0.0);
    let max_dd = max_damp_hz.max(0.0);
    let (prior_df_w, prior_dd_w) = per_met_prior_weights(hzpppm, max_shift_ppm, max_damp_hz, sigma2_time);
    for &idx in &active {
        let a_m = amps[idx];
        let d0 = (state.d_c + state.delta_d[idx]).max(0.0);
        let f0 = state.df_c + state.delta_f[idx];
        if max_df > 1e-9 && state.delta_f[idx].abs() < max_df - 1e-4 {
            let h = 1e-3 * (hzpppm / 127.7).max(0.5);
            let fid0 = eval_basis_fid(basis_u[idx], t_u, state.phi0, f0, d0, state.g_c);
            let fid1 = eval_basis_fid(basis_u[idx], t_u, state.phi0, f0 + h, d0, state.g_c);
            let w0 = project_to_window_phased(&fid0, 0, &crlb_window, state.phi1);
            let w1 = project_to_window_phased(&fid1, 0, &crlb_window, state.phi1);
            cols.push((0..rows).map(|r| a_m * (w1[r] - w0[r]) / h).collect());
            prior_diag.push(prior_df_w);
        }
        let lo_d = (-state.d_c).max(-max_dd);
        if max_dd > 1e-9 && state.delta_d[idx] > lo_d + 1e-4 && state.delta_d[idx] < max_dd - 1e-4 {
            let h = 1e-3;
            let fid0 = eval_basis_fid(basis_u[idx], t_u, state.phi0, f0, d0, state.g_c);
            let fid1 = eval_basis_fid(basis_u[idx], t_u, state.phi0, f0, d0 + h, state.g_c);
            let w0 = project_to_window_phased(&fid0, 0, &crlb_window, state.phi1);
            let w1 = project_to_window_phased(&fid1, 0, &crlb_window, state.phi1);
            cols.push((0..rows).map(|r| a_m * (w1[r] - w0[r]) / h).collect());
            prior_diag.push(prior_dd_w);
        }
    }

    // 4. Subtract-QUEST background nuisance columns (complex amplitudes, frequencies,
    //    and dampings of retained broad HSVD poles) projected without metabolite phase.
    for p_idx in 0..n_bg {
        let b_col = &bg_model.cols[p_idx][..u_len];
        let coeff = bg_model.coeffs[p_idx];
        let ib_col: Vec<C> = b_col.iter().map(|z| C::new(-z.im, z.re)).collect();
        cols.push(project_to_window(b_col, 0, &crlb_window));
        prior_diag.push(0.0);
        cols.push(project_to_window(&ib_col, 0, &crlb_window));
        prior_diag.push(0.0);
        if coeff.norm_sqr() > 1e-30 {
            let dw_col: Vec<C> = b_col
                .iter()
                .enumerate()
                .map(|(j, &z)| {
                    let cb = coeff * z;
                    C::new(-cb.im, cb.re) * t_u[j]
                })
                .collect();
            let da_col: Vec<C> = b_col
                .iter()
                .enumerate()
                .map(|(j, &z)| -(coeff * z) * t_u[j])
                .collect();
            cols.push(project_to_window(&dw_col, 0, &crlb_window));
            prior_diag.push(0.0);
            cols.push(project_to_window(&da_col, 0, &crlb_window));
            prior_diag.push(0.0);
        }
    }

    let p = cols.len();
    let mut jtj = vec![0.0; p * p];
    for i in 0..p {
        for j in i..p {
            let mut dot = 0.0;
            for r in 0..rows {
                dot += cols[i][r] * cols[j][r];
            }
            jtj[i * p + j] = dot;
            jtj[j * p + i] = dot;
        }
    }
    let mut fisher = jtj.clone();
    for i in 0..p {
        fisher[i * p + i] += prior_diag[i];
    }

    let (pinv, rank, null_basis) = sym_pinv(&fisher, p, 1e-10);

    // Effective residual degrees of freedom `nu = rows - trace(J^T J * (J^T J + Lambda)^+)`
    // restricted to fitted active/free columns, on the exact same unpadded window.
    let mut is_fitted = vec![true; p];
    for i in 0..m {
        is_fitted[i] = amps[i] > 0.0;
    }
    let mut eff_params = 0.0;
    for i in 0..p {
        if !is_fitted[i] {
            continue;
        }
        let mut s = 0.0;
        for j in 0..p {
            if is_fitted[j] {
                s += jtj[i * p + j] * pinv[j * p + i];
            }
        }
        eff_params += s;
    }
    let eff_params = eff_params.clamp(1.0, (rows.saturating_sub(1)).max(1) as f64);
    let nu = (rows as f64 - eff_params).max(1.0);

    let y_unpadded = project_to_window(&y_work[..u_len], 0, &crlb_window);
    let bg_unpadded = project_to_window(&bg_model.fid[..u_len], 0, &crlb_window);
    let resid_ss_unpadded: f64 = y_unpadded
        .iter()
        .zip(base_win.iter().zip(&bg_unpadded))
        .map(|(y, (m_val, b_val))| (*y - (*m_val + *b_val)).powi(2))
        .sum();
    let sigma2_crlb = sigma2_time.max(resid_ss_unpadded / nu);

    let mut cov_full = vec![0.0; m * m];
    for i in 0..m {
        for j in 0..m {
            cov_full[i * m + j] = sigma2_crlb * pinv[i * p + j];
        }
    }
    (cov_full, null_basis, rank, sigma2_crlb)
}

/// Approximate Voigt FWHM (Hz) from Lorentzian width `gamma_l` (Hz) and Gaussian width `gamma_g` (Hz)
/// using Olivero-Longbothum (1977) accuracy < 0.02%.
fn voigt_fwhm_hz(gamma_l: f64, gamma_g: f64) -> f64 {
    let l = gamma_l.max(0.0);
    let g = gamma_g.max(0.0);
    0.5346 * l + (0.2166 * l * l + g * g).sqrt()
}

fn round_n(v: f64, decimals: i32) -> f64 {
    let factor = 10_f64.powi(decimals);
    (v * factor).round() / factor
}

/// Scale-invariant rounding to `sig` significant digits so both mM (~10) and
/// arbitrary-unit spectra (~1e-6) preserve full dynamic range without underflowing to 0.
fn round_sig(v: f64, sig: i32) -> f64 {
    if !v.is_finite() || v == 0.0 {
        return 0.0;
    }
    let exp = v.abs().log10().floor() as i32;
    let shift = sig - 1 - exp;
    let factor = 10_f64.powi(shift);
    if !factor.is_finite() || factor == 0.0 {
        return v;
    }
    (v * factor).round() / factor
}

/// Cached resampled basis set + coarse-search FFT matrices for fast multi-voxel
/// MRSI fitting without re-parsing, re-resampling, or re-FFTing the basis on
/// every voxel.
pub struct PreparedBasis {
    pub basis: BasisSet,
    pub n: usize,
    pub dt: f64,
    pub hzpppm: f64,
    pub field_mismatch: f64,
    pub basis_lw_hz: f64,
    pub basis_per_proton: Option<f64>,
    pub t: Vec<f64>,
    pub basis_fids: Vec<Vec<C>>,
    coarse_cache: Option<CoarseGridCache>,
}

/// Prepare and cache a `.BASIS` file for an MRSI grid with shared `(n, dt, hzpppm)`.
pub fn prepare_basis(
    basis_text: &str,
    n: usize,
    dt: f64,
    hzpppm: f64,
    ppm_start: f64,
    ppm_end: f64,
    background: BackgroundMode,
    truncation_ms: f64,
) -> Result<PreparedBasis, String> {
    if !(hzpppm > 0.0 && dt > 0.0) || n < 16 {
        return Err("Spectrometer frequency (hzpppm), dwell time (deltat), and FID length must be positive.".into());
    }
    let basis = parse_basis(basis_text)?;
    let field_mismatch = (basis.hzpppm / hzpppm - 1.0).abs();
    if field_mismatch >= 0.20 {
        return Err(format!(
            "Basis set frequency ({:.2} MHz) differs from data ({:.2} MHz) by {:.0}% (limit 20%).",
            basis.hzpppm,
            hzpppm,
            field_mismatch * 100.0
        ));
    }
    let t: Vec<f64> = (0..n).map(|k| k as f64 * dt).collect();
    let freq_ratio = hzpppm / basis.hzpppm;
    let badelt_eff = basis.badelt / freq_ratio;
    let basis_fids: Vec<Vec<C>> = basis
        .metabolites
        .iter()
        .map(|m| resample_basis_fid(&m.fid, badelt_eff, n, dt))
        .collect();
    let basis_lw_hz = basis
        .fwhmba
        .map(|f| f * basis.hzpppm * freq_ratio)
        .unwrap_or(1.5 * freq_ratio);
    let basis_per_proton = calibrate_basis_per_proton(&basis);
    let trunc_pts = if background == BackgroundMode::Subtract && truncation_ms > 0.0 {
        ((truncation_ms / 1000.0) / dt).round().clamp(0.0, (n / 4) as f64) as usize
    } else {
        0
    };
    let coarse_cache = build_fit_window(n, n, dt, hzpppm, ppm_start, ppm_end)
        .ok()
        .map(|win| build_coarse_grid(&basis_fids, &t, trunc_pts, &win, hzpppm, basis_lw_hz));
    Ok(PreparedBasis {
        basis,
        n,
        dt,
        hzpppm,
        field_mismatch,
        basis_lw_hz,
        basis_per_proton,
        t,
        basis_fids,
        coarse_cache,
    })
}

/// Run QUEST time-domain quantification on the given request.
pub fn run_quest(opts: &QuestOptions) -> Result<Value, String> {
    let raw = parse_raw(&opts.raw)?;
    let basis: BasisSet = parse_basis(&opts.basis)?;

    let hzpppm = opts
        .hzpppm
        .or(raw.hzpppm)
        .unwrap_or(basis.hzpppm);
    let dt = opts
        .deltat
        .or(raw.deltat)
        .ok_or("Dwell time (deltat) is required for time-domain fitting.")?;
    if !(hzpppm > 0.0 && dt > 0.0) {
        return Err("Spectrometer frequency (hzpppm) and dwell time (deltat) must be positive.".into());
    }
    // Field strength compatibility check (matching LCModel's 20% hard limit).
    let field_mismatch = (basis.hzpppm / hzpppm - 1.0).abs();
    if field_mismatch >= 0.20 {
        return Err(format!(
            "Basis set frequency ({:.2} MHz) differs from data ({:.2} MHz) by {:.0}% (limit 20%).",
            basis.hzpppm,
            hzpppm,
            field_mismatch * 100.0
        ));
    }

    let n = raw.fid.len();
    let t: Vec<f64> = (0..n).map(|k| k as f64 * dt).collect();
    let freq_ratio = hzpppm / basis.hzpppm;
    let badelt_eff = basis.badelt / freq_ratio;
    let basis_fids: Vec<Vec<C>> = basis
        .metabolites
        .iter()
        .map(|m| resample_basis_fid(&m.fid, badelt_eff, n, dt))
        .collect();
    let basis_lw_hz = basis
        .fwhmba
        .map(|f| f * basis.hzpppm * freq_ratio)
        .unwrap_or(1.5 * freq_ratio);
    let basis_per_proton = calibrate_basis_per_proton(&basis);
    let prepared = PreparedBasis {
        basis,
        n,
        dt,
        hzpppm,
        field_mismatch,
        basis_lw_hz,
        basis_per_proton,
        t,
        basis_fids,
        coarse_cache: None,
    };
    run_quest_with_prepared(&prepared, opts)
}

/// Run QUEST on a single voxel reusing a [`PreparedBasis`] (cached resampled basis
/// and precomputed coarse-search matrices).
pub fn run_quest_with_prepared(prepared: &PreparedBasis, opts: &QuestOptions) -> Result<Value, String> {
    let raw = parse_raw(&opts.raw)?;
    let n = raw.fid.len();
    if n != prepared.n {
        return Err(format!(
            "Voxel FID length ({n}) does not match prepared basis length ({}).",
            prepared.n
        ));
    }
    if let Some(req_hz) = opts.hzpppm.or(raw.hzpppm) {
        if (req_hz - prepared.hzpppm).abs() > 1e-4 * prepared.hzpppm.max(1.0) {
            return Err(format!(
                "Voxel frequency ({req_hz:.4} MHz) does not match prepared basis ({:.4} MHz).",
                prepared.hzpppm
            ));
        }
    }
    if let Some(req_dt) = opts.deltat.or(raw.deltat) {
        if (req_dt - prepared.dt).abs() > 1e-5 * prepared.dt.max(1e-9) {
            return Err(format!(
                "Voxel dwell time ({req_dt:.6} s) does not match prepared basis ({:.6} s).",
                prepared.dt
            ));
        }
    }
    let basis = &prepared.basis;
    let hzpppm = prepared.hzpppm;
    let dt = prepared.dt;
    let field_mismatch = prepared.field_mismatch;
    let t = &prepared.t;
    let basis_fids = &prepared.basis_fids;
    let basis_lw_hz = prepared.basis_lw_hz;
    let basis_per_proton = prepared.basis_per_proton;

    let water_raw = match opts.h2o.as_deref() {
        Some(text) if !text.trim().is_empty() => Some(parse_raw(text)?),
        _ => None,
    };

    let mut diagnostics: Vec<String> = Vec::new();
    if field_mismatch >= 0.05 {
        diagnostics.push(format!(
            "Basis set frequency ({:.2} MHz) differs from data ({:.2} MHz) by {:.1}%; basis ppm axis was rescaled, though J-coupled multiplets may still vary slightly with field strength.",
            basis.hzpppm,
            hzpppm,
            field_mismatch * 100.0
        ));
    }

    // 1. Optional Klose eddy-current correction using the unsuppressed water FID.
    let mut y_fid = raw.fid.clone();
    let ecc_applied = if opts.ecc {
        if let Some(ref w) = water_raw {
            let dwell_ok = match w.deltat {
                Some(w_dt) if w_dt > 0.0 => (w_dt / dt - 1.0).abs() <= 0.01,
                _ => true,
            };
            if !dwell_ok {
                diagnostics.push("Eddy-current correction skipped: water reference dwell time differs from metabolite scan.".into());
                false
            } else {
                let (corrected, applied) = klose_ecc(&y_fid, &w.fid);
                if applied {
                    y_fid = corrected;
                    true
                } else {
                    diagnostics.push("Eddy-current correction skipped: water reference amplitude was zero.".into());
                    false
                }
            }
        } else {
            false
        }
    } else {
        false
    };

    // 2. Optional HLSVD residual water removal in [4.2, 5.2] ppm (outside fit window).
    let water_lo = (opts.ppm_start + 0.15).max(4.2);
    let water_hi = 5.3;
    let (y_work, water_poles_removed) = if opts.remove_water && water_lo < water_hi {
        let (cleaned, _wfid, count) = remove_water_hlsvd(&y_fid, dt, hzpppm, [water_lo, water_hi]);
        (cleaned, count)
    } else {
        (y_fid.clone(), 0)
    };

    // 3. Detect usable (unpadded) FID length and build fit window.
    let usable_len = usable_fid_length(&y_work);
    let window = build_fit_window(n, usable_len, dt, hzpppm, opts.ppm_start, opts.ppm_end)?;

    // 4. Noise variance estimate on unpadded FID tail.
    let sigma2_time = estimate_noise_variance(&y_work, usable_len);

    // 5. Stage 1 + Subtract-QUEST background estimation (or direct full-record fit when mode == None).
    let mut bg_model = BackgroundModel::empty(n);
    let trunc_pts = if opts.background == BackgroundMode::Subtract && opts.truncation_ms > 0.0 {
        ((opts.truncation_ms / 1000.0) / dt).round().clamp(0.0, (usable_len / 4) as f64) as usize
    } else {
        0
    };

    let y_win_full = project_to_window(&y_work, 0, &window);
    let cached_coarse = prepared.coarse_cache.as_ref().filter(|c| {
        c.n0 == trunc_pts && c.usable_len == usable_len && c.bins == window.bins
    });

    let build_phased_met_fid = |st: &NonlinearState, a_vec: &[f64]| -> Vec<C> {
        let mut met = vec![C::new(0.0, 0.0); n];
        for i in 0..basis_fids.len() {
            if a_vec[i] > 0.0 {
                let d_eff = (st.d_c + st.delta_d[i]).max(0.0);
                let f_eff = st.df_c + st.delta_f[i];
                let bf = eval_basis_fid(&basis_fids[i], t, st.phi0, f_eff, d_eff, st.g_c);
                for j in 0..n {
                    met[j] += bf[j] * a_vec[i];
                }
            }
        }
        if st.phi1.abs() > 1e-12 {
            fft_forward(&mut met);
            for k in 0..n {
                let p = bin_ppm(k, n, dt, hzpppm, 4.65);
                met[k] *= C::from_polar(1.0, st.phi1 * (p - 2.01));
            }
            fft_inverse(&mut met);
        }
        met
    };

    let (mut state, mut amps, converged, iters) = if opts.background == BackgroundMode::Subtract && trunc_pts > 0 {
        let y_win_trunc = project_to_window(&y_work, trunc_pts, &window);
        let init_st = match cached_coarse {
            Some(c) => coarse_global_init_from_cache(c, basis_fids.len(), &y_win_trunc),
            None => coarse_global_init(basis_fids, t, &y_win_trunc, trunc_pts, &window, hzpppm, basis_lw_hz),
        };
        let (st1, amps1, _, _, _) = optimize_global(basis_fids, t, &y_win_trunc, trunc_pts, &window, hzpppm, init_st, 40);

        // Compute full-record metabolite signal from Stage 1 and extract broad background via HSVD.
        let met1 = build_phased_met_fid(&st1, &amps1);
        let resid1: Vec<C> = y_work.iter().zip(&met1).map(|(y, m)| *y - *m).collect();
        bg_model = estimate_background_hsvd(&resid1, usable_len, dt, hzpppm, opts.ppm_end, opts.ppm_start);

        // Stage 2: subtract broad background and refit on the full record (n0 = 0).
        let y_minus_bg: Vec<C> = y_work.iter().zip(&bg_model.fid).map(|(y, b)| *y - *b).collect();
        let y_win_clean = project_to_window(&y_minus_bg, 0, &window);
        let (mut st2, mut amps2, mut cost2, mut conv2, mut it2) = optimize_global(basis_fids, t, &y_win_clean, 0, &window, hzpppm, st1, 60);

        // Single linear background amplitude refit against the Stage-2 metabolite residual
        // (no extra HSVD); retain only if the same windowed objective strictly improves.
        if !bg_model.cols.is_empty() {
            let met2 = build_phased_met_fid(&st2, &amps2);
            let resid2: Vec<C> = y_work.iter().zip(&met2).map(|(y, m)| *y - *m).collect();
            if let Some((bg_refit, coeffs_refit)) = refit_background_amplitudes(&resid2, &bg_model.cols) {
                let y_minus_refit: Vec<C> = y_work.iter().zip(&bg_refit).map(|(y, b)| *y - *b).collect();
                let y_win_refit = project_to_window(&y_minus_refit, 0, &window);
                let (st3, amps3, cost3, conv3, it3) = optimize_global(basis_fids, t, &y_win_refit, 0, &window, hzpppm, st2.clone(), 30);
                if cost3.is_finite() && cost3 < cost2 {
                    bg_model.fid = bg_refit;
                    bg_model.coeffs = coeffs_refit;
                    st2 = st3;
                    amps2 = amps3;
                    cost2 = cost3;
                    conv2 = conv3;
                    it2 += it3;
                }
            }
        }
        let _ = cost2;
        (st2, amps2, conv2, it2)
    } else {
        let init_st = match cached_coarse {
            Some(c) => coarse_global_init_from_cache(c, basis_fids.len(), &y_win_full),
            None => coarse_global_init(basis_fids, t, &y_win_full, 0, &window, hzpppm, basis_lw_hz),
        };
        let (st, a, _, conv, it) = optimize_global(basis_fids, t, &y_win_full, 0, &window, hzpppm, init_st, 60);
        (st, a, conv, it)
    };
    let bg_poles = bg_model.poles.len();

    // 6. Optional bounded per-metabolite frequency shift & damping refinement (soft constraints).
    let y_minus_bg: Vec<C> = y_work.iter().zip(&bg_model.fid).map(|(y, b)| *y - *b).collect();
    let y_win_clean = project_to_window(&y_minus_bg, 0, &window);
    if opts.max_shift_ppm > 0.0 || opts.max_damp_hz > 0.0 {
        let (st_ref, a_ref, _) = refine_per_metabolite(
            basis_fids,
            t,
            &y_win_clean,
            0,
            &window,
            hzpppm,
            state,
            opts.max_shift_ppm,
            opts.max_damp_hz,
            sigma2_time,
        );
        state = st_ref;
        amps = a_ref;
    }

    // 7. Reconstruct final metabolite FIDs, total fit, and residual.
    let m_count = basis_fids.len();
    let mut met_fids: Vec<Vec<C>> = Vec::with_capacity(m_count);
    let mut total_met_fid = vec![C::new(0.0, 0.0); n];
    for i in 0..m_count {
        let d_eff = (state.d_c + state.delta_d[i]).max(0.0);
        let f_eff = state.df_c + state.delta_f[i];
        let bf = eval_basis_fid(&basis_fids[i], t, state.phi0, f_eff, d_eff, state.g_c);
        let a = amps[i];
        if a > 0.0 {
            for j in 0..n {
                total_met_fid[j] += bf[j] * a;
            }
        }
        met_fids.push(bf);
    }

    let fit_win = {
        let mut met_w = project_to_window_phased(&total_met_fid, 0, &window, state.phi1);
        let bg_w = project_to_window(&bg_model.fid, 0, &window);
        for (m, b) in met_w.iter_mut().zip(&bg_w) {
            *m += *b;
        }
        met_w
    };
    let resid_ss: f64 = y_win_full
        .iter()
        .zip(&fit_win)
        .map(|(y, f)| (*y - *f).powi(2))
        .sum();
    let residual_rms = (resid_ss / y_win_full.len() as f64).sqrt();

    let pad_ratio = (usable_len as f64 / n as f64).clamp(0.1, 1.0);
    let sigma2_window = sigma2_time * pad_ratio;
    let active_count = amps.iter().filter(|&&a| a > 0.0).count();

    // 8. Cramér-Rao Lower Bounds via Fisher Information Matrix on unpadded `usable_len` grid,
    //    including background nuisance columns and smooth residual-variance scaling.
    let (cov_amp, null_basis, fisher_rank, sigma2_crlb) = compute_crlb(
        basis_fids,
        &y_work,
        &bg_model,
        t,
        usable_len,
        dt,
        hzpppm,
        opts.ppm_start,
        opts.ppm_end,
        &state,
        &amps,
        opts.max_shift_ppm,
        opts.max_damp_hz,
        sigma2_time,
    );

    // 9. Water scaling (matching LCModel WCONC=35880, ATTH2O=0.7, Cr 3.027 ppm reference,
    //    and LCModel's `TRAMP/VOLUME` scaling: metabolite gain divided by water gain).
    let (water_scaled, scale_factor, water_amp_t0) = if opts.scale_water {
        if let Some(ref w) = water_raw {
            if let Some(p_ref) = basis_per_proton {
                let a_w = estimate_water_amp_t0(&w.fid, dt, hzpppm);
                if a_w > 1e-12 && a_w.is_finite() {
                    let gain_ratio = (raw.tramp / raw.volume) / (w.tramp / w.volume);
                    let factor = (2.0 * WCONC_DEFAULT * ATTH2O_DEFAULT * p_ref * gain_ratio) / a_w;
                    (true, factor, Some(a_w))
                } else {
                    diagnostics.push("Water reference amplitude was too small to scale concentrations; reporting arbitrary units.".into());
                    (false, 1.0, None)
                }
            } else {
                diagnostics.push("Water scaling skipped: basis set contains no Cr or PCr reference singlet; reporting arbitrary units.".into());
                (false, 1.0, None)
            }
        } else {
            (false, 1.0, None)
        }
    } else {
        (false, 1.0, None)
    };
    let unit = if water_scaled { "mM" } else { "a.u." };

    // 10. Build metabolite table rows (individuals + standard combinations with full covariance).
    let idx_by_name = |name: &str| -> Option<usize> {
        basis
            .metabolites
            .iter()
            .position(|m| m.name.eq_ignore_ascii_case(name))
    };
    let ref_cr = idx_by_name("Cr");
    let ref_pcr = idx_by_name("PCr");
    let (ratio_to, ref_amp) = match (ref_cr, ref_pcr) {
        (Some(ic), Some(ip)) => ("Cr+PCr".to_string(), amps[ic] + amps[ip]),
        (Some(ic), None) => ("Cr".to_string(), amps[ic]),
        (None, Some(ip)) => ("PCr".to_string(), amps[ip]),
        (None, None) => ("".to_string(), 0.0),
    };

    let amp_ident: Vec<bool> = (0..m_count)
        .map(|i| is_contrast_identifiable(&[(i, 1.0)], &null_basis))
        .collect();

    let mut rows: Vec<Value> = Vec::with_capacity(m_count + COMBINATIONS.len());
    for i in 0..m_count {
        let a = amps[i];
        let conc = a * scale_factor;
        let var_a = cov_amp[i * m_count + i].max(0.0);
        let se_a = var_a.sqrt();
        let se_conc = se_a * scale_factor;
        let identifiable = a > 0.0 && amp_ident[i] && se_a.is_finite();
        let sd_pct = if identifiable {
            ((100.0 * se_a / a).round() as i64).clamp(1, 999)
        } else {
            999
        };
        let ratio = if ref_amp > 1e-30 { Some(round_n(a / ref_amp, 3)) } else { None };
        rows.push(json!({
            "name": basis.metabolites[i].name,
            "concentration": round_sig(conc, 6),
            "sdPercent": sd_pct,
            "ratio": ratio,
            "unit": unit,
            "combination": false,
            "stdError": if identifiable { json!(round_sig(se_conc, 6)) } else { Value::Null },
            "identifiable": identifiable,
            "shiftHz": round_n(state.delta_f[i], 3),
            "dampingHz": round_n(state.delta_d[i], 3),
        }));
    }

    for &(comb_name, parts) in COMBINATIONS {
        let indices: Vec<usize> = parts.iter().filter_map(|&p| idx_by_name(p)).collect();
        if indices.len() < 2 {
            continue;
        }
        let sum_a: f64 = indices.iter().map(|&i| amps[i]).sum();
        let mut sum_var = 0.0;
        for &i in &indices {
            for &j in &indices {
                sum_var += cov_amp[i * m_count + j];
            }
        }
        let contrast: Vec<(usize, f64)> = indices.iter().map(|&i| (i, 1.0)).collect();
        let sum_ident = is_contrast_identifiable(&contrast, &null_basis);
        let se_a = sum_var.max(0.0).sqrt();
        let identifiable = sum_a > 0.0 && sum_ident && se_a.is_finite();
        let sd_pct = if identifiable {
            ((100.0 * se_a / sum_a).round() as i64).clamp(1, 999)
        } else {
            999
        };
        let conc = sum_a * scale_factor;
        let se_conc = se_a * scale_factor;
        let ratio = if ref_amp > 1e-30 { Some(round_n(sum_a / ref_amp, 3)) } else { None };
        rows.push(json!({
            "name": comb_name,
            "concentration": round_sig(conc, 6),
            "sdPercent": sd_pct,
            "ratio": ratio,
            "unit": unit,
            "combination": true,
            "stdError": if identifiable { json!(round_sig(se_conc, 6)) } else { Value::Null },
            "identifiable": identifiable,
        }));
    }

    // 11. Build phased real spectral traces for the viewer (`coord` compatible with LCModel).
    let dephase_spec = |fid: &[C], apply_phi1: bool| -> Vec<f64> {
        let mut buf = fid.to_vec();
        for v in buf.iter_mut().skip(usable_len) {
            *v = C::new(0.0, 0.0);
        }
        let spec = fft_unitary(&buf);
        window
            .bins
            .iter()
            .enumerate()
            .map(|(i, &k)| {
                let ang = -state.phi0 + if apply_phi1 { -state.phi1 * (window.ppm[i] - 2.01) } else { 0.0 };
                let rot = C::from_polar(1.0, ang);
                round_sig((spec[k] * rot).re, 7)
            })
            .collect()
    };
    let data_curve = dephase_spec(&y_work, true);
    let bg_curve = dephase_spec(&bg_model.fid, true);
    // Note: total_met_fid has phi0 baked in, while phi1 lives in the frequency operator, so
    // dephasing total_met_fid by -phi0 (without -phi1) aligns it identically to `data_curve`!
    let met_total_curve = dephase_spec(&total_met_fid, false);
    let fit_curve: Vec<f64> = met_total_curve
        .iter()
        .zip(&bg_curve)
        .map(|(m, b)| round_sig(*m + *b, 7))
        .collect();
    let mut met_curves: Vec<Value> = Vec::new();
    for i in 0..m_count {
        if amps[i] <= 0.0 {
            continue;
        }
        let scaled: Vec<C> = met_fids[i].iter().map(|z| *z * amps[i]).collect();
        let pure = dephase_spec(&scaled, false);
        // Add background so `coord.metabolites` matches LCModel's .COORD convention
        // (`metaboliteSeries` and `fitDynamicSpectralGlm` subtract `coord.background`).
        let curve: Vec<f64> = pure
            .iter()
            .zip(&bg_curve)
            .map(|(m, b)| round_sig(*m + *b, 7))
            .collect();
        met_curves.push(json!({
            "name": basis.metabolites[i].name,
            "concentration": round_sig(amps[i] * scale_factor, 6),
            "curve": curve,
        }));
    }

    // Quality summary (FWHM in ppm, LCModel-style SNR = max(fit - bg) / (2 * noise_sd), shift in ppm).
    let total_fwhm_hz = voigt_fwhm_hz(basis_lw_hz + state.d_c, state.g_c);
    let fwhm_ppm = round_n(total_fwhm_hz / hzpppm, 3);
    let peak_met = fit_curve
        .iter()
        .zip(&bg_curve)
        .map(|(f, b)| *f - *b)
        .fold(0.0_f64, f64::max);
    let noise_sd = sigma2_window.sqrt().max(1e-12);
    let snr = (peak_met / (2.0 * noise_sd)).round().max(0.0) as i64;
    let shift_ppm = round_n(state.df_c / hzpppm, 3);
    let phase0_deg = (state.phi0 * 180.0 / PI).round() as i64;
    let phase1_deg = round_n(state.phi1 * 180.0 / PI, 1);

    if !converged {
        diagnostics.push("QUEST nonlinear optimizer reached its iteration limit; inspect the fit residual.".into());
    }
    if opts.background == BackgroundMode::Subtract {
        if trunc_pts > 0 {
            diagnostics.push(format!(
                "Subtract-QUEST background: {:.1} ms truncation ({} pts), {} broad HSVD components.",
                opts.truncation_ms, trunc_pts, bg_poles
            ));
        } else {
            diagnostics.push("Subtract-QUEST background skipped: truncation window is 0 ms.".into());
        }
    }
    if water_poles_removed > 0 {
        diagnostics.push(format!(
            "HLSVD water removal: {} components removed in {:.2}–{:.2} ppm.",
            water_poles_removed, water_lo, water_hi
        ));
    }

    let ppm_rounded: Vec<f64> = window.ppm.iter().map(|&p| round_n(p, 5)).collect();
    let per_met_json: Vec<Value> = (0..m_count)
        .map(|i| {
            json!({
                "name": basis.metabolites[i].name,
                "amplitude": round_sig(amps[i], 6),
                "shiftHz": round_n(state.delta_f[i], 4),
                "dampingHz": round_n(state.delta_d[i], 4),
                "identifiable": amps[i] > 0.0 && amp_ident[i],
            })
        })
        .collect();

    Ok(json!({
        "method": "quest",
        "coord": {
            "ppm": ppm_rounded,
            "data": data_curve,
            "fit": fit_curve,
            "background": bg_curve,
            "metabolites": met_curves,
            "gaps": [],
            "summary": {
                "fwhmPpm": fwhm_ppm,
                "snr": snr,
                "shiftPpm": shift_ppm,
                "phase0Deg": phase0_deg,
                "phase1DegPerPpm": phase1_deg,
            },
            "diagnostics": diagnostics,
        },
        "rows": rows,
        "ratioTo": ratio_to,
        "unit": unit,
        "waterScaled": water_scaled,
        "range": [opts.ppm_start, opts.ppm_end],
        "parameters": {
            "method": "quest",
            "background": match opts.background {
                BackgroundMode::Subtract => "subtract",
                BackgroundMode::None => "none",
            },
            "truncationMs": opts.truncation_ms,
            "truncationPoints": trunc_pts,
            "removeWater": opts.remove_water,
            "waterPolesRemoved": water_poles_removed,
            "eddyCurrentCorrection": ecc_applied,
            "maxShiftPpm": opts.max_shift_ppm,
            "maxDampHz": opts.max_damp_hz,
            "phase0Deg": round_n(state.phi0 * 180.0 / PI, 2),
            "phase1DegPerPpm": phase1_deg,
            "globalShiftHz": round_n(state.df_c, 4),
            "globalShiftPpm": shift_ppm,
            "globalLorentzHz": round_n(state.d_c, 4),
            "globalGaussHz": round_n(state.g_c, 4),
            "basisLinewidthHz": round_n(basis_lw_hz, 4),
            "totalFwhmHz": round_n(total_fwhm_hz, 4),
            "noiseSigma": sigma2_window.sqrt(),
            "crlbSigma": sigma2_crlb.sqrt(),
            "residualRms": residual_rms,
            "waterAmpT0": water_amp_t0,
            "basisPerProton": basis_per_proton.map(|v| round_n(v, 6)),
            "scaleFactor": scale_factor,
            "usablePoints": usable_len,
            "backgroundPoles": bg_poles,
            "converged": converged,
            "iterations": iters,
            "fisherRank": fisher_rank,
            "activeMetabolites": active_count,
            "basisId": basis.id,
            "hzpppm": hzpppm,
            "deltat": dt,
            "perMetabolite": per_met_json,
        },
    }))
}
