//! AG Henning `MR_spectroS` preprocessing & reconstruction pipeline
//! (Giapitzakis et al., MRM 2018; Borbath et al., MRM 2021; MIT reference
//! `https://gitlab.tuebingen.mpg.de/AG_Henning/MR_spectroS`, commit `e793074b`).
//!
//! Supports both:
//! * **Non-MC mode** (`is_mc = false`): conventional multicoil or single-coil
//!   SVS with optional paired external water reference (`Truncate` →
//!   `FrequencyAlign` (FID) → `Average` → per-coil `ECC` → SVD `CoilCombine` →
//!   `FrequencyAlignFreqDomain` (NAA) → `3× HSVD` → final `Truncate`).
//! * **Metabolite-Cycled (MC) mode** (`is_mc = true`): full 12-step
//!   `MR_spectroS` pipeline (`Import` → optional `UndoPhaseCycling` →
//!   `Truncate(250 ms)` → `FrequencyAlign` (FID) → `MC-Rescale` → `MC-Recon` →
//!   `Average` → per-coil `ECC` → SVD `CoilCombine` → `FrequencyAlignFreqDomain`
//!   → `3× HSVD` → `ReverseMC` → optional 4th `HSVD` → final `Truncate(200 ms)`).
//!
//! Leaves all existing FID-A pipelines (`run_pressproc_auto`,
//! `run_specialproc_auto`, `run_megapressproc_auto`) untouched.

use num_complex::Complex64 as C;
use serde_json::{json, Value};
use std::f64::consts::PI;

use super::linalg::{eigvals, hermitian_top_eigvecs, lstsq, CMat};
use super::pipeline::CANCELLED;
use super::quality::{op_get_lw, op_get_snr};
use super::util::{fft_in_place, ifft_in_place, ppm_axis, t_axis};
use crate::spectra::{Dims, Flags, Spectra};

const Z: C = C { re: 0.0, im: 0.0 };

/// Settings for [`run_mrspectros_auto`], defaulting to `MR_spectroS`
/// `reconstruct.m` in-vivo defaults.
#[derive(Clone, Copy, Debug)]
pub struct MrSpectrosOptions {
    /// Metabolite-cycled acquisition (`isMC`): enables `MC-Rescale`, `MC-Recon`
    /// and `ReverseMC`.
    pub is_mc: bool,
    /// Detector phase cycling removal (`UndoPhaseCycling`: negate even 1-based
    /// transients before processing).
    pub undo_phase_cycling: bool,
    /// Initial tail-zero truncation time in ms (`reconstruct.m`: 250 ms). `None`
    /// or `<= 0` disables.
    pub initial_truncate_ms: Option<f64>,
    /// Pre-coil-combine time-domain FID alignment on the strongest coil.
    pub freq_align_fid: bool,
    /// Rescale even transients (`r in [0.8, 1.2]`) before `MC-Recon`.
    pub mc_rescale: bool,
    /// Apply per-coil pointwise eddy-current correction using the water channel.
    pub ecc: bool,
    /// Spectral-domain NAA referencing (`FrequencyAlignFreqDomain`).
    pub freq_align_spectra: bool,
    /// Target peak ppm for spectral alignment (`reconstruct.m`: 2.008 ppm).
    pub target_ppm: f64,
    /// Search half-width in ppm around `target_ppm` (`reconstruct.m`: 0.1 ppm).
    pub search_area_ppm: f64,
    /// Zero-fill factor for spectral alignment (`reconstruct.m`: 50).
    pub zero_fill_factor: usize,
    /// Enable HSVD residual water suppression on the metabolite channel.
    pub suppress_h2o: bool,
    /// Number of HSVD passes before `ReverseMC` (`reconstruct.m`: 3).
    pub hsvd_passes: usize,
    /// Run a 4th HSVD pass after `ReverseMC` (`reconstruct.m`: true for MC).
    pub post_reverse_hsvd: bool,
    /// HSVD signal subspace order `p` (`reconstruct.m`: 25).
    pub hsvd_order: usize,
    /// Symmetric HSVD water removal frequency bound in Hz (`reconstruct.m`: 160 Hz).
    pub hsvd_bound_hz: f64,
    /// Final tail-zero truncation time in ms (`reconstruct.m`: 200 ms). `None`
    /// or `<= 0` disables.
    pub final_truncate_ms: Option<f64>,
    /// Divide summed metabolite and water FIDs by their respective summed
    /// average counts at export so LCModel `S_M / S_W` water scaling holds when
    /// external water has a different average count from metabolite data.
    /// Set `false` for exact raw amplitude parity with `MR_spectroS` `AverageData`.
    pub normalize_averages: bool,
}

impl Default for MrSpectrosOptions {
    fn default() -> Self {
        MrSpectrosOptions {
            is_mc: false,
            undo_phase_cycling: false,
            initial_truncate_ms: Some(250.0),
            freq_align_fid: true,
            mc_rescale: true,
            ecc: true,
            freq_align_spectra: true,
            target_ppm: 2.008,
            search_area_ppm: 0.1,
            zero_fill_factor: 50,
            suppress_h2o: true,
            hsvd_passes: 3,
            post_reverse_hsvd: true,
            hsvd_order: 25,
            hsvd_bound_hz: 160.0,
            final_truncate_ms: Some(200.0),
            normalize_averages: true,
        }
    }
}

/// Optional per-step checkpoints for MATLAB/Octave parity verification.
#[derive(Clone, Debug, Default)]
pub struct MrSpectrosCheckpoints {
    /// After Step 2 (`Truncate(250ms)`): `[n, n_coils, n_meas]`.
    pub after_truncate: Vec<C>,
    /// After Step 3 (`FrequencyAlign` FID): `[n, n_coils, n_meas]`.
    pub after_freq_align_fid: Vec<C>,
    /// After Step 4 (`MC-Rescale`, MC only): `[n, n_coils, n_meas]`.
    pub after_rescale: Vec<C>,
    /// After Step 6 (`AverageData`, summed per-coil): `[n, n_coils]` each.
    pub after_average_m: Vec<C>,
    pub after_average_w: Option<Vec<C>>,
    /// After Step 7 (`EddyCurrentCorrection`, per-coil): `[n, n_coils]` each.
    pub after_ecc_m: Vec<C>,
    pub after_ecc_w: Option<Vec<C>>,
    /// After Step 8 (`CombineCoils`, 1D): `[n]` each.
    pub after_coil_combine_m: Vec<C>,
    pub after_coil_combine_w: Option<Vec<C>>,
    /// After Step 9 (`FrequencyAlignFreqDomain`, 1D): `[n]` each.
    pub after_freq_align_spec_m: Vec<C>,
    pub after_freq_align_spec_w: Option<Vec<C>>,
    /// After Step 10 (`3× Hsvd`, 1D): `[n]`.
    pub after_hsvd_m: Vec<C>,
    /// After Step 11 (`ReverseMC` + 4th `Hsvd`, MC only, 1D): `[n]`.
    pub after_reverse_mc_m: Vec<C>,
    /// After Step 12 (final `Truncate(200ms)`, 1D): `[n]`.
    pub after_final_truncate_m: Vec<C>,
}

/// Diagnostic report of [`run_mrspectros_auto`].
#[derive(Clone, Debug, Default)]
pub struct MrSpectrosReport {
    pub pipeline: String,
    pub is_mc: bool,
    pub undo_phase_cycling: bool,
    pub averages_raw: usize,
    pub pairs: usize,
    pub coils: usize,
    pub initial_truncate_point: Option<usize>,
    pub ref_coil: usize,
    pub ref_average: usize,
    pub fid_phase_rad: Vec<f64>,
    pub fid_freq_hz: Vec<f64>,
    pub mc_rescale_factor: Option<f64>,
    pub mc_rescale_clamped: bool,
    pub ecc_applied: bool,
    pub coil_weights_re: Vec<f64>,
    pub coil_weights_im: Vec<f64>,
    pub coil_weights_from_water: bool,
    pub spec_shift_ppm: f64,
    pub spec_shift_hz: f64,
    pub hsvd_passes_run: usize,
    pub hsvd_removed_components: Vec<usize>,
    pub reverse_mc_bin: Option<usize>,
    pub final_truncate_point: Option<usize>,
    pub snr: Option<f64>,
    pub linewidth_naa: Option<f64>,
    pub linewidth_water: Option<f64>,
    pub warnings: Vec<String>,
}

