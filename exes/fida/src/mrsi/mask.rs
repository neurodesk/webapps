//! Per-voxel MRSI quality metrics (zero-fill detection, metabolite-band SNR,
//! lipid ratio, VOI membership) and automatic voxel masking.

use super::MrGrid;
use crate::spectra::spec_of;
use serde_json::{json, Value};

#[derive(Clone, Debug)]
pub struct MaskOptions {
    /// Use the header VOI box when present (default `true`).
    pub use_voi: bool,
    /// Explicit minimum metabolite-band SNR; when `None`, uses
    /// `max(5.0, 0.25 * P95(nonzero SNR))`.
    pub snr_threshold: Option<f64>,
    /// Exclude voxels with heavy lipid contamination (`lipid_ratio > max_lipid_ratio`).
    pub exclude_lipids: bool,
    /// Maximum allowed `[0.9, 1.6] ppm / [1.8, 3.4] ppm` peak magnitude ratio (default `5.0`).
    pub max_lipid_ratio: f64,
}

impl Default for MaskOptions {
    fn default() -> Self {
        Self {
            use_voi: true,
            snr_threshold: None,
            exclude_lipids: false,
            max_lipid_ratio: 5.0,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MaskReason {
    Selected,
    ZeroFilled,
    OutsideVoi,
    LowSnr,
    LipidContaminated,
}

impl MaskReason {
    pub fn as_str(&self) -> &'static str {
        match self {
            MaskReason::Selected => "selected",
            MaskReason::ZeroFilled => "zero",
            MaskReason::OutsideVoi => "outside_voi",
            MaskReason::LowSnr => "low_snr",
            MaskReason::LipidContaminated => "lipid",
        }
    }
}

#[derive(Clone, Debug)]
pub struct MaskSummary {
    pub dims: [usize; 3],
    pub total_voxels: usize,
    pub selected_count: usize,
    pub nonzero_count: usize,
    pub voi_count: usize,
    pub effective_snr_threshold: f64,
    pub used_voi: bool,
    pub selected: Vec<bool>,
    pub reasons: Vec<MaskReason>,
    pub snr: Vec<f64>,
    pub lipid_ratio: Vec<f64>,
    pub in_voi: Vec<bool>,
    pub metab_peak: Vec<f64>,
    pub warnings: Vec<String>,
}

impl MaskSummary {
    pub fn to_json(&self) -> Value {
        json!({
            "dims": self.dims,
            "totalVoxels": self.total_voxels,
            "selectedCount": self.selected_count,
            "nonzeroCount": self.nonzero_count,
            "voiCount": self.voi_count,
            "effectiveSnrThreshold": (self.effective_snr_threshold * 100.0).round() / 100.0,
            "usedVoi": self.used_voi,
            "selected": self.selected,
            "reasons": self.reasons.iter().map(|r| r.as_str()).collect::<Vec<_>>(),
            "snr": self.snr.iter().map(|v| (v * 100.0).round() / 100.0).collect::<Vec<_>>(),
            "lipidRatio": self.lipid_ratio.iter().map(|v| (v * 100.0).round() / 100.0).collect::<Vec<_>>(),
            "inVoi": self.in_voi,
            "metabPeak": self.metab_peak,
            "warnings": self.warnings,
        })
    }
}

/// Invert a 3x3 affine linear part + translation to test whether a RAS point
/// lies inside a 1x1x1 `Voxel` box (`[-0.5, 0.5]^3`).
fn point_in_voi(voi: &[[f64; 4]; 4], p: [f64; 3]) -> bool {
    let a = [
        [voi[0][0], voi[0][1], voi[0][2]],
        [voi[1][0], voi[1][1], voi[1][2]],
        [voi[2][0], voi[2][1], voi[2][2]],
    ];
    let det = a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1])
        - a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0])
        + a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
    if !det.is_finite() || det.abs() < 1e-12 {
        return false;
    }
    let d = [p[0] - voi[0][3], p[1] - voi[1][3], p[2] - voi[2][3]];
    let c00 = a[1][1] * a[2][2] - a[1][2] * a[2][1];
    let c01 = -(a[1][0] * a[2][2] - a[1][2] * a[2][0]);
    let c02 = a[1][0] * a[2][1] - a[1][1] * a[2][0];
    let c10 = -(a[0][1] * a[2][2] - a[0][2] * a[2][1]);
    let c11 = a[0][0] * a[2][2] - a[0][2] * a[2][0];
    let c12 = -(a[0][0] * a[2][1] - a[0][1] * a[2][0]);
    let c20 = a[0][1] * a[1][2] - a[0][2] * a[1][1];
    let c21 = -(a[0][0] * a[1][2] - a[0][2] * a[1][0]);
    let c22 = a[0][0] * a[1][1] - a[0][1] * a[1][0];
    // inv(A) = adj(A) / det = C^T / det
    let u = (c00 * d[0] + c10 * d[1] + c20 * d[2]) / det;
    let v = (c01 * d[0] + c11 * d[1] + c21 * d[2]) / det;
    let w = (c02 * d[0] + c12 * d[1] + c22 * d[2]) / det;
    let tol = 0.5 + 1e-4;
    u.abs() <= tol && v.abs() <= tol && w.abs() <= tol
}

