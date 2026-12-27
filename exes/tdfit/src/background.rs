//! Time-domain preprocessing for QUEST:
//! - Klose eddy-current correction (Klose 1990)
//! - Residual water removal by HSVD/HLSVD (Barkhuijsen 1987; Pijnappel 1992)
//! - Water reference t=0 amplitude extrapolation for absolute scaling
//! - Subtract-QUEST broad macromolecule background estimation (Ratiney et al. 2004, 2005)
//!
//! Reuses `fida::ops::water` (Gram-matrix subspace HSVD) through a minimal `Spectra` adapter.

use fida::io::common::{fresh_flags, octave_range, time_axis};
use fida::ops::water::{op_hsvd_fit, op_remove_water};
use fida::spectra::{Dims, Spectra};
use num_complex::Complex64 as C;
use std::f64::consts::PI;

use crate::linalg::solve_linear;

/// Build a single-FID FID-A `Spectra` from an LCModel `.RAW`-convention FID (`fid_fida = conj(fid_raw)`).
fn to_fida_spectra(fid_raw: &[C], dt: f64, hzpppm: f64) -> Spectra {
    let n = fid_raw.len();
    let sw = 1.0 / dt;
    let sw_ppm = sw / hzpppm;
    let ppm = if n >= 2 {
        octave_range(4.65 + sw_ppm / 2.0, -sw_ppm / (n as f64 - 1.0), 4.65 - sw_ppm / 2.0)
    } else {
        vec![4.65; n]
    };
    let t = time_axis(dt, n);
    let mut flags = fresh_flags();
    flags.averaged = true;
    flags.addedrcvrs = true;
    Spectra {
        fids: fid_raw.iter().map(|z| z.conj()).collect(),
        sz: vec![n, 1],
        dims: Dims {
            t: 1,
            coils: 0,
            averages: 0,
            sub_specs: 0,
            extras: 0,
        },
        ppm,
        t,
        spectralwidth: sw,
        dwelltime: dt,
        txfrq: hzpppm * 1e6,
        te: 0.0,
        tm: None,
        tr: 0.0,
        bo: hzpppm / 42.577,
        seq: "PRESS".into(),
        date: String::new(),
        averages: 1,
        raw_averages: 1,
        subspecs: 1,
        raw_subspecs: 1,
        points_to_leftshift: 0.0,
        flags,
        nucleus: "1H".into(),
    }
}

