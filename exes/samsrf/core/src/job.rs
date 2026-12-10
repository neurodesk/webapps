//! One analysis as a job: the inputs prepared once, vertex ranges run independently
//! (so a browser can fan them out to Web Workers) and their partial results merged
//! into `Srf.Data`.
//!
//! `JobInputs` is what `SamSrfAnalysis` gathers before calling the analysis: the
//! model, the apertures, the preprocessed time courses of the vertices that have one
//! (the ROI, plus the seed region for connective fields), the ROI, the noise ceiling,
//! and the connective-field extras (seed vertices, template, surface area, mesh).
//! `Job::run(start, end)` analyses positions `[start, end)` of the ROI in label order
//! and returns a `Partial`; `Job::merge` expects partials that cover the ROI exactly once.

use crate::arithmetic::ArithmeticReference;
use crate::apertures::Apertures;
use crate::error::{Error, Result};
use crate::hrf::{self, ResolvedHrf};
use crate::mapset::{self, MapSet, Maps};
use crate::model::Model;
use crate::precision::Precision;
use crate::surface::Surface;
use crate::timeseries::{TimeSeries, VertexSelection};
use crate::{fit_prf, preprocess, revcor_cf, revcor_prf};
use num_complex::Complex64;

/// The connective-field seed region and the template its coordinates come from.
#[derive(Debug, Clone, PartialEq)]
pub struct SeedInputs {
    /// 0-based, in label order.
    pub vertices: Vec<u32>,
    /// `Temp.Srf.Data` over every vertex of the hemisphere (rows `R^2`, `x0`, `y0`, ...).
    pub template: Maps,
}

#[derive(Debug, Clone, PartialEq)]
pub struct JobInputs {
    pub preprocessing_reference: ArithmeticReference,
    pub model: Model,
    pub apertures: Option<Apertures>,
    /// Replaces the model's HRF when the caller resolved a file-backed one.
    pub hrf: Option<ResolvedHrf>,
    /// The time courses, one per entry of `kept` (0-based vertex indices, any order).
    pub data: TimeSeries,
    pub kept: Vec<u32>,
    /// The ROI (`mver`) in label order; `None` analyses every kept vertex in order.
    pub roi: Option<Vec<u32>>,
    /// `Srf.Noise_Ceiling` per kept vertex.
    pub noise_ceiling: Option<Vec<f64>>,
    /// `nanmean(Srf.Data, 2)` across the whole hemisphere, per volume (connective fields).
    pub global_signal: Option<Vec<f64>>,
    pub seed: Option<SeedInputs>,
    pub surface: Option<Surface>,
    /// `Srf.Area` over every vertex.
    pub area: Option<Vec<f64>>,
    /// `Model.Seed_Fine_Fit` as maps over every vertex: row 0 `R^2`, then the parameters.
    pub seed_fine_fit: Option<Maps>,
    pub total_vertices: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Prf = 0,
    RevCorPrf = 1,
    RevCorCf = 2,
}

enum Analysis {
    Prf(Box<fit_prf::Prepared>),
    RevCorPrf(Box<revcor_prf::Prepared>),
    RevCorCf(Box<revcor_cf::Prepared>),
}

pub struct Job {
    reference: ArithmeticReference,
    analysis: Analysis,
    data: TimeSeries,
    /// Kept position per vertex of the hemisphere, or `u32::MAX`.
    kept_position: Vec<u32>,
    /// The analysed vertices in label order, after the noise-ceiling threshold.
    mver: Vec<u32>,
    noise_ceiling: Option<Vec<f64>>,
    seed_fine_fit: Option<Maps>,
    total_vertices: usize,
    model_name: String,
    precision: Precision,
}

/// The result of `Job::run` on one vertex range: `rows x (end - start)` values, row-major,
/// plus the raw rows where the analysis keeps `Srf.Raw_Data`, and the imaginary parts of
/// the rows (same layout) when any is not `+0` (see `MapSet::imaginary`), else empty.
#[derive(Debug, Clone, PartialEq)]
pub struct Partial {
    pub reference: ArithmeticReference,
    pub kind: Kind,
    pub start: usize,
    pub end: usize,
    pub rows: usize,
    pub data: Vec<f64>,
    pub raw_rows: usize,
    pub raw: Vec<f64>,
    pub imaginary: Vec<f64>,
}

const PARTIAL_MAGIC: &[u8; 8] = b"SAMSRFPT";
const PARTIAL_VERSION: u32 = 3;
const PARTIAL_HEADER: usize = 8 + 8 * 4;

impl Partial {
    pub fn to_bytes(&self) -> Vec<u8> {
        let imaginary_rows = if self.imaginary.is_empty() { 0 } else { self.rows };
        let mut out = Vec::with_capacity(PARTIAL_HEADER + 8 * (self.data.len() + self.raw.len() + self.imaginary.len()));
        out.extend_from_slice(PARTIAL_MAGIC);
        for value in [PARTIAL_VERSION, self.kind as u32, self.start as u32, self.end as u32, self.rows as u32, self.raw_rows as u32, imaginary_rows as u32, self.reference as u32] {
            out.extend_from_slice(&value.to_le_bytes());
        }
        for values in [&self.data, &self.raw, &self.imaginary] {
            out.extend(values.iter().flat_map(|value| value.to_le_bytes()));
        }
        out
    }