impl MrSpectrosReport {
    pub fn to_json(&self) -> Value {
        let opt = |v: Option<f64>| match v {
            Some(x) if x.is_finite() => json!(x),
            _ => Value::Null,
        };
        let span = |v: &[f64]| -> f64 {
            if v.is_empty() {
                0.0
            } else {
                let mn = v.iter().copied().fold(f64::INFINITY, f64::min);
                let mx = v.iter().copied().fold(f64::NEG_INFINITY, f64::max);
                mx - mn
            }
        };
        let phase_deg: Vec<f64> = self.fid_phase_rad.iter().map(|r| r * 180.0 / PI).collect();
        json!({
            "pipeline": self.pipeline,
            "is_mc": self.is_mc,
            "undo_phase_cycling": self.undo_phase_cycling,
            "averages_raw": self.averages_raw,
            "pairs": self.pairs,
            "coils": {
                "count": self.coils,
                "weight_re": self.coil_weights_re,
                "weight_im": self.coil_weights_im,
                "from_water": self.coil_weights_from_water,
            },
            "initial_truncate_point": self.initial_truncate_point,
            "drift": {
                "ref_coil": self.ref_coil,
                "ref_average": self.ref_average,
                "freq": self.fid_freq_hz,
                "phase": phase_deg,
                "phase_rad": self.fid_phase_rad,
                "total_freq_drift": span(&self.fid_freq_hz),
                "total_phase_drift": span(&phase_deg),
            },
            "mc_rescale": self.mc_rescale_factor.map(|r| json!({
                "factor": r,
                "clamped": self.mc_rescale_clamped,
            })),
            "ecc_applied": self.ecc_applied,
            "freq_shift": self.spec_shift_hz,
            "spec_shift_ppm": self.spec_shift_ppm,
            "hsvd": {
                "passes": self.hsvd_passes_run,
                "removed_components": self.hsvd_removed_components,
            },
            "reverse_mc_bin": self.reverse_mc_bin,
            "final_truncate_point": self.final_truncate_point,
            "snr": opt(self.snr),
            "linewidth_naa": opt(self.linewidth_naa),
            "linewidth_water": opt(self.linewidth_water),
            "warnings": self.warnings,
        })
    }
}

/// Output of [`run_mrspectros_auto`].
#[derive(Clone, Debug)]
pub struct MrSpectrosOutput {
    pub out: Spectra,
    pub outw: Option<Spectra>,
    /// Unprocessed reference spectrum (averaged & coil-combined without drift/HSVD)
    /// for before/after visual inspection.
    pub out_noproc: Spectra,
    pub report: MrSpectrosReport,
    pub checkpoints: Option<MrSpectrosCheckpoints>,
}

// ---------------------------------------------------------------------------
// FFT helpers matching MATLAB `fftshift(fft(x))` and `ifft(ifftshift(X))`
// ---------------------------------------------------------------------------

/// MATLAB `fftshift(x)`: moves second half `ceil(n/2)..n` before `0..ceil(n/2)`.
pub fn fftshift_vec(x: &[C]) -> Vec<C> {
    let n = x.len();
    let split = n.div_ceil(2);
    let mut out = Vec::with_capacity(n);
    out.extend_from_slice(&x[split..]);
    out.extend_from_slice(&x[..split]);
    out
}

/// MATLAB `ifftshift(x)`: moves `floor(n/2)..n` before `0..floor(n/2)` (exact inverse of `fftshift_vec`).
pub fn ifftshift_vec(x: &[C]) -> Vec<C> {
    let n = x.len();
    let split = n / 2;
    let mut out = Vec::with_capacity(n);
    out.extend_from_slice(&x[split..]);
    out.extend_from_slice(&x[..split]);
    out
}

/// MATLAB `fftshift(fft(x))` (forward unnormalized FFT, then centered).
pub fn fft_shift_forward(x: &[C]) -> Vec<C> {
    let mut buf = x.to_vec();
    fft_in_place(&mut buf);
    fftshift_vec(&buf)
}

/// MATLAB `ifft(ifftshift(X))` (exact inverse of [`fft_shift_forward`]).
pub fn ifft_unshift(x: &[C]) -> Vec<C> {
    let mut buf = ifftshift_vec(x);
    ifft_in_place(&mut buf);
    buf
}

// ---------------------------------------------------------------------------
// Individual MR_spectroS operations
// ---------------------------------------------------------------------------

/// Step 1: `UndoPhaseCycling` — negate every odd 0-based (even 1-based) transient
/// across all coils in `[n, n_coils, n_meas]`.
pub fn op_undo_phase_cycling(data: &mut [C], n: usize, n_coils: usize, n_meas: usize) {
    let stride_m = n * n_coils;
    for m in (1..n_meas).step_by(2) {
        for v in &mut data[m * stride_m..(m + 1) * stride_m] {
            *v = -*v;
        }
    }
}

/// Step 2 / 12: `Truncate` — zero samples from 1-based MATLAB index `trunc_point`
/// (`(trunc_point - 1)..n` 0-based) onwards, preserving length & bandwidth.
pub fn op_truncate_tail(data: &mut [C], n: usize, n_fids: usize, trunc_point_1based: usize) {
    if trunc_point_1based == 0 || trunc_point_1based > n {
        return;
    }
    let start = trunc_point_1based - 1;
    for k in 0..n_fids {
        for v in &mut data[k * n + start..(k + 1) * n] {
            *v = Z;
        }
    }
}

/// 2D Lagarias et al. (1998) Nelder-Mead simplex optimizer with scale-invariant
/// objective tolerances (`TolX = 1e-7`, `TolF = 1e-11`, `MaxIter = 800`,
/// `MaxFunEvals = 1000`).
fn nelder_mead_2d<F: Fn([f64; 2]) -> f64>(x0: [f64; 2], init_step: [f64; 2], f: F) -> [f64; 2] {
    const ALPHA: f64 = 1.0;
    const GAMMA: f64 = 2.0;
    const RHO: f64 = 0.5;
    const SIGMA: f64 = 0.5;
    const TOL_X: f64 = 1e-7;
    const TOL_F: f64 = 1e-11;
    const MAX_EVALS: usize = 1000;
    const MAX_ITER: usize = 800;

    let mut v = [x0, [x0[0] + init_step[0], x0[1]], [x0[0], x0[1] + init_step[1]]];
    let mut fv = [f(v[0]), f(v[1]), f(v[2])];
    let mut evals = 3usize;
    let mut iter = 0usize;

    let sort3 = |v: &mut [[f64; 2]; 3], fv: &mut [f64; 3]| {
        if fv[0] > fv[1] {
            fv.swap(0, 1);
            v.swap(0, 1);
        }
        if fv[1] > fv[2] {
            fv.swap(1, 2);
            v.swap(1, 2);
        }
        if fv[0] > fv[1] {
            fv.swap(0, 1);
            v.swap(0, 1);
        }
    };

    sort3(&mut v, &mut fv);
    while evals < MAX_EVALS && iter < MAX_ITER {
        let df = (fv[2] - fv[0]).abs().max((fv[1] - fv[0]).abs());
        let dx = (v[1][0] - v[0][0])
            .abs()
            .max((v[1][1] - v[0][1]).abs())
            .max((v[2][0] - v[0][0]).abs())
            .max((v[2][1] - v[0][1]).abs());
        if df <= TOL_F && dx <= TOL_X {
            break;
        }
        iter += 1;
        let xbar = [0.5 * (v[0][0] + v[1][0]), 0.5 * (v[0][1] + v[1][1])];
        let xr = [xbar[0] + ALPHA * (xbar[0] - v[2][0]), xbar[1] + ALPHA * (xbar[1] - v[2][1])];
        let fxr = f(xr);
        evals += 1;
        if fxr < fv[0] {
            let xe = [xbar[0] + GAMMA * (xr[0] - xbar[0]), xbar[1] + GAMMA * (xr[1] - xbar[1])];
            let fxe = f(xe);
            evals += 1;
            if fxe < fxr {
                v[2] = xe;
                fv[2] = fxe;
            } else {
                v[2] = xr;
                fv[2] = fxr;
            }
        } else if fxr < fv[1] {
            v[2] = xr;
            fv[2] = fxr;
        } else {
            let mut shrink = false;
            if fxr < fv[2] {
                let xc = [xbar[0] + RHO * (xr[0] - xbar[0]), xbar[1] + RHO * (xr[1] - xbar[1])];
                let fxc = f(xc);
                evals += 1;
                if fxc <= fxr {
                    v[2] = xc;
                    fv[2] = fxc;
                } else {
                    shrink = true;
                }
            } else {
                let xcc = [xbar[0] - RHO * (xbar[0] - v[2][0]), xbar[1] - RHO * (xbar[1] - v[2][1])];
                let fxcc = f(xcc);
                evals += 1;
                if fxcc < fv[2] {
                    v[2] = xcc;
                    fv[2] = fxcc;
                } else {
                    shrink = true;
                }
            }
            if shrink {
                for j in 1..3 {
                    v[j] = [v[0][0] + SIGMA * (v[j][0] - v[0][0]), v[0][1] + SIGMA * (v[j][1] - v[0][1])];
                    fv[j] = f(v[j]);
                    evals += 1;
                }
            }
        }
        sort3(&mut v, &mut fv);
    }
    v[0]
}