/// Klose (1990) eddy-current phase correction using the unsuppressed water FID.
/// Unwraps the water phase starting from the early peak (robust to Bruker/dead-time first-point
/// attenuation), tracks the instantaneous phase while `|w[k]| > 2%` of peak, and extrapolates
/// linearly using the high-SNR mean water frequency slope across the tail so a residual water
/// frequency offset never distorts lineshapes. Restores the extrapolated `t = 0` phase and
/// returns `(corrected_fid, applied)`.
pub fn klose_ecc(metab: &[C], water: &[C]) -> (Vec<C>, bool) {
    let n = metab.len().min(water.len());
    if n < 2 {
        return (metab.to_vec(), false);
    }
    let mut peak_idx = 0usize;
    let mut w_peak = 0.0_f64;
    for (k, z) in water.iter().take(n.min(32)).enumerate() {
        let m = z.norm();
        if m > w_peak {
            w_peak = m;
            peak_idx = k;
        }
    }
    if w_peak <= 1e-30 {
        return (metab.to_vec(), false);
    }
    let thresh = w_peak * 0.02;
    let strong_thresh = w_peak * 0.10;
    let mut phi = vec![0.0_f64; metab.len()];
    let mut valid = vec![false; n];
    phi[peak_idx] = water[peak_idx].im.atan2(water[peak_idx].re);
    valid[peak_idx] = true;

    // Unwrap forward from peak_idx while envelope exceeds 2% of peak.
    let mut last_valid = peak_idx;
    let mut slope_num = 0.0_f64;
    let mut slope_den = 0.0_f64;
    for k in (peak_idx + 1)..n {
        let mag = water[k].norm();
        if mag <= thresh {
            break;
        }
        let raw_ang = water[k].im.atan2(water[k].re);
        let mut dphi = raw_ang - phi[k - 1];
        dphi = (dphi + PI).rem_euclid(2.0 * PI) - PI;
        phi[k] = phi[k - 1] + dphi;
        valid[k] = true;
        last_valid = k;
        if mag > strong_thresh && water[k - 1].norm() > strong_thresh {
            let wgt = (mag / w_peak).powi(2);
            slope_num += wgt * dphi;
            slope_den += wgt;
        }
    }
    let omega_w = if slope_den > 1e-12 { slope_num / slope_den } else { 0.0 };

    // Unwrap backward from peak_idx (or extrapolate linearly if an early point is attenuated).
    for k in (0..peak_idx).rev() {
        let mag = water[k].norm();
        if mag > thresh {
            let raw_ang = water[k].im.atan2(water[k].re);
            let mut dphi = raw_ang - phi[k + 1];
            dphi = (dphi + PI).rem_euclid(2.0 * PI) - PI;
            phi[k] = phi[k + 1] + dphi;
            valid[k] = true;
        } else {
            phi[k] = phi[k + 1] - omega_w;
        }
    }
    // Extrapolate tail smoothly using omega_w so water frequency offset stays coherent.
    for k in (last_valid + 1)..metab.len() {
        phi[k] = phi[k - 1] + omega_w;
    }

    let phi0 = phi[0];
    let mut out = metab.to_vec();
    for k in 0..metab.len() {
        let corr = C::from_polar(1.0, -(phi[k] - phi0));
        out[k] *= corr;
    }
    (out, true)
}

/// Estimate the exact `t = 0` amplitude of an isolated singlet in `ppm_band`
/// from a noiseless basis FID using low-order HSVD.
pub fn estimate_singlet_amp_t0(fid: &[C], dt: f64, hzpppm: f64, ppm_band: [f64; 2]) -> Option<f64> {
    let seg_len = fid.len().min(256);
    if seg_len < 32 {
        return None;
    }
    let sp = to_fida_spectra(&fid[..seg_len], dt, hzpppm);
    let h = op_hsvd_fit(&sp, ppm_band, 6, None).ok()?;
    let mut sum = C::new(0.0, 0.0);
    let mut count = 0usize;
    for c in 0..h.components.amp.len() {
        let amp = h.components.amp[c];
        let ph = h.components.phase[c];
        let alpha = h.components.damp[c];
        if amp.is_finite() && amp > 0.0 && alpha >= 0.0 && alpha < PI * 200.0 {
            sum += C::from_polar(amp, ph);
            count += 1;
        }
    }
    let mag = sum.norm();
    if count > 0 && mag.is_finite() && mag > 1e-6 {
        Some(mag)
    } else {
        None
    }
}

