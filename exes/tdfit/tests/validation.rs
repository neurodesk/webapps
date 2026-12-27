//! Offline scientific validation tests for `tdfit` (QUEST time-domain fitting):
//! 1. Noiseless recovery across phase, signed frequency shift, Lorentzian+Gaussian broadening,
//!    and non-integer dwell ratio resampling.
//! 2. Water-scaling ground truth (8 mM Cr, 10 mM NAA) including first-point Bruker attenuation.
//! 3. Broad macromolecule background recovery (Subtract-QUEST vs none).
//! 4. HLSVD residual water removal.
//! 5. Monte Carlo CRLB coverage over 200 seeded complex Gaussian realizations.
//! 6. Full-covariance propagation for overlapping metabolite sums (Cr+PCr, NAA+NAAG).
//! 7. Non-zero ISHIFT basis support and malformed input guards.

use num_complex::Complex64 as C;
use std::f64::consts::PI;
use tdfit::linalg::fft_unitary;
use tdfit::{run_quest, BackgroundMode, QuestOptions};

/// Build a synthetic LCModel `.BASIS` file from analytic damped singlets/multiplets.
/// Each metabolite entry is `(name, &[(ppm, protons, extra_lw_hz)])`.
fn make_synthetic_basis(
    n_b: usize,
    sw_b: f64,
    hzpppm: f64,
    base_lw_hz: f64,
    mets: &[(&str, &[(f64, f64, f64)])],
    ishift_override: Option<(&str, i32)>,
) -> String {
    let dt_b = 1.0 / sw_b;
    let fwhmba = base_lw_hz / hzpppm;
    let mut lines = Vec::new();
    lines.push(" $SEQPAR".to_string());
    lines.push(format!(" FWHMBA = {fwhmba:.6},"));
    lines.push(format!(" HZPPPM = {hzpppm:.6},"));
    lines.push(" ECHOT = 35.00,".to_string());
    lines.push(" SEQ = 'PRESS' $END".to_string());
    lines.push(" $BASIS1".to_string());
    lines.push(" IDBASI = 'SYNTHETIC TEST',".to_string());
    lines.push(" FMTBAS = '(6E13.5)',".to_string());
    lines.push(format!(" BADELT = {dt_b:.8e},"));
    lines.push(format!(" NDATAB = {n_b} $END"));

    for &(name, peaks) in mets {
        let mut fid = vec![C::new(0.0, 0.0); n_b];
        for j in 0..n_b {
            let t = j as f64 * dt_b;
            let mut acc = C::new(0.0, 0.0);
            for &(ppm, protons, extra_lw) in peaks {
                // LCModel .RAW convention: ppm = 4.65 - f / hzpppm -> f = (4.65 - ppm) * hzpppm
                let freq = (4.65 - ppm) * hzpppm;
                let lw = base_lw_hz + extra_lw;
                acc += C::from_polar(protons * (-PI * lw * t).exp(), 2.0 * PI * freq * t);
            }
            fid[j] = acc;
        }
        let mut spec = fft_unitary(&fid);
        let ishift = ishift_override
            .filter(|&(target, _)| target == name)
            .map(|(_, sh)| sh)
            .unwrap_or(0);
        if ishift != 0 {
            // LCModel MYBASI convention: `basisf[j] = basist[j + ishift]` (positive ISHIFT moves
            // peaks toward larger ppm). Store `basist[(k + ishift) % n] = spec[k]` so reading with
            // LCModel's convention restores `spec` at its exact original ppm.
            let mut shifted = vec![C::new(0.0, 0.0); n_b];
            let n_i = n_b as isize;
            for k in 0..n_b {
                let dst = ((k as isize + ishift as isize).rem_euclid(n_i)) as usize;
                shifted[dst] = spec[k];
            }
            spec = shifted;
        }
        lines.push(" $BASIS".to_string());
        lines.push(format!(" ID = '{name}',"));
        lines.push(format!(" METABO = '{name}',"));
        lines.push(" CONC = 1.,".to_string());
        lines.push(" TRAMP = 1.,".to_string());
        lines.push(" VOLUME = 1.,".to_string());
        lines.push(format!(" ISHIFT = {ishift} $END"));
        let mut flat = Vec::with_capacity(2 * n_b);
        for z in spec {
            flat.push(z.re);
            flat.push(z.im);
        }
        for chunk in flat.chunks(6) {
            let row: String = chunk.iter().map(|v| format!("{v:13.5E}")).collect();
            lines.push(row);
        }
    }
    lines.join("\n") + "\n"
}

fn format_raw(fid: &[C], hzpppm: f64, dt: f64, tramp: f64, volume: f64) -> String {
    let mut lines = Vec::with_capacity(fid.len() + 12);
    lines.push(" $SEQPAR".to_string());
    lines.push(" echot= 35.00".to_string());
    lines.push(" seq= 'PRESS'".to_string());
    lines.push(format!(" hzpppm= {hzpppm:.6}"));
    lines.push(format!(" NumberOfPoints= {}", fid.len()));
    lines.push(format!(" dwellTime= {dt:.8}"));
    lines.push(" $END".to_string());
    lines.push(" $NMID".to_string());
    lines.push(" id='SYN', fmtdat='(2E15.6)'".to_string());
    lines.push(format!(" volume={volume:.4}"));
    lines.push(format!(" tramp={tramp:.4}"));
    lines.push(" $END".to_string());
    for z in fid {
        lines.push(format!("{:15.6e}{:15.6e}", z.re, z.im));
    }
    lines.join("\n") + "\n"
}

