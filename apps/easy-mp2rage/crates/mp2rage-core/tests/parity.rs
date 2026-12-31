//! Golden-file parity tests (milestone M1): the Rust core must reproduce every
//! checkpoint dumped by `tools/gen_golden.py` from the validated Python pipeline.
//!
//! Run `python tools/gen_golden.py` first to (re)generate `tools/golden/*.npy`.

use std::path::PathBuf;

use mp2rage_core::model::{self, Mp2rageParams, Sa2rageParams};
use mp2rage_core::{correct, denoise, filt, interp, mask, pipeline, resample, sign};
use ndarray::{Array1, Array2, Array3, Array4, Axis};
use ndarray_npy::read_npy;

const MP_AFF: resample::Affine = [
    [2.0, 0.0, 0.0, -24.0],
    [0.0, 2.0, 0.0, -20.0],
    [0.0, 0.0, 2.0, -16.0],
    [0.0, 0.0, 0.0, 1.0],
];
const SA_AFF: resample::Affine = [
    [5.0, 0.0, 0.0, -22.0],
    [0.0, 5.0, 0.0, -18.0],
    [0.0, 0.0, 5.0, -15.0],
    [0.0, 0.0, 0.0, 1.0],
];
const MP_SHAPE: (usize, usize, usize) = (24, 20, 18);

fn load3f64(name: &str) -> Array3<f64> {
    read_npy(golden_dir().join(format!("{name}.npy"))).unwrap_or_else(|e| panic!("load {name}: {e}"))
}
fn load3f32(name: &str) -> Array3<f32> {
    read_npy(golden_dir().join(format!("{name}.npy"))).unwrap_or_else(|e| panic!("load {name}: {e}"))
}
fn load3bool(name: &str) -> Array3<bool> {
    read_npy(golden_dir().join(format!("{name}.npy"))).unwrap_or_else(|e| panic!("load {name}: {e}"))
}

fn golden_dir() -> PathBuf {
    // crates/mp2rage-core -> repo root -> tools/golden
    let mut p = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    p.pop();
    p.pop();
    p.push("tools/golden");
    p
}

fn load1(name: &str) -> Vec<f64> {
    let a: Array1<f64> = read_npy(golden_dir().join(format!("{name}.npy")))
        .unwrap_or_else(|e| panic!("load {name}: {e}"));
    a.to_vec()
}

fn load2(name: &str) -> Array2<f64> {
    read_npy(golden_dir().join(format!("{name}.npy")))
        .unwrap_or_else(|e| panic!("load {name}: {e}"))
}

/// numpy `allclose` with NaN-position equality.
fn assert_close(name: &str, got: &[f64], want: &[f64], rtol: f64, atol: f64) {
    assert_eq!(got.len(), want.len(), "{name}: length {} != {}", got.len(), want.len());
    let mut worst = 0.0f64;
    for (i, (&g, &w)) in got.iter().zip(want.iter()).enumerate() {
        if g.is_nan() || w.is_nan() {
            assert!(
                g.is_nan() && w.is_nan(),
                "{name}[{i}]: NaN mismatch got={g} want={w}"
            );
            continue;
        }
        let tol = atol + rtol * w.abs();
        let diff = (g - w).abs();
        if diff > tol {
            panic!("{name}[{i}]: got={g} want={w} diff={diff} > tol={tol}");
        }
        worst = worst.max(diff);
    }
    eprintln!("  {name:26} OK  ({} vals, worst |diff|={worst:.3e})", want.len());
}

fn mp_params() -> Mp2rageParams {
    Mp2rageParams {
        tr: 4.3,
        tis: (0.840, 2.370),
        flip: (5.0, 6.0),
        nz: (64.0, 128.0),
        flash_tr: 7.0e-3,
        inv_eff: 0.96,
        t1_b1_slope: 0.0,
        b1_scale: 1.0,
    }
}

fn sa_params() -> Sa2rageParams {
    Sa2rageParams {
        tr: 2.4,
        tis: (0.150, 1.500),
        flip: (6.0, 6.0),
        nz: (24.0, 24.0),
        flash_tr: 5.0e-3,
        average_t1: 1.5,
    }
}

/// numpy-faithful linspace (endpoint forced exactly).
fn linspace(a: f64, b: f64, n: usize) -> Vec<f64> {
    if n == 1 {
        return vec![a];
    }
    let step = (b - a) / ((n - 1) as f64);
    let mut v: Vec<f64> = (0..n).map(|i| a + step * (i as f64)).collect();
    v[n - 1] = b;
    v
}

// Tolerances: f64 math with libm exp/cos/sin; powf(nztot) with large nztot
// amplifies ULP noise, so use a small relative tolerance.
const RTOL: f64 = 1e-9;
const ATOL: f64 = 1e-11;