fn complex_gt_matlab(a: C, b: C) -> bool {
    let na = a.norm_sqr();
    let nb = b.norm_sqr();
    if na != nb {
        na > nb
    } else {
        a.arg() > b.arg()
    }
}

/// Step 3: `FrequencyAlign` — choose the strongest reference FID from the first
/// 30 samples across all coils and averages, estimate `(phi, f)` per transient
/// on that coil, and apply the identical shift to every coil.
///
/// Layout of `data`: column-major `[n, n_coils, n_meas]`.
/// Returns `(ref_coil, ref_avg, phases_rad, freqs_hz)`.
pub fn op_freq_align_fid_multicoil(
    data: &mut [C],
    n: usize,
    n_coils: usize,
    n_meas: usize,
    dwelltime: f64,
) -> (usize, usize, Vec<f64>, Vec<f64>) {
    if n_meas <= 1 || n == 0 || n_coils == 0 {
        return (0, 0, vec![0.0; n_meas], vec![0.0; n_meas]);
    }
    let n_check = n.min(30);
    let stride_m = n * n_coils;
    // Match MR_spectroS `FrequencyAlign.m`: search column-major over (avg, coil).
    let mut best_val = C::new(-1.0, 0.0);
    let mut has_best = false;
    let mut ref_coil = 0usize;
    let mut ref_avg = 0usize;
    for c in 0..n_coils {
        for m in 0..n_meas {
            let fid = &data[m * stride_m + c * n..m * stride_m + (c + 1) * n];
            let mut col_max = fid[0];
            for &z in &fid[1..n_check] {
                if complex_gt_matlab(z, col_max) {
                    col_max = z;
                }
            }
            if !has_best || complex_gt_matlab(col_max, best_val) {
                has_best = true;
                best_val = col_max;
                ref_coil = c;
                ref_avg = m;
            }
        }
    }

    let ref_fid: Vec<C> = data[ref_avg * stride_m + ref_coil * n..ref_avg * stride_m + (ref_coil + 1) * n].to_vec();
    let ref_energy: f64 = ref_fid.iter().map(|z| z.norm_sqr()).sum::<f64>().max(1e-30);
    // Only evaluate non-zero tail samples inside the inner objective (tail zeros contribute 0).
    let active_len = (0..n).rev().find(|&p| ref_fid[p] != Z).map_or(n, |p| p + 1);
    let two_pi_dt = 2.0 * PI * dwelltime;

    let mut phases = vec![0.0; n_meas];
    let mut freqs = vec![0.0; n_meas];
    for m in 0..n_meas {
        if m == ref_avg {
            continue;
        }
        let sig = &data[m * stride_m + ref_coil * n..m * stride_m + (ref_coil + 1) * n];
        let sig_active = (0..n).rev().find(|&p| sig[p] != Z).map_or(0, |p| p + 1).max(active_len);
        if sig_active == 0 {
            continue;
        }
        // Analytic initial zero-order phase at f=0 avoids Nelder-Mead stalling
        // when transients differ by a large phase angle.
        let mut inner0 = Z;
        for p in 0..sig_active {
            inner0 += ref_fid[p].conj() * sig[p];
        }
        let phi0 = inner0.arg();
        let opt = nelder_mead_2d([phi0, 0.0], [0.05, 1.0], |[phi, freq]| {
            // `exp(1i*(f(1) + 2*pi*f(2)*t))'` in MATLAB is `exp(-1i*(phi + 2*pi*freq*t))`.
            let step = C::from_polar(1.0, -two_pi_dt * freq);
            let mut rot = C::from_polar(1.0, -phi);
            let mut s = 0.0;
            for p in 0..sig_active {
                let d = ref_fid[p] - sig[p] * rot;
                s += d.norm_sqr();
                rot *= step;
            }
            s / ref_energy
        });
        phases[m] = opt[0];
        freqs[m] = opt[1];
    }

    // Apply per-average (phi, freq) identically to every coil.
    for m in 0..n_meas {
        let phi = phases[m];
        let freq = freqs[m];
        if phi == 0.0 && freq == 0.0 {
            continue;
        }
        let rot: Vec<C> = (0..n).map(|p| C::from_polar(1.0, -(phi + two_pi_dt * freq * p as f64))).collect();
        for c in 0..n_coils {
            let fid = &mut data[m * stride_m + c * n..m * stride_m + (c + 1) * n];
            for (v, &r) in fid.iter_mut().zip(&rot) {
                *v *= r;
            }
        }
    }

    (ref_coil, ref_avg, phases, freqs)
}

/// Step 4: `MC-Rescale` — find global real `r in [0.8, 1.2]` minimizing
/// `sum_{p, c, pair} |A - r * B|^2` and scale all even (1-based) transients `B`
/// in place. Returns `(r, clamped)`.
pub fn op_mc_rescale(data: &mut [C], n: usize, n_coils: usize, n_meas: usize) -> Result<(f64, bool), String> {
    if n_meas < 2 || n_meas % 2 != 0 {
        return Err(format!("Metabolite cycling requires an even number of averages (got {n_meas})."));
    }
    let stride_m = n * n_coils;
    let mut num = 0.0f64;
    let mut den = 0.0f64;
    for pair in 0..(n_meas / 2) {
        let a = &data[(2 * pair) * stride_m..(2 * pair + 1) * stride_m];
        let b = &data[(2 * pair + 1) * stride_m..(2 * pair + 2) * stride_m];
        for (&va, &vb) in a.iter().zip(b.iter()) {
            num += vb.re * va.re + vb.im * va.im; // Re(conj(B) * A)
            den += vb.norm_sqr();
        }
    }
    if !(den > 0.0) || !num.is_finite() {
        return Err("MC-Rescale failed: zero-energy or non-finite transients.".into());
    }
    let raw_r = num / den;
    let r = raw_r.clamp(0.8, 1.2);
    let clamped = (raw_r - r).abs() > 1e-15;
    for pair in 0..(n_meas / 2) {
        let b = &mut data[(2 * pair + 1) * stride_m..(2 * pair + 2) * stride_m];
        for v in b.iter_mut() {
            *v *= r;
        }
    }
    Ok((r, clamped))
}

/// Steps 5 & 6 (fused, streaming): `MC-Recon` (`M = A - B`, `W = A + B`) and
/// `AverageData` (sum across pairs into 1 block, preserving coils).
/// Returns `(metab_sum, water_sum)` each `[n, n_coils]`.
pub fn op_mc_recon_and_sum(data: &[C], n: usize, n_coils: usize, n_meas: usize) -> Result<(Vec<C>, Vec<C>), String> {
    if n_meas < 2 || n_meas % 2 != 0 {
        return Err(format!("MC-Recon requires an even number of averages (got {n_meas})."));
    }
    let stride_m = n * n_coils;
    let mut m_sum = vec![Z; stride_m];
    let mut w_sum = vec![Z; stride_m];
    for pair in 0..(n_meas / 2) {
        let a = &data[(2 * pair) * stride_m..(2 * pair + 1) * stride_m];
        let b = &data[(2 * pair + 1) * stride_m..(2 * pair + 2) * stride_m];
        for i in 0..stride_m {
            m_sum[i] += a[i] - b[i];
            w_sum[i] += a[i] + b[i];
        }
    }
    Ok((m_sum, w_sum))
}

/// Step 6 (non-MC): `AverageData` — sum all transients into 1 block `[n, n_coils]`.
pub fn op_sum_transients(data: &[C], n: usize, n_coils: usize, n_meas: usize) -> Vec<C> {
    let stride_m = n * n_coils;
    let mut sum = vec![Z; stride_m];
    for m in 0..n_meas {
        let slice = &data[m * stride_m..(m + 1) * stride_m];
        for (dst, &src) in sum.iter_mut().zip(slice.iter()) {
            *dst += src;
        }
    }
    sum
}

