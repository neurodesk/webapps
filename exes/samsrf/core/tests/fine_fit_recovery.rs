//! Regression tests for Hooke-Jeeves CSS + concurrent HRF support and head-to-head synthetic
//! ground-truth recovery benchmarks comparing Nelder-Mead, Hooke-Jeeves, BOBYQA, and Bounded LM.

use samsrf_core::apertures::Apertures;
use samsrf_core::fit_prf::{self, FineFitPlan, CSS_EXPONENT_HJ_STEP, HRF_HJ_STEPS};
use samsrf_core::hrf;
use samsrf_core::model::{parse_model_json, AnalysisKind, FineFit, Model, PrfModel};
use samsrf_core::prf;
use serde_json::{json, Value};

/// Deterministic xorshift64* PRNG for reproducible noisy synthetic benchmarks (zero extra deps).
struct XorShift64(u64);

impl XorShift64 {
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    fn next_uniform(&mut self) -> f64 {
        ((self.next_u64() >> 11) as f64) * (1.0 / ((1u64 << 53) as f64))
    }

    fn next_normal(&mut self) -> f64 {
        let u1 = self.next_uniform().max(1e-12);
        let u2 = self.next_uniform();
        (-2.0 * u1.ln()).sqrt() * (2.0 * std::f64::consts::PI * u2).cos()
    }
}

/// Builds an asymmetric multi-direction sweeping-bar aperture (41x41 grid, 160 volumes):
/// 4 cardinal + 4 diagonal sweeps of varying widths with interleaved blank periods so position,
/// size, CSS exponent, and HRF latency/shape are simultaneously identifiable.
fn synthetic_bar_apertures() -> Apertures {
    let side = 41usize;
    let pixels = side * side;
    let half = (side / 2) as f64;
    let mut xs = Vec::with_capacity(pixels);
    let mut ys = Vec::with_capacity(pixels);
    for col in 0..side {
        for row in 0..side {
            xs.push((col as f64 - half) / half);
            ys.push((half - row as f64) / half);
        }
    }
    let mut ap_xy = Vec::with_capacity(2 * pixels);
    ap_xy.extend_from_slice(&xs);
    ap_xy.extend_from_slice(&ys);

    // 8 sweeps of 16 frames + 32 blank frames interleaved = 160 volumes.
    let angles_deg = [0.0_f64, 90.0, 180.0, 270.0, 45.0, 135.0, 225.0, 315.0];
    let widths = [0.22_f64, 0.30, 0.18, 0.28, 0.24, 0.20, 0.32, 0.16];
    let volumes = 160usize;
    let mut ap_frm = Vec::with_capacity(pixels * volumes);

    let push_blanks = |ap_frm: &mut Vec<f64>, count: usize| {
        ap_frm.resize(ap_frm.len() + count * pixels, 0.0);
    };

    push_blanks(&mut ap_frm, 8);
    for (sweep_idx, (&deg, &width)) in angles_deg.iter().zip(&widths).enumerate() {
        let rad = deg.to_radians();
        let (sin_a, cos_a) = rad.sin_cos();
        let contrast = if sweep_idx % 2 == 0 { 1.0 } else { 0.85 };
        for step in 0..16 {
            let pos = -1.0 + 2.0 * (step as f64 / 15.0);
            for idx in 0..pixels {
                let proj = xs[idx] * cos_a + ys[idx] * sin_a;
                ap_frm.push(if (proj - pos).abs() <= 0.5 * width { contrast } else { 0.0 });
            }
        }
        if sweep_idx % 2 == 1 {
            push_blanks(&mut ap_frm, 6);
        }
    }
    assert_eq!(ap_frm.len(), pixels * volumes);
    Apertures::from_vectorised(pixels, volumes, &ap_frm, &ap_xy).unwrap()
}

fn parse_prf(mut obj: Value) -> PrfModel {
    let map = obj.as_object_mut().unwrap();
    map.entry("Name").or_insert_with(|| json!("Bench"));
    map.entry("Aperture_File").or_insert_with(|| json!("aps_Bench"));
    map.entry("TR").or_insert_with(|| json!(1.0));
    map.entry("Scaling_Factor").or_insert_with(|| json!(10.0));
    map.entry("Fine_Fit_Threshold").or_insert_with(|| json!(0.01));
    map.entry("Replace_Bad_Fits").or_insert_with(|| json!(false));
    match parse_model_json(AnalysisKind::Prf, &obj.to_string()).unwrap() {
        Model::Prf(m) => m,
        _ => unreachable!(),
    }
}

fn gaussian_base(extra: Value) -> Value {
    let mut base = json!({
        "Name": "Bench",
        "Aperture_File": "aps_Bench",
        "TR": 1.0,
        "Scaling_Factor": 10.0,
        "Fine_Fit_Threshold": 0.01,
        "Replace_Bad_Fits": false,
        "Prf_Function": "@(P,ApWidth) prf_gaussian_rf(P(1),P(2),P(3),ApWidth)",
        "Param_Names": ["x0", "y0", "Sigma"],
        "Scaled_Param": [1, 1, 1],
        "Only_Positive": [0, 0, 1],
        "Hrf": 0,
        "Param1": [-5.0, 0.0, 5.0],
        "Param2": [-5.0, 0.0, 5.0],
        "Param3": [1.0, 3.0],
    });
    for (k, v) in extra.as_object().unwrap() {
        base.as_object_mut().unwrap().insert(k.clone(), v.clone());
    }
    base
}