fn row_of<'a>(res: &'a serde_json::Value, name: &str) -> &'a serde_json::Value {
    res["rows"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["name"].as_str() == Some(name))
        .unwrap_or_else(|| panic!("row {name} not found"))
}

/// Deterministic xorshift64 + Box-Muller normal generator for reproducible Monte Carlo tests.
struct Rng(u64);
impl Rng {
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    fn uniform(&mut self) -> f64 {
        ((self.next_u64() >> 11) as f64 + 0.5) / ((1u64 << 53) as f64)
    }
    fn normal(&mut self) -> (f64, f64) {
        let u1 = self.uniform().max(1e-15);
        let u2 = self.uniform();
        let r = (-2.0 * u1.ln()).sqrt();
        let th = 2.0 * PI * u2;
        (r * th.cos(), r * th.sin())
    }
}

#[test]
fn recovers_noiseless_shifted_phased_broadened_noninteger_dwell_spectrum() {
    let hzpppm = 127.731;
    let base_lw = 1.5;
    let mets: &[(&str, &[(f64, f64, f64)])] = &[
        ("Cr", &[(3.027, 3.0, 0.0), (3.913, 2.0, 0.0)]),
        ("NAA", &[(2.008, 3.0, 0.0), (2.49, 1.0, 0.0)]),
        ("GPC", &[(3.21, 9.0, 0.0)]),
        ("Ins", &[(3.55, 2.0, 0.0), (3.61, 2.0, 0.0)]),
    ];
    let basis = make_synthetic_basis(4096, 6000.0, hzpppm, base_lw, mets, None);

    // Non-integer dwell ratio: basis 6000 Hz -> data 4006.4103 Hz (Bruker ratio!)
    let n = 1024;
    let sw = 4006.4103;
    let dt = 1.0 / sw;
    let true_amps = [8.0, 11.5, 1.8, 6.2];
    let phi0 = 0.72_f64;
    let df_hz = -6.5_f64; // shift by +0.051 ppm
    let extra_l = 4.5_f64;
    let extra_g = 3.0_f64;
    let g_coeff = (PI * extra_g).powi(2) / (4.0 * 2.0_f64.ln());

    let mut fid = vec![C::new(0.0, 0.0); n];
    for j in 0..n {
        let t = j as f64 * dt;
        let mut acc = C::new(0.0, 0.0);
        for (mi, &(_, peaks)) in mets.iter().enumerate() {
            for &(ppm, protons, extra_lw) in peaks {
                let freq = (4.65 - ppm) * hzpppm + df_hz;
                let lw = base_lw + extra_lw + extra_l;
                let env = (-PI * lw * t - g_coeff * t * t).exp();
                acc += C::from_polar(true_amps[mi] * protons * env, phi0 + 2.0 * PI * freq * t);
            }
        }
        fid[j] = acc;
    }

    let res = run_quest(&QuestOptions {
        raw: format_raw(&fid, hzpppm, dt, 1.0, 1.0),
        h2o: None,
        basis,
        hzpppm: Some(hzpppm),
        deltat: Some(dt),
        ppm_start: 4.0,
        ppm_end: 0.2,
        scale_water: false,
        ecc: false,
        background: BackgroundMode::None,
        truncation_ms: 0.0,
        remove_water: false,
        max_shift_ppm: 0.0,
        max_damp_hz: 0.0,
    })
    .expect("QUEST fit");

    for (mi, &(name, _)) in mets.iter().enumerate() {
        let est = row_of(&res, name)["concentration"].as_f64().unwrap();
        let rel_err = (est - true_amps[mi]).abs() / true_amps[mi];
        assert!(
            rel_err < 0.01,
            "{name}: expected {}, got {est} (rel_err={rel_err:.4})",
            true_amps[mi]
        );
    }
    let est_shift = res["parameters"]["globalShiftHz"].as_f64().unwrap();
    assert!((est_shift - df_hz).abs() < 0.15, "shift: expected {df_hz}, got {est_shift}");
    let est_phi = res["parameters"]["phase0Deg"].as_f64().unwrap();
    let true_deg = phi0 * 180.0 / PI;
    assert!((est_phi - true_deg).abs() < 1.0, "phase: expected {true_deg}, got {est_phi}");
}

