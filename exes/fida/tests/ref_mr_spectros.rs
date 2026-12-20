//! End-to-end validation of `fida::ops::mr_spectros` against the original
//! AG Henning `MR_spectroS` MATLAB implementation (`e793074b`) running in GNU
//! Octave on our real example datasets (`siemens-steam`, `ge-press-phantom`)
//! and a full 12-step Metabolite-Cycled (MC) multicoil dataset built from
//! `siemens-steam`.
//!
//! Workflow:
//! 1. Dump inputs: `MR_SPECTROS_DIR=<dir> MR_SPECTROS_EXAMPLES=<cache> cargo test --release --test ref_mr_spectros dump_inputs -- --ignored --nocapture`
//! 2. Run Octave: `MR_SPECTROS_SRC=<MR_spectroS> MR_SPECTROS_DIR=<dir> MR_SPECTROS_SHIMS=<shims> octave-cli --no-gui --quiet exes/fida/validation/ref_mr_spectros.m`
//! 3. Compare every step: `MR_SPECTROS_DIR=<dir> cargo test --release --test ref_mr_spectros verify_against_matlab -- --ignored --nocapture`

use fida::io::{ge, twix};
use fida::ops::basic::op_complex_conj;
use fida::ops::mr_spectros::{
    fft_shift_forward, ifft_unshift, run_mrspectros_auto, MrSpectrosOptions,
};
use fida::Spectra;
use num_complex::Complex64 as C;
use serde_json::{json, Value};
use std::f64::consts::PI;
use std::fs;
use std::path::{Path, PathBuf};

fn write_c64(path: &Path, data: &[C]) {
    let mut bytes = Vec::with_capacity(data.len() * 16);
    for z in data {
        bytes.extend_from_slice(&z.re.to_le_bytes());
        bytes.extend_from_slice(&z.im.to_le_bytes());
    }
    fs::write(path, bytes).expect("write bin");
}

fn read_c64(path: &Path) -> Vec<C> {
    let bytes = fs::read(path).expect("read bin");
    assert_eq!(bytes.len() % 16, 0);
    bytes
        .chunks_exact(16)
        .map(|ch| {
            let re = f64::from_le_bytes(ch[0..8].try_into().unwrap());
            let im = f64::from_le_bytes(ch[8..16].try_into().unwrap());
            C::new(re, im)
        })
        .collect()
}

fn rel_err(a: &[C], b: &[C]) -> f64 {
    assert_eq!(a.len(), b.len(), "length mismatch: {} vs {}", a.len(), b.len());
    let max_b = b.iter().map(|z| z.norm()).fold(0.0f64, f64::max).max(1e-30);
    let max_d = a.iter().zip(b).map(|(x, y)| (x - y).norm()).fold(0.0f64, f64::max);
    max_d / max_b
}

/// Relative error allowing an overall unit-modulus sign flip (±1) on SVD eigenvector.
fn rel_err_up_to_sign(a: &[C], b: &[C]) -> (f64, f64) {
    let e_pos = rel_err(a, b);
    let neg_b: Vec<C> = b.iter().map(|z| -*z).collect();
    let e_neg = rel_err(a, &neg_b);
    if e_pos <= e_neg {
        (e_pos, 1.0)
    } else {
        (e_neg, -1.0)
    }
}

fn load_example_file(cache_dir: &Path, sha: &str, name: &str) -> Vec<u8> {
    let p = cache_dir.join(sha).join(name);
    fs::read(&p).unwrap_or_else(|e| panic!("missing {}: {e}", p.display()))
}

fn load_steam7t(cache_dir: &Path) -> (Spectra, Spectra) {
    let m_bytes = load_example_file(cache_dir, "3fcec0fb6619dab4829a2062ba06419cb800a70838a59f53bdbc24e01ee2d563", "steam7t.dat");
    let w_bytes = load_example_file(cache_dir, "5d4ac6d386d106c56914ef35d06330fa4bf13b32be53afd470f328f48375ae04", "steam7t_w.dat");
    let m = twix::load(&m_bytes).expect("load steam7t.dat").out;
    let w = twix::load(&w_bytes).expect("load steam7t_w.dat").out;
    (m, w)
}

