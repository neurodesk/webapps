// Rust port of FSL topup. Translated from topup/topup.cpp (main) and topup/topupfns.cpp
// (topup_clp checks, TopupDatafileReader) of FSL 6.0.7.20, by Jesper Andersson, FMRIB Image
// Analysis Group. Copyright (C) 2009-2012 University of Oxford.
// Distributed under the FSL licence, solely for non-commercial use; see LICENCE.FSL.

use crate::config::Config;
use crate::cost::{fmt_gp, TopupCF};
use crate::field::SplineField;
use crate::nifti::{self, Image};
use crate::nonlin::{self, Method};
use crate::volume::Vol;

/// One row of an acquisition parameter file: phase-encode vector and total readout time (s).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Acq {
    pub pevec: [f64; 3],
    pub rotime: f64,
}

/// Reads `--datain`/`--acqp` text: four numbers per line.
pub fn parse_acqparams(text: &str) -> Result<Vec<Acq>, String> {
    let mut out = Vec::new();
    for line in text.lines() {
        let v: Vec<f64> = line
            .split_whitespace()
            .map(|s| s.parse::<f64>().map_err(|_| format!("Cannot read '{s}' in the acquisition parameters.")))
            .collect::<Result<_, _>>()?;
        if v.is_empty() {
            continue;
        }
        if v.len() != 4 {
            return Err(format!("Each acquisition parameter line needs 4 numbers, got {}.", v.len()));
        }
        out.push(Acq { pevec: [v[0], v[1], v[2]], rotime: v[3] });
    }
    Ok(out)
}

/// Everything topup writes.
pub struct Outputs {
    pub dims: [usize; 3],
    /// The final field (Hz) on the input grid (`--fout`).
    pub field_hz: Vec<f32>,
    /// The final spline field (`_fieldcoef`).
    pub field: SplineField,
    /// Movement parameters per scan: tx, ty, tz (mm), rx, ry, rz (rad) (`_movpar.txt`).
    pub movpar: Vec<[f64; 6]>,
    /// Corrected input volumes, masked, in input intensity units (`--iout`).
    pub corrected: Vec<Vec<f32>>,
    /// Mean of the corrected volumes (`--iout` + `_mean`).
    pub corrected_mean: Vec<f32>,
}

/// Checks inputs as `topup_clp` does.
pub fn validate(img: &Image, acq: &[Acq], cfg: &Config) -> Result<(), String> {
    if acq.len() != img.vols.len() {
        return Err(format!(
            "Mismatch between the image ({} volumes) and the acquisition parameters ({} lines).",
            img.vols.len(),
            acq.len()
        ));
    }
    if img.vols.len() < 2 {
        return Err("topup needs at least two volumes.".into());
    }
    let zero_i = acq.iter().rposition(|a| a.rotime < 1e-6);
    for (i, a) in acq.iter().enumerate() {
        if Some(i) != zero_i && (a.rotime < 0.01 || a.rotime > 0.2) {
            return Err("Unrealistic read-out time, should be in range 0.01-0.2 s.".into());
        }
        if a.pevec[2] != 0.0 {
            return Err("The third element of each phase-encode vector must be zero.".into());
        }
        if a.pevec[0] == 0.0 && a.pevec[1] == 0.0 {
            return Err("Each phase-encode vector must be along x or y.".into());
        }
    }
    let maxss = cfg.levels.iter().map(|l| l.subsamp).max().unwrap_or(1);
    for l in &cfg.levels {
        if img.dims.iter().any(|&d| d % l.subsamp != 0) {
            return Err(format!(
                "Subsampling levels incompatible with image data: every dimension ({}x{}x{}) must be divisible by {}.",
                img.dims[0], img.dims[1], img.dims[2], l.subsamp
            ));
        }
        if cfg.regrid && img.dims.iter().any(|&d| (d + maxss) % l.subsamp != 0) {
            return Err(format!("Regridded size is not divisible by subsampling {}.", l.subsamp));
        }
    }
    Ok(())
}