#[test]
fn recovers_water_scaled_concentrations_including_bruker_first_point_attenuation() {
    let hzpppm = 127.731;
    let base_lw = 1.5;
    let mets: &[(&str, &[(f64, f64, f64)])] = &[
        ("Cr", &[(3.027, 3.0, 0.0), (3.913, 2.0, 0.0)]),
        ("NAA", &[(2.008, 3.0, 0.0)]),
    ];
    let basis = make_synthetic_basis(4096, 6000.0, hzpppm, base_lw, mets, None);
    let n = 1024;
    let dt = 0.0005;
    let mut fid = vec![C::new(0.0, 0.0); n];
    let mut water = vec![C::new(0.0, 0.0); n];
    for j in 0..n {
        let t = j as f64 * dt;
        let lb = (-PI * 5.0 * t).exp();
        let cr = (3.0 * C::from_polar((-PI * base_lw * t).exp(), 2.0 * PI * (4.65 - 3.027) * hzpppm * t)
            + 2.0 * C::from_polar((-PI * base_lw * t).exp(), 2.0 * PI * (4.65 - 3.913) * hzpppm * t))
            * lb;
        let naa = 3.0 * C::from_polar((-PI * base_lw * t).exp(), 2.0 * PI * (4.65 - 2.008) * hzpppm * t) * lb;
        fid[j] = cr * 8.0 + naa * 10.0;
        // Standard 2-proton water reference with LCModel's WCONC=35880, ATTH2O=0.7.
        water[j] = C::new(2.0 * 35880.0 * 0.7 * (-PI * 6.5 * t).exp(), 0.0);
    }
    // Simulate Bruker leftshift digital-filter attenuation on water[0].
    let mut water_attenuated = water.clone();
    water_attenuated[0] *= 0.5;

    for (label, w) in [("ideal water", water), ("attenuated t=0 water", water_attenuated)] {
        let res = run_quest(&QuestOptions {
            raw: format_raw(&fid, hzpppm, dt, 1.0, 1.0),
            h2o: Some(format_raw(&w, hzpppm, dt, 1.0, 1.0)),
            basis: basis.clone(),
            hzpppm: Some(hzpppm),
            deltat: Some(dt),
            ppm_start: 4.0,
            ppm_end: 0.2,
            scale_water: true,
            ecc: true,
            background: BackgroundMode::None,
            truncation_ms: 0.0,
            remove_water: false,
            max_shift_ppm: 0.0,
            max_damp_hz: 0.0,
        })
        .expect(label);

        assert_eq!(res["unit"].as_str(), Some("mM"));
        let cr = row_of(&res, "Cr")["concentration"].as_f64().unwrap();
        let naa = row_of(&res, "NAA")["concentration"].as_f64().unwrap();
        assert!(
            (cr - 8.0).abs() / 8.0 < 0.015,
            "{label}: Cr={cr} expected 8.0 (p_ref={}, waterAmpT0={}, scale={})",
            res["parameters"]["basisPerProton"],
            res["parameters"]["waterAmpT0"],
            res["parameters"]["scaleFactor"]
        );
        assert!((naa - 10.0).abs() / 10.0 < 0.015, "{label}: NAA={naa} expected 10.0");
    }
}

#[test]
fn subtract_quest_removes_broad_macromolecule_background() {
    let hzpppm = 127.731;
    let base_lw = 1.5;
    let mets: &[(&str, &[(f64, f64, f64)])] = &[
        ("Cr", &[(3.027, 3.0, 0.0), (3.913, 2.0, 0.0)]),
        ("NAA", &[(2.008, 3.0, 0.0)]),
        ("Ins", &[(3.56, 4.0, 0.0)]),
    ];
    let basis = make_synthetic_basis(4096, 6000.0, hzpppm, base_lw, mets, None);
    let n = 1024;
    let dt = 0.0005;
    let mut fid = vec![C::new(0.0, 0.0); n];
    for j in 0..n {
        let t = j as f64 * dt;
        let lb = (-PI * 4.5 * t).exp();
        let mut s = C::new(0.0, 0.0);
        // True metabolites: Cr=8, NAA=10, Ins=5
        for &(amp, ppm, protons) in &[(8.0, 3.027, 3.0), (8.0, 3.913, 2.0), (10.0, 2.008, 3.0), (5.0, 3.56, 4.0)] {
            s += C::from_polar(amp * protons * (-PI * base_lw * t).exp() * lb, 2.0 * PI * (4.65 - ppm) * hzpppm * t);
        }
        // Broad macromolecule resonances (FWHM 45-65 Hz) overlapping NAA and Cr!
        for &(amp, ppm, fwhm) in &[(18.0, 2.05, 55.0), (14.0, 3.00, 50.0), (22.0, 0.92, 45.0)] {
            s += C::from_polar(amp * (-PI * fwhm * t).exp(), 2.0 * PI * (4.65 - ppm) * hzpppm * t);
        }
        fid[j] = s;
    }

    let raw = format_raw(&fid, hzpppm, dt, 1.0, 1.0);
    let res_sub = run_quest(&QuestOptions {
        raw: raw.clone(),
        h2o: None,
        basis: basis.clone(),
        hzpppm: Some(hzpppm),
        deltat: Some(dt),
        ppm_start: 4.0,
        ppm_end: 0.2,
        scale_water: false,
        ecc: false,
        background: BackgroundMode::Subtract,
        truncation_ms: 15.0,
        remove_water: false,
        max_shift_ppm: 0.0,
        max_damp_hz: 0.0,
    })
    .expect("Subtract-QUEST");

    let res_none = run_quest(&QuestOptions {
        raw,
        h2o: None,
        basis,
        hzpppm: Some(hzpppm),
        deltat: Some(dt),
        ppm_start: 4.0,
        ppm_end: 0.2,
        scale_water: false,
        ecc: false,
        background: BackgroundMode::None,
        truncation_ms: 0.0,
        remove_water: false,
        max_shift_ppm: 0.0,
        max_damp_hz: 0.0,
    })
    .expect("QUEST none");

    let naa_sub = row_of(&res_sub, "NAA")["concentration"].as_f64().unwrap();
    let cr_sub = row_of(&res_sub, "Cr")["concentration"].as_f64().unwrap();
    let naa_none = row_of(&res_none, "NAA")["concentration"].as_f64().unwrap();
    let bg_poles = res_sub["parameters"]["backgroundPoles"].as_u64().unwrap();
    assert!(bg_poles >= 2, "Expected >=2 broad background poles, got {bg_poles}");
    assert!((naa_sub - 10.0).abs() / 10.0 < 0.08, "Subtract-QUEST NAA={naa_sub} expected ~10.0");
    assert!((cr_sub - 8.0).abs() / 8.0 < 0.08, "Subtract-QUEST Cr={cr_sub} expected ~8.0");
    assert!(
        (naa_sub - 10.0).abs() < (naa_none - 10.0).abs(),
        "Subtract-QUEST (NAA={naa_sub}) should beat no-background (NAA={naa_none}) under MM"
    );
}