#[test]
fn b1_scanned_at_another_voltage() {
    let (mp, sa) = (mp_params(), sa_params());
    for scale in [0.8, 1.25] {
        let at = [(0.7, 1.2), (0.85, 1.5), (0.95, 1.2), (0.95, 1.9)]; // B1 of the MP2RAGE, T1 in s
        let vol = |f: &dyn Fn(f64, f64) -> f64| Array3::from_shape_fn((5, 1, 1), |(i, _, _)| if i < 4 { f(at[i].0, at[i].1) } else { 0.0 });
        let uni = vol(&|b, t| {
            let (a, c) = model::mprage_signal(mp.tr, mp.tis, mp.nz, mp.flash_tr, (mp.flip.0 * b, mp.flip.1 * b), &[t], mp.inv_eff);
            4095.0 * (a[0] * c[0] / (a[0] * a[0] + c[0] * c[0]) + 0.5)
        });
        let ratio = vol(&|b, t| {
            let b = b / scale;
            let sat = -(b * std::f64::consts::FRAC_PI_2).cos();
            let (a, c) = model::mprage_signal(sa.tr, sa.tis, sa.nz, sa.flash_tr, (sa.flip.0 * b, sa.flip.1 * b), &[t], sat);
            a[0] / c[0]
        });
        let brain = uni.mapv(|v| v > 0.0);
        let t1 = |b1_scale| {
            let p = Mp2rageParams { b1_scale, ..mp_params() };
            correct::t1b1_correct(&uni, &ratio, &p, &sa, &brain, 3).unwrap().t1_ms
        };
        let (new, as_scanned) = (t1(scale), t1(1.0));
        for (i, (b, t)) in at.iter().enumerate() {
            assert!((new[[i, 0, 0]] - 1000.0 * t).abs() < 12.0, "B1 {b}: {} for {t} s", new[[i, 0, 0]]);
            assert!((as_scanned[[i, 0, 0]] - 1000.0 * t).abs() > 40.0, "B1 {b}: {} as scanned", as_scanned[[i, 0, 0]]);
        }
    }
}

#[test]
fn mprage_signal_matches() {
    let p = mp_params();
    let t1vec = interp::arange_rounded(0.05, 5.0 + 1e-9, 0.05);
    let (s1, s2) = model::mprage_signal(p.tr, p.tis, p.nz, p.flash_tr, p.flip, &t1vec, p.inv_eff);
    assert_close("u_mprage_S1", &s1, &load1("u_mprage_S1"), RTOL, ATOL);
    assert_close("u_mprage_S2", &s2, &load1("u_mprage_S2"), RTOL, ATOL);
}

#[test]
fn mp2rage_lookuptable_matches() {
    let p = mp_params();
    let (i, t) = model::mp2rage_lookuptable(p.tr, p.tis, p.flip, p.nz, p.flash_tr, p.inv_eff).unwrap();
    assert_close("u_mp2rage_lut_I", &i, &load1("u_mp2rage_lut_I"), RTOL, ATOL);
    assert_close("u_mp2rage_lut_T", &t, &load1("u_mp2rage_lut_T"), RTOL, ATOL);
}

#[test]
fn mp2rage_lookup_rejects_flat_and_non_finite_signals() {
    let p = mp_params();
    // A zero first signal gives constant UNI. Two zero signals give 0/0.
    for flip in [(0.0, 6.0), (0.0, 0.0)] {
        let error = model::mp2rage_lookuptable(p.tr, p.tis, flip, p.nz, p.flash_tr, p.inv_eff).unwrap_err();
        assert!(error.contains("no usable falling branch"));
    }
}

#[test]
fn sa2rage_lookuptable_matches() {
    let p = sa_params();
    let (b1, i) = model::sa2rage_lookuptable(p.tr, p.tis, p.flip, p.nz, p.flash_tr, p.average_t1);
    assert_close("u_sa2rage_lut_B1", &b1, &load1("u_sa2rage_lut_B1"), RTOL, ATOL);
    assert_close("u_sa2rage_lut_I", &i, &load1("u_sa2rage_lut_I"), RTOL, ATOL);
}

#[test]
fn pchip_matches() {
    let x = load1("u_pchip_x");
    let y = load1("u_pchip_y");
    let q = load1("u_pchip_q");
    let out = interp::pchip_safe(&x, &y, &q);
    assert_close("u_pchip_out", &out, &load1("u_pchip_out"), 1e-9, 1e-12);
}

#[test]
fn interp_decreasing_matches() {
    let p = mp_params();
    let (i, t) = model::mp2rage_lookuptable(p.tr, p.tis, p.flip, p.nz, p.flash_tr, p.inv_eff).unwrap();
    let q = linspace(-0.6, 0.6, 51);
    let out = interp::interp_decreasing(&i, &t, &q, f64::NAN, f64::NAN);
    assert_close("u_interp_dec_out", &out, &load1("u_interp_dec_out"), 1e-9, 1e-12);
}

#[test]
fn gaussian_matches() {
    let inp = load3f32("u_gauss_in").mapv(|x| x as f64);
    let got = filt::gaussian_filter3(&inp, 1.0, true);
    let want = load3f32("u_gauss_out").mapv(|x| x as f64);
    assert_close(
        "u_gauss_out",
        got.as_slice().unwrap(),
        want.as_slice().unwrap(),
        1e-5,
        1e-6,
    );
}