fn load_ge_press(cache_dir: &Path) -> (Spectra, Spectra) {
    let bytes = load_example_file(cache_dir, "e2c9aec2b310567ebf91239c96e5b25b875ccdbd96f8d338133d1267f11d20f5", "P17920.7");
    let loaded = ge::load(&bytes, 1).expect("load P17920.7");
    let m = op_complex_conj(&loaded.out);
    let w = op_complex_conj(&loaded.out_w);
    (m, w)
}

/// Build a realistic 12-step Metabolite-Cycled multicoil acquisition directly
/// from the real 7 T `steam7t` water and metabolite coil FIDs (8 pairs = 16
/// transients × 32 coils × 4096 points, with alternating upfield/downfield
/// inversion, realistic drift, rescale factor r = 1.07, and detector phase cycling).
fn build_steam7t_mc(m_real: &Spectra, w_real: &Spectra) -> Spectra {
    let n = m_real.n();
    let n_coils = m_real.size(m_real.dims.coils);
    let n_pairs = 8usize;
    let n_meas = n_pairs * 2;
    let dt = m_real.dwelltime;
    let true_r = 1.07;

    // Take per-coil water from first water average and per-coil metabolite from
    // first 8 pairs; split metabolite at the water FFT peak into upfield (< k_w)
    // and downfield (>= k_w) so ReverseMC restores both sides cleanly.
    let mut fids = vec![C::new(0.0, 0.0); n * n_coils * n_meas];
    for pair in 0..n_pairs {
        for state in 0..2 {
            let meas = 2 * pair + state;
            let df_hz = ((meas as f64) - 7.5) * 0.8;
            let dphi = ((meas as f64) - 7.5) * 0.05;
            let inv_scale = if state == 1 { 1.0 / true_r } else { 1.0 };
            let det_sign = if state == 1 { -1.0 } else { 1.0 };
            for c in 0..n_coils {
                let w_fid = &w_real.fids[c * n..(c + 1) * n];
                let m_fid = &m_real.fids[(pair * n_coils + c) * n..(pair * n_coils + c + 1) * n];
                // Split m_fid at water peak bin so state 0 has (+upfield, -downfield)
                // and state 1 has (-upfield, +downfield).
                let fw = fft_shift_forward(w_fid);
                let kw = fw
                    .iter()
                    .enumerate()
                    .max_by(|a, b| a.1.norm_sqr().total_cmp(&b.1.norm_sqr()))
                    .map(|(k, _)| k)
                    .unwrap_or(n / 2);
                let mut fm = fft_shift_forward(m_fid);
                if state == 0 {
                    for z in &mut fm[kw..n] {
                        *z = -*z;
                    }
                } else {
                    for z in &mut fm[..kw] {
                        *z = -*z;
                    }
                }
                let m_cyc = ifft_unshift(&fm);
                let dst = &mut fids[(meas * n_coils + c) * n..(meas * n_coils + c + 1) * n];
                for p in 0..n {
                    let t = p as f64 * dt;
                    let drift = C::from_polar(1.0, dphi + 2.0 * PI * df_hz * t);
                    dst[p] = (w_fid[p] + m_cyc[p]) * inv_scale * det_sign * drift;
                }
            }
        }
    }

    let mut out = m_real.clone();
    out.fids = fids;
    out.sz = vec![n, n_coils, n_meas];
    out.averages = n_meas;
    out.raw_averages = n_meas;
    out
}