#[test]
fn hlsvd_removes_residual_water_without_biasing_metabolites() {
    let hzpppm = 127.731;
    let base_lw = 1.5;
    let mets: &[(&str, &[(f64, f64, f64)])] = &[
        ("Cr", &[(3.027, 3.0, 0.0), (3.913, 2.0, 0.0)]),
        ("NAA", &[(2.008, 3.0, 0.0)]),
    ];
    let basis = make_synthetic_basis(4096, 6000.0, hzpppm, base_lw, mets, None);
    let n = 1024;
    let dt = 0.0005;
    let mut fid = vec![C::new(0.0, 0.0); n];
    for j in 0..n {
        let t = j as f64 * dt;
        let lb = (-PI * 4.0 * t).exp();
        let cr = (3.0 * C::from_polar((-PI * base_lw * t).exp(), 2.0 * PI * (4.65 - 3.027) * hzpppm * t)
            + 2.0 * C::from_polar((-PI * base_lw * t).exp(), 2.0 * PI * (4.65 - 3.913) * hzpppm * t))
            * lb;
        let naa = 3.0 * C::from_polar((-PI * base_lw * t).exp(), 2.0 * PI * (4.65 - 2.008) * hzpppm * t) * lb;
        // Large residual water peak at 4.68 ppm (20x stronger than NAA).
        let water = C::from_polar(600.0 * (-PI * 12.0 * t).exp(), 2.0 * PI * (4.65 - 4.68) * hzpppm * t);
        fid[j] = cr * 8.0 + naa * 10.0 + water;
    }

    let res = run_quest(&QuestOptions {
        raw: format_raw(&fid, hzpppm, dt, 1.0, 1.0),
        h2o: None,
        basis,
        hzpppm: Some(hzpppm),
        deltat: Some(dt),
        ppm_start: 4.0,
        ppm_end: 0.2,
        scale_water: false,
        ecc: false,
        background: BackgroundMode::None,
        truncation_ms: 0.0,
        remove_water: true,
        max_shift_ppm: 0.0,
        max_damp_hz: 0.0,
    })
    .expect("HLSVD water removal");

    assert!(res["parameters"]["waterPolesRemoved"].as_u64().unwrap() >= 1);
    let cr = row_of(&res, "Cr")["concentration"].as_f64().unwrap();
    let naa = row_of(&res, "NAA")["concentration"].as_f64().unwrap();
    assert!((cr - 8.0).abs() / 8.0 < 0.02, "Cr={cr} expected ~8.0");
    assert!((naa - 10.0).abs() / 10.0 < 0.02, "NAA={naa} expected ~10.0");
}

#[test]
fn monte_carlo_crlb_matches_empirical_sd_and_95pct_coverage() {
    let hzpppm = 127.731;
    let base_lw = 1.5;
    let mets: &[(&str, &[(f64, f64, f64)])] = &[
        ("Cr", &[(3.027, 3.0, 0.0)]),
        ("NAA", &[(2.008, 3.0, 0.0)]),
    ];
    let basis = make_synthetic_basis(2048, 4000.0, hzpppm, base_lw, mets, None);
    let n = 512;
    let dt = 0.0005;
    let mut clean = vec![C::new(0.0, 0.0); n];
    for j in 0..n {
        let t = j as f64 * dt;
        let lb = (-PI * 4.0 * t).exp();
        let cr = 3.0 * C::from_polar((-PI * base_lw * t).exp(), 2.0 * PI * (4.65 - 3.027) * hzpppm * t) * lb;
        let naa = 3.0 * C::from_polar((-PI * base_lw * t).exp(), 2.0 * PI * (4.65 - 2.008) * hzpppm * t) * lb;
        clean[j] = cr * 8.0 + naa * 10.0;
    }

    let sigma = 2.0_f64;
    let trials = 200usize;
    let mut rng = Rng(0x5EED_CAFE_1234_5678);
    let mut est_naa = Vec::with_capacity(trials);
    let mut se_naa = Vec::with_capacity(trials);
    let mut covered_naa = 0usize;
    let mut covered_cr = 0usize;

    for _ in 0..trials {
        let mut noisy = clean.clone();
        for z in noisy.iter_mut() {
            let (nr, ni) = rng.normal();
            z.re += sigma * nr;
            z.im += sigma * ni;
        }
        let res = run_quest(&QuestOptions {
            raw: format_raw(&noisy, hzpppm, dt, 1.0, 1.0),
            h2o: None,
            basis: basis.clone(),
            hzpppm: Some(hzpppm),
            deltat: Some(dt),
            ppm_start: 4.0,
            ppm_end: 0.2,
            scale_water: false,
            ecc: false,
            background: BackgroundMode::None,
            truncation_ms: 0.0,
            remove_water: false,
            max_shift_ppm: 0.0,
            max_damp_hz: 0.0,
        })
        .expect("MC draw");

        let naa_r = row_of(&res, "NAA");
        let a_n = naa_r["concentration"].as_f64().unwrap();
        let s_n = naa_r["stdError"].as_f64().unwrap();
        est_naa.push(a_n);
        se_naa.push(s_n);
        if (a_n - 10.0).abs() <= 1.96 * s_n {
            covered_naa += 1;
        }
        let cr_r = row_of(&res, "Cr");
        let a_c = cr_r["concentration"].as_f64().unwrap();
        let s_c = cr_r["stdError"].as_f64().unwrap();
        if (a_c - 8.0).abs() <= 1.96 * s_c {
            covered_cr += 1;
        }
    }

    let mean_naa = est_naa.iter().sum::<f64>() / trials as f64;
    let emp_sd_naa = (est_naa.iter().map(|&x| (x - mean_naa).powi(2)).sum::<f64>() / (trials - 1) as f64).sqrt();
    let mean_se_naa = se_naa.iter().sum::<f64>() / trials as f64;
    let cov_naa = covered_naa as f64 / trials as f64;
    let cov_cr = covered_cr as f64 / trials as f64;

    assert!((mean_naa - 10.0).abs() < 0.15, "MC mean NAA={mean_naa} expected ~10.0");
    let sd_ratio = mean_se_naa / emp_sd_naa;
    assert!(
        (0.80..=1.25).contains(&sd_ratio),
        "CRLB/empirical SD ratio={sd_ratio:.3} (mean_se={mean_se_naa:.4}, emp_sd={emp_sd_naa:.4})"
    );
    assert!(
        (0.89..=0.99).contains(&cov_naa),
        "NAA 95% coverage={cov_naa:.3} outside [0.89, 0.99]"
    );
    assert!(
        (0.89..=0.99).contains(&cov_cr),
        "Cr 95% coverage={cov_cr:.3} outside [0.89, 0.99]"
    );
}

