//! Browser / CLI MRSI session helpers over `fida::mrsi`.

use fida::io::detect::Format;
use fida::io::lcm;
use fida::mrsi::mask::{compute_mask, MaskOptions, MaskSummary};
use fida::mrsi::spatial::apply_hamming_filter;
use fida::mrsi::MrGrid;
use fida::Spectra;
use serde_json::{json, Value};

use crate::session::{family, spectrum_trace};

/// One loaded MRSI grid with optional paired water MRSI or SVS water reference.
pub struct MrsGridEntry {
    pub name: String,
    pub path: Option<String>,
    pub format: Format,
    pub water_name: Option<String>,
    pub water_path: Option<String>,
    pub raw: MrGrid,
    pub filtered: Option<MrGrid>,
    pub water_grid: Option<MrGrid>,
    pub water_grid_filtered: Option<MrGrid>,
    pub water_svs: Option<Spectra>,
    pub mask: MaskSummary,
}

impl MrsGridEntry {
    pub fn new(
        name: String,
        path: Option<String>,
        format: Format,
        water_name: Option<String>,
        water_path: Option<String>,
        raw: MrGrid,
        water_grid: Option<MrGrid>,
        water_svs: Option<Spectra>,
    ) -> Self {
        let mask = compute_mask(&raw, &MaskOptions::default());
        Self {
            name,
            path,
            format,
            water_name,
            water_path,
            raw,
            filtered: None,
            water_grid,
            water_grid_filtered: None,
            water_svs,
            mask,
        }
    }

    pub fn active_grid(&self) -> &MrGrid {
        self.filtered.as_ref().unwrap_or(&self.raw)
    }

    pub fn active_water_grid(&self) -> Option<&MrGrid> {
        self.water_grid_filtered.as_ref().or(self.water_grid.as_ref())
    }

    pub fn has_water(&self) -> bool {
        self.water_grid.is_some() || self.water_svs.is_some()
    }

    pub fn header_json(&self) -> Value {
        let g = self.active_grid();
        let mut h = json!({
            "points": g.n_pts,
            "spectralWidthHz": g.spectralwidth,
            "dwellTime": g.dwelltime,
            "hzpppm": g.txfrq / 1e6,
            "fieldT": g.bo,
            "nucleus": g.nucleus,
            "teMs": g.te,
            "trMs": g.tr,
            "sequence": g.seq,
            "family": family(&g.seq),
            "coils": 1,
            "averages": g.raw_averages,
            "subspectra": 1,
            "mrsi": true,
            "dims": g.dims,
            "voxelSizeMm": g.geometry.voxel_size_mm,
        });
        if let Some(tm) = g.tm {
            h["tmMs"] = json!(tm);
        }
        if let Some(ref voi) = g.geometry.voi {
            h["voxel"] = voi.to_json();
        }
        h
    }

    pub fn summary_json(&self, index: usize) -> Value {
        let g = self.active_grid();
        let mut warnings = g.warnings.clone();
        warnings.extend(self.mask.warnings.clone());
        json!({
            "index": index,
            "kind": "mrsi",
            "name": self.name,
            "path": self.path,
            "waterPath": self.water_path,
            "format": g.format_label,
            "water": self.water_name,
            "waterMode": if self.water_grid.is_some() {
                "grid"
            } else if self.water_svs.is_some() {
                "svs"
            } else {
                "none"
            },
            "dims": g.dims,
            "header": self.header_json(),
            "geometry": g.geometry.to_json(),
            "mask": self.mask.to_json(),
            "hammingApplied": self.filtered.is_some(),
            "warnings": warnings,
        })
    }