/// Runs topup. `log` receives the `--verbose` lines.
pub fn run(img: &Image, acq: &[Acq], cfg: &Config, log: Option<Box<dyn FnMut(&str) + Send>>) -> Result<Outputs, String> {
    validate(img, acq, cfg)?;
    let vxs = [img.pixdim[0].abs(), img.pixdim[1].abs(), img.pixdim[2].abs()];
    let mut vols: Vec<Vol> = img.vols.iter().map(|d| Vol { dims: img.dims, vxs, data: d.clone() }).collect();
    // Scale to a common mean of 100.
    let means: Vec<f64> = vols.iter().map(|v| v.mean()).collect();
    let gmean = means.iter().sum::<f64>() / vols.len() as f64;
    for (v, &m) in vols.iter_mut().zip(&means) {
        let f = if cfg.scale { (100.0 / m) as f32 } else { (100.0 / gmean) as f32 };
        v.data.iter_mut().for_each(|x| *x *= f);
    }
    let pevecs: Vec<[f64; 2]> = acq.iter().map(|a| [a.pevec[0], a.pevec[1]]).collect();
    let rotimes: Vec<f64> = acq.iter().map(|a| a.rotime).collect();
    let l0 = &cfg.levels[0];
    let mut cf = TopupCF::new(vols, &pevecs, &rotimes, l0.warpres);
    cf.logger = log;
    let maxss = cfg.levels.iter().map(|l| l.subsamp).max().unwrap_or(1);
    let rims = if cfg.regrid { img.dims.map(|d| d + maxss) } else { img.dims };
    cf.set_regridding(rims);
    cf.subsample(l0.subsamp);
    cf.smooth(l0.fwhm);
    cf.mf = !l0.estmov;
    cf.lambda = l0.lambda;
    cf.ssql = cfg.ssqlambda;
    let solve = |cf: &mut TopupCF, method: Method, par: Vec<f64>, miter: usize| {
        nonlin::minimise(cf, method, par, miter, 1.0e-3, 500);
    };
    let p0 = vec![0.0; cf.npar()];
    solve(&mut cf, l0.method, p0, l0.miter);
    for l in &cfg.levels[1..] {
        if let Some(lg) = cf.logger.as_mut() {
            lg("***Going to next resolution level***");
        }
        cf.subsample(l.subsamp);
        cf.smooth(l.fwhm);
        cf.set_warp_resolution(l.warpres);
        cf.mf = !l.estmov;
        cf.lambda = l.lambda;
        // As FSL, the next level starts from the parameters the cost function last saw.
        let p = cf.par();
        solve(&mut cf, l.method, p, l.miter);
    }
    if cfg.levels.last().unwrap().subsamp > 1 {
        cf.smooth(0.0);
        cf.subsample(1);
    }
    cf.sm.update(&cf.field);
    let sf = (gmean / 100.0) as f32;
    let field_hz: Vec<f32> = cf.field.field([0, 0, 0]).iter().map(|&v| v as f32).collect();
    let mask = cf.sm.mask.clone();
    let scans: Vec<Vec<f32>> = (0..cf.sm.nscans()).map(|i| cf.sm.scan(i).iter().map(|&v| v * sf).collect()).collect();
    let corrected = scans
        .iter()
        .map(|s| s.iter().zip(&mask).map(|(&v, &m)| if m != 0 { v } else { 0.0 }).collect())
        .collect();
    let corrected_mean = (0..mask.len())
        .map(|v| {
            let mut o = scans[0][v];
            let mut n = 1;
            for s in &scans[1..] {
                if mask[v] > 0 {
                    o += s[v];
                    n += 1;
                }
            }
            (o as f64 / n as f64) as f32
        })
        .collect();
    let movpar = cf.sm.scans.iter().map(|s| s.mp).collect();
    Ok(Outputs { dims: img.dims, field_hz, field: cf.field, movpar, corrected, corrected_mean })
}

impl Outputs {
    /// `_fieldcoef` NIfTI bytes (uncompressed).
    pub fn fieldcoef_nifti(&self) -> Vec<u8> {
        let f = &self.field;
        nifti::write_fieldcoef(f.csz, f.ksp, f.vxs, f.isz, &f.coef)
    }

    /// `--fout` NIfTI bytes (uncompressed), geometry from the input header.
    pub fn field_nifti(&self, template: &[u8; 348]) -> Vec<u8> {
        nifti::write_like(template, self.dims, 1, &self.field_hz, (nifti::INTENT_TOPUP_FIELD, [0.0; 3]))
    }

    /// `--iout` NIfTI bytes (uncompressed).
    pub fn corrected_nifti(&self, template: &[u8; 348]) -> Vec<u8> {
        let data: Vec<f32> = self.corrected.concat();
        nifti::write_like(template, self.dims, self.corrected.len(), &data, (0, [0.0; 3]))
    }

    pub fn corrected_mean_nifti(&self, template: &[u8; 348]) -> Vec<u8> {
        nifti::write_like(template, self.dims, 1, &self.corrected_mean, (0, [0.0; 3]))
    }

    /// `_movpar.txt` as FSL's `write_ascii_matrix` writes it.
    pub fn movpar_text(&self) -> String {
        let mut s = String::new();
        for row in &self.movpar {
            for v in row {
                s += &fmt_gp(*v, 10);
                s += "  ";
            }
            s += "\n";
        }
        s
    }
}