#[test]
fn combined_metabolites_use_full_covariance_and_ishift_works() {
    let hzpppm = 127.731;
    let base_lw = 1.5;
    // Cr (3.027) and PCr (3.029) strongly overlap -> negatively correlated amplitude errors!
    let mets: &[(&str, &[(f64, f64, f64)])] = &[
        ("Cr", &[(3.027, 3.0, 0.0)]),
        ("PCr", &[(3.033, 3.0, 0.0)]),
        ("NAA", &[(2.008, 3.0, 0.0)]),
    ];
    let basis = make_synthetic_basis(2048, 4000.0, hzpppm, base_lw, mets, Some(("NAA", 12)));
    let n = 512;
    let dt = 0.0005;
    let mut fid = vec![C::new(0.0, 0.0); n];
    let mut rng = Rng(0x1234_5678_9ABC_DEF0);
    for j in 0..n {
        let t = j as f64 * dt;
        let lb = (-PI * 5.0 * t).exp();
        let cr = 3.0 * C::from_polar((-PI * base_lw * t).exp(), 2.0 * PI * (4.65 - 3.027) * hzpppm * t) * lb;
        let pcr = 3.0 * C::from_polar((-PI * base_lw * t).exp(), 2.0 * PI * (4.65 - 3.033) * hzpppm * t) * lb;
        let naa = 3.0 * C::from_polar((-PI * base_lw * t).exp(), 2.0 * PI * (4.65 - 2.008) * hzpppm * t) * lb;
        let (nr, ni) = rng.normal();
        fid[j] = cr * 4.0 + pcr * 4.0 + naa * 10.0 + C::new(0.4 * nr, 0.4 * ni);
    }

    let res = run_quest(&QuestOptions {
        raw: format_raw(&fid, hzpppm, dt, 1.0, 1.0),
        h2o: None,
        basis,
        hzpppm: Some(hzpppm),
        deltat: Some(dt),
        ppm_start: 4.0,
        ppm_end: 0.2,
        scale_water: false,
        ecc: false,
        background: BackgroundMode::None,
        truncation_ms: 0.0,
        remove_water: false,
        max_shift_ppm: 0.0,
        max_damp_hz: 0.0,
    })
    .expect("combined covariance");

    let naa = row_of(&res, "NAA")["concentration"].as_f64().unwrap();
    assert!((naa - 10.0).abs() < 0.3, "ISHIFT NAA={naa} expected ~10.0");

    let cr_se = row_of(&res, "Cr")["stdError"].as_f64().unwrap();
    let pcr_se = row_of(&res, "PCr")["stdError"].as_f64().unwrap();
    let sum_se = row_of(&res, "Cr+PCr")["stdError"].as_f64().unwrap();
    let naive_se = (cr_se * cr_se + pcr_se * pcr_se).sqrt();
    assert!(
        sum_se < naive_se * 0.7,
        "Full covariance SE ({sum_se:.4}) should be much smaller than independent sum SE ({naive_se:.4}) for overlapping Cr/PCr"
    );
}