fn dump_case(work_dir: &Path, name: &str, m: &Spectra, w: Option<&Spectra>, opts: &MrSpectrosOptions) {
    let dir = work_dir.join(name);
    fs::create_dir_all(&dir).expect("mkdir");
    let n = m.n();
    let n_coils = if m.dims.coils > 0 { m.size(m.dims.coils) } else { 1 };
    let n_meas = if m.dims.averages > 0 { m.size(m.dims.averages) } else { 1 };
    write_c64(&dir.join("input_metab.bin"), &m.fids);
    let water_n_meas = if let Some(ws) = w {
        write_c64(&dir.join("input_water.bin"), &ws.fids);
        if ws.dims.averages > 0 { ws.size(ws.dims.averages) } else { 1 }
    } else {
        0
    };
    let meta = json!({
        "n": n,
        "n_coils": n_coils,
        "n_meas": n_meas,
        "has_water": w.is_some(),
        "water_n_meas": water_n_meas,
        "dwelltime": m.dwelltime,
        "spectralwidth": m.spectralwidth,
        "txfrq": m.txfrq,
        "is_mc": opts.is_mc,
        "undo_phase_cycling": opts.undo_phase_cycling,
        "initial_truncate_ms": opts.initial_truncate_ms.unwrap_or(0.0),
        "final_truncate_ms": opts.final_truncate_ms.unwrap_or(0.0),
        "target_ppm": opts.target_ppm,
        "search_area_ppm": opts.search_area_ppm,
        "zero_fill_factor": opts.zero_fill_factor,
        "hsvd_passes": opts.hsvd_passes,
        "post_reverse_hsvd": opts.post_reverse_hsvd,
        "hsvd_order": opts.hsvd_order,
        "hsvd_bound_hz": opts.hsvd_bound_hz,
    });
    fs::write(dir.join("meta.json"), serde_json::to_string_pretty(&meta).unwrap()).expect("write meta");
}

#[test]
#[ignore]
fn dump_inputs() {
    let work_dir = PathBuf::from(std::env::var("MR_SPECTROS_DIR").expect("MR_SPECTROS_DIR"));
    let cache_dir = PathBuf::from(std::env::var("MR_SPECTROS_EXAMPLES").expect("MR_SPECTROS_EXAMPLES"));

    let (steam_m, steam_w) = load_steam7t(&cache_dir);
    let (ge_m, ge_w) = load_ge_press(&cache_dir);
    let steam_mc = build_steam7t_mc(&steam_m, &steam_w);

    let opts_non_mc = MrSpectrosOptions {
        is_mc: false,
        normalize_averages: false,
        ..Default::default()
    };
    let opts_mc = MrSpectrosOptions {
        is_mc: true,
        undo_phase_cycling: true,
        normalize_averages: false,
        ..Default::default()
    };

    dump_case(&work_dir, "steam7t", &steam_m, Some(&steam_w), &opts_non_mc);
    dump_case(&work_dir, "ge_press", &ge_m, Some(&ge_w), &opts_non_mc);
    dump_case(&work_dir, "steam7t_mc", &steam_mc, None, &opts_mc);
    println!("Dumped steam7t, ge_press, steam7t_mc to {}", work_dir.display());
}

