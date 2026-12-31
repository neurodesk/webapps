//! End-to-end pipeline assembly: Rust mirror of `mp2rage_t1/pipeline.py`
//! (SA2RAGE B1 source and direct B1-map source), operating on in-memory arrays
//! so it can be unit-tested against the golden checkpoints.

use ndarray::Array3;

use crate::correct::{t1b1_correct, t1b1_correct_with_b1map};
use crate::filt::gaussian_filter3;
use crate::input::normalize_uni;
use crate::interp::{argmin, np_interp_vec};
use crate::mask::{brain_mask, percentile};
use crate::model::{sa2rage_lookuptable, t1_from_uni, Mp2rageParams, Sa2rageParams};
use crate::resample::resample_to;
use crate::sign::restore_sign;
use crate::Affine;

pub struct Outputs {
    pub t1_corr: Array3<f64>,   // B1-corrected T1 (ms), 0 outside mask / non-converged
    pub b1: Array3<f64>,        // relative B1 for the MP2RAGE, on its grid (0 outside mask)
    pub t1_uncorr: Array3<f64>, // uncorrected T1 (ms)
    pub uni_corr: Array3<f64>,  // B1-corrected UNI (0..4095)
    pub mask: Array3<bool>,
    pub sign_voxels: usize,     // SA2RAGE voxels whose first image got its sign back
}

pub(crate) fn median_finite(vals: &[f64]) -> f64 {
    let mut v: Vec<f64> = vals.iter().copied().filter(|x| x.is_finite()).collect();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let n = v.len();
    if n == 0 {
        return f64::NAN;
    }
    if n % 2 == 1 {
        v[n / 2]
    } else {
        0.5 * (v[n / 2 - 1] + v[n / 2])
    }
}

/// A relative B1 map smoothed over the voxels that have a value; NaN away from them
/// (port of `_smooth_b1`).
pub fn smooth_b1(rel: &Array3<f64>) -> Array3<f32> {
    let has = |v: f64| v.is_finite() && v > 0.0;
    let near = gaussian_filter3(&rel.mapv(|v| if has(v) { 1.0 } else { 0.0 }), 1.0, false);
    let sum = gaussian_filter3(&rel.mapv(|v| if has(v) { v } else { 0.0 }), 1.0, false);
    Array3::from_shape_fn(rel.dim(), |p| if near[p] > 0.01 { (sum[p] / near[p]) as f32 } else { f32::NAN })
}

/// INV2 is preferred; without it use the Python reference's UNI contrast heuristic.
/// This is an application mask, not a mask prescribed by Marques' correction method.
fn input_mask(uni: &Array3<f64>, inv2: Option<&Array3<f64>>) -> Result<Array3<bool>, String> {
    if let Some(inv2) = inv2 {
        if inv2.dim() != uni.dim() {
            return Err(format!("UNI and INV2 are not the same size: {:?} and {:?} voxels.", uni.dim(), inv2.dim()));
        }
        return Ok(brain_mask(inv2, 0.12));
    }
    let values: Vec<f64> = uni.iter().copied().collect();
    let median = median_finite(&values);
    Ok(brain_mask(&uni.mapv(|v| (v - median).abs()), 0.12))
}

#[inline]
fn isclose_4000(t: f64) -> bool {
    (t - 4000.0).abs() <= 2.0 + 1e-5 * 4000.0
}

fn uncorrected_t1_ms(uni: &Array3<f64>, mp: &Mp2rageParams, mask: &Array3<bool>) -> Result<Array3<f64>, String> {
    let flat: Vec<f64> = uni.iter().copied().collect();
    let t1 = t1_from_uni(&flat, mp)?;
    let mut out = Array3::from_shape_vec(uni.dim(), t1).unwrap();
    out.mapv_inplace(|v| v * 1000.0);
    for (idx, &m) in mask.indexed_iter() {
        if !m {
            out[idx] = 0.0;
        }
    }
    Ok(out)
}