#[test]
fn rescales_basis_for_field_strength_mismatch_and_ishift_moves_to_higher_ppm() {
    // Basis at 3.0 T (127.731 MHz), data at Siemens 2.89 T (123.2 MHz, 3.5% lower).
    let hz_basis = 127.731;
    let hz_data = 123.20;
    let base_lw = 1.5;
    let mets: &[(&str, &[(f64, f64, f64)])] = &[
        ("NAA", &[(2.008, 3.0, 0.0)]),
        ("Cr", &[(3.027, 3.0, 0.0)]),
        ("Ins", &[(3.56, 4.0, 0.0)]),
    ];
    let basis = make_synthetic_basis(2048, 4000.0, hz_basis, base_lw, mets, None);
    let n = 1024;
    let dt = 0.0005;
    let mut fid = vec![C::new(0.0, 0.0); n];
    for j in 0..n {
        let t = j as f64 * dt;
        let lb = (-PI * 4.0 * t).exp();
        let naa = 3.0 * C::from_polar((-PI * base_lw * t).exp(), 2.0 * PI * (4.65 - 2.008) * hz_data * t) * lb;
        let cr = 3.0 * C::from_polar((-PI * base_lw * t).exp(), 2.0 * PI * (4.65 - 3.027) * hz_data * t) * lb;
        let ins = 4.0 * C::from_polar((-PI * base_lw * t).exp(), 2.0 * PI * (4.65 - 3.56) * hz_data * t) * lb;
        fid[j] = naa * 10.0 + cr * 8.0 + ins * 6.0;
    }

    let res = run_quest(&QuestOptions {
        raw: format_raw(&fid, hz_data, dt, 1.0, 1.0),
        h2o: None,
        basis,
        hzpppm: Some(hz_data),
        deltat: Some(dt),
        ppm_start: 4.0,
        ppm_end: 0.2,
        scale_water: false,
        ecc: false,
        background: BackgroundMode::None,
        truncation_ms: 0.0,
        remove_water: false,
        max_shift_ppm: 0.0,
        max_damp_hz: 0.0,
    })
    .expect("2.89T data on 3T basis");

    let naa = row_of(&res, "NAA")["concentration"].as_f64().unwrap();
    let cr = row_of(&res, "Cr")["concentration"].as_f64().unwrap();
    let ins = row_of(&res, "Ins")["concentration"].as_f64().unwrap();
    assert!((naa - 10.0).abs() / 10.0 < 0.02, "2.89T NAA={naa} want 10");
    assert!((cr - 8.0).abs() / 8.0 < 0.02, "2.89T Cr={cr} want 8");
    assert!((ins - 6.0).abs() / 6.0 < 0.02, "2.89T Ins={ins} want 6");

    // Verify positive ISHIFT moves a peak toward HIGHER ppm (lower frequency index), matching LCModel.
    let single: &[(&str, &[(f64, f64, f64)])] = &[("Cr", &[(3.027, 3.0, 0.0)])];
    let b_raw = make_synthetic_basis(1024, 2000.0, 127.731, 1.5, single, None);
    let b_pos = b_raw.replace("ISHIFT = 0", "ISHIFT = 10");
    let parsed_0 = tdfit::io::parse_basis(&b_raw).unwrap();
    let parsed_p = tdfit::io::parse_basis(&b_pos).unwrap();
    let peak_ppm = |spec: &[C]| {
        let (k, _) = spec
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.norm().total_cmp(&b.1.norm()))
            .unwrap();
        tdfit::linalg::bin_ppm(k, spec.len(), 0.0005, 127.731, 4.65)
    };
    let p0 = peak_ppm(&parsed_0.metabolites[0].spec);
    let pp = peak_ppm(&parsed_p.metabolites[0].spec);
    assert!(
        pp > p0 + 0.1,
        "Positive ISHIFT must move peak toward larger ppm (got p0={p0:.3}, pp={pp:.3})"
    );
}

#[test]
fn water_scaling_tramp_volume_direction_and_missing_cr_fallback() {
    let hzpppm = 127.731;
    let base_lw = 1.5;
    let mets: &[(&str, &[(f64, f64, f64)])] = &[
        ("Cr", &[(3.027, 3.0, 0.0)]),
        ("NAA", &[(2.008, 3.0, 0.0)]),
    ];
    let basis = make_synthetic_basis(2048, 4000.0, hzpppm, base_lw, mets, None);
    let n = 1024;
    let dt = 0.0005;
    let w_amp = 2.0 * 35880.0 * 0.7;
    let mut metab = vec![C::new(0.0, 0.0); n];
    let mut water = vec![C::new(0.0, 0.0); n];
    for j in 0..n {
        let t = j as f64 * dt;
        let lb = (-PI * 4.0 * t).exp();
        let cr = 3.0 * C::from_polar((-PI * base_lw * t).exp(), 2.0 * PI * (4.65 - 3.027) * hzpppm * t) * lb;
        let naa = 3.0 * C::from_polar((-PI * base_lw * t).exp(), 2.0 * PI * (4.65 - 2.008) * hzpppm * t) * lb;
        metab[j] = cr * 8.0 + naa * 10.0;
        water[j] = C::from_polar(w_amp * (-PI * 8.0 * t).exp(), 0.0);
    }

    // Doubling water TRAMP (matching LCModel: data *= TRAMP/VOLUME) must HALVE reported concentrations.
    let res1 = run_quest(&QuestOptions {
        raw: format_raw(&metab, hzpppm, dt, 1.0, 1.0),
        h2o: Some(format_raw(&water, hzpppm, dt, 1.0, 1.0)),
        basis: basis.clone(),
        hzpppm: Some(hzpppm),
        deltat: Some(dt),
        ppm_start: 4.0,
        ppm_end: 0.2,
        scale_water: true,
        ecc: false,
        background: BackgroundMode::None,
        truncation_ms: 0.0,
        remove_water: false,
        max_shift_ppm: 0.0,
        max_damp_hz: 0.0,
    })
    .unwrap();
    let res2 = run_quest(&QuestOptions {
        raw: format_raw(&metab, hzpppm, dt, 1.0, 1.0),
        h2o: Some(format_raw(&water, hzpppm, dt, 2.0, 1.0)),
        basis,
        hzpppm: Some(hzpppm),
        deltat: Some(dt),
        ppm_start: 4.0,
        ppm_end: 0.2,
        scale_water: true,
        ecc: false,
        background: BackgroundMode::None,
        truncation_ms: 0.0,
        remove_water: false,
        max_shift_ppm: 0.0,
        max_damp_hz: 0.0,
    })
    .unwrap();
    let naa1 = row_of(&res1, "NAA")["concentration"].as_f64().unwrap();
    let naa2 = row_of(&res2, "NAA")["concentration"].as_f64().unwrap();
    assert!((naa1 - 10.0).abs() < 0.2, "baseline NAA={naa1}");
    assert!((naa2 - 5.0).abs() < 0.15, "doubled water TRAMP must halve NAA (got {naa2})");

    // Basis without Cr/PCr must fall back to a.u. with a diagnostic rather than fake mM.
    let no_cr_mets: &[(&str, &[(f64, f64, f64)])] = &[("NAA", &[(2.008, 3.0, 0.0)])];
    let no_cr_basis = make_synthetic_basis(2048, 4000.0, hzpppm, base_lw, no_cr_mets, None);
    let res_nocr = run_quest(&QuestOptions {
        raw: format_raw(&metab, hzpppm, dt, 1.0, 1.0),
        h2o: Some(format_raw(&water, hzpppm, dt, 1.0, 1.0)),
        basis: no_cr_basis,
        hzpppm: Some(hzpppm),
        deltat: Some(dt),
        ppm_start: 4.0,
        ppm_end: 0.2,
        scale_water: true,
        ecc: false,
        background: BackgroundMode::None,
        truncation_ms: 0.0,
        remove_water: false,
        max_shift_ppm: 0.0,
        max_damp_hz: 0.0,
    })
    .unwrap();
    assert_eq!(res_nocr["unit"].as_str(), Some("a.u."));
    assert_eq!(res_nocr["waterScaled"].as_bool(), Some(false));
    let diags = res_nocr["coord"]["diagnostics"].as_array().unwrap();
    assert!(diags.iter().any(|d| d.as_str().unwrap_or("").contains("Cr or PCr")));
}