#[test]
fn gaussian_f64_matches() {
    let inp = load3f64("u_gauss64_in");
    let got = filt::gaussian_filter3(&inp, 1.0, false);
    assert_close(
        "u_gauss64_out",
        got.as_slice().unwrap(),
        load3f64("u_gauss64_out").as_slice().unwrap(),
        1e-12,
        1e-14,
    );
}

#[test]
fn morphology_matches() {
    let inp = load3bool("u_morph_in");
    let closed = filt::binary_closing(&inp, 2);
    assert_eq!(closed, load3bool("u_morph_closed"), "binary_closing(iters=2)");
    let filled = filt::binary_fill_holes(&closed);
    assert_eq!(filled, load3bool("u_morph_filled"), "binary_fill_holes");
    eprintln!("  u_morph_closed/filled       OK");
}

#[test]
fn mask_reaches_the_edge_of_the_volume() {
    // a head that goes on past the last slices, and one with no value around it
    let head = Array3::from_shape_fn((16, 16, 12), |(i, j, _)| if (3..13).contains(&i) && (3..13).contains(&j) { 100.0 } else { 0.0 });
    let m = mask::brain_mask(&head, 0.12);
    assert!(m.indexed_iter().all(|(p, &v)| v == (head[p] > 0.0)));
    assert_eq!(mask::brain_mask(&head.mapv(|v| if v > 0.0 { v } else { f64::NAN }), 0.12), m);
}

#[test]
fn brain_mask_matches() {
    let inv2 = load3f64("v_inv2");
    let got = mask::brain_mask(&inv2, 0.12);
    assert_eq!(got, load3bool("v_mask"), "brain_mask");
    eprintln!("  v_mask                      OK  ({} true)", got.iter().filter(|&&b| b).count());
    // a channel that is open to the outside
    let got = mask::brain_mask(&load3bool("u_holes_in").mapv(f64::from), 0.12);
    assert_eq!(got, load3bool("u_holes_out"), "brain_mask, open hole");
}

#[test]
fn uncorrected_t1_matches() {
    let uni = load3f64("v_uni");
    let flat: Vec<f64> = uni.iter().copied().collect();
    let got = model::t1_from_uni(&flat, &mp_params()).unwrap();
    let want = load3f64("v_uncorr_T1_s");
    assert_close("v_uncorr_T1_s", &got, want.as_slice().unwrap(), 1e-9, 1e-11);
}

#[test]
fn resample_matches() {
    let src = load3f32("v_b1_lowres_post_gauss"); // SA grid
    let got = resample::resample_to(&src, &SA_AFF, MP_SHAPE, &MP_AFF, f64::NAN);
    let want = load3f32("v_b1_resampled_mp").mapv(|x| x as f64);
    let gotf: Vec<f64> = got.iter().map(|&x| x as f64).collect();
    assert_close("v_b1_resampled_mp", &gotf, want.as_slice().unwrap(), 1e-5, 1e-6);
}

#[test]
fn t1b1_correct_matches() {
    let uni = load3f64("v_uni");
    let ratio = load3f32("v_ratio_resampled_mp").mapv(|x| x as f64);
    let brain = load3bool("v_mask");
    let res = correct::t1b1_correct(&uni, &ratio, &mp_params(), &sa_params(), &brain, 3).unwrap();
    assert_close("v_corr_T1_ms", res.t1_ms.as_slice().unwrap(), load3f64("v_corr_T1_ms").as_slice().unwrap(), 1e-6, 1e-4);
    assert_close("v_corr_B1", res.b1.as_slice().unwrap(), load3f64("v_corr_B1").as_slice().unwrap(), 1e-6, 1e-6);
    assert_close("v_corr_UNI", res.uni_corr.as_slice().unwrap(), load3f64("v_corr_UNI").as_slice().unwrap(), 0.0, 0.0);
}

#[test]
fn t1b1_correct_with_b1map_matches() {
    let uni = load3f64("v_uni");
    let b1 = load3f32("v_b1map_grid_mp").mapv(|x| if x.is_nan() { 0.0 } else { x as f64 });
    let brain = load3bool("v_mask");
    let res = correct::t1b1_correct_with_b1map(&uni, &b1, &mp_params(), &brain).unwrap();
    assert_close("v_b1map_corr_T1_ms", res.t1_ms.as_slice().unwrap(), load3f64("v_b1map_corr_T1_ms").as_slice().unwrap(), 1e-6, 1e-4);
    assert_close("v_b1map_corr_UNI", res.uni_corr.as_slice().unwrap(), load3f64("v_b1map_corr_UNI").as_slice().unwrap(), 0.0, 0.0);
}