    /// Apply (or clear) optional spatial Hamming filtering and recompute the mask.
    pub fn prepare(&mut self, options: &Value) -> Value {
        let hamming = options["spatialHamming"].as_bool().unwrap_or(false);
        if hamming && self.filtered.is_none() {
            let mut copy = self.raw.clone();
            apply_hamming_filter(&mut copy);
            self.filtered = Some(copy);
            if let Some(ref wg) = self.water_grid {
                let mut wcopy = wg.clone();
                apply_hamming_filter(&mut wcopy);
                self.water_grid_filtered = Some(wcopy);
            }
        } else if !hamming && self.filtered.is_some() {
            self.filtered = None;
            self.water_grid_filtered = None;
        }
        let mask_opts = MaskOptions {
            use_voi: options["useVoi"].as_bool().unwrap_or(true),
            snr_threshold: options["snrThreshold"].as_f64().filter(|v| v.is_finite() && *v >= 0.0),
            exclude_lipids: options["excludeLipids"].as_bool().unwrap_or(false),
            max_lipid_ratio: options["maxLipidRatio"].as_f64().filter(|v| v.is_finite() && *v > 0.0).unwrap_or(5.0),
        };
        self.mask = compute_mask(self.active_grid(), &mask_opts);
        json!({
            "hammingApplied": self.filtered.is_some(),
            "dims": self.active_grid().dims,
            "mask": self.mask.to_json(),
        })
    }

    /// Extract one voxel `(x, y, z)` as LCModel `.RAW` (+ optional `.H2O`) and optional preview trace.
    pub fn pack_voxel(&self, x: usize, y: usize, z: usize, include_spectrum: bool) -> Result<Value, String> {
        let g = self.active_grid();
        let spec = g.extract_voxel(x, y, z)?;
        let seq = match family(&g.seq) {
            "" => "PRESS",
            fam => fam,
        };
        let (raw, mut warnings) = lcm::lcm_text_with_seq(&spec, spec.te, seq)?;
        let h2o = if let Some(wg) = self.active_water_grid() {
            let wspec = wg.extract_voxel(x, y, z)?;
            if wspec.n() == spec.n() && (wspec.dwelltime - spec.dwelltime).abs() <= 1e-12 {
                let (t, w2) = lcm::lcm_text_with_seq(&wspec, wspec.te, seq)?;
                warnings.extend(w2);
                json!(t)
            } else {
                warnings.push("Water MRSI voxel has a different length or dwell time; skipped.".into());
                Value::Null
            }
        } else {
            Value::Null
        };
        let idx = g.voxel_index(x, y, z);
        let mut out = json!({
            "index": idx,
            "coords": [x, y, z],
            "raw": raw,
            "h2o": h2o,
            "nunfil": spec.n(),
            "deltat": spec.dwelltime,
            "hzpppm": spec.txfrq / 1e6,
            "teMs": spec.te,
            "trMs": spec.tr,
            "voxelAffine": g.geometry.voxel_affine(x, y, z),
            "centerMm": g.geometry.voxel_center_mm(x, y, z),
            "snr": self.mask.snr.get(idx).copied().unwrap_or(0.0),
            "lipidRatio": self.mask.lipid_ratio.get(idx).copied().unwrap_or(0.0),
            "warnings": warnings,
        });
        if include_spectrum {
            out["spectrum"] = spectrum_trace(&spec, -0.5, 8.5);
        }
        Ok(out)
    }

    /// Fast raw spectrum trace + QC metrics for interactive voxel preview.
    pub fn voxel_spectrum(&self, x: usize, y: usize, z: usize) -> Result<Value, String> {
        let g = self.active_grid();
        let spec = g.extract_voxel(x, y, z)?;
        let idx = g.voxel_index(x, y, z);
        Ok(json!({
            "index": idx,
            "coords": [x, y, z],
            "centerMm": g.geometry.voxel_center_mm(x, y, z),
            "snr": self.mask.snr.get(idx).copied().unwrap_or(0.0),
            "lipidRatio": self.mask.lipid_ratio.get(idx).copied().unwrap_or(0.0),
            "inVoi": self.mask.in_voi.get(idx).copied().unwrap_or(false),
            "selected": self.mask.selected.get(idx).copied().unwrap_or(false),
            "reason": self.mask.reasons.get(idx).map(|r| r.as_str()).unwrap_or("unknown"),
            "spectrum": spectrum_trace(&spec, -0.5, 8.5),
        }))
    }
}