/// Step 7: `EddyCurrentCorrection` — per-coil pointwise `exp(-i * angle(W_c(t)))`
/// applied to both `metab` and `water` (`[n, n_coils]` each).
/// Corrected water becomes real and nonnegative at every point.
pub fn op_ecc_pointwise(metab: &mut [C], water: &mut [C]) -> Result<(), String> {
    if metab.len() != water.len() {
        return Err(format!(
            "Water reference size ({}) does not match metabolite size ({}) for per-coil ECC.",
            water.len(),
            metab.len()
        ));
    }
    for (m, w) in metab.iter_mut().zip(water.iter_mut()) {
        let norm = w.norm();
        if norm > 0.0 {
            // exp(-i * arg(w)) = conj(w) / |w|
            let rot = w.conj() / norm;
            *m *= rot;
            *w = C::new(norm, 0.0);
        }
    }
    Ok(())
}

/// Step 8: `CombineCoils` (SVD, Bydder et al. 2008, `CombineCoils.m`) — form
/// `HH = H^H * H` from `ref_channel` (`[n, n_coils]`, water when present else
/// metabolite), extract dominant singular vector, normalize weights by L1 sum
/// `sum(|w_c|)`, and orient sign deterministically so real-nonnegative water
/// combines with positive real weights.
///
/// Returns `(combined_metab, combined_water, weights)`.
pub fn op_combine_coils_svd(
    metab: &[C],
    water: Option<&[C]>,
    n: usize,
    n_coils: usize,
) -> (Vec<C>, Option<Vec<C>>, Vec<C>) {
    if n_coils <= 1 {
        return (metab[..n].to_vec(), water.map(|w| w[..n].to_vec()), vec![C::new(1.0, 0.0)]);
    }
    let h_src = water.unwrap_or(metab);
    let mut hh = CMat::zeros(n_coils, n_coils);
    for c2 in 0..n_coils {
        let col2 = &h_src[c2 * n..(c2 + 1) * n];
        for c1 in 0..=c2 {
            let col1 = &h_src[c1 * n..(c1 + 1) * n];
            let mut s = Z;
            for p in 0..n {
                s += col1[p].conj() * col2[p];
            }
            hh[(c1, c2)] = s;
            if c1 != c2 {
                hh[(c2, c1)] = s.conj();
            }
        }
    }
    let v = hermitian_top_eigvecs(hh, 1);
    let v1 = v.col_slice(0);
    // CombineCoils.m: weights = -V(:,1)' ; weights = weights / sum(abs(weights))
    // Orient overall unit phase deterministically so the combined signal keeps
    // positive real orientation when H is real nonnegative (post-ECC water).
    let mut weights: Vec<C> = v1.iter().map(|z| z.conj()).collect();
    let sum_abs: f64 = weights.iter().map(|z| z.norm()).sum();
    if sum_abs > 0.0 {
        for w in weights.iter_mut() {
            *w /= sum_abs;
        }
    }
    // Canonical sign/phase: pick the dominant-magnitude coil weight and rotate
    // by e^{-i arg(w_max)} so it is real positive (if H is real nonnegative, all
    // weights become real nonnegative, matching positive water peak!).
    let sum_re: f64 = weights.iter().map(|z| z.re).sum();
    let max_im: f64 = weights.iter().map(|z| z.im.abs()).fold(0.0, f64::max);
    if max_im < 1e-9 {
        if sum_re < 0.0 {
            for w in weights.iter_mut() {
                *w = -*w;
            }
        }
    } else if let Some(dom) = weights.iter().max_by(|a, b| a.norm_sqr().total_cmp(&b.norm_sqr())) {
        let nrm = dom.norm();
        if nrm > 0.0 {
            let phase_fix = dom.conj() / nrm;
            for w in weights.iter_mut() {
                *w *= phase_fix;
            }
        }
    }

    let combine = |src: &[C]| -> Vec<C> {
        let mut out = vec![Z; n];
        for c in 0..n_coils {
            let wc = weights[c];
            let col = &src[c * n..(c + 1) * n];
            for p in 0..n {
                out[p] += col[p] * wc;
            }
        }
        out
    };
    (combine(metab), water.map(combine), weights)
}

/// Step 9: `FrequencyAlignFreqDomain` — zero-fill `metab` by `zero_fill_factor`
/// (default 50), locate max `|Re(fftshift(fft(M_zf)))|` in `target_ppm ± search_area_ppm`,
/// and apply the frequency shift to both `metab` and `water`.
///
/// Uses `MR_spectroS`'s exact `convertPPMtoIndex` (+4.7 ppm mask) and
/// `getPpmVector` (+4.66 ppm shift) axis conventions.
/// Returns `(shift_ppm, shift_hz)`.
pub fn op_freq_align_spectra_naa(
    metab: &mut [C],
    mut water: Option<&mut [C]>,
    spectralwidth: f64,
    dwelltime: f64,
    txfrq: f64,
    target_ppm: f64,
    search_area_ppm: f64,
    zero_fill_factor: usize,
) -> Result<(f64, f64), String> {
    let n = metab.len();
    let zf = zero_fill_factor.max(1);
    let n_zf = n * zf;
    let tx_mhz = txfrq * 1e-6;
    if !(tx_mhz > 0.0) || !(spectralwidth > 0.0) || n_zf < 2 {
        return Err("FrequencyAlignFreqDomain requires positive transmitter frequency and bandwidth.".into());
    }
    let mut padded = vec![Z; n_zf];
    padded[..n].copy_from_slice(metab);
    let spec = fft_shift_forward(&padded);

    let lo = target_ppm - search_area_ppm;
    let hi = target_ppm + search_area_ppm;
    let step = spectralwidth / (n_zf - 1) as f64;
    let half_bw = 0.5 * spectralwidth;

    let mut best_idx: Option<usize> = None;
    let mut best_abs = -1.0f64;
    for k in 0..n_zf {
        let f_hz = -half_bw + step * k as f64;
        // convertPPMtoIndex.m uses +4.7 ppm center.
        let ppm_mask = f_hz / tx_mhz + 4.7;
        if ppm_mask >= lo && ppm_mask <= hi {
            let a = spec[k].re.abs();
            if a > best_abs {
                best_abs = a;
                best_idx = Some(k);
            }
        }
    }
    let Some(k_max) = best_idx else {
        return Err(format!("No spectral points in {lo:.3}-{hi:.3} ppm for frequency alignment."));
    };
    // getPpmVector.m uses +4.66 ppm center.
    let f_max = -half_bw + step * k_max as f64;
    let ppm_val = f_max / tx_mhz + 4.66;
    let shift_ppm = ppm_val - target_ppm;
    let shift_hz = shift_ppm * tx_mhz;

    // ApplyFrequencyShift.m: signal .* exp(1i*2*pi*shift_hz*t)' == exp(-1i*2*pi*shift_hz*t).
    let two_pi_dt = 2.0 * PI * dwelltime;
    for p in 0..n {
        let rot = C::from_polar(1.0, -two_pi_dt * shift_hz * p as f64);
        metab[p] *= rot;
        if let Some(w) = water.as_deref_mut() {
            w[p] *= rot;
        }
    }
    Ok((shift_ppm, shift_hz))
}