fn dog_base(extra: Value) -> Value {
    let mut base = json!({
        "Prf_Function": "@(P,ApWidth) prf_dog_rf(P(1),P(2),P(3),P(4),P(5),ApWidth)",
        "Param_Names": ["x0", "y0", "Centre", "Surround", "Delta"],
        "Scaled_Param": [1, 1, 1, 1, 0],
        "Only_Positive": [0, 0, 1, 1, 1],
        "Hrf": 0,
        "Param1": [-3.0, 3.0],
        "Param2": [-3.0, 3.0],
        "Param3": [1.5],
        "Param4": [3.5],
        "Param5": [0.4],
    });
    for (k, v) in extra.as_object().unwrap() {
        base.as_object_mut().unwrap().insert(k.clone(), v.clone());
    }
    base
}

fn divnorm_base(extra: Value) -> Value {
    let mut base = json!({
        "Prf_Function": "@(P,ApWidth) prf_gaussian_rf_2sigma(P(1),P(2),P(3),P(4),ApWidth)",
        "Divisive_Normalisation": true,
        "Param_Names": ["x0", "y0", "Centre", "Surround", "Delta", "NormConst"],
        "Scaled_Param": [1, 1, 1, 1, 0, 0],
        "Only_Positive": [0, 0, 1, 1, 0, 1],
        "Hrf": 0,
        "Polar_Search_Space": true,
        "Param1": [0.0, 30.0, 60.0, 90.0, 120.0, 150.0, 180.0, 210.0, 240.0, 270.0, 300.0, 330.0],
        "Param2": [1.5, 3.0, 5.0],
        "Param3": [0.8, 1.6, 3.2],
        "Param4": [2.0, 4.0, 8.0],
        "Param5": [0.0, 0.5],
        "Param6": [10.0, 100.0, 1000.0],
    });
    for (k, v) in extra.as_object().unwrap() {
        base.as_object_mut().unwrap().insert(k.clone(), v.clone());
    }
    base
}

/// Independently simulates a noiseless or noisy synthetic time course from ground-truth parameters.
fn simulate_course(
    model: &PrfModel,
    apertures: &Apertures,
    truth: &[f64],
    beta: f64,
    noise_sd: f64,
    rng: &mut XorShift64,
) -> Vec<f64> {
    let xy = apertures.scaled_xy(model.scaling_factor);
    let mut coords = Vec::with_capacity(2 * xy.len());
    coords.extend(xy.iter().map(|p| p[0]));
    coords.extend(xy.iter().map(|p| p[1]));
    let xy_val = samsrf_core::expr::Value { rows: xy.len(), cols: 2, data: coords };
    let mut yp = prf::predict_response(
        &model.prf_function,
        apertures,
        &xy_val,
        truth,
        model.param_names.len(),
        model.divisive_normalisation,
    )
    .unwrap()
    .unwrap();
    let fitting_hrf = matches!(model.hrf, samsrf_core::model::HrfSpec::Fit);
    if model.compressive_nonlinearity {
        let exp_idx = model.param_names.len();
        prf::compress(&mut yp, truth[exp_idx]);
    }
    let kernel = if fitting_hrf {
        hrf::doublegamma(model.tr, &truth[truth.len() - 5..])
    } else {
        hrf::spm_canonical(model.tr)
    };
    let conv = hrf::convolve(&yp, &kernel, model.downsample_predictions);
    let mean = conv.iter().sum::<f64>() / conv.len() as f64;
    let std = (conv.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / (conv.len() - 1) as f64).sqrt().max(1e-12);
    conv.iter()
        .map(|&v| beta * ((v - mean) / std) + if noise_sd > 0.0 { noise_sd * rng.next_normal() } else { 0.0 })
        .collect()
}

fn prepare_seeded(model: &PrfModel, apertures: &Apertures) -> fit_prf::Prepared {
    let resolved = hrf::resolve(&model.hrf, model.tr).unwrap();
    fit_prf::Prepared::new(model, apertures.clone(), &resolved, apertures.volumes(), true, &mut |_, _| {}).unwrap()
}