/// Estimate the unsuppressed water FID amplitude at `t = 0` (`A_w`) for absolute scaling.
/// Handles first-point digital-filter attenuation (e.g. Bruker leftshift where `|w[0]| < 0.75 |w[1]|`)
/// by fitting decaying water-band HSVD poles over the early FID and extrapolating to `t = 0`.
pub fn estimate_water_amp_t0(water: &[C], dt: f64, hzpppm: f64) -> f64 {
    let n = water.len();
    if n == 0 {
        return 0.0;
    }
    if n == 1 {
        return water[0].norm();
    }
    let start = if water[0].norm() < 0.75 * water[1].norm() { 1 } else { 0 };
    let seg_len = (n - start).min(256);
    if seg_len >= 16 {
        let sp = to_fida_spectra(&water[start..start + seg_len], dt, hzpppm);
        if let Ok(h) = op_hsvd_fit(&sp, [3.6, 5.7], 8, None) {
            let mut sum_t0 = C::new(0.0, 0.0);
            let mut kept = 0usize;
            for c in 0..h.components.amp.len() {
                let alpha = h.components.damp[c];
                let w = h.components.freq[c];
                let amp = h.components.amp[c];
                let ph = h.components.phase[c];
                if alpha >= 0.0 && alpha < PI * 400.0 && amp.is_finite() && amp > 0.0 {
                    // Extrapolate backward by `start * dt` in FID-A convention:
                    // fida_comp(t) = amp * exp(i*ph) * exp((-alpha - i*w) * t),
                    // evaluated at t = -(start * dt).
                    let back = C::new(alpha, w).scale(start as f64 * dt).exp();
                    sum_t0 += C::from_polar(amp, ph) * back;
                    kept += 1;
                }
            }
            let a0 = sum_t0.norm();
            let ref_mag = water[start].norm();
            if kept > 0 && a0.is_finite() && a0 > 0.25 * ref_mag && a0 < 4.0 * ref_mag {
                return a0;
            }
        }
    }
    // Fallback: log-linear extrapolation from the first few points.
    if start == 1 && n >= 3 && water[1].norm() > 0.0 && water[2].norm() > 0.0 {
        let ratio = (water[1].norm() / water[2].norm()).clamp(1.0, 1.5);
        return water[1].norm() * ratio;
    }
    water[0].norm()
}

/// Remove residual water components in `water_band` ppm (default `[4.2, 5.2]`)
/// using HSVD (reusing `fida::ops::water::op_remove_water`).
/// Returns `(cleaned_fid, removed_water_fid, poles_removed)`.
pub fn remove_water_hlsvd(
    fid: &[C],
    dt: f64,
    hzpppm: f64,
    water_band: [f64; 2],
) -> (Vec<C>, Vec<C>, usize) {
    let n = fid.len();
    let m_len = n.min(384);
    if m_len < 32 {
        return (fid.to_vec(), vec![C::new(0.0, 0.0); n], 0);
    }
    let sp = to_fida_spectra(&fid[..m_len], dt, hzpppm);
    let Ok(h) = op_remove_water(&sp, water_band, 20, None) else {
        return (fid.to_vec(), vec![C::new(0.0, 0.0); n], 0);
    };
    // Keep only strictly decaying poles inside the water band.
    let mut kept_idx = Vec::new();
    for c in 0..h.components.amp.len() {
        let alpha = h.components.damp[c];
        let amp = h.components.amp[c];
        let ppm = h.components.ppm[c];
        if alpha > 0.0 && alpha.is_finite() && amp.is_finite() && amp > 0.0 && ppm >= water_band[0] && ppm <= water_band[1] {
            kept_idx.push(c);
        }
    }
    if kept_idx.is_empty() {
        return (fid.to_vec(), vec![C::new(0.0, 0.0); n], 0);
    }
    // Reconstruct in .RAW convention (conjugate of FID-A model) over all N points.
    let mut water_fid = vec![C::new(0.0, 0.0); n];
    for &c in &kept_idx {
        let amp = h.components.amp[c];
        let ph = h.components.phase[c];
        let alpha = h.components.damp[c];
        let w = h.components.freq[c];
        let coeff = C::from_polar(amp, ph);
        let rate = C::new(-alpha, -w);
        for j in 0..n {
            let t = j as f64 * dt;
            // Conjugate maps FID-A model back to LCModel .RAW convention.
            water_fid[j] += (coeff * (rate * t).exp()).conj();
        }
    }
    // Guard: ensure subtraction does not blow up total FID energy.
    let orig_e: f64 = fid.iter().map(|z| z.norm_sqr()).sum();
    let mut cleaned = vec![C::new(0.0, 0.0); n];
    let mut clean_e = 0.0;
    for j in 0..n {
        let v = fid[j] - water_fid[j];
        if !v.re.is_finite() || !v.im.is_finite() {
            return (fid.to_vec(), vec![C::new(0.0, 0.0); n], 0);
        }
        cleaned[j] = v;
        clean_e += v.norm_sqr();
    }
    if clean_e > orig_e * 1.05 {
        return (fid.to_vec(), vec![C::new(0.0, 0.0); n], 0);
    }
    (cleaned, water_fid, kept_idx.len())
}