    pub fn from_bytes(bytes: &[u8]) -> Result<Partial> {
        let format = |message: &str| Error::format("partial", message);
        if bytes.len() < PARTIAL_HEADER || &bytes[..8] != PARTIAL_MAGIC {
            return Err(format("not a SamSrf partial result"));
        }
        let u32_at = |offset: usize| u32::from_le_bytes([bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]]);
        if u32_at(8) != PARTIAL_VERSION {
            return Err(format("unsupported partial result version"));
        }
        let kind = match u32_at(12) {
            0 => Kind::Prf,
            1 => Kind::RevCorPrf,
            2 => Kind::RevCorCf,
            _ => return Err(format("unknown analysis kind")),
        };
        let start = u32_at(16) as usize;
        let end = u32_at(20) as usize;
        let rows = u32_at(24) as usize;
        let raw_rows = u32_at(28) as usize;
        let imaginary_rows = u32_at(32) as usize;
        let reference = match u32_at(36) {
            0 => ArithmeticReference::Current,
            1 => ArithmeticReference::MatlabAmd,
            2 => ArithmeticReference::MatlabIntel,
            _ => return Err(format("unknown arithmetic reference")),
        };
        if end < start {
            return Err(format("range end before start"));
        }
        if imaginary_rows != 0 && imaginary_rows != rows {
            return Err(format("imaginary parts must cover every row or none"));
        }
        let count = end - start;
        let expected = PARTIAL_HEADER + 8 * (rows + raw_rows + imaginary_rows) * count;
        if bytes.len() != expected {
            return Err(format("partial result length does not match its header"));
        }
        let values: Vec<f64> = bytes[PARTIAL_HEADER..].as_chunks::<8>().0.iter().map(|chunk| f64::from_le_bytes(*chunk)).collect();
        let (data, rest) = values.split_at(rows * count);
        let (raw, imaginary) = rest.split_at(raw_rows * count);
        Ok(Partial { reference, kind, start, end, rows, data: data.to_vec(), raw_rows, raw: raw.to_vec(), imaginary: imaginary.to_vec() })
    }
}

impl Job {
    pub fn arithmetic_reference(&self) -> ArithmeticReference { self.reference }