#[test]
fn hooke_jeeves_handles_base_css_hrf_and_combined_step_vectors() {
    let aps = synthetic_bar_apertures();

    // 1. Base-only keeps exact (15, 3) budget and scales by Scaling_Factor.
    let m_base = parse_prf(gaussian_base(json!({
        "Scaling_Factor": 12.0,
        "Hooke_Jeeves_Steps": [0.01, 0.02, 0.03],
    })));
    let p_base = prepare_seeded(&m_base, &aps);
    assert_eq!(
        p_base.fine_fit_plan,
        FineFitPlan::HookeJeeves {
            steps: vec![0.12, 0.24, 0.36],
            max_iterations: 15,
            max_shrinks: 3,
        }
    );

    // 2. CSS-only accepts base length (3 -> auto-appends 0.1) and full length (4).
    let m_css_base = parse_prf(gaussian_base(json!({
        "Scaling_Factor": 10.0,
        "Compressive_Nonlinearity": true,
        "Hooke_Jeeves_Steps": [0.01, 0.01, 0.01],
    })));
    let m_css_full = parse_prf(gaussian_base(json!({
        "Scaling_Factor": 10.0,
        "Compressive_Nonlinearity": true,
        "Hooke_Jeeves_Steps": [0.01, 0.01, 0.01, CSS_EXPONENT_HJ_STEP],
    })));
    let p_css_base = prepare_seeded(&m_css_base, &aps);
    let p_css_full = prepare_seeded(&m_css_full, &aps);
    assert_eq!(p_css_base.fine_fit_plan, p_css_full.fine_fit_plan);
    assert_eq!(
        p_css_base.fine_fit_plan,
        FineFitPlan::HookeJeeves {
            steps: vec![0.1, 0.1, 0.1, CSS_EXPONENT_HJ_STEP],
            max_iterations: 32,
            max_shrinks: 6,
        }
    );

    // 3. Combined CSS + concurrent HRF accepts base (3) and full (9) and produces identical fits!
    let m_comb_base = parse_prf(gaussian_base(json!({
        "Scaling_Factor": 10.0,
        "Compressive_Nonlinearity": true,
        "Hrf": "Inf",
        "Hooke_Jeeves_Steps": [0.01, 0.01, 0.01],
    })));
    let mut explicit = vec![0.01, 0.01, 0.01, CSS_EXPONENT_HJ_STEP];
    explicit.extend_from_slice(&HRF_HJ_STEPS);
    let m_comb_full = parse_prf(gaussian_base(json!({
        "Scaling_Factor": 10.0,
        "Compressive_Nonlinearity": true,
        "Hrf": "Inf",
        "Hooke_Jeeves_Steps": explicit,
    })));
    let p_comb_base = prepare_seeded(&m_comb_base, &aps);
    let p_comb_full = prepare_seeded(&m_comb_full, &aps);
    assert_eq!(p_comb_base.fine_fit_plan, p_comb_full.fine_fit_plan);
    assert_eq!(
        p_comb_base.fine_fit_plan,
        FineFitPlan::HookeJeeves {
            steps: vec![0.1, 0.1, 0.1, CSS_EXPONENT_HJ_STEP, 0.5, 1.0, 0.25, 0.25, 0.5],
            max_iterations: 72,
            max_shrinks: 6,
        }
    );

    let mut rng = XorShift64(42);
    let truth = [2.2, -1.8, 1.6, 0.55, 5.2, 15.0, 0.9, 1.1, 5.5];
    let y = simulate_course(&m_comb_base, &aps, &truth, 1.0, 0.0, &mut rng);
    let seed = [2.0, -2.0, 2.0];
    let row_base = p_comb_base.fit_vertex(&y, &seed, 0.8, None).unwrap();
    let row_full = p_comb_full.fit_vertex(&y, &seed, 0.8, None).unwrap();
    assert_eq!(row_base, row_full, "implicit and explicit full HJ vectors must give identical bits");
    assert!(row_base[0].re > 0.9, "CSS+HRF HJ R² = {}", row_base[0].re);

    // 4. Coarse_Fit_Only accepts full-length Hooke_Jeeves_Steps cleanly (toggling coarse-only preserves vector).
    let m_coarse = parse_prf(gaussian_base(json!({
        "Compressive_Nonlinearity": true,
        "Hrf": "Inf",
        "Coarse_Fit_Only": true,
        "Hooke_Jeeves_Steps": explicit,
    })));
    let p_coarse = prepare_seeded(&m_coarse, &aps);
    assert_eq!(p_coarse.fine_fit_plan, FineFitPlan::CoarseOnly);

    // 5. Partial/intermediate lengths are rejected with expected counts & ordered names.
    let bad_partial = gaussian_base(json!({
        "Compressive_Nonlinearity": true,
        "Hrf": "Inf",
        "Hooke_Jeeves_Steps": [0.01, 0.01, 0.01, 0.1],
    }));
    let err = parse_model_json(AnalysisKind::Prf, &bad_partial.to_string()).unwrap_err().to_string();
    assert!(err.contains("expected 3 (base) or 9"), "err={err}");
    assert!(err.contains("Exponent") && err.contains("RLat") && err.contains("AmpRat"), "err={err}");

    // 6. Named vertex-wise HRF adds 0 dimensions (only length 3 allowed without CSS).
    let bad_vh = gaussian_base(json!({
        "Hrf": "lh_HrfFit",
        "Hooke_Jeeves_Steps": [0.01, 0.01, 0.01, 0.5, 1.0, 0.25, 0.25, 0.5],
    }));
    let err_vh = parse_model_json(AnalysisKind::Prf, &bad_vh.to_string()).unwrap_err().to_string();
    assert!(err_vh.contains("Mismatch between number of parameter names & Hooke-Jeeves step sizes!"), "err={err_vh}");
}