/// Fast FFT-accelerated leading left singular subspace `U` (`l × p`) of the
/// `l × m` Hankel matrix `D[r, c] = fid[r + c]` (`l + m = n`, `l <= m`).
///
/// Uses direct `hermitian_top_eigvecs(D * D^H, p)` for small `l <= 256` and
/// FFT-accelerated block subspace iteration (Rayleigh-Ritz on `Q^H D D^H Q`)
/// for larger `l`, matching MATLAB `svds(D, p)` to `< 1e-12` while running in
/// milliseconds in WebAssembly.
fn hankel_left_subspace_mrspectros(fid: &[C], l: usize, m: usize, p: usize) -> CMat {
    if l <= 256 {
        let mut gram = CMat::zeros(l, l);
        for r2 in 0..l {
            for r1 in 0..=r2 {
                let mut s = Z;
                for c in 0..m {
                    s += fid[r1 + c] * fid[r2 + c].conj();
                }
                gram[(r1, r2)] = s;
                if r1 != r2 {
                    gram[(r2, r1)] = s.conj();
                }
            }
        }
        return hermitian_top_eigvecs(gram, p);
    }

    // FFT convolution helper for Hankel matvecs D*v and D^H*u.
    let n = fid.len();
    let fft_len = (n + m).next_power_of_two();
    let mut fft_fid = vec![Z; fft_len];
    fft_fid[..n].copy_from_slice(fid);
    fft_in_place(&mut fft_fid);

    let mut fft_fid_conj = vec![Z; fft_len];
    for i in 0..n {
        fft_fid_conj[i] = fid[i].conj();
    }
    fft_in_place(&mut fft_fid_conj);

    let mut work = vec![Z; fft_len];
    let mut apply_d_dh = |u: &[C], out: &mut [C]| {
        // Step 1: z = D^H * u (len m): z[c] = sum_{r=0}^{l-1} conj(fid[r+c]) * u[r]
        // = (conj(fid) * rev(u))[c + l - 1]
        work.fill(Z);
        for r in 0..l {
            work[l - 1 - r] = u[r];
        }
        fft_in_place(&mut work);
        for k in 0..fft_len {
            work[k] *= fft_fid_conj[k];
        }
        ifft_in_place(&mut work);
        // Step 2: y = D * z (len l): y[r] = sum_{c=0}^{m-1} fid[r+c] * z[c]
        // = (fid * rev(z))[r + m - 1]
        let mut v_rev = vec![Z; fft_len];
        for c in 0..m {
            v_rev[m - 1 - c] = work[c + l - 1];
        }
        fft_in_place(&mut v_rev);
        for k in 0..fft_len {
            v_rev[k] *= fft_fid[k];
        }
        ifft_in_place(&mut v_rev);
        for r in 0..l {
            out[r] = v_rev[r + m - 1];
        }
    };

    // Deterministic starting block Q (l × q) with q = min(l, p + 25) via LCG.
    let q = (p + 25).min(l);
    let mut basis = CMat::zeros(l, q);
    let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
    for col in 0..q {
        for row in 0..l {
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let r1 = ((state >> 11) as f64) * (1.0 / ((1u64 << 53) as f64)) - 0.5;
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let r2 = ((state >> 11) as f64) * (1.0 / ((1u64 << 53) as f64)) - 0.5;
            basis[(row, col)] = C::new(r1, r2);
        }
    }
    orthonormalize_cmat(&mut basis);

    // Subspace iteration: Y = (D D^H) Q, re-orthonormalize.
    let mut y = CMat::zeros(l, q);
    let mut col_out = vec![Z; l];
    for _iter in 0..22 {
        for col in 0..q {
            apply_d_dh(basis.col_slice(col), &mut col_out);
            for r in 0..l {
                y[(r, col)] = col_out[r];
            }
        }
        orthonormalize_cmat(&mut y);
        std::mem::swap(&mut basis, &mut y);
    }

    // Rayleigh-Ritz on Q^H (D D^H) Q (q × q Hermitian).
    for col in 0..q {
        apply_d_dh(basis.col_slice(col), &mut col_out);
        for r in 0..l {
            y[(r, col)] = col_out[r];
        }
    }
    let mut small = CMat::zeros(q, q);
    for c2 in 0..q {
        let y2 = y.col_slice(c2);
        for c1 in 0..=c2 {
            let b1 = basis.col_slice(c1);
            let mut s = Z;
            for r in 0..l {
                s += b1[r].conj() * y2[r];
            }
            small[(c1, c2)] = s;
            if c1 != c2 {
                small[(c2, c1)] = s.conj();
            }
        }
    }
    let ritz = hermitian_top_eigvecs(small, p);
    let mut u = basis.mul(&ritz);
    orthonormalize_cmat(&mut u);
    u
}

fn orthonormalize_cmat(u: &mut CMat) {
    let m = u.rows;
    for c in 0..u.cols {
        for _ in 0..2 {
            for prev in 0..c {
                let mut s = Z;
                for r in 0..m {
                    s += u[(r, prev)].conj() * u[(r, c)];
                }
                for r in 0..m {
                    let d = u[(r, prev)] * s;
                    u[(r, c)] -= d;
                }
            }
        }
        let nrm = (0..m).map(|r| u[(r, c)].norm_sqr()).sum::<f64>().sqrt();
        if nrm > 0.0 {
            for r in 0..m {
                u[(r, c)] /= nrm;
            }
        }
    }
}

/// Step 10: Single pass of `MR_spectroS` HSVD water suppression (`Hsvd.m` +
/// `algorithms/hsvd.m`):
/// * Conjugates `metab` (`tmpData'`) on entry,
/// * Builds `(N - m) × m` Hankel matrix with `m = floor(2N/3)`,
/// * Extracts rank-`p` left singular subspace `U`,
/// * Solves `Z = (I + u_b^H u_b / (1 - u_b u_b^H)) U_top^H U_bot`,
/// * Retains strictly decaying poles (`-ln(|b|)/pi > 0`) with normalized
///   frequency `arg(b)/(2*pi)` strictly inside `[-bound_hz/sw, +bound_hz/sw]`,
/// * Fits complex amplitudes via Vandermonde least squares and subtracts the
///   conjugated fit (`tmpDataFitted'`) from `metab`.
///
/// Returns the number of removed water components.
pub fn op_hsvd_mrspectros_pass(
    metab: &mut [C],
    spectralwidth: f64,
    p: usize,
    bound_hz: f64,
) -> Result<usize, String> {
    let n = metab.len();
    let m = (2 * n) / 3;
    let l = n.saturating_sub(m);
    if l < p || p == 0 {
        return Err(format!("HSVD order p={p} is too large for N={n} (l={l})."));
    }
    let fid: Vec<C> = metab.iter().map(|z| z.conj()).collect();
    let energy: f64 = fid.iter().map(|z| z.norm_sqr()).sum();
    if !(energy > 0.0) {
        return Ok(0);
    }

    let u = hankel_left_subspace_mrspectros(&fid, l, m, p);

    // ubr = U(end, :) (row vector 1 × p)
    let ubr: Vec<C> = (0..p).map(|c| u[(l - 1, c)]).collect();
    let ubr_norm_sqr: f64 = ubr.iter().map(|z| z.norm_sqr()).sum();
    let denom = 1.0 - ubr_norm_sqr;
    if denom.abs() < 1e-14 {
        return Ok(0);
    }

    // M = U(1:end-1,:)' * U(2:end,:) (p × p)
    let mut mu = CMat::zeros(p, p);
    for c2 in 0..p {
        let u2 = u.col_slice(c2);
        for c1 in 0..p {
            let u1 = u.col_slice(c1);
            let mut s = Z;
            for r in 0..l - 1 {
                s += u1[r].conj() * u2[r + 1];
            }
            mu[(c1, c2)] = s;
        }
    }

    // Pmat = I + ubr' * ubr / (1 - ubr * ubr') (note MATLAB ubr is row, so ubr' is col conj)
    let mut pmat = CMat::zeros(p, p);
    for c2 in 0..p {
        for c1 in 0..p {
            let mut v = ubr[c1].conj() * ubr[c2] / denom;
            if c1 == c2 {
                v += C::new(1.0, 0.0);
            }
            pmat[(c1, c2)] = v;
        }
    }
    let z_mat = pmat.mul(&mu);
    let poles = eigvals(&z_mat);

    let bound_norm = bound_hz.abs() / spectralwidth;
    let selected: Vec<C> = poles
        .into_iter()
        .filter(|&b| {
            let r = b.norm();
            if !(r > 0.0 && r.is_finite()) {
                return false;
            }
            let lb_dt = -r.ln() / PI;
            let f_dt = b.arg() / (2.0 * PI);
            lb_dt > 0.0 && f_dt > -bound_norm && f_dt < bound_norm
        })
        .collect();

    let pp = selected.len();
    if pp == 0 {
        return Ok(0);
    }

    // Vandermonde matrix bm.' (n × pp): A[j, k] = selected[k]^j
    let mut a_mat = CMat::zeros(n, pp);
    for k in 0..pp {
        let b = selected[k];
        let mut pow = C::new(1.0, 0.0);
        for j in 0..n {
            a_mat[(j, k)] = pow;
            pow *= b;
        }
    }
    let rhs = CMat::from_col(&fid);
    let amps = lstsq(&a_mat, &rhs);
    for j in 0..n {
        let mut fit_j = Z;
        for k in 0..pp {
            fit_j += amps[(k, 0)] * a_mat[(j, k)];
        }
        metab[j] -= fit_j.conj();
    }
    Ok(pp)
}

/// Step 11: `ReverseMC` — find the max real bin `k_w` of `fftshift(fft(water))`,
/// negate `fftshift(fft(metab))[k_w..n]`, and inverse-transform back to time
/// domain. Water is untouched. Returns the 0-based `reverse_point` bin index.
pub fn op_reverse_mc(metab: &mut [C], water: &[C]) -> Result<usize, String> {
    let n = metab.len();
    if water.len() != n || n == 0 {
        return Err("ReverseMC requires a water channel matching the metabolite length.".into());
    }
    let ffts_water = fft_shift_forward(water);
    let mut max_idx = 0usize;
    let mut max_re = f64::NEG_INFINITY;
    for (k, z) in ffts_water.iter().enumerate() {
        if z.re > max_re {
            max_re = z.re;
            max_idx = k;
        }
    }
    let mut ffts_metab = fft_shift_forward(metab);
    for z in &mut ffts_metab[max_idx..n] {
        *z = -*z;
    }
    let reversed = ifft_unshift(&ffts_metab);
    metab.copy_from_slice(&reversed);
    Ok(max_idx)
}

