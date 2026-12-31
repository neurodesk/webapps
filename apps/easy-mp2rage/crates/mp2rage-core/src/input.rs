//! Input contract shared by both T1 pipelines. Keep the thresholds in sync with
//! the browser preflight in packages/easy-mp2rage/src/outputs.js.
use crate::model::{Mp2rageParams, Sa2rageParams};
use ndarray::Array3;
use std::borrow::Cow;

fn validate_sequence(
    name: &str,
    t: &str, // what its two times are called, TI or TD
    tr: f64,
    (first, second): (f64, f64),
    (fa1, fa2): (f64, f64),
    (nz1, nz2): (f64, f64),
    flash_tr: f64,
) -> Result<(), String> {
    if ![tr, first, second, fa1, fa2, nz1, nz2, flash_tr]
        .iter()
        .all(|v| v.is_finite())
    {
        return Err(format!("Supply finite {name} acquisition parameters."));
    }
    // Catch acquisition times entered in milliseconds before building the lookup tables.
    if tr >= 20.0 || first >= 20.0 || second >= 20.0 || flash_tr >= 0.05 || flash_tr <= 0.0 {
        return Err(format!(
            "Enter {name} times in seconds (TR < 20 s, 0 < TRFLASH < 0.05 s)."
        ));
    }
    if !(0.0 < first && first < second && second < tr) {
        return Err(format!(
            "{name} timing must satisfy 0 < {t}1 < {t}2 < TR in seconds."
        ));
    }
    if !(fa1 > 0.0 && fa1 <= 180.0 && fa2 > 0.0 && fa2 <= 180.0) {
        return Err(format!(
            "Enter {name} flip angles in degrees, above 0 and at most 180."
        ));
    }
    if nz1 <= 0.0 || nz2 <= 0.0 {
        return Err(format!("Enter positive {name} slice counts NZ1 and NZ2."));
    }
    // Match _timing_valid in mp2rage_t1/model.py, including exact fits.
    let before = nz1 * flash_tr;
    let between = (nz1 + nz2) * flash_tr;
    let after = nz2 * flash_tr;
    let conflict = if before > first {
        format!("NZ1 x TRFLASH = {before:.6} s exceeds {t}1 = {first} s")
    } else if between > second - first {
        format!(
            "(NZ1 + NZ2) x TRFLASH = {between:.6} s exceeds {t}2 - {t}1 = {:.6} s",
            second - first
        )
    } else if second > tr - after {
        format!(
            "NZ2 x TRFLASH = {after:.6} s exceeds TR - {t}2 = {:.6} s",
            tr - second
        )
    } else {
        return Ok(());
    };
    Err(format!("The {name} readouts do not fit the inversion times. {conflict}. Check NZ1, NZ2 and TRFLASH."))
}

impl Mp2rageParams {
    pub(crate) fn validate(&self) -> Result<(), String> {
        validate_sequence(
            "MP2RAGE",
            "TI",
            self.tr,
            self.tis,
            self.flip,
            self.nz,
            self.flash_tr,
        )?;
        if !(self.inv_eff > 0.0 && self.inv_eff <= 1.0) {
            return Err("Enter an inversion efficiency above 0 and at most 1.".into());
        }
        if !(self.b1_scale > 0.0 && self.b1_scale.is_finite()) {
            return Err("Enter a B1 factor above 0.".into());
        }
        if !self.t1_b1_slope.is_finite() {
            return Err("Enter a finite T1 slope on B1.".into());
        }
        Ok(())
    }
}

impl Sa2rageParams {
    pub(crate) fn validate(&self) -> Result<(), String> {
        validate_sequence(
            "SA2RAGE",
            "TD",
            self.tr,
            self.tis,
            self.flip,
            self.nz,
            self.flash_tr,
        )?;
        if !(self.average_t1 > 0.0 && self.average_t1 <= 20.0) {
            return Err("Enter SA2RAGE average T1 in seconds, above 0 and at most 20.".into());
        }
        Ok(())
    }
}

fn percentiles(values: &mut [f64]) -> (f64, f64) {
    values.sort_unstable_by(f64::total_cmp);
    let last = (values.len() - 1) as f64;
    (
        values[(0.005 * last) as usize],
        values[(0.995 * last) as usize],
    )
}

fn foreground_range(uni: &Array3<f64>, count: usize) -> (f64, f64) {
    const SAMPLES: usize = 65536;
    // Match the flat NIfTI order and avoid a stride locked to common image dimensions.
    let voxels = uni.view().reversed_axes();
    let mut step = (uni.len() / SAMPLES).max(1);
    while [2, 3, 5, 7].iter().any(|n| step % n == 0) {
        step += 1;
    }
    let foreground = |v: &&f64| v.is_finite() && **v != 0.0;
    let mut sample: Vec<_> = voxels
        .iter()
        .step_by(step)
        .filter(foreground)
        .copied()
        .collect();
    if sample.len() < count.min(256) {
        sample = voxels
            .iter()
            .filter(foreground)
            .step_by((count / SAMPLES).max(1))
            .take(SAMPLES)
            .copied()
            .collect();
    }
    let (lo, hi) = percentiles(&mut sample);
    if lo == hi {
        // Masked signed volumes can be almost entirely -0.5 background.
        sample.clear();
        sample.extend(
            voxels
                .iter()
                .filter(foreground)
                .copied()
                .filter(|&v| v != lo)
                .take(SAMPLES),
        );
        if !sample.is_empty() {
            return percentiles(&mut sample);
        }
    }
    (lo, hi)
}