#[test]
fn slope_of_t1_on_b1() {
    // by hand, 15 ms for each 0.1 of B1: all of it at a T1 of 0.7 to 2.5 s, half at 0.6 and
    // 3.25 s, none at the ends of the lookup and at 4 s, which stands for "no answer"
    for (t1, b1, new) in [
        (1.2, 0.7, 1.245), (1.2, 1.2, 1.17), (0.7, 0.8, 0.73), (2.5, 0.8, 2.53), (0.6, 0.8, 0.615),
        (3.25, 0.8, 3.265), (0.5, 0.8, 0.5), (4.0, 0.8, 4.0), (5.0, 0.8, 5.0),
    ] {
        assert!((correct::level_b1(t1, b1, 15.0) - new).abs() < 1e-12, "{t1} {b1}");
        assert_eq!(correct::level_b1(t1, b1, 0.0), t1);
    }
    // both corrections: the formula on Python's T1 and B1, and a corrected UNI that gives the
    // new T1 back at a B1 of 1
    let mp = Mp2rageParams { t1_b1_slope: 15.0, ..mp_params() };
    let (uni, brain) = (load3f64("v_uni"), load3bool("v_mask"));
    let ratio = load3f32("v_ratio_resampled_mp").mapv(|x| x as f64);
    let b1 = load3f32("v_b1map_grid_mp").mapv(|x| if x.is_nan() { 0.0 } else { x as f64 });
    for (name, res, b1) in [
        ("v_corr_T1_ms", correct::t1b1_correct(&uni, &ratio, &mp, &sa_params(), &brain, 3).unwrap(), load3f64("v_corr_B1")),
        ("v_b1map_corr_T1_ms", correct::t1b1_correct_with_b1map(&uni, &b1, &mp, &brain).unwrap(), b1.clone()),
    ] {
        let t1 = load3f64(name);
        let want = Array3::from_shape_fn(t1.dim(), |i| {
            let part = interp::np_interp(t1[i] / 1000.0, &[0.5, 0.7, 2.5, 4.0], &[0.0, 1.0, 1.0, 0.0], 0.0, 0.0);
            t1[i] - 150.0 * (b1[i] - 1.0) * part
        });
        assert_close(name, res.t1_ms.as_slice().unwrap(), want.as_slice().unwrap(), 1e-6, 1e-4);
        let back = model::t1_from_uni(res.uni_corr.as_slice().unwrap(), &mp).unwrap();
        for (new, back) in res.t1_ms.iter().zip(back).filter(|(&t, _)| t > 700.0 && t < 2500.0) {
            assert!((1000.0 * back - new).abs() < 1.0, "{name}: {new} ms, {back} s from the corrected UNI");
        }
    }
}

#[test]
fn robust_combination_matches() {
    let uni = load3f64("u_rc_uni");
    let inv1 = load3f64("u_rc_inv1");
    let inv2 = load3f64("u_rc_inv2");
    let got = denoise::robust_combination(&uni, &inv1, &inv2, 6.0);
    assert_close("u_rc_out", got.as_slice().unwrap(), load3f64("u_rc_out").as_slice().unwrap(), 1e-9, 1e-9);
    // the same UNI stored as -4096 to 4094
    let signed = denoise::robust_combination(&uni.mapv(|v| 2.0 * v - 4096.0), &inv1, &inv2, 6.0);
    assert_close("u_rc_out", signed.as_slice().unwrap(), load3f64("u_rc_out").as_slice().unwrap(), 1e-9, 1e-9);
}

#[test]
fn t1matrix_matches() {
    // reconstruct the T1(B1,UNI) lookup table (PCHIP inversion over the B1 grid)
    let p = mp_params();
    let b1_vector = interp::arange(0.005, 1.9 + 1e-9, 0.05);
    let t1_vector = interp::arange_rounded(0.5, 5.2 + 1e-9, 0.05);
    let mp2rage_vector = linspace(-0.5, 0.5, 100);
    let want = load2("u_T1matrix");
    let mut got = Vec::new();
    for &b1 in &b1_vector {
        let flip = (p.flip.0 * b1, p.flip.1 * b1);
        let (i, t) = model::mp2rage_lookuptable(p.tr, p.tis, flip, p.nz, p.flash_tr, p.inv_eff).unwrap();
        // np.interp(T1_vector, T, I) with NaN outside
        let row_i = model::interp_ascending(&t1_vector, &t, &i);
        // pchip_safe(MP2RAGEmatrix_row, T1_vector, MP2RAGE_vector), NaN->4.0 at the dark end
        let mut t1row = interp::pchip_safe(&row_i, &t1_vector, &mp2rage_vector);
        for (v, &u) in t1row.iter_mut().zip(&mp2rage_vector) {
            if v.is_nan() && u < 0.3 {
                *v = 4.0;
            }
        }
        got.extend_from_slice(&t1row);
    }
    assert_close("u_T1matrix", &got, &want.iter().copied().collect::<Vec<_>>(), 1e-8, 1e-10);
    assert_eq!(
        (b1_vector.len(), mp2rage_vector.len()),
        (want.shape()[0], want.shape()[1]),
        "T1matrix shape"
    );
}

/// The SA2RAGE ratio to B1 lookup, as far as the ratio falls, ratio ascending.
fn ratio_to_b1() -> (Vec<f64>, Vec<f64>) {
    let p = sa_params();
    let (b1, iv) = model::sa2rage_lookuptable(p.tr, p.tis, p.flip, p.nz, p.flash_tr, p.average_t1);
    (0..=interp::argmin(&iv)).rev().map(|i| (iv[i], b1[i])).unzip()
}