    pub fn prepare(inputs: JobInputs, progress: &mut dyn FnMut(usize, usize)) -> Result<Job> {
        let JobInputs { preprocessing_reference, model, apertures, hrf, mut data, kept, roi, mut noise_ceiling, global_signal, seed, surface, area, seed_fine_fit, total_vertices } = inputs;
        let reference = model.arithmetic_reference();
        if reference != preprocessing_reference {
            return Err(Error::Model("preprocessing and model arithmetic references differ".into()));
        }
        if reference == ArithmeticReference::MatlabIntel && data.volumes < 2 {
            return Err(Error::Model("matlab-intel arithmetic requires at least two volumes".into()));
        }
        let precision = match &model {
            Model::Prf(model) => model.data_precision,
            Model::RevCorPrf(model) => model.data_precision,
            Model::RevCorCf(model) => model.data_precision,
        };
        reference.validate(precision)?;
        precision.round_slice(&mut data.data);
        if let Some(ceiling) = &mut noise_ceiling {
            precision.round_slice(ceiling);
        }
        if let Some(seed) = &seed {
            if seed.template.vertices != total_vertices {
                return Err(Error::Shape(format!("template has {} vertices, runs have {total_vertices}", seed.template.vertices)));
            }
        }
        if let Some(area) = &area {
            if area.len() != total_vertices {
                return Err(Error::Shape(format!("area has {} vertices, runs have {total_vertices}", area.len())));
            }
        }
        if let Some(surface) = &surface {
            if surface.vertices.len() != total_vertices {
                return Err(Error::Shape(format!("surface has {} vertices, runs have {total_vertices}", surface.vertices.len())));
            }
        }
        if data.vertices != kept.len() {
            return Err(Error::Shape(format!("{} time courses for {} kept vertices", data.vertices, kept.len())));
        }
        if let Some(ceiling) = &noise_ceiling {
            if ceiling.len() != kept.len() {
                return Err(Error::Shape(format!("{} noise ceiling values for {} kept vertices", ceiling.len(), kept.len())));
            }
        }
        let mut kept_position = vec![u32::MAX; total_vertices];
        for (position, &vertex) in kept.iter().enumerate() {
            let v = vertex as usize;
            if v >= total_vertices {
                return Err(Error::Shape(format!("vertex {v} is outside the hemisphere ({total_vertices} vertices)")));
            }
            kept_position[v] = position as u32;
        }
        let mut mver: Vec<u32> = roi.unwrap_or_else(|| kept.clone());
        for &vertex in &mver {
            if (vertex as usize) >= total_vertices || kept_position[vertex as usize] == u32::MAX {
                return Err(Error::Shape(format!("ROI vertex {vertex} has no time course")));
            }
        }
        let (model_name, threshold) = match &model {
            Model::Prf(model) => (model.name.clone(), model.noise_ceiling_threshold),
            Model::RevCorPrf(model) => (model.name.clone(), model.noise_ceiling_threshold),
            Model::RevCorCf(model) => (model.name.clone(), model.noise_ceiling_threshold),
        };
        // Connective fields: the global signal is regressed out of the ROI courses before
        // the noise-ceiling threshold is applied (samsrf_revcor_cf's order).
        if let Model::RevCorCf(cf) = &model {
            if cf.global_signal_correction {
                let signal = global_signal.as_ref().ok_or_else(|| Error::Shape("Global_Signal_Correction needs the global signal of the preprocessed data".into()))?;
                let mut roi_series = TimeSeries::zeros(data.volumes, mver.len());
                for (i, &vertex) in mver.iter().enumerate() {
                    roi_series.course_mut(i).copy_from_slice(data.course(kept_position[vertex as usize] as usize));
                }
                preprocess::remove_noise_with_reference(&mut roi_series, signal, 1, precision, cf.arithmetic_reference)?;
                for (i, &vertex) in mver.iter().enumerate() {
                    data.course_mut(kept_position[vertex as usize] as usize).copy_from_slice(roi_series.course(i));
                }
            }
        }
        if threshold > 0.0 {
            if let Some(ceiling) = &noise_ceiling {
                mver.retain(|&vertex| ceiling[kept_position[vertex as usize] as usize] > threshold);
            }
        }
        let analysis = match &model {
            Model::Prf(prf) => {
                let apertures = apertures.ok_or_else(|| Error::Shape("samsrf_fit_prf needs apertures".into()))?;
                let resolved = match hrf {
                    Some(resolved) => resolved,
                    None => hrf::resolve(&prf.hrf, prf.tr)?,
                };
                if let ResolvedHrf::VertexWise(vh) = &resolved {
                    if vh.vertices() != total_vertices {
                        return Err(Error::Shape(format!("vertex-wise HRF maps have {} vertices, runs have {total_vertices}", vh.vertices())));
                    }
                }
                if !prf.seed_fine_fit.is_empty() && seed_fine_fit.is_none() {
                    return Err(Error::Model(format!("Seed_Fine_Fit names {} but no seed maps were given", prf.seed_fine_fit)));
                }
                if prf.coarse_fit_only && seed_fine_fit.is_some() {
                    return Err(Error::Model("No point running only coarse fit when seeding the fine fit!".into()));
                }
                if let Some(seed) = &seed_fine_fit {
                    if seed.vertices != total_vertices {
                        return Err(Error::Shape(format!("Seed_Fine_Fit maps have {} vertices, runs have {total_vertices}", seed.vertices)));
                    }
                    let base = prf.param_names.len();
                    let css = usize::from(prf.compressive_nonlinearity);
                    let fit_hrf = matches!(resolved, ResolvedHrf::Fit);
                    let fine = base + css + if fit_hrf { 5 } else { 0 };
                    let seed_params = seed.rows().saturating_sub(1);
                    let valid = seed.rows() >= 1
                        && (seed_params == base
                            || seed_params == fine
                            || (prf.compressive_nonlinearity && fit_hrf && seed_params == base + 1));
                    if !valid {
                        if prf.compressive_nonlinearity && fit_hrf && seed_params == base + 5 {
                            return Err(Error::Shape("Seed_Fine_Fit with CSS and fitted HRF requires an explicit Exponent row before the 5 HRF rows.".into()));
                        }
                        return Err(Error::Shape("Seed_Fine_Fit maps must hold R^2 and one row per parameter for every vertex".into()));
                    }
                }
                Analysis::Prf(Box::new(fit_prf::Prepared::new(prf, apertures, &resolved, data.volumes, seed_fine_fit.is_some(), progress)?))
            }
            Model::RevCorPrf(rc) => {
                let apertures = apertures.ok_or_else(|| Error::Shape("samsrf_revcor_prf needs apertures".into()))?;
                let resolved = match hrf {
                    Some(resolved) => resolved,
                    None => hrf::resolve(&rc.hrf, rc.tr)?,
                };
                if let ResolvedHrf::VertexWise(vh) = &resolved {
                    if vh.vertices() != total_vertices {
                        return Err(Error::Shape(format!("vertex-wise HRF maps have {} vertices, runs have {total_vertices}", vh.vertices())));
                    }
                }
                Analysis::RevCorPrf(Box::new(revcor_prf::Prepared::new(rc, &apertures, &resolved, data.volumes)?))
            }
            Model::RevCorCf(cf) => {
                let seed = seed.ok_or_else(|| Error::Shape("samsrf_revcor_cf needs the seed region and template".into()))?;
                let area = area.ok_or_else(|| Error::Shape("samsrf_revcor_cf needs Srf.Area".into()))?;
                let mut seed_courses = Vec::with_capacity(seed.vertices.len());
                for &vertex in &seed.vertices {
                    if (vertex as usize) >= total_vertices || kept_position[vertex as usize] == u32::MAX {
                        return Err(Error::Shape(format!("seed vertex {vertex} has no time course")));
                    }
                    seed_courses.push(data.course(kept_position[vertex as usize] as usize));
                }
                Analysis::RevCorCf(Box::new(revcor_cf::Prepared::new(cf, &seed.vertices, &seed_courses, &seed.template, &area, surface.as_ref())?))
            }
        };
        Ok(Job { reference, analysis, data, kept_position, mver, noise_ceiling, seed_fine_fit, total_vertices, model_name, precision })
    }

    pub fn kind(&self) -> Kind {
        match self.analysis {
            Analysis::Prf(_) => Kind::Prf,
            Analysis::RevCorPrf(_) => Kind::RevCorPrf,
            Analysis::RevCorCf(_) => Kind::RevCorCf,
        }
    }