#[test]
fn collinear_templates_unidentifiable_individually_but_sum_identifiable_and_zerofill_crlb_invariant() {
    let hzpppm = 127.731;
    let base_lw = 1.5;
    // Identical NAA and NAAG basis templates -> individually unidentifiable, sum NAA+NAAG identifiable!
    let mets: &[(&str, &[(f64, f64, f64)])] = &[
        ("Cr", &[(3.027, 3.0, 0.0)]),
        ("NAA", &[(2.008, 3.0, 0.0)]),
        ("NAAG", &[(2.008, 3.0, 0.0)]),
    ];
    let basis = make_synthetic_basis(2048, 4000.0, hzpppm, base_lw, mets, None);
    let n = 512;
    let dt = 0.0005;
    let mut rng = Rng(0xABCD_1234_5678_90EF);
    let mut fid = vec![C::new(0.0, 0.0); n];
    for j in 0..n {
        let t = j as f64 * dt;
        let lb = (-PI * 4.0 * t).exp();
        let cr = 3.0 * C::from_polar((-PI * base_lw * t).exp(), 2.0 * PI * (4.65 - 3.027) * hzpppm * t) * lb;
        let naa = 3.0 * C::from_polar((-PI * base_lw * t).exp(), 2.0 * PI * (4.65 - 2.008) * hzpppm * t) * lb;
        let (nr, ni) = rng.normal();
        fid[j] = cr * 8.0 + naa * 10.0 + C::new(0.8 * nr, 0.8 * ni);
    }

    let res = run_quest(&QuestOptions {
        raw: format_raw(&fid, hzpppm, dt, 1.0, 1.0),
        h2o: None,
        basis: basis.clone(),
        hzpppm: Some(hzpppm),
        deltat: Some(dt),
        ppm_start: 4.0,
        ppm_end: 0.2,
        scale_water: false,
        ecc: false,
        background: BackgroundMode::None,
        truncation_ms: 0.0,
        remove_water: false,
        max_shift_ppm: 0.0,
        max_damp_hz: 0.0,
    })
    .unwrap();
    let r_naa = row_of(&res, "NAA");
    let r_naag = row_of(&res, "NAAG");
    let r_sum = row_of(&res, "NAA+NAAG");
    assert_eq!(r_naa["identifiable"].as_bool(), Some(false), "collinear NAA must not be individually identifiable");
    assert_eq!(r_naag["identifiable"].as_bool(), Some(false), "collinear NAAG must not be individually identifiable");
    assert_eq!(r_naa["sdPercent"].as_i64(), Some(999));
    assert_eq!(r_sum["identifiable"].as_bool(), Some(true), "NAA+NAAG sum must remain identifiable");
    assert!((r_sum["concentration"].as_f64().unwrap() - 10.0).abs() < 0.4);
    assert!(r_sum["sdPercent"].as_i64().unwrap() < 10);

    // Zero-filling the same FID by 2x must not artificially shrink CRLB stdError.
    let mut fid_zf = fid.clone();
    fid_zf.resize(2 * n, C::new(0.0, 0.0));
    let res_zf = run_quest(&QuestOptions {
        raw: format_raw(&fid_zf, hzpppm, dt, 1.0, 1.0),
        h2o: None,
        basis,
        hzpppm: Some(hzpppm),
        deltat: Some(dt),
        ppm_start: 4.0,
        ppm_end: 0.2,
        scale_water: false,
        ecc: false,
        background: BackgroundMode::None,
        truncation_ms: 0.0,
        remove_water: false,
        max_shift_ppm: 0.0,
        max_damp_hz: 0.0,
    })
    .unwrap();
    let se_plain = row_of(&res, "Cr")["stdError"].as_f64().unwrap();
    let se_zf = row_of(&res_zf, "Cr")["stdError"].as_f64().unwrap();
    assert!(
        (se_zf / se_plain - 1.0).abs() < 0.08,
        "Zero-fill should preserve CRLB SE (plain={se_plain:.4}, zf={se_zf:.4})"
    );

    // Odd-length FFT bin labeling: bin (n-1)/2 must be positive frequency, bin (n+1)/2 negative.
    let f_pos = tdfit::linalg::bin_freq_hz(50, 101, 0.0005);
    let f_neg = tdfit::linalg::bin_freq_hz(51, 101, 0.0005);
    assert!(f_pos > 0.0 && (f_pos + f_neg).abs() < 1e-9, "odd FFT bins: f_pos={f_pos}, f_neg={f_neg}");
}