#[test]
fn restore_sign_matches() {
    let pair: Array4<i16> = read_npy(golden_dir().join("u_sign_pair.npy")).unwrap();
    let image = |i: usize| pair.index_axis(Axis(3), i).mapv(f64::from);
    let (iv, b1) = ratio_to_b1();
    let (s1, got) = sign::restore_sign(&image(0), &image(1), [4.0; 3], &iv, &b1);
    assert_eq!(got, load3bool("u_sign_mask"), "restore_sign");
    // a pair that has its sign is left alone
    let (again, none) = sign::restore_sign(&s1, &image(1), [4.0; 3], &iv, &b1);
    assert!(again == s1 && !none.iter().any(|&v| v));
}

/// A made-up head with a B1 that falls from `peak` in the middle to 0.7: the head's
/// magnitude, that B1, and its SA2RAGE pair saved as magnitudes, with noise.
fn made_up(peak: f64, noise: f64) -> (Array3<f64>, Array3<f64>, [Array3<f64>; 2]) {
    let place = |(i, j, k): (usize, usize, usize)| (4.0 * i as f64 - 58.0, 4.0 * j as f64 - 66.0, 4.0 * k as f64 - 54.0);
    let head = Array3::from_shape_fn((30, 34, 28), |p| {
        let (x, y, z) = place(p);
        if (x / 54.0).powi(2) + (y / 62.0).powi(2) + (z / 50.0).powi(2) < 1.0 { 1000.0 } else { 0.0 }
    });
    let b1 = Array3::from_shape_fn(head.dim(), |p| {
        let (x, y, z) = place(p);
        0.7 + (peak - 0.7) * (-(x * x + y * y + z * z) / 2025.0).exp()
    });
    let p = sa_params();
    let mut seed = 1u64;
    let mut image = |second: bool| Array3::from_shape_fn(head.dim(), |ix| {
        let b = b1[ix];
        let sat = -(b * std::f64::consts::PI / 2.0).cos();
        let (s1, s2) = model::mprage_signal(p.tr, p.tis, p.nz, p.flash_tr, (b * p.flip.0, b * p.flip.1), &[p.average_t1], sat);
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let even = (seed >> 33) as f64 / (1u64 << 31) as f64 - 0.5;
        (8.0 * head[ix] * if second { s2[0] } else { s1[0] } + noise * 12f64.sqrt() * even).abs()
    });
    let pair = [image(false), image(true)];
    (head, b1, pair)
}

fn run_made_up(head: &Array3<f64>, pair: &[Array3<f64>; 2], keep_sign: bool) -> pipeline::Outputs {
    let aff = [[4.0, 0.0, 0.0, 0.0], [0.0, 4.0, 0.0, 0.0], [0.0, 0.0, 4.0, 0.0], [0.0, 0.0, 0.0, 1.0]];
    // the UNI range check refuses a constant image
    let uni = Array3::from_shape_fn(head.dim(), |p| head[p] * (1.0 + 0.001 * p.0 as f64));
    pipeline::run_sa2rage(&uni, Some(head), &pair[0], &pair[1], &aff, &aff, &mp_params(), &sa_params(), false, keep_sign).unwrap()
}