// ---------------------------------------------------------------------------
// Spectra unpacking/packing & end-to-end pipeline
// ---------------------------------------------------------------------------

/// Unpack a FID-A `Spectra` into flat column-major `[n, n_coils, n_meas]`.
/// When `is_mc` and `s.dims.sub_specs > 0 && size == 2`, interleaves
/// `(subspec 0, subspec 1)` per pair into `2 * pairs` alternating transients.
fn unpack_multicoil(s: &Spectra, is_mc: bool) -> Result<(Vec<C>, usize, usize, usize), String> {
    let n = s.n();
    if n == 0 {
        return Err("Empty spectrum.".into());
    }
    let n_coils = if s.dims.coils > 0 { s.size(s.dims.coils) } else { 1 };
    let n_avg = if s.dims.averages > 0 { s.size(s.dims.averages) } else { 1 };
    let n_sub = if s.dims.sub_specs > 0 { s.size(s.dims.sub_specs) } else { 1 };
    let n_ext = if s.dims.extras > 0 { s.size(s.dims.extras) } else { 1 };
    if n_ext > 1 {
        return Err(format!("MR_spectroS pipeline does not support extras dimension (len {n_ext})."));
    }
    if n_sub > 1 && !(is_mc && n_sub == 2) {
        return Err(format!("MR_spectroS cannot process {n_sub} subspectra in non-MC mode (use FID-A for ISIS/SPECIAL or MEGA-PRESS, or MR_spectroS MC for 2-subspectrum metabolite-cycled data)."));
    }

    // Compute 0-based strides of each logical axis in `s.sz`.
    let axis_stride = |dim1: usize| -> usize {
        if dim1 == 0 {
            0
        } else {
            s.sz[..dim1 - 1].iter().product()
        }
    };
    let st_c = axis_stride(s.dims.coils);
    let st_a = axis_stride(s.dims.averages);
    let st_s = axis_stride(s.dims.sub_specs);

    let n_meas = if is_mc && n_sub == 2 { n_avg * 2 } else { n_avg };
    let mut out = vec![Z; n * n_coils * n_meas];
    if is_mc && n_sub == 2 {
        for a in 0..n_avg {
            for sub in 0..2 {
                let m = 2 * a + sub;
                for c in 0..n_coils {
                    let src_off = c * st_c + a * st_a + sub * st_s;
                    let dst_off = (m * n_coils + c) * n;
                    out[dst_off..dst_off + n].copy_from_slice(&s.fids[src_off..src_off + n]);
                }
            }
        }
    } else {
        for a in 0..n_avg {
            for c in 0..n_coils {
                let src_off = c * st_c + a * st_a;
                let dst_off = (a * n_coils + c) * n;
                out[dst_off..dst_off + n].copy_from_slice(&s.fids[src_off..src_off + n]);
            }
        }
    }
    Ok((out, n, n_coils, n_meas))
}

fn pack_1d_spectra(template: &Spectra, fids: Vec<C>, freqcorrected: bool) -> Spectra {
    let n = fids.len();
    Spectra {
        fids,
        sz: vec![n, 1],
        dims: Dims { t: 1, coils: 0, averages: 0, sub_specs: 0, extras: 0 },
        ppm: ppm_axis(n, template.spectralwidth, template.bo),
        t: t_axis(n, template.dwelltime),
        spectralwidth: template.spectralwidth,
        dwelltime: template.dwelltime,
        txfrq: template.txfrq,
        te: template.te,
        tm: template.tm,
        tr: template.tr,
        bo: template.bo,
        seq: template.seq.clone(),
        date: template.date.clone(),
        averages: 1,
        raw_averages: template.raw_averages,
        subspecs: 1,
        raw_subspecs: template.raw_subspecs,
        points_to_leftshift: 0.0,
        flags: Flags {
            writtentostruct: true,
            gotparams: true,
            averaged: true,
            addedrcvrs: true,
            freqcorrected,
            phasecorrected: true,
            ..Default::default()
        },
        nucleus: template.nucleus.clone(),
    }
}