#[test]
fn weak_multiplet_under_overlapping_mm_stays_regularized_with_default_refinement() {
    let hzpppm = 123.25;
    let base_lw = 1.5;
    let mets: &[(&str, &[(f64, f64, f64)])] = &[
        ("Cr", &[(3.027, 3.0, 0.0), (3.913, 2.0, 0.0)]),
        ("NAA", &[(2.008, 3.0, 0.0)]),
        ("Glu", &[(2.35, 1.5, 0.0), (2.09, 1.2, 0.0), (3.75, 0.8, 0.0)]),
        ("GABA", &[(1.89, 0.8, 0.0), (2.28, 0.9, 0.0), (3.01, 1.0, 0.0)]),
    ];
    let basis = make_synthetic_basis(2048, 4000.0, hzpppm, base_lw, mets, None);
    let n = 1024;
    let dt = 0.0005;
    let mut rng = Rng(0x2026_1410_CAFE_BABE);
    let mut fid = vec![C::new(0.0, 0.0); n];
    for j in 0..n {
        let t = j as f64 * dt;
        let lb = (-PI * 3.5 * t).exp();
        let mut s = C::new(0.0, 0.0);
        // True concentrations: Cr=8.0, NAA=12.0, Glu=9.0, GABA=1.2 (GABA/Cr = 0.15)
        for &(amp, peaks) in &[
            (8.0, &[(3.027, 3.0), (3.913, 2.0)][..]),
            (12.0, &[(2.008, 3.0)][..]),
            (9.0, &[(2.35, 1.5), (2.09, 1.2), (3.75, 0.8)][..]),
            (1.2, &[(1.89, 0.8), (2.28, 0.9), (3.01, 1.0)][..]),
        ] {
            for &(ppm, protons) in peaks {
                s += C::from_polar(
                    amp * protons * (-PI * base_lw * t).exp() * lb,
                    2.0 * PI * (4.65 - ppm) * hzpppm * t,
                );
            }
        }
        // Overlapping broad MM resonances at 2.05 ppm and 3.00 ppm (FWHM 45-60 Hz)
        for &(amp, ppm, fwhm) in &[(16.0, 2.05, 55.0), (14.0, 3.00, 48.0), (18.0, 1.35, 50.0)] {
            s += C::from_polar(
                amp * (-PI * fwhm * t).exp(),
                2.0 * PI * (4.65 - ppm) * hzpppm * t,
            );
        }
        let (nr, ni) = rng.normal();
        fid[j] = s + C::new(0.6 * nr, 0.6 * ni);
    }

    let res = run_quest(&QuestOptions {
        raw: format_raw(&fid, hzpppm, dt, 1.0, 1.0),
        h2o: None,
        basis,
        hzpppm: Some(hzpppm),
        deltat: Some(dt),
        ppm_start: 4.0,
        ppm_end: 0.2,
        scale_water: false,
        ecc: false,
        background: BackgroundMode::Subtract,
        truncation_ms: 25.0,
        remove_water: false,
        max_shift_ppm: 0.05,
        max_damp_hz: 5.0,
    })
    .expect("QUEST weak multiplet under MM");

    let cr = row_of(&res, "Cr")["concentration"].as_f64().unwrap();
    let naa = row_of(&res, "NAA")["concentration"].as_f64().unwrap();
    let gaba_row = row_of(&res, "GABA");
    let gaba = gaba_row["concentration"].as_f64().unwrap();
    let gaba_sd = gaba_row["sdPercent"].as_i64().unwrap();
    // A clipped Gaussian step used to stall both full-record fits at zero
    // width for this seeded realization, exhausting all 60 + 30 iterations.
    assert_eq!(res["parameters"]["converged"], true);
    assert!(res["parameters"]["iterations"].as_u64().unwrap() < 90);
    let gaba_ratio = gaba / cr;
    assert!((naa / cr - 1.5).abs() < 0.2, "NAA/Cr={:.3} expected ~1.5", naa / cr);
    // With physiological per-metabolite priors + Subtract-QUEST refit, GABA/Cr stays close to truth (0.15)
    // without blowing up under overlapping MM, and its CRLB %SD stays honest (not artificially < 8%).
    assert!(
        gaba_ratio > 0.05 && gaba_ratio < 0.25,
        "GABA/Cr={gaba_ratio:.3} drifted under overlapping MM (true 0.15)"
    );
    assert!(
        gaba_sd >= 8,
        "GABA %SD={gaba_sd}% implausibly overconfident under overlapping MM"
    );
    assert!(
        res["parameters"]["backgroundPoles"].as_u64().unwrap() >= 2,
        "expected >=2 broad background poles"
    );
    // Residual-aware crlbSigma must be >= noiseSigma.
    let noise_s = res["parameters"]["noiseSigma"].as_f64().unwrap();
    let crlb_s = res["parameters"]["crlbSigma"].as_f64().unwrap();
    assert!(crlb_s >= noise_s * 0.99, "crlbSigma={crlb_s} < noiseSigma={noise_s}");
}