#[test]
fn fine_fit_optimizer_validation_and_conflicts() {
    // Explicit conflict rules.
    for (extra, expected) in [
        (json!({"Fine_Fit_Optimizer": "bobyqa", "Hooke_Jeeves_Steps": [0.01, 0.01, 0.01]}), "Hooke_Jeeves_Steps"),
        (json!({"Fine_Fit_Optimizer": "bounded-lm", "Nelder_Mead_Tolerance": 1e-4}), "Nelder_Mead_Tolerance"),
        (json!({"Fine_Fit_Optimizer": "nelder-mead", "Hooke_Jeeves_Steps": [0.01, 0.01, 0.01]}), "Hooke_Jeeves_Steps"),
        (json!({"Fine_Fit_Optimizer": "hooke-jeeves"}), "missing"),
        (json!({"Fine_Fit_Optimizer": "unknown"}), "Fine_Fit_Optimizer"),
        (json!({"Fine_Fit_Optimizer": "bobyqa", "Compressive_Nonlinearity": true, "Css_Convention": "samsrf"}), "Css_Convention"),
        (json!({"Fine_Fit_Optimizer": "bounded-lm", "Compressive_Nonlinearity": true, "Css_Convention": "samsrf"}), "Css_Convention"),
    ] {
        let m = gaussian_base(extra);
        let err = parse_model_json(AnalysisKind::Prf, &m.to_string()).unwrap_err().to_string();
        assert!(err.contains(expected), "expected {expected:?} in {err:?}");
    }

    // Valid explicit configs parse to the right FineFit variant.
    assert_eq!(parse_prf(gaussian_base(json!({"Fine_Fit_Optimizer": "bobyqa"}))).fine_fit, FineFit::Bobyqa);
    assert_eq!(parse_prf(gaussian_base(json!({"Fine_Fit_Optimizer": "bounded-lm"}))).fine_fit, FineFit::BoundedLm);
    assert_eq!(parse_prf(gaussian_base(json!({"Fine_Fit_Optimizer": "nelder-mead"}))).fine_fit, FineFit::NelderMead { tolerance: None });

    // RC and CF refuse bobyqa and bounded-lm.
    let rc_json = json!({
        "Name": "Rc", "Scaling_Factor": 10, "TR": 1, "Hrf": 0, "Aperture_File": "aps",
        "Fine_Fit_Optimizer": "bobyqa"
    }).to_string();
    assert!(parse_model_json(AnalysisKind::RevCorPrf, &rc_json).is_err());

    let cf_json = json!({
        "Name": "Cf", "SeedRoi": "V1", "Template": "Benson",
        "Fine_Fit_Optimizer": "bounded-lm"
    }).to_string();
    assert!(parse_model_json(AnalysisKind::RevCorCf, &cf_json).is_err());
}

#[derive(Default, Debug)]
struct BenchStats {
    total: usize,
    bad_fits: usize,
    r2_sum: f64,
    pos_err_sum: f64,
    sigma_rel_err_sum: f64,
}

fn optimizer_extra(name: &str, base_len: usize) -> Value {
    match name {
        "nelder-mead" => json!({}),
        "hooke-jeeves" => json!({ "Hooke_Jeeves_Steps": vec![0.02; base_len] }),
        "bobyqa" => json!({ "Fine_Fit_Optimizer": "bobyqa" }),
        "bounded-lm" => json!({ "Fine_Fit_Optimizer": "bounded-lm" }),
        _ => unreachable!(),
    }
}