/// Parametric HSVD broad-background model returned by Subtract-QUEST so the
/// solver can perform a single linear amplitude refit and propagate nuisance
/// covariance into the Fisher Information Matrix.
#[derive(Clone, Debug)]
pub struct BackgroundModel {
    pub fid: Vec<C>,
    /// Retained poles `(alpha_s_inv, omega_rad_s)` in `.RAW` convention (`rate = -alpha + i*w`).
    pub poles: Vec<(f64, f64)>,
    /// Fitted complex amplitudes `c_p` for each retained pole.
    pub coeffs: Vec<C>,
    /// Unit-amplitude complex exponential columns `exp((-alpha_p + i*w_p) * t)`.
    pub cols: Vec<Vec<C>>,
}

impl BackgroundModel {
    pub fn empty(n: usize) -> Self {
        Self {
            fid: vec![C::new(0.0, 0.0); n],
            poles: Vec::new(),
            coeffs: Vec::new(),
            cols: Vec::new(),
        }
    }
}

/// Refit complex amplitudes of fixed broad exponential columns `cols` on `residual`
/// with mild ridge stabilization. Returns `(bg_fid, coeffs)` or `None` if ill-conditioned.
pub fn refit_background_amplitudes(residual: &[C], cols: &[Vec<C>]) -> Option<(Vec<C>, Vec<C>)> {
    let n = residual.len();
    let k = cols.len();
    if k == 0 || n == 0 {
        return Some((vec![C::new(0.0, 0.0); n], Vec::new()));
    }
    let fit_len = n.min(512);
    let dim = 2 * k;
    let mut ata = vec![0.0; dim * dim];
    let mut atb = vec![0.0; dim];
    for j in 0..fit_len {
        let y = residual[j];
        for p in 0..k {
            let ep = cols[p][j];
            atb[2 * p] += ep.re * y.re + ep.im * y.im;
            atb[2 * p + 1] += -ep.im * y.re + ep.re * y.im;
            for q in p..k {
                let eq = cols[q][j];
                let d_uu = ep.re * eq.re + ep.im * eq.im;
                let d_uv = -ep.re * eq.im + ep.im * eq.re;
                let d_vu = -ep.im * eq.re + ep.re * eq.im;
                let d_vv = ep.im * eq.im + ep.re * eq.re;
                ata[(2 * p) * dim + (2 * q)] += d_uu;
                ata[(2 * p) * dim + (2 * q + 1)] += d_uv;
                ata[(2 * p + 1) * dim + (2 * q)] += d_vu;
                ata[(2 * p + 1) * dim + (2 * q + 1)] += d_vv;
                if p != q {
                    ata[(2 * q) * dim + (2 * p)] += d_uu;
                    ata[(2 * q + 1) * dim + (2 * p)] += d_uv;
                    ata[(2 * q) * dim + (2 * p + 1)] += d_vu;
                    ata[(2 * q + 1) * dim + (2 * p + 1)] += d_vv;
                }
            }
        }
    }
    let max_diag = (0..dim).map(|i| ata[i * dim + i]).fold(0.0_f64, f64::max);
    if max_diag <= 1e-30 {
        return None;
    }
    let ridge = max_diag * 1e-3;
    for i in 0..dim {
        ata[i * dim + i] += ridge;
    }
    let sol = solve_linear(&ata, &atb, dim)?;
    let mut coeffs = Vec::with_capacity(k);
    let mut bg = vec![C::new(0.0, 0.0); n];
    for p in 0..k {
        let coeff = C::new(sol[2 * p], sol[2 * p + 1]);
        if !coeff.re.is_finite() || !coeff.im.is_finite() {
            return None;
        }
        coeffs.push(coeff);
        for j in 0..n {
            bg[j] += coeff * cols[p][j];
        }
    }
    Some((bg, coeffs))
}