/// True when a UNI volume uses the signed DICOM scale (-4096..4094: slope 2, intercept -4096),
/// decided by foreground P0.5..P99.5 and <= 5% foreground outliers so a single extreme negative
/// voxel cannot falsely trigger rescaling.
pub(crate) fn is_signed_dicom_uni(uni: &Array3<f64>) -> bool {
    let mut count = 0usize;
    let mut signed_dicom = 0usize;
    for &v in uni {
        if !v.is_finite() || v == 0.0 {
            continue;
        }
        count += 1;
        signed_dicom += usize::from(!(-4100.0..=4100.0).contains(&v));
    }
    if count == 0 {
        return false;
    }
    let (lo, hi) = foreground_range(uni, count);
    (-4100.0..-2200.0).contains(&lo) && hi > lo && hi <= 4100.0 && signed_dicom <= count / 20
}

/// True when a UNI volume is on the conventional 0..4095 scanner scale, even with isolated
/// negative overshoot voxels, decided by foreground P0.5..P99.5.
pub(crate) fn is_scanner_scale_uni(uni: &Array3<f64>) -> bool {
    let count = uni.iter().filter(|v| v.is_finite() && **v != 0.0).count();
    if count == 0 {
        return false;
    }
    let (lo, hi) = foreground_range(uni, count);
    lo >= -650.0 && hi >= 50.0 && hi <= 4505.0 && hi > lo && (lo >= -1.0 || hi >= -5.0 * lo)
}

/// Convert to the scanner scale before masking, uncorrected T1 and B1 correction.
/// The browser allows modest interpolation overshoot and at most 5% foreground
/// outside the wider bounds. Reject ambiguous ranges instead of guessing units.
pub(crate) fn normalize_uni(uni: &Array3<f64>) -> Result<Cow<'_, Array3<f64>>, String> {
    let mut count = 0;
    let mut finite = false;
    let mut clamp = false;
    let (mut signed_dicom, mut scanner, mut signed, mut unit) = (0, 0, 0, 0);
    for &v in uni {
        if !v.is_finite() {
            continue;
        }
        finite = true;
        if v == 0.0 {
            continue;
        }
        count += 1;
        clamp |= !(0.0..=4095.0).contains(&v);
        signed_dicom += usize::from(!(-4100.0..=4100.0).contains(&v));
        scanner += usize::from(!(-650.0..=4505.0).contains(&v));
        signed += usize::from(!(-0.66..=0.6).contains(&v));
        unit += usize::from(!(-0.16..=1.10).contains(&v));
    }
    if !finite {
        return Err("UNI image contains no finite values. Check the input image.".into());
    }
    if count == 0 {
        return Err(
            "UNI image contains no non-zero foreground values. Check the input image.".into(),
        );
    }
    let (lo, hi) = foreground_range(uni, count);
    let limit = count / 20;
    let (offset, scale) = if (-4100.0..-2200.0).contains(&lo) && hi > lo && hi <= 4100.0 && signed_dicom <= limit {
        (4096.0, 0.5) // DICOM rescale slope 2 and intercept -4096
    } else if lo >= -650.0
        && (50.0..=4505.0).contains(&hi)
        && hi > lo
        && (lo >= -1.0 || hi >= -5.0 * lo)
        && scanner <= limit
    {
        if !clamp {
            return Ok(Cow::Borrowed(uni));
        }
        (0.0, 1.0)
    } else if (-0.66..=-0.10).contains(&lo) && hi <= 0.6 && hi > lo && signed <= limit {
        (0.5, 4095.0)
    } else if lo >= -0.16
        && hi > 0.1
        && hi <= 1.10
        && hi > lo
        && (lo >= -0.02 || hi > 0.6)
        && unit <= limit
    {
        (0.0, 4095.0)
    } else {
        return Err(format!("Foreground P0.5..P99.5 [{lo}, {hi}] is outside supported MP2RAGE UNI ranges. Rescale UNI to 0..4095, -4096..4094, 0..1, or -0.5..0.5."));
    };
    Ok(Cow::Owned(uni.mapv(|v| {
        if !v.is_finite() {
            return f64::NAN;
        }
        // Match the Float32Array passed by the browser.
        ((v + offset) * scale).clamp(0.0, 4095.0) as f32 as f64
    })))
}