/// Run the full `MR_spectroS` pipeline on loaded `raw` (and optional paired
/// external water `raww` when `opts.is_mc == false`).
pub fn run_mrspectros_auto(
    raw: &Spectra,
    raww: Option<&Spectra>,
    opts: &MrSpectrosOptions,
    capture_checkpoints: bool,
    progress: &mut dyn FnMut(&str, f32),
    cancelled: &dyn Fn() -> bool,
) -> Result<MrSpectrosOutput, String> {
    let mut step = |msg: &str, frac: f32| -> Result<(), String> {
        if cancelled() {
            return Err(CANCELLED.into());
        }
        progress(msg, frac);
        Ok(())
    };

    step("Unpacking acquisitions (MR_spectroS)", 0.02)?;
    let (mut data, n, n_coils, n_meas) = unpack_multicoil(raw, opts.is_mc)?;
    if opts.is_mc && (n_meas < 2 || n_meas % 2 != 0) {
        return Err(format!("Metabolite cycling requires an even number of transients (got {n_meas})."));
    }

    let mut report = MrSpectrosReport {
        pipeline: if opts.is_mc { "mr_spectros_mc" } else { "mr_spectros" }.into(),
        is_mc: opts.is_mc,
        undo_phase_cycling: opts.is_mc && opts.undo_phase_cycling,
        averages_raw: n_meas,
        pairs: if opts.is_mc { n_meas / 2 } else { n_meas },
        coils: n_coils,
        ..Default::default()
    };
    let mut ck = capture_checkpoints.then(MrSpectrosCheckpoints::default);

    // Prepare external water (non-MC only) and validate coil/length compatibility.
    let (ext_water_sum, ext_water_n_avg): (Option<Vec<C>>, usize) = if !opts.is_mc {
        if let Some(w) = raww {
            let (w_data, wn, wc, wm) = unpack_multicoil(w, false)?;
            if wn != n {
                report.warnings.push(format!(
                    "Water reference length ({wn}) differs from spectrum ({n}); skipping external water."
                ));
                (None, 0)
            } else if wc != n_coils {
                report.warnings.push(format!(
                    "Water reference has {wc} coils while spectrum has {n_coils}; skipping per-coil ECC."
                ));
                (None, 0)
            } else {
                (Some(op_sum_transients(&w_data, wn, wc, wm)), wm)
            }
        } else {
            (None, 0)
        }
    } else {
        (None, 0)
    };

    // Unprocessed reference trace for before/after visualization.
    let noproc_m = if opts.is_mc {
        let mut tmp = data.clone();
        if opts.undo_phase_cycling {
            op_undo_phase_cycling(&mut tmp, n, n_coils, n_meas);
        }
        let (ms, ws) = op_mc_recon_and_sum(&tmp, n, n_coils, n_meas)?;
        let (comb_m, _, _) = op_combine_coils_svd(&ms, Some(&ws), n, n_coils);
        comb_m
    } else {
        let ms = op_sum_transients(&data, n, n_coils, n_meas);
        let (comb_m, _, _) = op_combine_coils_svd(&ms, ext_water_sum.as_deref(), n, n_coils);
        comb_m
    };

    // Step 1: Undo detector phase cycling (MC).
    if opts.is_mc && opts.undo_phase_cycling {
        step("Undoing detector phase cycling", 0.06)?;
        op_undo_phase_cycling(&mut data, n, n_coils, n_meas);
    }

    // Step 2: Initial tail-zero truncation (default 250 ms).
    if let Some(ms) = opts.initial_truncate_ms {
        if ms > 0.0 && raw.dwelltime > 0.0 {
            let tp = (ms / (raw.dwelltime * 1e3)).floor() as usize;
            if tp >= 1 && tp <= n {
                step("Truncating FID tail", 0.10)?;
                op_truncate_tail(&mut data, n, n_coils * n_meas, tp);
                report.initial_truncate_point = Some(tp);
            } else {
                report.warnings.push(format!(
                    "Initial truncation ({ms:.0} ms) exceeds FID duration ({:.1} ms); skipped.",
                    n as f64 * raw.dwelltime * 1e3
                ));
            }
        }
    }
    if let Some(c) = ck.as_mut() {
        c.after_truncate = data.clone();
    }

    // Step 3: Pre-coil-combine time-domain FID alignment.
    if opts.freq_align_fid && n_meas > 1 {
        step("Frequency aligning FIDs", 0.22)?;
        let (rc, ra, ph, fr) = op_freq_align_fid_multicoil(&mut data, n, n_coils, n_meas, raw.dwelltime);
        report.ref_coil = rc;
        report.ref_average = ra;
        report.fid_phase_rad = ph;
        report.fid_freq_hz = fr;
    }
    if let Some(c) = ck.as_mut() {
        c.after_freq_align_fid = data.clone();
    }

    // Step 4: MC-Rescale (MC only).
    if opts.is_mc && opts.mc_rescale {
        step("Rescaling metabolite-cycled transients", 0.35)?;
        let (r, clamped) = op_mc_rescale(&mut data, n, n_coils, n_meas)?;
        report.mc_rescale_factor = Some(r);
        report.mc_rescale_clamped = clamped;
        if clamped {
            report.warnings.push(format!("MC-Rescale factor hit clamp boundary ({r:.4})."));
        }
    }
    if let Some(c) = ck.as_mut() {
        if opts.is_mc {
            c.after_rescale = data.clone();
        }
    }

    // Steps 5 & 6: MC-Recon + AverageData (or non-MC AverageData).
    step(if opts.is_mc { "Reconstructing and summing MC pairs" } else { "Summing averages" }, 0.42)?;
    let (mut m_coils, mut w_coils) = if opts.is_mc {
        let (ms, ws) = op_mc_recon_and_sum(&data, n, n_coils, n_meas)?;
        (ms, Some(ws))
    } else {
        (op_sum_transients(&data, n, n_coils, n_meas), ext_water_sum)
    };
    drop(data);
    if let Some(c) = ck.as_mut() {
        c.after_average_m = m_coils.clone();
        c.after_average_w = w_coils.clone();
    }

    // Step 7: Per-coil pointwise Eddy Current Correction.
    if opts.ecc {
        if let Some(ref mut w) = w_coils {
            step("Applying per-coil eddy-current correction", 0.50)?;
            op_ecc_pointwise(&mut m_coils, w)?;
            report.ecc_applied = true;
        } else {
            report.warnings.push("No water reference available; per-coil ECC skipped.".into());
        }
    }
    if let Some(c) = ck.as_mut() {
        c.after_ecc_m = m_coils.clone();
        c.after_ecc_w = w_coils.clone();
    }

    // Step 8: SVD Coil Combination.
    step("Combining receiver coils (SVD)", 0.58)?;
    let (mut m_1d, mut w_1d, weights) = op_combine_coils_svd(&m_coils, w_coils.as_deref(), n, n_coils);
    report.coil_weights_re = weights.iter().map(|z| z.re).collect();
    report.coil_weights_im = weights.iter().map(|z| z.im).collect();
    report.coil_weights_from_water = w_coils.is_some();
    drop(m_coils);
    drop(w_coils);
    if let Some(c) = ck.as_mut() {
        c.after_coil_combine_m = m_1d.clone();
        c.after_coil_combine_w = w_1d.clone();
    }

    // Step 9: Frequency-domain spectral alignment (NAA 2.008 ppm).
    if opts.freq_align_spectra {
        step("Aligning spectrum to NAA", 0.66)?;
        match op_freq_align_spectra_naa(
            &mut m_1d,
            w_1d.as_deref_mut(),
            raw.spectralwidth,
            raw.dwelltime,
            raw.txfrq,
            opts.target_ppm,
            opts.search_area_ppm,
            opts.zero_fill_factor,
        ) {
            Ok((sppm, shz)) => {
                report.spec_shift_ppm = sppm;
                report.spec_shift_hz = shz;
            }
            Err(e) => report.warnings.push(format!("FrequencyAlignFreqDomain skipped: {e}")),
        }
    }
    if let Some(c) = ck.as_mut() {
        c.after_freq_align_spec_m = m_1d.clone();
        c.after_freq_align_spec_w = w_1d.clone();
    }

    // Step 10: HSVD water suppression (3 passes on metabolite channel).
    if opts.suppress_h2o && opts.hsvd_passes > 0 {
        for pass in 0..opts.hsvd_passes {
            step(
                &format!("Suppressing residual H2O (HSVD pass {}/{})", pass + 1, opts.hsvd_passes),
                0.70 + 0.14 * (pass as f32 / opts.hsvd_passes as f32),
            )?;
            let removed = op_hsvd_mrspectros_pass(&mut m_1d, raw.spectralwidth, opts.hsvd_order, opts.hsvd_bound_hz)?;
            report.hsvd_passes_run += 1;
            report.hsvd_removed_components.push(removed);
        }
    }
    if let Some(c) = ck.as_mut() {
        c.after_hsvd_m = m_1d.clone();
    }

    // Step 11: Reverse MC (+ optional 4th HSVD pass).
    if opts.is_mc {
        if let Some(ref w) = w_1d {
            step("Reversing metabolite cycling", 0.86)?;
            let bin = op_reverse_mc(&mut m_1d, w)?;
            report.reverse_mc_bin = Some(bin);
            if opts.suppress_h2o && opts.post_reverse_hsvd {
                step("Post-ReverseMC H2O suppression (HSVD)", 0.90)?;
                let removed = op_hsvd_mrspectros_pass(&mut m_1d, raw.spectralwidth, opts.hsvd_order, opts.hsvd_bound_hz)?;
                report.hsvd_passes_run += 1;
                report.hsvd_removed_components.push(removed);
            }
        }
    }
    if let Some(c) = ck.as_mut() {
        if opts.is_mc {
            c.after_reverse_mc_m = m_1d.clone();
        }
    }

    // Step 12: Final tail-zero truncation (default 200 ms).
    if let Some(ms) = opts.final_truncate_ms {
        if ms > 0.0 && raw.dwelltime > 0.0 {
            let tp = (ms / (raw.dwelltime * 1e3)).floor() as usize;
            if tp >= 1 && tp <= n {
                step("Final FID truncation", 0.94)?;
                op_truncate_tail(&mut m_1d, n, 1, tp);
                report.final_truncate_point = Some(tp);
            }
        }
    }
    if let Some(c) = ck.as_mut() {
        c.after_final_truncate_m = m_1d.clone();
    }

    // Normalize summed amplitudes by transient counts for physically calibrated
    // LCModel water scaling (`S_M / S_W`) when requested.
    if opts.normalize_averages {
        let m_div = if opts.is_mc { (n_meas / 2).max(1) } else { n_meas.max(1) } as f64;
        for z in m_1d.iter_mut() {
            *z /= m_div;
        }
        if let Some(ref mut w) = w_1d {
            let w_div = if opts.is_mc { (n_meas / 2).max(1) } else { ext_water_n_avg.max(1) } as f64;
            for z in w.iter_mut() {
                *z /= w_div;
            }
        }
    }

    let out = pack_1d_spectra(raw, m_1d, opts.freq_align_fid || opts.freq_align_spectra);
    let outw = w_1d.map(|w| {
        let tmpl = if !opts.is_mc { raww.unwrap_or(raw) } else { raw };
        pack_1d_spectra(tmpl, w, opts.freq_align_spectra)
    });
    let out_noproc = pack_1d_spectra(raw, noproc_m, false);

    step("Measuring SNR and linewidth", 0.97)?;
    match op_get_snr(&out, 1.8, 2.2, -2.0, 0.0) {
        Ok(s) => report.snr = Some(s.snr),
        Err(e) => report.warnings.push(format!("SNR: {e}")),
    }
    match op_get_lw(&out, 1.8, 2.2, 8.0) {
        Ok(v) => report.linewidth_naa = Some(v),
        Err(e) => report.warnings.push(format!("NAA linewidth: {e}")),
    }
    if let Some(ref w) = outw {
        match op_get_lw(w, 4.4, 5.0, 8.0) {
            Ok(v) => report.linewidth_water = Some(v),
            Err(e) => report.warnings.push(format!("Water linewidth: {e}")),
        }
    }
    step("Done", 1.0)?;

    Ok(MrSpectrosOutput { out, outw, out_noproc, report, checkpoints: ck })
}