/// Subtract-QUEST background estimator (Ratiney et al. 2004, 2005):
/// Runs HSVD on the early metabolite-subtracted residual (~60 ms window, clamped to 64..256 pts),
/// retains only broad, rapidly decaying macromolecule/lipid poles (`FWHM >= min_fwhm_hz`),
/// ranks candidates by fitted signal energy before applying the 12-pole cap, and refits their
/// complex amplitudes with small ridge regularization on the full residual.
pub fn estimate_background_hsvd(
    residual: &[C],
    usable_len: usize,
    dt: f64,
    hzpppm: f64,
    ppm_end: f64,
    ppm_start: f64,
) -> BackgroundModel {
    let n = residual.len();
    let target_len = ((0.060 / dt).round() as usize).clamp(64, 256);
    let m_len = n.min(usable_len).min(target_len);
    if m_len < 32 {
        return BackgroundModel::empty(n);
    }
    let lo = (ppm_end - 0.5).max(-1.0);
    let hi = (ppm_start + 0.5).min(6.0);
    let sp = to_fida_spectra(&residual[..m_len], dt, hzpppm);
    let Ok(h) = op_hsvd_fit(&sp, [lo, hi], 20, None) else {
        return BackgroundModel::empty(n);
    };

    // Broad macromolecule linewidth threshold scales gently with B0:
    // ~18 Hz at 3 T (~0.14 ppm), ~35 Hz at 7 T (~0.12 ppm).
    let field_t = hzpppm / 42.577;
    let min_fwhm_hz = (18.0_f64).max(5.0 * field_t);
    let max_fwhm_hz = 600.0_f64;
    let min_alpha = PI * min_fwhm_hz;
    let max_alpha = PI * max_fwhm_hz;

    // Collect broad decaying poles (in .RAW convention: rate = -alpha + i*w),
    // ranking by discrete early-FID signal energy before applying the 12-pole cap.
    let fit_len = n.min(512);
    let mut ranked: Vec<(f64, f64, f64)> = Vec::new();
    for c in 0..h.components.amp.len() {
        let alpha = h.components.damp[c];
        let w = h.components.freq[c];
        let amp = h.components.amp[c];
        let ppm = h.components.ppm[c];
        if alpha >= min_alpha
            && alpha <= max_alpha
            && w.is_finite()
            && amp.is_finite()
            && amp > 0.0
            && ppm >= lo
            && ppm <= hi
        {
            let decay_step = (-2.0 * alpha * dt).exp();
            let geom = if (1.0 - decay_step).abs() > 1e-12 {
                (1.0 - decay_step.powi(fit_len as i32)) / (1.0 - decay_step)
            } else {
                fit_len as f64
            };
            let energy = amp * amp * geom;
            ranked.push((energy, alpha, w));
        }
    }
    if ranked.is_empty() {
        return BackgroundModel::empty(n);
    }
    ranked.sort_by(|a, b| b.0.total_cmp(&a.0));
    ranked.truncate(12);

    let poles: Vec<(f64, f64)> = ranked.into_iter().map(|(_, a, w)| (a, w)).collect();
    let k = poles.len();
    let mut cols: Vec<Vec<C>> = Vec::with_capacity(k);
    for &(alpha, w) in &poles {
        let rate = C::new(-alpha, w); // conjugate of FID-A's (-alpha - i*w)
        let mut col = Vec::with_capacity(n);
        for j in 0..n {
            col.push((rate * (j as f64 * dt)).exp());
        }
        cols.push(col);
    }

    let Some((bg, coeffs)) = refit_background_amplitudes(residual, &cols) else {
        return BackgroundModel::empty(n);
    };

    // Verify background actually lowers early residual energy.
    let e_before: f64 = residual[..fit_len].iter().map(|z| z.norm_sqr()).sum();
    let e_after: f64 = residual[..fit_len]
        .iter()
        .zip(&bg[..fit_len])
        .map(|(r, b)| (*r - *b).norm_sqr())
        .sum();
    if !e_after.is_finite() || e_after >= e_before {
        return BackgroundModel::empty(n);
    }
    BackgroundModel { fid: bg, poles, coeffs, cols }
}