#[test]
fn synthetic_ground_truth_recovery_benchmark() {
    let aps = synthetic_bar_apertures();
    let optimizers = ["nelder-mead", "hooke-jeeves", "bobyqa", "bounded-lm"];

    // ---- 1. Noiseless Gaussian (interior, edge, sub-pixel sigma, negative beta) ----
    let gauss_cases: &[([f64; 3], [f64; 3], f64)] = &[
        ([2.3, -1.7, 1.4], [1.5, -2.5, 2.2], 1.0),
        ([-5.8, 4.2, 2.1], [-5.0, 3.5, 3.0], 1.0),
        ([1.2, 0.8, 0.45], [0.5, 1.5, 1.0], 1.0),    // small sigma near aperture pixel spacing (0.5 deg)
        ([-3.0, -2.4, 1.8], [-2.0, -3.5, 2.8], -1.0), // negative beta
    ];

    for opt in optimizers {
        let mut rng = XorShift64(101);
        let model = parse_prf(gaussian_base(optimizer_extra(opt, 3)));
        let prep = prepare_seeded(&model, &aps);
        let mut st = BenchStats::default();
        for &(truth, seed, beta) in gauss_cases {
            let y = simulate_course(&model, &aps, &truth, beta, 0.0, &mut rng);
            let row = prep.fit_vertex(&y, &seed, 0.5, None).unwrap();
            st.total += 1;
            let r2 = row[0].re;
            if r2 <= 0.0 {
                st.bad_fits += 1;
            } else {
                st.r2_sum += r2;
                let dx = row[1].re - truth[0];
                let dy = row[2].re - truth[1];
                st.pos_err_sum += (dx * dx + dy * dy).sqrt();
                st.sigma_rel_err_sum += (row[3].re - truth[2]).abs() / truth[2];
            }
        }
        eprintln!(
            "[Gaussian noiseless] {opt:12} bad={}/{} mean_R2={:.6} mean_pos_err={:.4} mean_sigma_rel={:.4}",
            st.bad_fits, st.total, st.r2_sum / st.total as f64, st.pos_err_sum / st.total as f64, st.sigma_rel_err_sum / st.total as f64
        );
        if opt == "bobyqa" || opt == "bounded-lm" {
            assert_eq!(st.bad_fits, 0, "{opt} had bad fits on noiseless Gaussian");
            assert!(st.r2_sum / st.total as f64 >= 0.995, "{opt} R² too low: {st:?}");
            assert!(st.pos_err_sum / (st.total as f64) < 0.25, "{opt} pos err too high: {st:?}");
            assert!(st.sigma_rel_err_sum / (st.total as f64) < 0.10, "{opt} sigma err too high: {st:?}");
        }
    }

    // ---- 2. Noiseless CSS Gaussian (n in {0.25, 0.5, 0.75}) ----
    let css_cases: &[([f64; 4], [f64; 3])] = &[
        ([2.0, -1.5, 1.5, 0.25], [1.2, -2.2, 2.2]),
        ([-2.8, 2.1, 1.8, 0.50], [-2.0, 1.4, 2.5]),
        ([3.4, 1.6, 2.2, 0.75], [2.5, 2.4, 1.5]),
    ];
    for opt in optimizers {
        let mut rng = XorShift64(202);
        let mut extra = optimizer_extra(opt, 3);
        extra.as_object_mut().unwrap().insert("Compressive_Nonlinearity".into(), json!(true));
        let model = parse_prf(gaussian_base(extra));
        let prep = prepare_seeded(&model, &aps);
        let mut bad = 0;
        let mut r2_sum = 0.0;
        let mut exp_err_sum = 0.0;
        for &(truth, seed) in css_cases {
            let y = simulate_course(&model, &aps, &truth, 1.0, 0.0, &mut rng);
            let row = prep.fit_vertex(&y, &seed, 0.5, None).unwrap();
            if row[0].re <= 0.0 {
                bad += 1;
            } else {
                r2_sum += row[0].re;
                exp_err_sum += (row[4].re - truth[3]).abs();
            }
        }
        eprintln!(
            "[CSS noiseless]      {opt:12} bad={}/{} mean_R2={:.6} mean_exp_err={:.4}",
            bad, css_cases.len(), r2_sum / css_cases.len() as f64, exp_err_sum / css_cases.len() as f64
        );
        if opt == "bobyqa" || opt == "bounded-lm" || opt == "hooke-jeeves" {
            assert_eq!(bad, 0, "{opt} had bad fits on noiseless CSS");
        }
        if opt == "bobyqa" || opt == "bounded-lm" {
            assert!(r2_sum / css_cases.len() as f64 >= 0.99, "{opt} CSS R² too low");
        }
    }

    // ---- 3. Noiseless & Noisy 8D Gaussian + Concurrent HRF (including near-bound HRF & difficult seeds) ----
    let hrf_cases: &[([f64; 8], [f64; 3])] = &[
        ([2.2, -1.6, 1.6, 4.5, 14.0, 0.9, 1.2, 5.0], [1.5, -2.5, 2.4]),
        ([-3.1, 2.4, 2.0, 7.5, 17.0, 1.4, 0.8, 4.0], [-2.2, 1.5, 1.2]),
        ([1.4, 3.2, 1.2, 3.3, 11.0, 0.65, 1.0, 7.0], [0.5, 4.0, 0.6]), // near-bound RLat=3.3, RDisp=0.65
        ([-1.5, -2.8, 2.5, 8.2, 16.5, 1.6, 1.3, 3.0], [-0.5, -1.8, 1.5]),
    ];
    for (label, noise_sd) in [("HRF-8D noiseless", 0.0_f64), ("HRF-8D noisy", 0.65_f64)] {
        let mut nm_bad = 0usize;
        for opt in optimizers {
            let mut rng = XorShift64(303);
            let mut extra = optimizer_extra(opt, 3);
            extra.as_object_mut().unwrap().insert("Hrf".into(), json!("Inf"));
            let model = parse_prf(gaussian_base(extra));
            let prep = prepare_seeded(&model, &aps);
            let mut bad = 0usize;
            let mut r2_sum = 0.0;
            let mut rlat_err = 0.0;
            let mut ok = 0usize;
            for &(truth, seed) in hrf_cases {
                let y = simulate_course(&model, &aps, &truth, 1.0, noise_sd, &mut rng);
                let row = prep.fit_vertex(&y, &seed, 0.5, None).unwrap();
                if row[0].re <= 0.0 {
                    bad += 1;
                } else {
                    ok += 1;
                    r2_sum += row[0].re;
                    rlat_err += (row[4].re - truth[3]).abs();
                }
            }
            if opt == "nelder-mead" {
                nm_bad = bad;
            }
            eprintln!(
                "[{label:16}] {opt:12} bad={}/{} mean_R2={:.5} mean_RLat_err={:.3}",
                bad, hrf_cases.len(), if ok > 0 { r2_sum / ok as f64 } else { 0.0 }, if ok > 0 { rlat_err / ok as f64 } else { f64::NAN }
            );
            if opt == "bobyqa" || opt == "bounded-lm" {
                assert_eq!(bad, 0, "{opt} produced bad fits on {label} (NM had {nm_bad})");
                if noise_sd == 0.0 {
                    assert!(r2_sum / ok as f64 >= 0.99, "{opt} noiseless 8D HRF R² too low");
                }
            }
        }
    }

    // ---- 4. 9D CSS + Concurrent HRF & 5D DoG & Single-Precision check ----
    for opt in optimizers {
        let mut rng = XorShift64(404);
        let mut extra = optimizer_extra(opt, 3);
        let obj = extra.as_object_mut().unwrap();
        obj.insert("Compressive_Nonlinearity".into(), json!(true));
        obj.insert("Hrf".into(), json!("Inf"));
        let model = parse_prf(gaussian_base(extra));
        let prep = prepare_seeded(&model, &aps);
        let truth = [2.0, -1.8, 1.7, 0.45, 5.0, 14.5, 0.95, 1.1, 5.5];
        let y = simulate_course(&model, &aps, &truth, 1.0, 0.0, &mut rng);
        let row = prep.fit_vertex(&y, &[1.2, -2.5, 2.3], 0.5, None).unwrap();
        eprintln!("[CSS+HRF 9D]         {opt:12} R2={:.6} exp={:.3} RLat={:.3}", row[0].re, row[4].re, row[5].re);
        if opt == "bobyqa" || opt == "bounded-lm" || opt == "hooke-jeeves" {
            assert!(row[0].re > 0.85, "{opt} 9D CSS+HRF R² too low: {}", row[0].re);
        }
        if opt == "bobyqa" || opt == "bounded-lm" {
            assert!(row[0].re >= 0.98, "{opt} 9D CSS+HRF R² < 0.98: {}", row[0].re);
        }
    }

    for opt in ["bobyqa", "bounded-lm"] {
        // 5D DoG
        let mut rng = XorShift64(505);
        let dog = parse_prf(dog_base(optimizer_extra(opt, 5)));
        let prep = prepare_seeded(&dog, &aps);
        let truth = [1.8, -2.0, 1.3, 3.2, 0.45];
        let y = simulate_course(&dog, &aps, &truth, 1.0, 0.0, &mut rng);
        let row = prep.fit_vertex(&y, &[1.2, -2.6, 1.8, 3.8, 0.3], 0.5, None).unwrap();
        eprintln!("[DoG 5D]             {opt:12} R2={:.6}", row[0].re);
        assert!(row[0].re >= 0.99, "{opt} DoG R² too low: {}", row[0].re);

        // Single precision Gaussian
        let mut rng_s = XorShift64(606);
        let mut extra = optimizer_extra(opt, 3);
        extra.as_object_mut().unwrap().insert("Data_Precision".into(), json!("single"));
        let m_single = parse_prf(gaussian_base(extra));
        let prep_s = prepare_seeded(&m_single, &aps);
        let y_s = simulate_course(&m_single, &aps, &[2.3, -1.7, 1.4], 1.0, 0.0, &mut rng_s);
        let row_s = prep_s.fit_vertex(&y_s, &[1.5, -2.5, 2.2], 0.5, None).unwrap();
        eprintln!("[Gaussian single]    {opt:12} R2={:.6}", row_s[0].re);
        assert!(row_s[0].re >= 0.99, "{opt} single-precision Gaussian R² too low: {}", row_s[0].re);
    }

    // ---- 5. Difficult noisy near-bound / small-sigma panel (bad-fit rate check) ----
    let hard_cases: &[([f64; 8], [f64; 3])] = &[
        ([8.2, -5.5, 0.55, 3.15, 10.4, 0.55, 0.6, 8.8], [7.5, -5.0, 0.35]),
        ([-8.5, 6.0, 0.60, 8.7, 17.6, 2.7, 2.5, 1.2], [-7.8, 5.4, 0.30]),
        ([0.8, 7.9, 0.50, 3.2, 11.2, 0.60, 0.7, 9.2], [0.4, 7.2, 0.25]),
        ([-6.5, -7.2, 0.65, 8.5, 17.2, 2.5, 2.6, 0.8], [-5.8, -6.5, 0.30]),
    ];
    let mut hard_bad = std::collections::BTreeMap::new();
    for opt in optimizers {
        let mut rng = XorShift64(707);
        let mut extra = optimizer_extra(opt, 3);
        extra.as_object_mut().unwrap().insert("Hrf".into(), json!("Inf"));
        let model = parse_prf(gaussian_base(extra));
        let prep = prepare_seeded(&model, &aps);
        let mut bad = 0usize;
        let mut r2_sum = 0.0;
        for &(truth, seed) in hard_cases {
            let y = simulate_course(&model, &aps, &truth, 1.0, 1.1, &mut rng);
            let row = prep.fit_vertex(&y, &seed, 0.3, None).unwrap();
            if row[0].re <= 0.0 {
                bad += 1;
            } else {
                r2_sum += row[0].re;
            }
        }
        eprintln!("[Hard noisy 8D]      {opt:12} bad={}/{} sum_R2={:.4}", bad, hard_cases.len(), r2_sum);
        hard_bad.insert(opt, bad);
    }
    assert!(hard_bad["bobyqa"] <= hard_bad["nelder-mead"]);
    assert!(hard_bad["bounded-lm"] <= hard_bad["nelder-mead"]);
    assert!(hard_bad["hooke-jeeves"] <= hard_bad["nelder-mead"]);
    assert_eq!(hard_bad["bobyqa"], 0);
    assert_eq!(hard_bad["bounded-lm"], 0);
}