fn check_case(work_dir: &Path, name: &str, m: &Spectra, w: Option<&Spectra>, opts: &MrSpectrosOptions) {
    let dir = work_dir.join(name);
    let mat_vals: Value = serde_json::from_str(&fs::read_to_string(dir.join("mat_values.json")).expect("mat_values.json")).unwrap();
    let res = run_mrspectros_auto(m, w, opts, true, &mut |_, _| {}, &|| false).expect("rust run");
    let ck = res.checkpoints.as_ref().expect("checkpoints");

    let e02 = rel_err(&ck.after_truncate, &read_c64(&dir.join("mat_02_truncate.bin")));
    let e03 = rel_err(&ck.after_freq_align_fid, &read_c64(&dir.join("mat_03_freq_align_fid.bin")));
    let e06_m = rel_err(&ck.after_average_m, &read_c64(&dir.join("mat_06_avg_m.bin")));
    let e07_m = rel_err(&ck.after_ecc_m, &read_c64(&dir.join("mat_07_ecc_m.bin")));
    let (e08_m, sign) = rel_err_up_to_sign(&ck.after_coil_combine_m, &read_c64(&dir.join("mat_08_cc_m.bin")));
    let (e09_m, _) = rel_err_up_to_sign(&ck.after_freq_align_spec_m, &read_c64(&dir.join("mat_09_fspec_m.bin")));
    let (e10_m, _) = rel_err_up_to_sign(&ck.after_hsvd_m, &read_c64(&dir.join("mat_10_hsvd_m.bin")));
    let (e12_m, _) = rel_err_up_to_sign(&ck.after_final_truncate_m, &read_c64(&dir.join("mat_12_final_m.bin")));

    println!("=== MATLAB Parity: {name} (SVD sign={sign:+.0}) ===");
    println!("  Step 02 Truncate(250ms):        rel_err = {e02:.3e}");
    println!("  Step 03 FrequencyAlign (FID):   rel_err = {e03:.3e}");
    if opts.is_mc {
        let e04 = rel_err(&ck.after_rescale, &read_c64(&dir.join("mat_04_rescale.bin")));
        let mat_r = mat_vals["rescale_factor"].as_f64().unwrap();
        let rust_r = res.report.mc_rescale_factor.unwrap();
        println!("  Step 04 MC-Rescale:             rel_err = {e04:.3e} (rust={rust_r:.10}, matlab={mat_r:.10}, diff={:.3e})", (rust_r - mat_r).abs());
        assert!((rust_r - mat_r).abs() < 1e-4, "{name} rescale diff");
    }
    println!("  Step 06 AverageData (M):        rel_err = {e06_m:.3e}");
    println!("  Step 07 ECC (M):                rel_err = {e07_m:.3e}");
    println!("  Step 08 CombineCoils SVD (M):   rel_err = {e08_m:.3e}");
    let mat_shift = mat_vals["freq_shift_ppm"].as_f64().unwrap();
    let rust_shift = res.report.spec_shift_ppm;
    println!("  Step 09 FreqAlignSpec (M):      rel_err = {e09_m:.3e} (shift rust={rust_shift:.6} ppm, matlab={mat_shift:.6} ppm)");
    println!("  Step 10 3x HSVD (M):            rel_err = {e10_m:.3e}");
    if opts.is_mc {
        let (e11_m, _) = rel_err_up_to_sign(&ck.after_reverse_mc_m, &read_c64(&dir.join("mat_11_rev_m.bin")));
        println!("  Step 11 ReverseMC + 4th HSVD:   rel_err = {e11_m:.3e}");
    }
    println!("  Step 12 Final Truncate(200ms):  rel_err = {e12_m:.3e}");

    // Also verify isolated steps 4..12 starting from MATLAB's exact Step 03 output
    // (isolates any fminsearch local-minimum differences from Steps 4..12 math!).
    let mut m_from_03 = m.clone();
    m_from_03.fids = read_c64(&dir.join("mat_03_freq_align_fid.bin"));
    let mut opts_from_03 = *opts;
    opts_from_03.undo_phase_cycling = false;
    opts_from_03.initial_truncate_ms = None;
    opts_from_03.freq_align_fid = false;
    let res_iso = run_mrspectros_auto(&m_from_03, w, &opts_from_03, true, &mut |_, _| {}, &|| false).expect("iso run");
    let cki = res_iso.checkpoints.as_ref().unwrap();
    let ie06 = rel_err(&cki.after_average_m, &read_c64(&dir.join("mat_06_avg_m.bin")));
    let ie07 = rel_err(&cki.after_ecc_m, &read_c64(&dir.join("mat_07_ecc_m.bin")));
    let (ie08, _) = rel_err_up_to_sign(&cki.after_coil_combine_m, &read_c64(&dir.join("mat_08_cc_m.bin")));
    let (ie09, _) = rel_err_up_to_sign(&cki.after_freq_align_spec_m, &read_c64(&dir.join("mat_09_fspec_m.bin")));
    let (ie10, _) = rel_err_up_to_sign(&cki.after_hsvd_m, &read_c64(&dir.join("mat_10_hsvd_m.bin")));
    let (ie12, _) = rel_err_up_to_sign(&cki.after_final_truncate_m, &read_c64(&dir.join("mat_12_final_m.bin")));
    println!("  [Isolated Steps 4..12 from MATLAB Step 03]");
    if opts.is_mc {
        let ie04 = rel_err(&cki.after_rescale, &read_c64(&dir.join("mat_04_rescale.bin")));
        let mat_r = mat_vals["rescale_factor"].as_f64().unwrap();
        let iso_r = res_iso.report.mc_rescale_factor.unwrap();
        let (ie11, _) = rel_err_up_to_sign(&cki.after_reverse_mc_m, &read_c64(&dir.join("mat_11_rev_m.bin")));
        println!("    Step 04 Rescale: {ie04:.3e} (diff r = {:.3e})", (iso_r - mat_r).abs());
        println!("    Step 11 RevMC+4: {ie11:.3e}");
        assert!((iso_r - mat_r).abs() < 1e-10, "{name} isolated rescale diff");
        assert!(ie04 < 1e-10, "{name} isolated step 04 err {ie04}");
        assert!(ie11 < 1e-4, "{name} isolated step 11 err {ie11}");
    }
    println!("    Step 06 Avg:     {ie06:.3e}");
    println!("    Step 07 ECC:     {ie07:.3e}");
    println!("    Step 08 SVD CC:  {ie08:.3e}");
    println!("    Step 09 FAlignS: {ie09:.3e} (shift diff {:.3e} ppm)", (res_iso.report.spec_shift_ppm - mat_shift).abs());
    println!("    Step 10 3xHSVD:  {ie10:.3e}");
    println!("    Step 12 Final:   {ie12:.3e}");

    assert!(e02 < 1e-14, "{name} step 02 err {e02}");
    let iso_lin_tol = if opts.is_mc { 1e-10 } else { 1e-12 };
    assert!(ie06 < iso_lin_tol, "{name} isolated step 06 err {ie06}");
    assert!(ie07 < iso_lin_tol, "{name} isolated step 07 err {ie07}");
    assert!(ie08 < iso_lin_tol, "{name} isolated step 08 err {ie08}");
    assert!((res_iso.report.spec_shift_ppm - mat_shift).abs() < 1e-12, "{name} isolated spec shift diff");
    assert!(ie09 < iso_lin_tol, "{name} isolated step 09 err {ie09}");
    assert!(ie10 < 1e-5, "{name} isolated step 10 err {ie10}");
    assert!(ie12 < 1e-5, "{name} isolated step 12 err {ie12}");
}

#[test]
#[ignore]
fn verify_against_matlab() {
    let work_dir = PathBuf::from(std::env::var("MR_SPECTROS_DIR").expect("MR_SPECTROS_DIR"));
    let cache_dir = PathBuf::from(std::env::var("MR_SPECTROS_EXAMPLES").expect("MR_SPECTROS_EXAMPLES"));

    let (steam_m, steam_w) = load_steam7t(&cache_dir);
    let (ge_m, ge_w) = load_ge_press(&cache_dir);
    let steam_mc = build_steam7t_mc(&steam_m, &steam_w);

    let opts_non_mc = MrSpectrosOptions {
        is_mc: false,
        normalize_averages: false,
        ..Default::default()
    };
    let opts_mc = MrSpectrosOptions {
        is_mc: true,
        undo_phase_cycling: true,
        normalize_averages: false,
        ..Default::default()
    };

    check_case(&work_dir, "steam7t", &steam_m, Some(&steam_w), &opts_non_mc);
    check_case(&work_dir, "ge_press", &ge_m, Some(&ge_w), &opts_non_mc);
    check_case(&work_dir, "steam7t_mc", &steam_mc, None, &opts_mc);
}