/// SA2RAGE B1 source (port of the `b1_mode == 'sa2rage'` branch).
/// `keep_sign` uses the first SA2RAGE image as saved (see `sign.rs`).
pub fn run_sa2rage(
    uni: &Array3<f64>,
    inv2: Option<&Array3<f64>>,
    s_a: &Array3<f64>,
    s_b: &Array3<f64>,
    uni_aff: &Affine,
    sa_aff: &Affine,
    mp: &Mp2rageParams,
    sa: &Sa2rageParams,
    fallback_uncorrected: bool,
    keep_sign: bool,
) -> Result<Outputs, String> {
    mp.validate()?;
    sa.validate()?;
    let normalized = normalize_uni(uni)?;
    let uni = normalized.as_ref();
    let dim = uni.dim();
    let mask = input_mask(uni, inv2)?;
    let t1_uncorr = uncorrected_t1_ms(uni, mp, &mask)?;

    if s_a.dim() != s_b.dim() {
        return Err(format!("SA2RAGE volumes are not the same size: {:?} and {:?}.", s_a.dim(), s_b.dim()));
    }
    let has_overlap = s_a
        .iter()
        .zip(s_b.iter())
        .any(|(&a, &b)| a.is_finite() && b.is_finite() && a != 0.0 && b != 0.0);
    if !has_overlap {
        return Err("The SA2RAGE images give no B1: both volumes must be non-empty with overlapping signal.".into());
    }

    // SA2RAGE ratio -> B1 lookup (sorted by intensity for np.interp), only as far as the
    // ratio falls: beyond that it rises again, and two B1s share one negative ratio
    let (b1v, iv) = sa2rage_lookuptable(sa.tr, sa.tis, sa.flip, sa.nz, sa.flash_tr, sa.average_t1);
    let mut order: Vec<usize> = (0..=argmin(&iv)).collect();
    order.sort_by(|&a, &b| iv[a].partial_cmp(&iv[b]).unwrap());
    let iv_s: Vec<f64> = order.iter().map(|&i| iv[i]).collect();
    let b1v_s: Vec<f64> = order.iter().map(|&i| b1v[i]).collect();

    // ratio / B1 are computed on the SA2RAGE grid, then resampled to the MP grid
    let sad = s_a.dim();
    // Joint validity mask computed BEFORE sanitizing non-finite values so missing S1/S2
    // voxels receive zero weight in signal-weighted smoothing (while genuine finite zeros stay).
    let valid = Array3::from_shape_fn(sad, |ix| s_a[ix].is_finite() && s_b[ix].is_finite());
    let ratio_to_b1 = |num: &Array3<f64>, den: &Array3<f64>| -> (Array3<f64>, Array3<f64>) {
        let r = Array3::from_shape_fn(sad, |ix| {
            if num[ix].is_finite() && den[ix].is_finite() && den[ix] != 0.0 {
                num[ix] / den[ix]
            } else {
                f64::NAN
            }
        });
        let rflat: Vec<f64> = r.iter().copied().collect();
        let b1 = np_interp_vec(&rflat, &iv_s, &b1v_s, f64::NAN, f64::NAN);
        (r, Array3::from_shape_vec(sad, b1).unwrap())
    };

    // Each orientation is scored against its own denominator magnitude mask so signed
    // pairs are order-independent and empty numerators cannot borrow the other volume's mask.
    let denom_mask = |d: &Array3<f64>| -> Array3<bool> {
        let mag: Vec<f64> = d.iter().copied().filter(|&v| v.is_finite() && v != 0.0).map(f64::abs).collect();
        if mag.is_empty() {
            return Array3::from_elem(sad, false);
        }
        let p99 = percentile(&mag, 99.0);
        d.mapv(|v| v.is_finite() && v.abs() > 0.15 * p99)
    };
    let mask_b = denom_mask(s_b);
    let mask_a = denom_mask(s_a);

    // pick the S1/S2 order that gives more voxels a B1: the wrong one gives next to none
    let (_, b1_ab) = ratio_to_b1(s_a, s_b);
    let (_, b1_ba) = ratio_to_b1(s_b, s_a);
    let n_b1 = |b1: &Array3<f64>, m: &Array3<bool>| {
        b1.indexed_iter().filter(|(ix, v)| valid[*ix] && m[*ix] && v.is_finite()).count()
    };
    let (n_ab, n_ba) = (n_b1(&b1_ab, &mask_b), n_b1(&b1_ba, &mask_a));
    if n_ab + n_ba == 0 {
        return Err("The SA2RAGE images give no B1 with these scan settings. Check that the series holds \
                    the two images, and its scan settings.".into());
    }
    let use_ab = if n_ab != n_ba {
        n_ab > n_ba
    } else {
        let med_over = |arr: &Array3<f64>, m: &Array3<bool>| -> f64 {
            let vals: Vec<f64> = arr
                .indexed_iter()
                .filter(|(ix, _)| valid[*ix] && m[*ix])
                .map(|(_, &v)| v)
                .collect();
            median_finite(&vals)
        };
        let (med_ab, med_ba) = (med_over(&b1_ab, &mask_b), med_over(&b1_ba, &mask_a));
        let (d_ab, d_ba) = ((med_ab - 1.0).abs(), (med_ba - 1.0).abs());
        if (d_ab - d_ba).abs() <= 1e-9 {
            let differs = b1_ab.iter().zip(b1_ba.iter()).any(|(&a, &b)| {
                (a.is_finite() || b.is_finite()) && !(a.is_finite() && b.is_finite() && (a - b).abs() <= 1e-9)
            });
            if differs {
                return Err("Cannot determine SA2RAGE S1/S2 order: both orientations are equally plausible.".into());
            }
        }
        !(d_ba < d_ab)
    };
    let (raw_num, raw_den, sa_mask) = if use_ab { (s_a, s_b, mask_b) } else { (s_b, s_a, mask_a) };
    let nanmed_over_samask = |arr: &Array3<f64>| -> f64 {
        let vals: Vec<f64> = arr
            .indexed_iter()
            .filter(|(ix, _)| sa_mask[*ix])
            .map(|(_, &v)| v)
            .collect();
        median_finite(&vals)
    };

    let num_clean = Array3::from_shape_fn(sad, |ix| if valid[ix] { raw_num[ix] } else { 0.0 });
    let den_clean = Array3::from_shape_fn(sad, |ix| if valid[ix] { raw_den[ix] } else { 0.0 });
    let vox = [0, 1, 2].map(|c| (0..3).map(|r| sa_aff[r][c].powi(2)).sum::<f64>().sqrt());
    let (num, flipped) = if keep_sign {
        (num_clean, Array3::from_elem(sad, false))
    } else {
        restore_sign(&num_clean, &den_clean, vox, &iv_s, &b1v_s)
    };
    let sign_voxels = flipped.iter().filter(|&&v| v).count();
    // smoothed (f64) by the signal, excluding invalid pairs from both numerator and denominator
    let prod_num = Array3::from_shape_fn(sad, |ix| if valid[ix] { num[ix] * den_clean[ix] } else { 0.0 });
    let prod_den = Array3::from_shape_fn(sad, |ix| if valid[ix] { den_clean[ix] * den_clean[ix] } else { 0.0 });
    let (ratio_low, b1_low) =
        ratio_to_b1(&gaussian_filter3(&prod_num, 1.0, false), &gaussian_filter3(&prod_den, 1.0, false));

    // relative B1 map -> resample to MP grid
    let med_b1 = nanmed_over_samask(&b1_low);
    let b1_low_f = b1_low.mapv(|v| if v.is_finite() { v } else { med_b1 } as f32);
    let mut b1_out = resample_to(&b1_low_f, sa_aff, dim, uni_aff, f64::NAN).mapv(|v| v as f64);
    for (idx, &m) in mask.indexed_iter() {
        if !m {
            b1_out[idx] = f64::NAN;
        }
    }

    // SA2RAGE ratio -> resample -> correction input
    let med_ratio = nanmed_over_samask(&ratio_low);
    let ratio_f = ratio_low.mapv(|v| if v.is_finite() { v } else { med_ratio } as f32);
    let mut ratio_mp = resample_to(&ratio_f, sa_aff, dim, uni_aff, f64::NAN).mapv(|v| v as f64);
    for (idx, &m) in mask.indexed_iter() {
        if !m || ratio_mp[idx].is_nan() {
            ratio_mp[idx] = 0.0; // outside the SA2RAGE's field of view: no B1, so no T1
        }
    }

    let res = t1b1_correct(uni, &ratio_mp, mp, sa, &mask, 3)?;
    let mut t1_corr = res.t1_ms;
    let b1c = res.b1;
    for (idx, &m) in mask.indexed_iter() {
        let noncov = b1c[idx] >= 1.9 || b1c[idx] <= 0.05 || isclose_4000(t1_corr[idx]);
        if !m {
            t1_corr[idx] = 0.0;
        } else if noncov {
            t1_corr[idx] = if fallback_uncorrected { t1_uncorr[idx] } else { 0.0 };
        }
    }
    let b1 = b1_out.mapv(|v| if v.is_nan() { 0.0 } else { v * mp.b1_scale });

    Ok(Outputs { t1_corr, b1, t1_uncorr, uni_corr: res.uni_corr, mask, sign_voxels })
}