/// Compute per-voxel QC metrics and select voxels for MRSI fitting.
pub fn compute_mask(grid: &MrGrid, opts: &MaskOptions) -> MaskSummary {
    let total = grid.total_voxels();
    let ppm = grid.ppm_axis();
    let metab_bins: Vec<usize> = ppm.iter().enumerate().filter(|(_, &p)| (1.8..=3.4).contains(&p)).map(|(i, _)| i).collect();
    let lipid_bins: Vec<usize> = ppm.iter().enumerate().filter(|(_, &p)| (0.9..=1.6).contains(&p)).map(|(i, _)| i).collect();
    let noise_bins: Vec<usize> = ppm.iter().enumerate().filter(|(_, &p)| (-2.0..=0.0).contains(&p)).map(|(i, _)| i).collect();

    let mut is_zero = vec![false; total];
    let mut snr = vec![0.0; total];
    let mut lipid_ratio = vec![0.0; total];
    let mut metab_peak = vec![0.0; total];
    let mut in_voi = vec![false; total];
    let mut nonzero_snrs = Vec::with_capacity(total);

    for idx in 0..total {
        let (x, y, z) = grid.voxel_coords(idx);
        if let Some(ref voi) = grid.geometry.voi {
            in_voi[idx] = point_in_voi(&voi.affine, grid.geometry.voxel_center_mm(x, y, z));
        }
        let fid = grid.voxel_fid(x, y, z);
        let max_mag = fid.iter().map(|c| c.norm()).fold(0.0_f64, f64::max);
        if !(max_mag > 1e-12) || !max_mag.is_finite() {
            is_zero[idx] = true;
            continue;
        }
        let sp = spec_of(fid);
        let m_peak = metab_bins
            .iter()
            .map(|&i| sp[i].norm())
            .fold(0.0_f64, f64::max);
        let l_peak = lipid_bins
            .iter()
            .map(|&i| sp[i].norm())
            .fold(0.0_f64, f64::max);
        let noise_sd = if noise_bins.len() >= 16 {
            let n_b = noise_bins.len() as f64;
            let mean_re = noise_bins.iter().map(|&i| sp[i].re).sum::<f64>() / n_b;
            let var = noise_bins.iter().map(|&i| (sp[i].re - mean_re).powi(2)).sum::<f64>() / (n_b - 1.0);
            var.sqrt()
        } else {
            // Fallback to FID tail noise scaled to DFT magnitude
            let tail = (fid.len() / 8).max(16).min(fid.len());
            let start = fid.len() - tail;
            let ss: f64 = fid[start..].iter().map(|c| c.norm_sqr()).sum();
            (ss / (2.0 * tail as f64)).sqrt() * (fid.len() as f64).sqrt()
        };
        metab_peak[idx] = m_peak;
        if noise_sd > 1e-30 {
            let s = m_peak / noise_sd;
            snr[idx] = if s.is_finite() { s } else { 0.0 };
        }
        if m_peak > 1e-30 {
            let r = l_peak / m_peak;
            lipid_ratio[idx] = if r.is_finite() { r } else { 0.0 };
        }
        nonzero_snrs.push(snr[idx]);
    }

    nonzero_snrs.sort_by(|a, b| a.total_cmp(b));
    let p95 = if nonzero_snrs.is_empty() {
        0.0
    } else {
        let k = ((nonzero_snrs.len() - 1) as f64 * 0.95).round() as usize;
        nonzero_snrs[k]
    };
    let effective_snr_threshold = opts
        .snr_threshold
        .filter(|v| v.is_finite() && *v >= 0.0)
        .unwrap_or_else(|| (0.25 * p95).max(5.0));

    let voi_count = in_voi.iter().filter(|&&b| b).count();
    let mut warnings = Vec::new();
    let used_voi = if opts.use_voi && grid.geometry.voi.is_some() {
        if voi_count > 0 {
            true
        } else {
            warnings.push("Header VOI box contained no grid voxel centers; fell back to automatic SNR mask.".into());
            false
        }
    } else {
        false
    };

    let mut selected = vec![false; total];
    let mut reasons = vec![MaskReason::ZeroFilled; total];
    let mut selected_count = 0usize;
    let voi_snr_floor = opts.snr_threshold.unwrap_or(3.0);

    for idx in 0..total {
        if is_zero[idx] {
            reasons[idx] = MaskReason::ZeroFilled;
            continue;
        }
        if used_voi && !in_voi[idx] {
            reasons[idx] = MaskReason::OutsideVoi;
            continue;
        }
        let min_snr = if used_voi { voi_snr_floor } else { effective_snr_threshold };
        if snr[idx] < min_snr {
            reasons[idx] = MaskReason::LowSnr;
            continue;
        }
        if opts.exclude_lipids && lipid_ratio[idx] > opts.max_lipid_ratio {
            reasons[idx] = MaskReason::LipidContaminated;
            continue;
        }
        selected[idx] = true;
        reasons[idx] = MaskReason::Selected;
        selected_count += 1;
    }

    MaskSummary {
        dims: grid.dims,
        total_voxels: total,
        selected_count,
        nonzero_count: nonzero_snrs.len(),
        voi_count,
        effective_snr_threshold: if used_voi { voi_snr_floor } else { effective_snr_threshold },
        used_voi,
        selected,
        reasons,
        snr,
        lipid_ratio,
        in_voi,
        metab_peak,
        warnings,
    }
}