#[test]
fn how_the_scans_are_stored() {
    // the same T1 from a UNI stored as -0.5 to 0.5, and from a SA2RAGE pair the other way around
    let (head, b1, pair) = made_up(0.98, 0.0);
    let p = mp_params();
    let uni = Array3::from_shape_fn(head.dim(), |q| {
        let b = b1[q];
        let (s1, s2) = model::mprage_signal(p.tr, p.tis, p.nz, p.flash_tr, (b * p.flip.0, b * p.flip.1), &[1.5], p.inv_eff);
        if head[q] > 0.0 { s1[0] * s2[0] / (s1[0] * s1[0] + s2[0] * s2[0]) } else { -0.5 }
    });
    let aff = [[4.0, 0.0, 0.0, 0.0], [0.0, 4.0, 0.0, 0.0], [0.0, 0.0, 4.0, 0.0], [0.0, 0.0, 0.0, 1.0]];
    let sa = |uni: &Array3<f64>, a: &Array3<f64>, b: &Array3<f64>, sap: &Sa2rageParams| {
        pipeline::run_sa2rage(uni, Some(&head), a, b, &aff, &aff, &p, sap, false, false)
    };
    let want = sa(&uni.mapv(|v| 4095.0 * (v + 0.5)), &pair[0], &pair[1], &sa_params()).unwrap();
    assert!((want.t1_corr[[14, 16, 13]] - 1500.0).abs() < 10.0);
    // one voxel that has a B1 only in the wrong order must not decide the order
    let mut odd = pair.clone();
    odd[0][[3, 16, 13]] = 7.0 * odd[1][[3, 16, 13]];
    let odd = sa(&uni, &odd[0], &odd[1], &sa_params()).unwrap();
    assert!((odd.t1_corr[[14, 16, 13]] - 1500.0).abs() < 10.0);
    // nothing in the images
    let none = Array3::zeros(head.dim());
    assert!(sa(&uni, &none, &none, &sa_params()).err().unwrap().contains("no B1"));
    for got in [sa(&uni, &pair[0], &pair[1], &sa_params()), sa(&uni, &pair[1], &pair[0], &sa_params())] {
        let worst = got.unwrap().t1_corr.iter().zip(&want.t1_corr).map(|(a, b)| (a - b).abs()).fold(0.0, f64::max);
        assert!(worst < 1e-3, "{worst}");
    }
    // a UNI stored as -4096 to 4094
    let signed = sa(&uni.mapv(|v| (4095.0 * (v + 0.5)).round() * 2.0 - 4096.0), &pair[0], &pair[1], &sa_params()).unwrap();
    assert!((signed.t1_corr[[14, 16, 13]] - want.t1_corr[[14, 16, 13]]).abs() < 2.0);
    // pulses that do not fit
    let long = Sa2rageParams { nz: (32.0, 32.0), ..sa_params() };
    assert!(sa(&uni, &pair[0], &pair[1], &long).err().unwrap().contains("SA2RAGE readouts do not fit"));

    // a B1 map with nothing outside the head, or that stops in the head
    let map = |b1: &Array3<f64>, fallback: bool| {
        pipeline::run_b1map(&uni, Some(&head), b1, &aff, &aff, "relative", 80.0, &p, false, fallback).unwrap()
    };
    let percent = pipeline::run_b1map(&uni, Some(&head), &(&b1 * 100.0), &aff, &aff, "percent", 80.0, &p, false, false).unwrap();
    assert!(percent.b1.iter().zip(&map(&b1, false).b1).all(|(a, b)| (a - b).abs() < 1e-6));
    let short = head.slice(ndarray::s![.., .., 1..]).to_owned();
    let wrong = pipeline::run_b1map(&uni, Some(&short), &b1, &aff, &aff, "relative", 80.0, &p, false, false);
    assert!(wrong.err().unwrap().contains("not the same size"));
    let cut = Array3::from_shape_fn(b1.dim(), |q| if head[q] > 0.0 { b1[q] } else { 0.0 });
    let got = map(&cut, false);
    let inside = || head.indexed_iter().filter(|(_, &v)| v > 0.0).map(|(q, _)| q);
    let worst = inside().map(|q| (got.b1[q] - b1[q]).abs()).fold(0.0, f64::max);
    let worst_t1 = inside().map(|q| (got.t1_corr[q] - 1500.0).abs()).fold(0.0, f64::max);
    eprintln!("  B1 map cut at the head: B1 off by {worst:.3}, T1 by {worst_t1:.0} ms at worst");
    assert!(worst < 0.05 && worst_t1 < 40.0);
    let half = Array3::from_shape_fn(b1.dim(), |q| if q.2 < 13 { cut[q] } else { 0.0 });
    let top = [14, 16, 22];
    assert!(map(&half, false).t1_corr[top] == 0.0 && map(&half, true).t1_corr[top] > 1000.0);
}

#[test]
fn short_t1_is_no_answer() {
    // the table starts at a T1 of 0.5 s. A UNI brighter than that is 4 s, "no answer"
    let p = mp_params();
    let (s1, s2) = model::mprage_signal(p.tr, p.tis, p.nz, p.flash_tr, p.flip, &[0.45, 0.48, 0.52, 0.6], p.inv_eff);
    let uni = Array3::from_shape_fn((5, 1, 1), |(i, _, _)| {
        if i == 4 { 0.0 } else { 4095.0 * (s1[i] * s2[i] / (s1[i] * s1[i] + s2[i] * s2[i]) + 0.5) }
    });
    let t1 = correct::t1b1_correct_with_b1map(&uni, &Array3::ones(uni.dim()), &p, &Array3::from_elem(uni.dim(), true)).unwrap().t1_ms;
    assert!(t1[[0, 0, 0]] == 4000.0 && t1[[1, 0, 0]] == 4000.0);
    assert!((t1[[2, 0, 0]] - 520.0).abs() < 25.0 && (t1[[3, 0, 0]] - 600.0).abs() < 25.0, "{t1}");
}

#[test]
fn sa2rage_sign_is_put_back() {
    let (head, _, pair) = made_up(1.3, 0.0);
    let (as_saved, fixed) = (run_made_up(&head, &pair, true), run_made_up(&head, &pair, false));
    let (before, after) = (as_saved.b1[[14, 16, 13]], fixed.b1[[14, 16, 13]]);
    eprintln!("  B1 of 1.3 in the middle: {before:.3} as saved, {after:.3} with the sign of {} voxels put back", fixed.sign_voxels);
    assert!(before < 1.2 && (after - 1.3).abs() < 0.03 && fixed.sign_voxels > 0);
    // B1 under 1.0 everywhere: nothing changes
    let (head, _, pair) = made_up(0.98, 5.0);
    let (as_saved, fixed) = (run_made_up(&head, &pair, true), run_made_up(&head, &pair, false));
    assert!(fixed.sign_voxels == 0 && fixed.b1 == as_saved.b1 && fixed.t1_corr == as_saved.t1_corr);
}