    /// The number of analysed vertices (`length(mver)`).
    pub fn vertex_count(&self) -> usize {
        self.mver.len()
    }

    /// The analysed vertices in label order.
    pub fn analysed(&self) -> &[u32] {
        &self.mver
    }

    /// `Srf.Values` of the per-vertex rows (before the noise ceiling and `nR^2`).
    pub fn values(&self) -> Vec<String> {
        match &self.analysis {
            Analysis::Prf(prepared) => prepared.values.clone(),
            Analysis::RevCorPrf(prepared) => prepared.values.clone(),
            Analysis::RevCorCf(prepared) => prepared.values.clone(),
        }
    }

    /// What follows `<hemisphere>_<Model.Name>` in SamSrf's output file name.
    pub fn out_suffix(&self) -> String {
        match &self.analysis {
            Analysis::Prf(prepared) => prepared.out_suffix.clone(),
            Analysis::RevCorPrf(_) => "_Rcp".into(),
            Analysis::RevCorCf(_) => String::new(),
        }
    }

    pub fn model_name(&self) -> &str {
        &self.model_name
    }

    /// Machine-readable fine-fit provenance for forward pRF jobs, or `None` for reverse correlation.
    pub fn fine_fit_provenance(&self) -> Option<serde_json::Value> {
        match &self.analysis {
            Analysis::Prf(prepared) => Some(prepared.fine_fit_plan.provenance()),
            Analysis::RevCorPrf(_) | Analysis::RevCorCf(_) => None,
        }
    }

    fn course(&self, position: usize) -> &[f64] {
        self.data.course(self.kept_position[self.mver[position] as usize] as usize)
    }

    /// Analyses positions `[start, end)` of the ROI; `progress` receives the count done.
    pub fn run(&self, start: usize, end: usize, progress: &mut dyn FnMut(usize)) -> Result<Partial> {
        if start > end || end > self.mver.len() {
            return Err(Error::Shape(format!("range {start}..{end} is outside the {} analysed vertices", self.mver.len())));
        }
        let count = end - start;
        let rows = self.values().len();
        let mut data = vec![0.0; rows * count];
        let mut imaginary = vec![0.0; rows * count];
        let (raw_rows, mut raw) = match &self.analysis {
            Analysis::RevCorPrf(_) => (revcor_prf::RAW_VALUES.len(), vec![0.0; revcor_prf::RAW_VALUES.len() * count]),
            _ => (0, Vec::new()),
        };
        for (i, position) in (start..end).enumerate() {
            let y = self.course(position);
            let vertex = self.mver[position] as usize;
            let row: Vec<Complex64> = match &self.analysis {
                Analysis::Prf(prepared) => {
                    let (pimg, rimg, prediction) = match &self.seed_fine_fit {
                        Some(seed) => {
                            let params: Vec<f64> = (1..seed.rows()).map(|r| seed.row(r)[vertex]).collect();
                            (params, seed.row(0)[vertex], None)
                        }
                        None => prepared.coarse_fit(y)?,
                    };
                    prepared.fit_vertex_at(y, &pimg, rimg, prediction.as_deref(), vertex)?
                }
                Analysis::RevCorPrf(prepared) => {
                    let (raw_row, profile) = prepared.reverse_correlate_vertex(y, vertex);
                    for (r, value) in raw_row.iter().enumerate() {
                        raw[r * count + i] = *value;
                    }
                    let row = if prepared.model.prf_function.is_some() {
                        prepared.fit_model(&raw_row, &profile)?
                    } else {
                        prepared.convex_hull(&raw_row, &profile)
                    };
                    real(row)
                }
                Analysis::RevCorCf(prepared) => real(prepared.estimate(y)?),
            };
            debug_assert_eq!(row.len(), rows);
            for (r, value) in row.iter().enumerate() {
                data[r * count + i] = value.re;
                imaginary[r * count + i] = value.im;
            }
            if i % 8 == 7 || i + 1 == count {
                progress(i + 1);
            }
        }
        if imaginary.iter().all(|value| value.to_bits() == 0) {
            imaginary.clear();
        }
        Ok(Partial { reference: self.reference, kind: self.kind(), start, end, rows, data, raw_rows, raw, imaginary })
    }