#[test]
fn divisive_normalisation_recovery_across_regimes_optimizers_seeding_and_hrf() {
    let aps = synthetic_bar_apertures();
    let optimizers = ["nelder-mead", "hooke-jeeves", "bobyqa", "bounded-lm"];

    let dn_opt_extra = |opt: &str| -> Value {
        match opt {
            "nelder-mead" => json!({}),
            "hooke-jeeves" => json!({ "Hooke_Jeeves_Steps": [0.01, 0.01, 0.01, 0.01, 0.02, 10.0] }),
            other => json!({ "Fine_Fit_Optimizer": other }),
        }
    };

    // Four regimes from Aqil et al. (2021): compression, suppression, mixed, and plain Gaussian linear limit.
    let regimes: &[(&str, [f64; 6], bool)] = &[
        ("compression", [2.0, -1.6, 1.3, 3.0, 0.0, 20.0], true),
        ("suppression", [-1.8, 2.2, 1.2, 3.2, 0.8, 2000.0], true),
        ("mixed", [1.5, 2.1, 1.4, 3.6, 0.5, 80.0], true),
        ("linear-gauss", [-2.2, -1.5, 1.5, 3.0, 0.0, 1e6], false),
    ];

    // 1. Coarse + fine fit across all 4 optimizers and all 4 regimes (fixed HRF = 0).
    let coarse_ref_model = parse_prf(divnorm_base(json!({})));
    let resolved_fixed = hrf::resolve(&coarse_ref_model.hrf, coarse_ref_model.tr).unwrap();
    let coarse_prep = fit_prf::Prepared::new(&coarse_ref_model, aps.clone(), &resolved_fixed, aps.volumes(), false, &mut |_, _| {}).unwrap();

    for &(label, truth, check_shape) in regimes {
        let mut rng = XorShift64(901);
        let y = simulate_course(&coarse_ref_model, &aps, &truth, 1.0, 0.0, &mut rng);
        let (pimg, rimg, coarse_pred) = coarse_prep.coarse_fit(&y).unwrap();
        eprintln!("[DN coarse       {label:12}] R2={rimg:.6} pimg={pimg:?}");
        assert!(rimg > 0.75, "[DN coarse {label}] R2 too low: {rimg}");

        for opt in optimizers {
            let model = parse_prf(divnorm_base(dn_opt_extra(opt)));
            let prep = prepare_seeded(&model, &aps);
            let row = prep.fit_vertex(&y, &pimg, rimg, coarse_pred.as_deref()).unwrap();
            let r2 = row[0].re;
            let pos_err = ((row[1].re - truth[0]).powi(2) + (row[2].re - truth[1]).powi(2)).sqrt();
            eprintln!(
                "[DN coarse->fine {label:12}] {opt:12} R2={r2:.6} pos_err={pos_err:.3} C={:.3} S={:.3} Delta={:.3} NC={:.2}",
                row[3].re, row[4].re, row[5].re, row[6].re
            );
            assert!(r2 >= 0.96, "[DN {label} {opt}] R2={r2:.6} < 0.96");
            assert!(pos_err < 0.4, "[DN {label} {opt}] pos_err={pos_err:.3}");
            if check_shape && (opt == "bobyqa" || opt == "bounded-lm") {
                assert!(r2 >= 0.99, "[DN {label} {opt}] R2={r2:.6} < 0.99");
                assert!((row[5].re - truth[4]).abs() < 0.12, "[DN {label} {opt}] Delta={} vs {}", row[5].re, truth[4]);
            }
        }
    }

    // 2. Gaussian auto-seed (x0, y0, Centre=Sigma, Surround=2*Sigma, Delta=0.25, NormConst=100)
    //    and DoG auto-seed (x0, y0, Centre, Surround, Delta, NormConst=1000) -> DN fine fit.
    for &(seed_kind, seed) in &[
        ("gauss-seed", [1.6, 2.0, 1.5, 3.0, 0.25, 100.0]),
        ("dog-seed", [1.5, 2.1, 1.4, 3.6, 0.5, 1000.0]),
    ] {
        let truth = [1.5, 2.1, 1.4, 3.6, 0.5, 80.0];
        let mut rng = XorShift64(902);
        let y = simulate_course(&coarse_ref_model, &aps, &truth, 1.0, 0.0, &mut rng);
        for opt in optimizers {
            let model = parse_prf(divnorm_base(dn_opt_extra(opt)));
            let prep = prepare_seeded(&model, &aps);
            let row = prep.fit_vertex(&y, &seed, 0.5, None).unwrap();
            eprintln!("[DN {seed_kind:10}]          {opt:12} R2={:.6} Delta={:.3} NC={:.2}", row[0].re, row[5].re, row[6].re);
            assert!(row[0].re >= 0.96, "[DN {seed_kind} {opt}] R2={:.6}", row[0].re);
        }
    }

    // 3. DN + concurrent HRF fitting (11 parameters total) across all 4 optimizers.
    for opt in optimizers {
        let mut extra = dn_opt_extra(opt);
        extra.as_object_mut().unwrap().insert("Hrf".into(), json!("Inf"));
        let model = parse_prf(divnorm_base(extra));
        let prep = prepare_seeded(&model, &aps);
        let truth = [1.5, 2.1, 1.4, 3.6, 0.5, 80.0, 5.2, 15.0, 0.95, 1.1, 5.5];
        let mut rng = XorShift64(903);
        let y = simulate_course(&model, &aps, &truth, 1.0, 0.0, &mut rng);
        let seed = [1.6, 2.0, 1.5, 3.0, 0.25, 100.0];
        let row = prep.fit_vertex(&y, &seed, 0.5, None).unwrap();
        eprintln!("[DN+HRF 11D]                 {opt:12} R2={:.6} Delta={:.3} NC={:.2} RLat={:.3}", row[0].re, row[5].re, row[6].re, row[7].re);
        assert!(row[0].re >= 0.92, "[DN+HRF 11D {opt}] R2={:.6}", row[0].re);
    }

    // 4. Single precision DN works cleanly with BOBYQA and Nelder-Mead.
    for opt in ["nelder-mead", "bobyqa"] {
        let mut extra = dn_opt_extra(opt);
        extra.as_object_mut().unwrap().insert("Data_Precision".into(), json!("single"));
        let model = parse_prf(divnorm_base(extra));
        let prep = prepare_seeded(&model, &aps);
        let truth = [1.5, 2.1, 1.4, 3.6, 0.5, 80.0];
        let mut rng = XorShift64(904);
        let y = simulate_course(&model, &aps, &truth, 1.0, 0.0, &mut rng);
        let row = prep.fit_vertex(&y, &[1.6, 2.0, 1.5, 3.0, 0.25, 100.0], 0.5, None).unwrap();
        eprintln!("[DN single]                  {opt:12} R2={:.6}", row[0].re);
        assert!(row[0].re >= 0.96, "[DN single {opt}] R2={:.6}", row[0].re);
    }

    // 5. Coarse preparation and seeded vertex fitting both refuse a 1-column Prf_Function under DN,
    //    while custom 10-param / polar search spaces (e.g. reading Param7 or polar-converted P(1)) succeed.
    let mut bad = divnorm_base(json!({}));
    bad.as_object_mut().unwrap().insert("Prf_Function".into(), json!("@(P,ApWidth) prf_gaussian_rf(P(1),P(2),P(3),ApWidth)"));
    let bad_model = parse_prf(bad);
    let err_coarse = fit_prf::Prepared::new(&bad_model, aps.clone(), &resolved_fixed, 160, false, &mut |_, _| {}).unwrap_err();
    assert!(err_coarse.to_string().contains("2-column"), "{err_coarse}");
    let prep_bad_seeded = fit_prf::Prepared::new(&bad_model, aps.clone(), &resolved_fixed, 160, true, &mut |_, _| {}).unwrap();
    let y_dummy = vec![1.0; 160];
    let err_seeded = prep_bad_seeded.fit_vertex(&y_dummy, &[1.0, 1.0, 1.0, 2.0, 0.2, 50.0], 0.5, None).unwrap_err();
    assert!(err_seeded.to_string().contains("2-column"), "{err_seeded}");

    // Custom coarse-only DN reading fixed Param7 and polar-converted P(P(1)) succeed without false probe failure.
    let mut custom_p7 = divnorm_base(json!({
        "Prf_Function": "@(P,ApWidth) prf_gaussian_rf_2sigma(P(1),P(2),P(3),P(7),ApWidth)",
        "Coarse_Fit_Only": true,
        "Polar_Search_Space": false,
        "Param1": [1.0],
        "Param2": [1.0],
        "Param3": [1.2],
        "Param4": [3.0],
        "Param5": [0.2],
        "Param6": [50.0],
        "Param7": [3.5],
    }));
    let p7_model = parse_prf(custom_p7.take());
    fit_prf::Prepared::new(&p7_model, aps.clone(), &resolved_fixed, 160, false, &mut |_, _| {}).unwrap();

    let polar_dyn = parse_prf(divnorm_base(json!({
        "Prf_Function": "@(P,ApWidth) prf_gaussian_rf_2sigma(P(1),P(2),P(P(1)),P(4),ApWidth)",
        "Coarse_Fit_Only": true,
        "Polar_Search_Space": true,
        "Param1": [0.0],
        "Param2": [3.0],
        "Param3": [1.2],
        "Param4": [3.0],
        "Param5": [0.2],
        "Param6": [50.0],
    })));
    fit_prf::Prepared::new(&polar_dyn, aps.clone(), &resolved_fixed, 160, false, &mut |_, _| {}).unwrap();

    // 6. Folding a non-even spatial parameter (Only_Positive: -1 on x0) recomputes fr so saved R^2 matches the folded fit.
    let fold_model = parse_prf(divnorm_base(json!({
        "Hrf": 1,
        "Only_Positive": [-1, 0, 1, 1, 0, 1],
    })));
    let resolved_none = hrf::resolve(&fold_model.hrf, fold_model.tr).unwrap();
    let fold_prep = fit_prf::Prepared::new(&fold_model, aps.clone(), &resolved_none, aps.volumes(), true, &mut |_, _| {}).unwrap();
    let fold_truth = [-2.5, 1.5, 1.4, 3.6, 0.4, 40.0];
    let mut rng_fold = XorShift64(905);
    let y_fold = simulate_course(&fold_model, &aps, &fold_truth, 1.0, 0.0, &mut rng_fold);
    let fold_row = fold_prep.fit_vertex(&y_fold, &fold_truth, 0.99, None).unwrap();
    let saved_r2 = fold_row[0].re;
    let saved_params: Vec<f64> = fold_row[1..7].iter().map(|c| c.re).collect();
    if saved_r2 > 0.0 {
        assert!(saved_params[0] >= 0.0, "x0 should have been folded positive: {:?}", saved_params);
        let xy_pts = aps.scaled_xy(fold_model.scaling_factor);
        let replayed_loss = prf::errfun_with_nonlinearity(
            &fold_model.prf_function,
            &aps,
            &xy_pts,
            &hrf::ErrfunHrf::Kernel(vec![1.0]),
            &saved_params,
            &y_fold,
            1,
            prf::Nonlinearity::DivisiveNormalisation,
            samsrf_core::precision::Precision::Double,
            samsrf_core::css::Convention::Nonnegative,
            samsrf_core::arithmetic::ArithmeticReference::Current,
        )
        .unwrap()
        .re;
        let replayed_r2 = 1.0 - replayed_loss;
        assert!((saved_r2 - replayed_r2).abs() < 1e-10, "saved R^2 {saved_r2} != replayed {replayed_r2}");
    }
}