#[test]
fn smoothing_by_the_signal() {
    let (head, b1, pair) = made_up(1.0, 10.0);
    // as it was: B1 from the plain ratio, then smoothed
    let (i, b) = ratio_to_b1();
    let plain = Array3::from_shape_fn(b1.dim(), |q| interp::np_interp(pair[0][q] / pair[1][q], &i, &b, 0.85, 0.85));
    let plain = filt::gaussian_filter3(&plain, 1.0, false);
    let error = |got: &Array3<f64>| -> f64 {
        let d: Vec<f64> = head.indexed_iter().filter(|(_, &v)| v > 0.0).map(|(q, _)| (got[q] - b1[q]).powi(2)).collect();
        (d.iter().sum::<f64>() / d.len() as f64).sqrt()
    };
    let (before, after) = (error(&plain), error(&run_made_up(&head, &pair, false).b1));
    eprintln!("  error of B1 (root mean square): {before:.4} as a plain ratio, {after:.4} by the signal");
    assert!(after < 0.7 * before);
}

#[test]
fn darkest_voxels_get_a_t1() {
    // both T1 lists hold 5.0 itself, so UNI at its floor reads as 5 s, not as 4 s ("no answer")
    assert_eq!(interp::arange_rounded(0.05, 5.0 + 1e-9, 0.05)[99], 5.0);
    assert_eq!(interp::arange_rounded(0.5, 5.2 + 1e-9, 0.05)[90], 5.0);
    let (b1, _, t1) = correct::build_mp2rage_t1_lookup(&mp_params()).unwrap();
    let nominal = b1.iter().position(|b| (b - 1.005).abs() < 1e-6).unwrap();
    assert!((t1[[nominal, 0]] - 5.0).abs() < 1e-9, "{}", t1[[nominal, 0]]);
}

#[test]
fn uniform_field_and_shallow_dip_never_flip_sign() {
    // Constant S1=15, S2=100 inside an 18^3 sphere (4 mm voxels): flat plateau must not flip.
    let (iv, b1) = ratio_to_b1();
    let sphere = Array3::from_shape_fn((18, 18, 18), |(i, j, k)| {
        let dx = i as f64 - 8.5;
        let dy = j as f64 - 8.5;
        let dz = k as f64 - 8.5;
        dx * dx + dy * dy + dz * dz <= 49.0
    });
    let s1 = sphere.mapv(|m| if m { 15.0 } else { 0.0 });
    let s2 = sphere.mapv(|m| if m { 100.0 } else { 0.0 });
    let (_, flipped) = sign::restore_sign(&s1, &s2, [4.0; 3], &iv, &b1);
    assert!(!flipped.iter().any(|&v| v), "uniform field flipped {} voxels", flipped.iter().filter(|&&v| v).count());

    // Shallow 0.02 B1 dip in the center (below the 0.04 prominence floor) must stay unflipped.
    let shallow_s1 = Array3::from_shape_fn((18, 18, 18), |(i, j, k)| {
        if !sphere[[i, j, k]] { return 0.0; }
        let d2 = (i as f64 - 8.5).powi(2) + (j as f64 - 8.5).powi(2) + (k as f64 - 8.5).powi(2);
        10.0 + 3.0 * (-d2 / 6.0).exp()
    });
    let (_, shallow_flipped) = sign::restore_sign(&shallow_s1, &s2, [4.0; 3], &iv, &b1);
    assert!(!shallow_flipped.iter().any(|&v| v));
}