    /// Merges partials covering the ROI exactly once into `Srf.Data` over every vertex,
    /// appends the noise ceiling and, for the pRF fit, `samsrf_normr2`.
    pub fn merge(&self, partials: &[Partial]) -> Result<MapSet> {
        let mut sorted: Vec<&Partial> = partials.iter().collect();
        sorted.sort_by_key(|partial| partial.start);
        let mut expected = 0;
        for partial in &sorted {
            if partial.reference != self.reference {
                return Err(Error::Shape("partial and job arithmetic references differ".into()));
            }
            if partial.kind != self.kind() {
                return Err(Error::Shape("a partial result belongs to another analysis".into()));
            }
            if partial.start != expected {
                return Err(Error::Shape(format!("partial results do not cover vertices {expected}..{}", partial.start)));
            }
            expected = partial.end;
        }
        if expected != self.mver.len() {
            return Err(Error::Shape(format!("partial results cover {expected} of {} vertices", self.mver.len())));
        }
        let values = self.values();
        // samsrf_compress_srf keeps the ROI columns and samsrf_expand_srf zero-fills the
        // rest, so every map, the noise ceiling included, is 0 outside the ROI.
        let fill = 0.0;
        let mut maps = Maps { values: values.clone(), vertices: self.total_vertices, data: vec![fill; values.len() * self.total_vertices] };
        let mut imaginary = vec![0.0; maps.data.len()];
        let mut raw = match &self.analysis {
            Analysis::RevCorPrf(_) => Some(Maps::zeros(revcor_prf::RAW_VALUES.iter().map(|value| value.to_string()).collect(), self.total_vertices)),
            _ => None,
        };
        for partial in sorted {
            let count = partial.end - partial.start;
            if partial.rows != values.len() || partial.data.len() != partial.rows * count {
                return Err(Error::Shape("a partial result has the wrong number of rows".into()));
            }
            if !partial.imaginary.is_empty() && partial.imaginary.len() != partial.data.len() {
                return Err(Error::Shape("a partial result has the wrong number of imaginary parts".into()));
            }
            for i in 0..count {
                let vertex = self.mver[partial.start + i] as usize;
                for r in 0..partial.rows {
                    maps.row_mut(r)[vertex] = partial.data[r * count + i];
                    if let Some(&value) = partial.imaginary.get(r * count + i) {
                        imaginary[r * self.total_vertices + vertex] = value;
                    }
                }
                if let Some(raw) = &mut raw {
                    if partial.raw_rows != raw.rows() {
                        return Err(Error::Shape("a partial result has the wrong number of raw rows".into()));
                    }
                    for r in 0..partial.raw_rows {
                        raw.row_mut(r)[vertex] = partial.raw[r * count + i];
                    }
                }
            }
        }
        // Concatenating the single noise-ceiling row in MATLAB converts the
        // parameter rows before normr2; compression also casts maps without it.
        self.precision.round_slice(&mut maps.data);
        self.precision.round_slice(&mut imaginary);
        if let Some(ceiling) = &self.noise_ceiling {
            let mut row = vec![0.0; self.total_vertices];
            let mut known = vec![false; self.total_vertices];
            for &vertex in &self.mver {
                row[vertex as usize] = ceiling[self.kept_position[vertex as usize] as usize];
                known[vertex as usize] = true;
            }
            maps.values.push("Noise Ceiling".into());
            maps.data.extend(row);
            imaginary.resize(maps.data.len(), 0.0);
            if matches!(self.analysis, Analysis::Prf(_)) {
                fit_prf::normr2(&mut maps, &mut imaginary, &known);
            }
        }
        self.precision.round_slice(&mut maps.data);
        self.precision.round_slice(&mut imaginary);
        mapset::matlab_nans(&mut maps.data);
        mapset::matlab_nans(&mut imaginary);
        if let Some(raw) = &mut raw {
            mapset::matlab_nans(&mut raw.data);
        }
        let imaginary = imaginary.iter().any(|value| value.to_bits() != 0).then_some(imaginary);
        let analysed = if self.mver.len() == self.total_vertices { VertexSelection::All } else { VertexSelection::from_indices(self.mver.clone()) };
        Ok(MapSet { maps, raw, analysed, imaginary })
    }
}