/// Direct B1-map source (port of the `b1_mode == 'b1map'` branch).
/// `b1_map` is the raw stored B1 map on the SA/B1 grid; `kind`/`ref_angle`
/// control the conversion to relative B1.
pub fn run_b1map(
    uni: &Array3<f64>,
    inv2: Option<&Array3<f64>>,
    b1_map: &Array3<f64>,
    uni_aff: &Affine,
    b1_aff: &Affine,
    kind: &str,
    ref_angle: f64,
    mp: &Mp2rageParams,
    extend_fov: bool,
    fallback_uncorrected: bool,
) -> Result<Outputs, String> {
    mp.validate()?;
    let normalized = normalize_uni(uni)?;
    let uni = normalized.as_ref();
    let dim = uni.dim();
    let mask = input_mask(uni, inv2)?;
    let t1_uncorr = uncorrected_t1_ms(uni, mp, &mask)?;

    // to relative B1, at the MP2RAGE's transmitter voltage
    let rel = b1_map.mapv(|v| mp.b1_scale * match kind {
        "tfl" => v / 10.0 / ref_angle,
        "percent" => v / 100.0,
        _ => v, // "relative"
    });
    // Resample with NaN outside the measured B1 FOV so those voxels are distinct
    // from genuine low-B1 measurements.
    let mut b1_grid = resample_to(&smooth_b1(&rel), b1_aff, dim, uni_aff, f64::NAN).mapv(|v| v as f64);

    // Optionally extend a too-small B1 FOV to cover the whole brain by fitting a
    // smooth low-order polynomial to the measured field (B1⁺ is slowly varying).
    if extend_fov {
        b1_grid = crate::b1fill::extend_b1_fov(&b1_grid, &mask, 3, (0.35, 1.7));
    }

    let b1_in = b1_grid.mapv(|v| if v.is_nan() { 0.0 } else { v });
    let res = t1b1_correct_with_b1map(uni, &b1_in, mp, &mask)?;
    let mut t1_corr = res.t1_ms;
    for (idx, &m) in mask.indexed_iter() {
        if !m {
            t1_corr[idx] = 0.0;
        } else if isclose_4000(t1_corr[idx]) || t1_corr[idx] == 0.0 {
            t1_corr[idx] = if fallback_uncorrected { t1_uncorr[idx] } else { 0.0 };
        }
    }
    // Export contract: 0 outside the mask, finite everywhere else. In-mask voxels
    // outside the measured B1 FOV are NaN (resample fill) when extend_fov is off,
    // or if the polynomial extend could not fit; map those to 0 so the saved B1
    // NIfTI never carries NaN (mirrors run_sa2rage at the top of this file).
    let mut b1 = b1_grid.mapv(|v| if v.is_nan() { 0.0 } else { v });
    for (idx, &m) in mask.indexed_iter() {
        if !m {
            b1[idx] = 0.0;
        }
    }
    Ok(Outputs { t1_corr, b1, t1_uncorr, uni_corr: res.uni_corr, mask, sign_voxels: 0 })
}