#[test]
fn empty_and_signed_sa2rage_pairs_are_symmetric_and_missing_s1_unbiased() {
    let aff = [[4.0, 0.0, 0.0, 0.0], [0.0, 4.0, 0.0, 0.0], [0.0, 0.0, 4.0, 0.0], [0.0, 0.0, 0.0, 1.0]];
    let dim = (10, 10, 10);
    let uni = Array3::from_shape_fn(dim, |(i, _, _)| 1000.0 + 100.0 * i as f64);
    let inv2 = Array3::from_elem(dim, 1000.0);
    let zeros = Array3::zeros(dim);
    let nans = Array3::from_elem(dim, f64::NAN);
    let pos = Array3::from_elem(dim, 100.0);
    let neg = Array3::from_elem(dim, -10.0);

    // Either empty or all-NaN volume must be rejected regardless of order.
    for (a, b) in [(&zeros, &pos), (&pos, &zeros), (&nans, &pos), (&pos, &nans)] {
        assert!(pipeline::run_sa2rage(&uni, Some(&inv2), a, b, &aff, &aff, &mp_params(), &sa_params(), false, false).is_err());
    }
    // Signed pair (-10, 100) and (100, -10) must yield identical B1 and T1.
    let ab = pipeline::run_sa2rage(&uni, Some(&inv2), &neg, &pos, &aff, &aff, &mp_params(), &sa_params(), false, false).unwrap();
    let ba = pipeline::run_sa2rage(&uni, Some(&inv2), &pos, &neg, &aff, &aff, &mp_params(), &sa_params(), false, false).unwrap();
    assert_close("signed B1 symmetry", ab.b1.as_slice().unwrap(), ba.b1.as_slice().unwrap(), 1e-12, 1e-12);
    assert_close("signed T1 symmetry", ab.t1_corr.as_slice().unwrap(), ba.t1_corr.as_slice().unwrap(), 1e-12, 1e-12);

    // Missing S1 plane (NaN) must not bias neighboring B1 (constant ratio = -0.1 everywhere).
    let mut s1_missing = neg.clone();
    s1_missing.slice_mut(ndarray::s![5, .., ..]).fill(f64::NAN);
    let with_nan = pipeline::run_sa2rage(&uni, Some(&inv2), &s1_missing, &pos, &aff, &aff, &mp_params(), &sa_params(), false, false).unwrap();
    assert!((with_nan.b1[[4, 5, 5]] - ab.b1[[4, 5, 5]]).abs() < 1e-6);

    // Non-finite residual slope must be rejected.
    let bad_mp = Mp2rageParams { t1_b1_slope: f64::NAN, ..mp_params() };
    assert!(pipeline::run_sa2rage(&uni, Some(&inv2), &neg, &pos, &aff, &aff, &bad_mp, &sa_params(), false, false).is_err());

    // Disjoint nonzero SA2RAGE volumes must be rejected instead of producing B1 = 1.1052.
    let left = Array3::from_shape_fn(dim, |(i, _, _)| if i < 5 { 100.0 } else { 0.0 });
    let right = Array3::from_shape_fn(dim, |(i, _, _)| if i >= 5 { 100.0 } else { 0.0 });
    assert!(pipeline::run_sa2rage(&uni, Some(&inv2), &left, &right, &aff, &aff, &mp_params(), &sa_params(), false, false).is_err());

    // Equal orientation counts with asymmetric flip angles (12/6) must resolve order-independently.
    let sa_asym = Sa2rageParams { flip: (12.0, 6.0), ..sa_params() };
    let v130 = Array3::from_elem(dim, 130.0);
    let v100 = Array3::from_elem(dim, 100.0);
    let o1 = pipeline::run_sa2rage(&uni, Some(&inv2), &v130, &v100, &aff, &aff, &mp_params(), &sa_asym, false, false).unwrap();
    let o2 = pipeline::run_sa2rage(&uni, Some(&inv2), &v100, &v130, &aff, &aff, &mp_params(), &sa_asym, false, false).unwrap();
    assert_close("equal-score B1 symmetry", o1.b1.as_slice().unwrap(), o2.b1.as_slice().unwrap(), 1e-12, 1e-12);
    assert_close("equal-score T1 symmetry", o1.t1_corr.as_slice().unwrap(), o2.t1_corr.as_slice().unwrap(), 1e-12, 1e-12);

    // Complementary 130/100 and 100/130 halves produce equal counts AND equal medians yet distinct maps -> must be rejected.
    let comp_a = Array3::from_shape_fn(dim, |(i, _, _)| if i < 5 { 130.0 } else { 100.0 });
    let comp_b = Array3::from_shape_fn(dim, |(i, _, _)| if i < 5 { 100.0 } else { 130.0 });
    assert!(pipeline::run_sa2rage(&uni, Some(&inv2), &comp_a, &comp_b, &aff, &aff, &mp_params(), &sa_asym, false, false).is_err());

    // One infinite background voxel in signed UNI without INV2 must not wipe out the UNI mask.
    let mut signed_uni = Array3::from_shape_fn((16, 16, 16), |(i, j, k)| {
        let d2 = (i as f64 - 7.5).powi(2) + (j as f64 - 7.5).powi(2) + (k as f64 - 7.5).powi(2);
        if d2 <= 25.0 { 1000.0 } else { -4096.0 }
    });
    signed_uni[[0, 0, 0]] = f64::INFINITY;
    let b1_rel = Array3::ones((16, 16, 16));
    let out = pipeline::run_b1map(&signed_uni, None, &b1_rel, &aff, &aff, "relative", 80.0, &mp_params(), false, false).unwrap();
    assert!(out.mask.iter().filter(|&&m| m).count() > 100);
}

#[test]
fn single_negative_outlier_does_not_trigger_signed_uni_rescaling() {
    let uni = load3f64("u_rc_uni");
    let inv1 = load3f64("u_rc_inv1");
    let inv2 = load3f64("u_rc_inv2");
    let clean = denoise::robust_combination(&uni, &inv1, &inv2, 6.0);
    let mut outlier = uni.clone();
    outlier[[0, 0, 0]] = -3000.0;
    let got = denoise::robust_combination(&outlier, &inv1, &inv2, 6.0);
    // Away from the single outlier voxel, conventional 0..4095 UNI must not be rescaled as -4096..4094.
    assert!((got[[7, 6, 5]] - clean[[7, 6, 5]]).abs() < 1e-9);
}