/// Export a processed 1D `Spectra` in `MR_spectroS` / `ProFit-1D` `.RAW` format
/// (`ExportLCModelBasis.m`: `BRUKER= T`, `(2E16.6)` pairs without conjugation,
/// optional 3 Hz Lorentzian reference singlet at `-4.7 ppm` = 0 ppm).
pub fn export_mrspectros_raw(s: &Spectra, te_ms: f64, seq: &str, add_singlet_0ppm: bool) -> String {
    let n = s.n();
    let dt_ms = s.dwelltime * 1e3;
    let sw = if dt_ms > 0.0 { 1.0e3 / dt_ms } else { s.spectralwidth };
    let scan_mhz = s.txfrq * 1e-6;
    let seq_name = if seq.trim().is_empty() { "STEAM" } else { seq.trim() };

    let mut out = String::with_capacity(256 + 34 * n);
    out.push_str(&format!(" Sweep Width = {:.0} Hz\n", sw));
    out.push_str(&format!(" Vector Size = {n} points\n"));
    out.push_str(&format!(" B0 Field = {:.4} MHz\n", scan_mhz));
    out.push_str(if add_singlet_0ppm { " Ref Singlet = True\n" } else { " Ref Singlet = False\n" });
    out.push_str(" $SEQPAR\n");
    out.push_str(&format!(" ECHOT = {:.0}.\n", te_ms));
    out.push_str(&format!(" HZPPM= {:.4}\n", scan_mhz));
    out.push_str(&format!(" SEQ = '{seq_name}'\n"));
    out.push_str(" $END\n");
    out.push_str(" $NMID\n");
    out.push_str(" ID='ANONYMOUS'\n");
    out.push_str(" FMTDAT='(2E16.6)'\n");
    out.push_str(" BRUKER= T\n");
    out.push_str(" $END\n");

    let amp0 = if n > 0 { 0.05 * s.fids[0].norm() } else { 0.0 };
    let t2_ms = 1e3 / (PI * 3.0);
    let f_ref = -4.7 * scan_mhz;
    let n_denom = (n.saturating_sub(1)).max(1) as f64;
    for (j, &z) in s.fids[..n].iter().enumerate() {
        let mut v = z;
        if add_singlet_0ppm {
            // ExportLCModelBasis.m line 54: time = linspace(0, dwellTimeMs*NSamples, NSamples)
            let t_ms = (dt_ms * n as f64) * (j as f64 / n_denom);
            let s_j = C::from_polar(amp0 * (-t_ms / t2_ms).exp(), 2.0 * PI * f_ref * t_ms * 1e-3);
            v += s_j;
        }
        out.push_str(&format!("{:15.6E}{:15.6E}\n", v.re, v.im));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synth_peak(n: usize, dt: f64, txfrq: f64, ppm: f64, amp: f64, lb_hz: f64, phase_rad: f64) -> Vec<C> {
        // MR_spectroS convention: peak at `ppm` has frequency (ppm - 4.66) * tx_mhz
        // in fftshift(fft(fid)) -> exp(+i * 2*pi * f * t).
        let f_hz = (ppm - 4.66) * txfrq * 1e-6;
        (0..n)
            .map(|p| {
                let t = p as f64 * dt;
                C::from_polar(amp * (-PI * lb_hz * t).exp(), phase_rad + 2.0 * PI * f_hz * t)
            })
            .collect()
    }

    #[test]
    fn fft_shift_round_trip_even_and_odd() {
        for n in [16usize, 17] {
            let x: Vec<C> = (0..n).map(|i| C::new((i as f64 * 0.3).sin(), (i as f64 * 0.7).cos())).collect();
            let y = ifft_unshift(&fft_shift_forward(&x));
            let err = x.iter().zip(&y).map(|(a, b)| (a - b).norm()).fold(0.0, f64::max);
            assert!(err < 1e-13, "n={n} err={err}");
        }
    }

    #[test]
    fn synthetic_mc_12_step_recovers_upfield_and_downfield_and_suppresses_water() {
        let n = 512;
        let sw = 4000.0;
        let dt = 1.0 / sw;
        let txfrq = 127.76e6; // 3 T
        let n_coils = 4;
        let n_pairs = 4;
        let n_meas = n_pairs * 2;
        let true_r = 1.07;

        let water_base = synth_peak(n, dt, txfrq, 4.66, 100.0, 5.0, 0.0);
        let naa_base = synth_peak(n, dt, txfrq, 2.008, 4.0, 4.0, 0.0); // upfield (< 4.66)
        let df_base = synth_peak(n, dt, txfrq, 7.80, 2.5, 6.0, 0.0); // downfield (> 4.66)

        // Build alternating MC states:
        // State A: water + downfield - upfield  (Wait: ReverseMC negates >= k_w, i.e., downfield!)
        // In MR_spectroS:
        //   Acq 1 (A): +upfield + water - downfield -> wait, check ReverseMC.m lines 24-35!
        //   Actually in fftshift(fft): low ppm (upfield) is indices < k_w, high ppm (downfield) is indices >= k_w.
        //   So M = A - rB having (+upfield, -downfield) becomes (+upfield, +downfield) after negating k_w..end!
        let mut raw_fids = vec![Z; n * n_coils * n_meas];
        let coil_gains = [1.0, 0.7, 0.4, 0.25];
        let coil_phases = [0.2, -0.8, 1.3, -2.1];
        for pair in 0..n_pairs {
            for state in 0..2 {
                let m = 2 * pair + state;
                let df_hz = (m as f64 - 3.5) * 1.5;
                let dphi = (m as f64 - 3.5) * 0.12;
                let inv_scale = if state == 1 { 1.0 / true_r } else { 1.0 };
                let det_sign = if state == 1 { -1.0 } else { 1.0 };
                for c in 0..n_coils {
                    for p in 0..n {
                        let t = p as f64 * dt;
                        // Eddy-current phase per coil
                        let ec = 0.25 * (c as f64 + 1.0) * (-t / 0.03).exp();
                        let metab = if state == 0 {
                            naa_base[p] - df_base[p]
                        } else {
                            -naa_base[p] + df_base[p]
                        };
                        let sig = (water_base[p] + metab) * inv_scale * det_sign;
                        let drifted = sig * C::from_polar(coil_gains[c], coil_phases[c] + ec + dphi + 2.0 * PI * df_hz * t);
                        raw_fids[(m * n_coils + c) * n + p] = drifted;
                    }
                }
            }
        }

        let spec = Spectra {
            fids: raw_fids,
            sz: vec![n, n_coils, n_meas],
            dims: Dims { t: 1, coils: 2, averages: 3, sub_specs: 0, extras: 0 },
            ppm: ppm_axis(n, sw, txfrq / 42.577e6),
            t: t_axis(n, dt),
            spectralwidth: sw,
            dwelltime: dt,
            txfrq,
            te: 24.0,
            tm: None,
            tr: 4000.0,
            bo: txfrq / 42.577e6,
            seq: "sLASER".into(),
            averages: n_meas,
            raw_averages: n_meas,
            subspecs: 1,
            raw_subspecs: 1,
            nucleus: "1H".into(),
            ..Default::default()
        };

        let opts = MrSpectrosOptions {
            is_mc: true,
            undo_phase_cycling: true,
            initial_truncate_ms: None,
            final_truncate_ms: None,
            hsvd_order: 10,
            hsvd_passes: 2,
            ..Default::default()
        };
        let res = run_mrspectros_auto(&spec, None, &opts, true, &mut |_, _| {}, &|| false).expect("MC pipeline");
        let r_est = res.report.mc_rescale_factor.expect("rescale factor");
        // Analytic optimum of sum|A - rB|^2 is r * (||W||^2 - ||M||^2) / (||W||^2 + ||M||^2) ≈ 1.0649
        assert!((r_est - 1.0649).abs() < 1e-3, "r_est={r_est}");
        assert!(res.report.ecc_applied);
        assert!(res.report.reverse_mc_bin.is_some());
        assert!(res.outw.is_some());

        // Verify both NAA (2.008 ppm) and downfield peak (7.80 ppm) are real and positive after ReverseMC!
        let ffts = fft_shift_forward(&res.out.fids);
        let step = sw / (n - 1) as f64;
        let peak_in = |lo: f64, hi: f64| -> f64 {
            (0..n)
                .filter(|&k| {
                    let p = (-0.5 * sw + step * k as f64) / (txfrq * 1e-6) + 4.66;
                    p >= lo && p <= hi
                })
                .map(|k| ffts[k].re)
                .fold(f64::NEG_INFINITY, f64::max)
        };
        let naa_pk = peak_in(1.85, 2.15);
        let df_pk = peak_in(7.6, 8.0);
        let h2o_pk = peak_in(4.4, 4.9).abs();
        assert!(naa_pk > 50.0, "NAA peak should be positive, got {naa_pk}");
        assert!(df_pk > 20.0, "Downfield peak should be positive after ReverseMC, got {df_pk}");
        assert!(h2o_pk < 0.1 * naa_pk, "Water should be suppressed by HSVD, got {h2o_pk} vs NAA {naa_pk}");
    }
}