/// The rows of an analysis whose results MATLAB keeps real.
fn real(row: Vec<f64>) -> Vec<Complex64> {
    row.into_iter().map(|value| Complex64::new(value, 0.0)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partial_round_trips_and_rejects_damage() {
        let real = Partial { reference: ArithmeticReference::Current, kind: Kind::RevCorPrf, start: 3, end: 5, rows: 2, data: vec![1.0, 2.0, 3.0, 4.0], raw_rows: 1, raw: vec![5.0, 6.0], imaginary: Vec::new() };
        let complex = Partial { reference: ArithmeticReference::Current, kind: Kind::Prf, start: 0, end: 2, rows: 2, data: vec![1.0, 2.0, 3.0, 4.0], raw_rows: 0, raw: Vec::new(), imaginary: vec![0.5, -0.0, 0.0, -2.0] };
        for partial in [real, complex] {
            let bytes = partial.to_bytes();
            let decoded = Partial::from_bytes(&bytes).unwrap();
            assert_eq!(decoded, partial);
            let bits = |values: &[f64]| values.iter().map(|value| value.to_bits()).collect::<Vec<_>>();
            assert_eq!(bits(&decoded.imaginary), bits(&partial.imaginary), "signed zeros survive");
            assert!(Partial::from_bytes(&bytes[..bytes.len() - 1]).is_err());
        }
        assert!(Partial::from_bytes(b"nope").is_err());
        let mut partial_rows = Partial { reference: ArithmeticReference::Current, kind: Kind::Prf, start: 0, end: 1, rows: 2, data: vec![1.0, 2.0], raw_rows: 0, raw: Vec::new(), imaginary: vec![1.0, 2.0] }.to_bytes();
        partial_rows[32..36].copy_from_slice(&1u32.to_le_bytes());
        partial_rows.truncate(partial_rows.len() - 8);
        assert!(Partial::from_bytes(&partial_rows).is_err(), "imaginary parts of some rows only");
    }

    fn tiny_apertures(volumes: usize) -> Apertures {
        use crate::apertures::Frame;
        let frames = (0..volumes)
            .map(|t| {
                let col = (t % 5) as u32;
                if col < 4 {
                    Frame { indices: vec![col * 4, col * 4 + 1, col * 4 + 2, col * 4 + 3], values: vec![1.0; 4] }
                } else {
                    Frame { indices: vec![], values: vec![] }
                }
            })
            .collect();
        let mut xy = Vec::with_capacity(16);
        for c in 0..4 {
            for r in 0..4 {
                let x = -0.75 + 0.5 * c as f64;
                let y = 0.75 - 0.5 * r as f64;
                xy.push([x, y]);
            }
        }
        Apertures { width: 4, height: 4, frames, xy, conditions: None }
    }

    fn synth_course(ap: &Apertures, params: &[f64], kernel: &[f64]) -> Vec<f64> {
        let xy = ap.scaled_xy(1.0);
        let func = crate::expr::AnonymousFunction::parse("@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)").unwrap();
        let xy_val = fit_prf::xy_value(&xy);
        let profile = func.evaluate(&[crate::expr::Value::column(params.to_vec()), xy_val]).unwrap();
        let raw = crate::prf::predict_timecourse(&profile.data, ap);
        hrf::convolve(&raw, kernel, 1).into_iter().map(|v| 10.0 * v + 1.0).collect()
    }

    #[test]
    fn vertex_hrf_validation_and_zero_vertex_propagation() {
        let no_hrf = Maps { values: vec!["R^2".into(), "x0".into()], vertices: 2, data: vec![0.5, 0.5, 0.1, 0.2] };
        let err = hrf::VertexHrf::from_maps(no_hrf).unwrap_err();
        assert!(err.to_string().contains("does not contain HRF fits!"), "{err}");

        let missing = Maps { values: vec!["RLat".into(), "ULat".into()], vertices: 2, data: vec![6.0, 6.0, 16.0, 16.0] };
        let err = hrf::VertexHrf::from_maps(missing).unwrap_err();
        assert!(err.to_string().contains("RDisp"), "{err}");

        let dup = Maps {
            values: vec!["RLat".into(), "ULat".into(), "RDisp".into(), "UDisp".into(), "AmpRat".into(), "R/U".into()],
            vertices: 1,
            data: vec![6.0, 16.0, 1.0, 1.0, 6.0, 6.0],
        };
        assert!(hrf::VertexHrf::from_maps(dup).unwrap_err().to_string().contains("Duplicate"));

        // Legacy R/U alias works; zero parameters produce NaN kernel identically to upstream samsrf_doublegamma.
        let maps = Maps {
            values: vec!["RLat".into(), "ULat".into(), "RDisp".into(), "UDisp".into(), "R/U".into()],
            vertices: 2,
            data: vec![6.0, 0.0, 16.0, 0.0, 1.0, 0.0, 1.0, 0.0, 6.0, 0.0],
        };
        let vh = hrf::VertexHrf::from_maps(maps).unwrap();
        assert_eq!(vh.kernel_at(1.0, 0), hrf::spm_canonical(1.0));
        assert!(vh.kernel_at(1.0, 1).iter().all(|v| v.is_nan()));
    }

    #[test]
    fn seeded_prf_and_vertex_wise_hrf_match_single_kernel_runs_and_validate_shapes() {
        let ap = tiny_apertures(24);
        let hrf_a = hrf::doublegamma(1.0, &[5.0, 14.0, 0.9, 1.1, 5.0]);
        let hrf_b = hrf::doublegamma(1.0, &[7.5, 18.0, 1.2, 1.0, 7.0]);
        let y0 = synth_course(&ap, &[0.25, 0.0, 0.4], &hrf_a);
        let y1 = synth_course(&ap, &[-0.25, 0.1, 0.35], &hrf_b);
        let y2 = vec![1.0; 24];
        let mut courses = Vec::new();
        courses.extend_from_slice(&y0);
        courses.extend_from_slice(&y1);
        courses.extend_from_slice(&y2);

        let model_json = r#"{
            "Name":"SeedVH","TR":1,"Scaling_Factor":1,"Hrf":"lh_hrf_fits","Aperture_File":"aps",
            "Prf_Function":"@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)",
            "Param_Names":["x0","y0","Sigma"],"Scaled_Param":[1,1,1],"Only_Positive":[0,0,1],
            "Param1":[-0.4,0,0.4],"Param2":[-0.4,0,0.4],"Param3":[0.35],"Fine_Fit_Threshold":0.01
        }"#;
        let model = crate::model::parse_model_json(crate::model::AnalysisKind::Prf, model_json).unwrap();
        let hrf_maps = Maps {
            values: vec!["RLat".into(), "ULat".into(), "RDisp".into(), "UDisp".into(), "AmpRat".into()],
            vertices: 3,
            data: vec![
                5.0, 7.5, 0.0,
                14.0, 18.0, 0.0,
                0.9, 1.2, 0.0,
                1.1, 1.0, 0.0,
                5.0, 7.0, 0.0,
            ],
        };
        let vh = hrf::VertexHrf::from_maps(hrf_maps).unwrap();
        let seed_maps = Maps {
            values: vec!["R^2".into(), "x0".into(), "y0".into(), "Sigma".into()],
            vertices: 3,
            data: vec![
                0.5, 0.5, 0.5,
                0.2, -0.2, 0.0,
                0.0, 0.1, 0.0,
                0.35, 0.35, 0.35,
            ],
        };
        let mut search_progress = 0usize;
        let job = Job::prepare(
            JobInputs {
                preprocessing_reference: ArithmeticReference::Current,
                model: model.clone(),
                apertures: Some(ap.clone()),
                hrf: Some(ResolvedHrf::VertexWise(vh.clone())),
                data: TimeSeries { volumes: 24, vertices: 3, data: courses.clone() },
                kept: vec![0, 1, 2],
                roi: Some(vec![2, 0, 1]),
                noise_ceiling: None,
                global_signal: None,
                seed: None,
                surface: None,
                area: None,
                seed_fine_fit: Some(seed_maps.clone()),
                total_vertices: 3,
            },
            &mut |_, _| search_progress += 1,
        ).unwrap();
        assert_eq!(search_progress, 0, "seeded job skips coarse search space");
        let p0 = job.run(0, 1, &mut |_| {}).unwrap();
        let p1 = job.run(1, 3, &mut |_| {}).unwrap();
        let merged = job.merge(&[p1, p0]).unwrap();
        // Vertex 2 has zero HRF parameters -> NaN kernel -> zeroed fit.
        assert_eq!(merged.maps.row(0)[2], 0.0);

        // Compare vertex 0 and vertex 1 byte-for-byte against separate fixed-kernel seeded jobs.
        for (v, kernel) in [(0usize, &hrf_a), (1usize, &hrf_b)] {
            let solo = Job::prepare(
                JobInputs {
                    preprocessing_reference: ArithmeticReference::Current,
                    model: model.clone(),
                    apertures: Some(ap.clone()),
                    hrf: Some(ResolvedHrf::Kernel(kernel.clone())),
                    data: TimeSeries { volumes: 24, vertices: 3, data: courses.clone() },
                    kept: vec![0, 1, 2],
                    roi: Some(vec![v as u32]),
                    noise_ceiling: None,
                    global_signal: None,
                    seed: None,
                    surface: None,
                    area: None,
                    seed_fine_fit: Some(seed_maps.clone()),
                    total_vertices: 3,
                },
                &mut |_, _| {},
            ).unwrap();
            let solo_merged = solo.merge(&[solo.run(0, 1, &mut |_| {}).unwrap()]).unwrap();
            for r in 0..merged.maps.rows() {
                assert_eq!(merged.maps.row(r)[v].to_bits(), solo_merged.maps.row(r)[v].to_bits(), "v={v} r={r}");
            }
        }

        // Coarse_Fit_Only with seed_fine_fit is refused.
        let coarse_json = model_json.replace("\"Fine_Fit_Threshold\":0.01", "\"Coarse_Fit_Only\":true");
        let coarse_model = crate::model::parse_model_json(crate::model::AnalysisKind::Prf, &coarse_json).unwrap();
        assert!(Job::prepare(
            JobInputs {
                preprocessing_reference: ArithmeticReference::Current,
                model: coarse_model.clone(),
                apertures: Some(ap.clone()),
                hrf: Some(ResolvedHrf::VertexWise(vh.clone())),
                data: TimeSeries { volumes: 24, vertices: 3, data: courses.clone() },
                kept: vec![0, 1, 2],
                roi: Some(vec![0]),
                noise_ceiling: None,
                global_signal: None,
                seed: None,
                surface: None,
                area: None,
                seed_fine_fit: Some(seed_maps.clone()),
                total_vertices: 3,
            },
            &mut |_, _| {},
        ).is_err());

        // Coarse_Fit_Only with VertexWise HRF (unseeded) equals Hrf = 0 (SPM canonical).
        let coarse_vh = Job::prepare(
            JobInputs {
                preprocessing_reference: ArithmeticReference::Current,
                model: coarse_model.clone(),
                apertures: Some(ap.clone()),
                hrf: Some(ResolvedHrf::VertexWise(vh)),
                data: TimeSeries { volumes: 24, vertices: 3, data: courses.clone() },
                kept: vec![0, 1, 2],
                roi: Some(vec![0]),
                noise_ceiling: None,
                global_signal: None,
                seed: None,
                surface: None,
                area: None,
                seed_fine_fit: None,
                total_vertices: 3,
            },
            &mut |_, _| {},
        ).unwrap();
        let coarse_spm = Job::prepare(
            JobInputs {
                preprocessing_reference: ArithmeticReference::Current,
                model: coarse_model,
                apertures: Some(ap.clone()),
                hrf: Some(ResolvedHrf::Kernel(hrf::spm_canonical(1.0))),
                data: TimeSeries { volumes: 24, vertices: 3, data: courses.clone() },
                kept: vec![0, 1, 2],
                roi: Some(vec![0]),
                noise_ceiling: None,
                global_signal: None,
                seed: None,
                surface: None,
                area: None,
                seed_fine_fit: None,
                total_vertices: 3,
            },
            &mut |_, _| {},
        ).unwrap();
        let m_vh = coarse_vh.merge(&[coarse_vh.run(0, 1, &mut |_| {}).unwrap()]).unwrap();
        let m_spm = coarse_spm.merge(&[coarse_spm.run(0, 1, &mut |_| {}).unwrap()]).unwrap();
        assert_eq!(m_vh.maps.data, m_spm.maps.data);

        // CSS + Hrf = Inf accepts base (n), base+Exponent (n+1), and full (n+6), and rejects base+HRF without Exponent (n+5).
        let css_hrf_json = r#"{
            "Name":"CssHrf","TR":1,"Scaling_Factor":1,"Hrf":"Inf","Compressive_Nonlinearity":true,"Aperture_File":"aps",
            "Prf_Function":"@(P,ApWidth)prf_gaussian_rf(P(1),P(2),P(3),ApWidth)",
            "Param_Names":["x0","y0","Sigma"],"Scaled_Param":[1,1,1],"Only_Positive":[0,0,1],
            "Param1":[0],"Param2":[0],"Param3":[0.35],"Fine_Fit_Threshold":0.01
        }"#;
        let css_hrf_model = crate::model::parse_model_json(crate::model::AnalysisKind::Prf, css_hrf_json).unwrap();
        let make_seed = |rows: usize| Maps {
            values: (0..rows).map(|r| format!("r{r}")).collect(),
            vertices: 1,
            data: vec![0.5; rows],
        };
        for valid_rows in [4, 5, 10] {
            assert!(Job::prepare(
                JobInputs {
                    preprocessing_reference: ArithmeticReference::Current,
                    model: css_hrf_model.clone(),
                    apertures: Some(ap.clone()),
                    hrf: None,
                    data: TimeSeries { volumes: 24, vertices: 1, data: y0.clone() },
                    kept: vec![0],
                    roi: None,
                    noise_ceiling: None,
                    global_signal: None,
                    seed: None,
                    surface: None,
                    area: None,
                    seed_fine_fit: Some(make_seed(valid_rows)),
                    total_vertices: 1,
                },
                &mut |_, _| {},
            ).is_ok(), "rows={valid_rows} should be accepted");
        }
        let err = Job::prepare(
            JobInputs {
                preprocessing_reference: ArithmeticReference::Current,
                model: css_hrf_model,
                apertures: Some(ap),
                hrf: None,
                data: TimeSeries { volumes: 24, vertices: 1, data: y0 },
                kept: vec![0],
                roi: None,
                noise_ceiling: None,
                global_signal: None,
                seed: None,
                surface: None,
                area: None,
                seed_fine_fit: Some(make_seed(9)),
                total_vertices: 1,
            },
            &mut |_, _| {},
        ).err().expect("n+5 without Exponent must fail");
        assert!(err.to_string().contains("Exponent"), "{err}");
    }

    #[test]
    fn revcor_prf_vertex_wise_hrf_convolves_raw_and_keeps_unconvolved_contour() {
        let ap = tiny_apertures(24);
        let hrf_a = hrf::doublegamma(1.0, &[5.0, 14.0, 0.9, 1.1, 5.0]);
        let y0 = synth_course(&ap, &[0.25, 0.0, 0.4], &hrf_a);
        let rc_json = r#"{"Name":"RcVH","TR":1,"Scaling_Factor":1,"Hrf":"lh_hrf_fits","Aperture_File":"aps"}"#;
        let rc_model = crate::model::parse_model_json(crate::model::AnalysisKind::RevCorPrf, rc_json).unwrap();
        let hrf_maps = Maps {
            values: vec!["RLat".into(), "ULat".into(), "RDisp".into(), "UDisp".into(), "AmpRat".into()],
            vertices: 2,
            data: vec![5.0, 0.0, 14.0, 0.0, 0.9, 0.0, 1.1, 0.0, 5.0, 0.0],
        };
        let vh = hrf::VertexHrf::from_maps(hrf_maps).unwrap();
        let mut courses = y0.clone();
        courses.extend_from_slice(&y0);
        let job = Job::prepare(
            JobInputs {
                preprocessing_reference: ArithmeticReference::Current,
                model: rc_model.clone(),
                apertures: Some(ap.clone()),
                hrf: Some(ResolvedHrf::VertexWise(vh)),
                data: TimeSeries { volumes: 24, vertices: 2, data: courses },
                kept: vec![0, 1],
                roi: None,
                noise_ceiling: None,
                global_signal: None,
                seed: None,
                surface: None,
                area: None,
                seed_fine_fit: None,
                total_vertices: 2,
            },
            &mut |_, _| {},
        ).unwrap();
        let merged = job.merge(&[job.run(0, 2, &mut |_| {}).unwrap()]).unwrap();
        let raw = merged.raw.as_ref().unwrap();
        // Vertex 1 has zero HRF -> NaN kernel -> zeroed raw row.
        assert_eq!(raw.row(0)[1], 0.0);

        // Vertex 0's raw row matches a single-kernel RC run with hrf_a byte-for-byte.
        let solo = Job::prepare(
            JobInputs {
                preprocessing_reference: ArithmeticReference::Current,
                model: rc_model,
                apertures: Some(ap),
                hrf: Some(ResolvedHrf::Kernel(hrf_a)),
                data: TimeSeries { volumes: 24, vertices: 1, data: y0 },
                kept: vec![0],
                roi: None,
                noise_ceiling: None,
                global_signal: None,
                seed: None,
                surface: None,
                area: None,
                seed_fine_fit: None,
                total_vertices: 1,
            },
            &mut |_, _| {},
        ).unwrap();
        let solo_merged = solo.merge(&[solo.run(0, 1, &mut |_| {}).unwrap()]).unwrap();
        let solo_raw = solo_merged.raw.as_ref().unwrap();
        for r in 0..raw.rows() {
            assert_eq!(raw.row(r)[0].to_bits(), solo_raw.row(r)[0].to_bits(), "raw row {r}");
        }
    }
}
