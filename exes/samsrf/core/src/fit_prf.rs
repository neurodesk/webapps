//! `samsrf_fit_prf`: the forward-model pRF fit. The search space is generated and
//! convolved once (`Prepared`), then each vertex runs the coarse fit (the best
//! correlating grid prediction, or the mean of the top percentile), the fine fit
//! (`fminsearch` or `samsrf_hookejeeves` on `prf_errfun`), SamSrf's bad-fit filter and
//! the GLM betas. `merge` appends the noise ceiling and `samsrf_normr2`.
//!
//! Not supported (the job refuses them): `Smoothed_Coarse_Fit` and the pRF-from-CF
//! analysis (`SeedRoi` in a pRF model).

use crate::apertures::Apertures;
use crate::css;
use num_complex::Complex64;
use crate::error::{Error, Result};
use crate::expr::Value;
use crate::hrf::{self, ErrfunHrf, ResolvedHrf, VertexHrf};
use crate::model::{FineFit, PrfModel};
use crate::optim::{self, BobyqaOptions, BoundedLmOptions, FminsearchOptions};
use crate::precision::{self, Precision};
use crate::prf::{self, Nonlinearity};
use crate::searchspace::{self, SearchSpace};

/// The HRF seeds `samsrf_fit_prf` appends when the HRF is fitted (SPM's canonical).
const HRF_SEEDS: [f64; 5] = [6.0, 16.0, 1.0, 1.0, 6.0];
const HRF_PARAMS: [&str; 5] = ["RLat", "ULat", "RDisp", "UDisp", "AmpRat"];
/// Default unscaled Hooke-Jeeves step size for the appended CSS `Exponent`.
pub const CSS_EXPONENT_HJ_STEP: f64 = 0.1;
/// Default unscaled Hooke-Jeeves step sizes for appended `[RLat, ULat, RDisp, UDisp, AmpRat]`.
pub const HRF_HJ_STEPS: [f64; 5] = [0.5, 1.0, 0.25, 0.25, 0.5];
/// Exact feasible HRF bounds matching `prf::hrf_parameters_in_bounds` with positive floor on `AmpRat`.
const HRF_BOUNDS: [(f64, f64); 5] = [(3.0, 9.0), (10.0, 18.0), (0.5, 3.0), (0.5, 3.0), (1e-6, 10.0)];
/// Characteristic physical scales for `[RLat, ULat, RDisp, UDisp, AmpRat]`.
const HRF_SCALES: [f64; 5] = [1.0, 1.0, 0.5, 0.5, 1.0];
const POSITIVE_FLOOR: f64 = 1e-6;

/// Resolved per-job fine-fit execution plan derived once in [`Prepared::new`].
#[derive(Debug, Clone, PartialEq)]
pub enum FineFitPlan {
    CoarseOnly,
    NelderMead {
        tol_x: f64,
    },
    HookeJeeves {
        steps: Vec<f64>,
        max_iterations: usize,
        max_shrinks: usize,
    },
    Bobyqa {
        lower: Vec<f64>,
        upper: Vec<f64>,
        options: BobyqaOptions,
    },
    BoundedLm {
        lower: Vec<f64>,
        upper: Vec<f64>,
        options: BoundedLmOptions,
    },
}

impl FineFitPlan {
    /// Structured metadata for run provenance JSON.
    pub fn provenance(&self) -> serde_json::Value {
        match self {
            FineFitPlan::CoarseOnly => serde_json::json!({ "algorithm": "coarse-only" }),
            FineFitPlan::NelderMead { tol_x } => serde_json::json!({
                "algorithm": "nelder-mead",
                "tolX": tol_x,
            }),
            FineFitPlan::HookeJeeves { steps, max_iterations, max_shrinks } => serde_json::json!({
                "algorithm": "hooke-jeeves",
                "steps": steps,
                "maxIterations": max_iterations,
                "maxShrinks": max_shrinks,
            }),
            FineFitPlan::Bobyqa { lower, upper, options } => serde_json::json!({
                "algorithm": "bobyqa",
                "rhobeg": options.rhobeg,
                "rhoend": options.rhoend,
                "maxEvals": options.max_evals,
                "bounds": {
                    "lower": lower.iter().map(|&v| v.is_finite().then_some(v)).collect::<Vec<_>>(),
                    "upper": upper.iter().map(|&v| v.is_finite().then_some(v)).collect::<Vec<_>>(),
                },
            }),
            FineFitPlan::BoundedLm { lower, upper, options } => serde_json::json!({
                "algorithm": "bounded-lm",
                "diffStep": options.diff_step,
                "maxIterations": options.max_iter,
                "maxEvals": options.max_evals,
                "bounds": {
                    "lower": lower.iter().map(|&v| v.is_finite().then_some(v)).collect::<Vec<_>>(),
                    "upper": upper.iter().map(|&v| v.is_finite().then_some(v)).collect::<Vec<_>>(),
                },
            }),
        }
    }
}

/// Expands and scales `Hooke_Jeeves_Steps` for forward pRF fits (base length `N` or full length `N + E`).
pub fn resolve_hooke_jeeves_steps(
    model: &PrfModel,
    raw_steps: &[f64],
    fine_names: &[String],
    fine_scaled: &[bool],
    fitting_hrf: bool,
) -> Result<(Vec<f64>, usize, usize)> {
    let base_len = model.param_names.len();
    let full_len = fine_names.len();
    let extra = full_len.saturating_sub(base_len);
    if raw_steps.iter().any(|s| !s.is_finite() || *s < 0.0) {
        return Err(Error::Model("`Hooke_Jeeves_Steps` values must be finite and non-negative!".into()));
    }
    let mut expanded = raw_steps.to_vec();
    if expanded.len() == base_len && extra > 0 {
        if model.compressive_nonlinearity {
            expanded.push(CSS_EXPONENT_HJ_STEP);
        }
        if fitting_hrf {
            expanded.extend_from_slice(&HRF_HJ_STEPS);
        }
    }
    if expanded.len() != full_len {
        if extra == 0 {
            return Err(Error::Model("Mismatch between number of parameter names & Hooke-Jeeves step sizes!".into()));
        }
        return Err(Error::Model(format!(
            "Mismatch between number of parameter names & Hooke-Jeeves step sizes: got {}, expected {base_len} (base) or {full_len} ({}).",
            raw_steps.len(),
            fine_names.join(", ")
        )));
    }
    let scaled: Vec<f64> = expanded
        .iter()
        .zip(fine_scaled)
        .map(|(&step, &is_scaled)| if is_scaled { step * model.scaling_factor } else { step })
        .collect();
    // Preserve exact MATLAB (15, 3) budget for standard base-only models; expand for CSS/HRF/DN.
    let (max_iterations, max_shrinks) = if extra == 0 && !model.divisive_normalisation {
        (15, 3)
    } else {
        (8 * full_len, 6)
    };
    Ok((scaled, max_iterations, max_shrinks))
}

fn parameter_bounds(
    model: &PrfModel,
    fine_scaled: &[bool],
    fine_only_positive: &[i8],
    fitting_hrf: bool,
) -> (Vec<f64>, Vec<f64>) {
    let full_len = fine_scaled.len();
    let hrf_start = if fitting_hrf { full_len.saturating_sub(HRF_BOUNDS.len()) } else { full_len };
    let s = model.scaling_factor.abs().max(POSITIVE_FLOOR);
    let mut lower = Vec::with_capacity(full_len);
    let mut upper = Vec::with_capacity(full_len);
    for i in 0..full_len {
        if i >= hrf_start {
            let (lo, hi) = HRF_BOUNDS[i - hrf_start];
            lower.push(lo);
            upper.push(hi);
        } else if fine_scaled[i] {
            if fine_only_positive[i] != 0 {
                lower.push((POSITIVE_FLOOR * s).min(s));
            } else {
                lower.push(-2.0 * s);
            }
            upper.push(2.0 * s);
        } else if fine_only_positive[i] != 0 {
            lower.push(POSITIVE_FLOOR);
            upper.push(f64::INFINITY);
        } else {
            lower.push(f64::NEG_INFINITY);
            upper.push(f64::INFINITY);
        }
    }
    (lower, upper)
}

fn parameter_scales(
    model: &PrfModel,
    fine_scaled: &[bool],
    fitting_hrf: bool,
    seeds: &[f64],
) -> Vec<f64> {
    let full_len = fine_scaled.len();
    let base_len = model.param_names.len();
    let hrf_start = if fitting_hrf { full_len.saturating_sub(HRF_SCALES.len()) } else { full_len };
    let spatial_scale = (0.2 * model.scaling_factor.abs()).max(1e-3);
    (0..full_len)
        .map(|i| {
            if i >= hrf_start {
                HRF_SCALES[i - hrf_start]
            } else if model.compressive_nonlinearity && i == base_len {
                0.5
            } else if fine_scaled[i] {
                spatial_scale
            } else {
                seeds.get(i).copied().unwrap_or(1.0).abs().max(1.0)
            }
        })
        .collect()
}

/// Everything the per-vertex fit needs, computed once per job.
#[derive(Debug, Clone)]
pub struct Prepared {
    pub model: PrfModel,
    pub apertures: Apertures,
    /// Scaled `ApXY` as the pRF functions take it, with the NaN row of `Aperture_Mean_Response`.
    pub xy_value: Value,
    pub xy_points: Vec<[f64; 2]>,
    /// The kernel the coarse fit convolves with (`[1]` for `Hrf = 1`).
    pub coarse_hrf: Vec<f64>,
    pub fitting_hrf: bool,
    /// Optional per-vertex HRF parameters used in the fine fit and final GLM beta step
    /// (`samsrf_fit_prf` lines 273–276, 442–447, 557–559).
    pub vertex_hrf: Option<VertexHrf>,
    /// The search space, or `None` when the fine fit is seeded.
    pub search: Option<SearchSpace>,
    /// Convolved predictions, centred and scaled to unit norm, one per grid point
    /// (`None` for a constant prediction, whose correlation is NaN).
    pub normalised: Vec<Option<Vec<f64>>>,
    pub volumes: usize,
    /// Fine-fit parameter names, scaled flags, only-positive flags and Hooke-Jeeves steps,
    /// extended for the CSS exponent and the HRF parameters.
    pub fine_names: Vec<String>,
    pub fine_scaled: Vec<bool>,
    pub fine_only_positive: Vec<i8>,
    pub fine_fit_plan: FineFitPlan,
    /// `Srf.Values` of the output rows this fit writes per vertex.
    pub values: Vec<String>,
    pub out_suffix: String,
}

impl Prepared {
    pub fn new(model: &PrfModel, apertures: Apertures, hrf: &ResolvedHrf, volumes: usize, seeded: bool, progress: &mut dyn FnMut(usize, usize)) -> Result<Prepared> {
        let model = model.clone();
        if model.smoothed_coarse_fit > 0.0 {
            return Err(Error::NotImplemented("Smoothed_Coarse_Fit"));
        }
        if volumes * model.downsample_predictions != apertures.volumes() {
            return Err(Error::Shape("Mismatch between length of apertures and data!".into()));
        }
        let fitting_hrf = matches!(hrf, ResolvedHrf::Fit);
        let (coarse_hrf, vertex_hrf) = match hrf {
            ResolvedHrf::Kernel(kernel) => (kernel.clone(), None),
            ResolvedHrf::None => (vec![1.0], None),
            ResolvedHrf::Fit => (hrf::spm_canonical(model.tr), None),
            // Upstream samsrf_fit_prf.m:276 uses SPM canonical for coarse fit and only assigns
            // HrfFits for fine fitting (Coarse_Fit_Only leaves coarse_hrf = SPM canonical).
            ResolvedHrf::VertexWise(vh) => (
                hrf::spm_canonical(model.tr),
                if model.coarse_fit_only { None } else { Some(vh.clone()) },
            ),
        };
        let mut xy_points = apertures.scaled_xy(model.scaling_factor);
        if model.aperture_mean_response {
            xy_points.push([f64::NAN, f64::NAN]);
        }
        let xy_value = xy_value(&xy_points);
        let parameters = model.param_names.len();
        let (search, normalised) = if seeded {
            (None, Vec::new())
        } else {
            let mut space = searchspace::generate_with_divisive_normalisation(
                &model.prf_function,
                &apertures,
                &xy_value,
                &model.params,
                model.polar_search_space,
                parameters,
                model.divisive_normalisation,
                progress,
            )?;
            let mut convolved = Vec::with_capacity(space.grid_points * volumes);
            for p in 0..space.grid_points {
                let prediction = hrf::convolve(space.prediction(p), &coarse_hrf, model.downsample_predictions);
                convolved.extend(prediction);
            }
            space.predictions = convolved;
            space.volumes = volumes;
            let normalised = (0..space.grid_points).map(|p| normalise(space.prediction(p))).collect();
            (Some(space), normalised)
        };
        let mut fine_names = model.param_names.clone();
        let mut fine_scaled = model.scaled_param.clone();
        let mut fine_only_positive = model.only_positive.clone();
        let mut out_suffix = String::new();
        if !model.coarse_fit_only {
            if model.compressive_nonlinearity {
                fine_names.push("Exponent".into());
                fine_scaled.push(false);
                fine_only_positive.push(1);
                out_suffix.push_str("_Css");
            }
            if fitting_hrf {
                for name in HRF_PARAMS {
                    fine_names.push(name.into());
                    fine_scaled.push(false);
                    fine_only_positive.push(1);
                }
            }
        } else {
            out_suffix.push_str("_CrsFit");
        }
        let fine_fit_plan = if model.coarse_fit_only {
            FineFitPlan::CoarseOnly
        } else {
            match &model.fine_fit {
                FineFit::NelderMead { tolerance } => FineFitPlan::NelderMead {
                    tol_x: tolerance.unwrap_or(1e-4),
                },
                FineFit::HookeJeeves { steps } => {
                    let (scaled, max_iterations, max_shrinks) =
                        resolve_hooke_jeeves_steps(&model, steps, &fine_names, &fine_scaled, fitting_hrf)?;
                    FineFitPlan::HookeJeeves {
                        steps: scaled,
                        max_iterations,
                        max_shrinks,
                    }
                }
                FineFit::Bobyqa => {
                    let (lower, upper) = parameter_bounds(&model, &fine_scaled, &fine_only_positive, fitting_hrf);
                    let options = match model.data_precision {
                        Precision::Double => BobyqaOptions::for_double(fine_names.len()),
                        Precision::Single => BobyqaOptions::for_single(fine_names.len()),
                    };
                    FineFitPlan::Bobyqa { lower, upper, options }
                }
                FineFit::BoundedLm => {
                    let (lower, upper) = parameter_bounds(&model, &fine_scaled, &fine_only_positive, fitting_hrf);
                    let options = match model.data_precision {
                        Precision::Double => BoundedLmOptions::for_double(fine_names.len()),
                        Precision::Single => BoundedLmOptions::for_single(fine_names.len()),
                    };
                    FineFitPlan::BoundedLm { lower, upper, options }
                }
            }
        };
        let mut values = vec!["R^2".to_string()];
        values.extend(fine_names.iter().cloned());
        values.push("Beta".into());
        values.push("Baseline".into());
        Ok(Prepared {
            model,
            apertures,
            xy_value,
            xy_points,
            coarse_hrf,
            fitting_hrf,
            vertex_hrf,
            search,
            normalised,
            volumes,
            fine_names,
            fine_scaled,
            fine_only_positive,
            fine_fit_plan,
            values,
            out_suffix,
        })
    }

    /// The number of output rows per vertex.
    pub fn rows(&self) -> usize {
        self.values.len()
    }

    /// The coarse fit of one time course: `(Pimg, Rimg, best convolved prediction)`.
    /// `Pimg` is NaN and the prediction `None` when no grid point correlates (a NaN course).
    pub fn coarse_fit(&self, y: &[f64]) -> Result<(Vec<f64>, f64, Option<Vec<f64>>)> {
        let model = &self.model;
        let search = self.search.as_ref().expect("the coarse fit needs a search space");
        let parameters = model.param_names.len();
        let yn = normalise(y);
        let mut r: Vec<f64> = self
            .normalised
            .iter()
            .enumerate()
            .map(|(p, xn)| if model.data_precision == Precision::Single {
                f64::from(precision::correlation_single_with_reference(search.prediction(p), y, true, model.arithmetic_reference))
            } else {
                match (&yn, xn) {
                    (Some(yn), Some(xn)) => dot(yn, xn),
                    _ => f64::NAN,
                }
            })
            .collect();
        let max_r2;
        if model.only_positive_coarse_fits {
            let best = nan_max(&r);
            max_r2 = model.data_precision.round(best * best);
            for value in &mut r {
                *value = model.data_precision.round(*value * *value);
            }
        } else {
            for value in &mut r {
                *value = model.data_precision.round(*value * *value);
            }
            max_r2 = nan_max(&r);
        }
        let threshold = prctile(&r, model.coarse_fit_percentile);
        let selected: Vec<usize> = r.iter().enumerate().filter(|(_, value)| **value >= threshold).map(|(p, _)| p).collect();
        if selected.is_empty() {
            return Ok((vec![f64::NAN; parameters], 0.0, None));
        }
        let mut params = vec![0.0; parameters];
        for &p in &selected {
            for (sum, value) in params.iter_mut().zip(search.point(p)) {
                *sum += value;
            }
        }
        for value in &mut params {
            *value /= selected.len() as f64;
        }
        if model.coarse_fit_percentile == 100.0 {
            return Ok((params, max_r2, Some(search.prediction(selected[0]).to_vec())));
        }
        let Some(prediction) = self.predict(&params)? else {
            return Ok((vec![f64::NAN; parameters], 0.0, None));
        };
        let prediction = hrf::convolve(&prediction, &self.coarse_hrf, model.downsample_predictions);
        let correlation = match model.data_precision {
            Precision::Double => prf::pearson(y, &prediction),
            Precision::Single => f64::from(precision::correlation_single_with_reference(&prediction, y, true, model.arithmetic_reference)),
        };
        Ok((params, model.data_precision.round(correlation * correlation), Some(prediction)))
    }

    fn nonlinearity(&self) -> Nonlinearity {
        if self.model.divisive_normalisation {
            Nonlinearity::DivisiveNormalisation
        } else if self.model.compressive_nonlinearity {
            Nonlinearity::Compressive
        } else {
            Nonlinearity::None
        }
    }

    /// The unconvolved predicted time course of a parameter set (`None` on DN guard failure).
    fn predict(&self, params: &[f64]) -> Result<Option<Vec<f64>>> {
        prf::predict_response(
            &self.model.prf_function,
            &self.apertures,
            &self.xy_value,
            params,
            self.model.param_names.len(),
            self.model.divisive_normalisation,
        )
    }

    /// Fits one vertex from its coarse fit (or seed) `pimg` and `rimg`; returns the output
    /// rows `[R^2, parameters..., Beta, Baseline]`. Under the SamSrf CSS convention a
    /// negative response makes the objective and the betas complex, and MATLAB saves
    /// R^2, Beta and Baseline with their imaginary parts in `Srf.Data`; every other
    /// fit's rows are real.
    pub fn fit_vertex(&self, y: &[f64], pimg: &[f64], rimg: f64, coarse_prediction: Option<&[f64]>) -> Result<Vec<Complex64>> {
        self.fit_vertex_at(y, pimg, rimg, coarse_prediction, 0)
    }

    pub fn fit_vertex_at(&self, y: &[f64], pimg: &[f64], rimg: f64, coarse_prediction: Option<&[f64]>, vertex: usize) -> Result<Vec<Complex64>> {
        let model = &self.model;
        if model.coarse_fit_only {
            let (beta, baseline) = match coarse_prediction {
                Some(prediction) => fit_betas_reference(prediction, y, model.data_precision, model.arithmetic_reference),
                None => (0.0, 0.0),
            };
            let mut row = vec![rimg];
            row.extend_from_slice(pimg);
            row.push(beta);
            row.push(baseline);
            return Ok(row.into_iter().map(|value| Complex64::new(value, 0.0)).collect());
        }
        let mut seeds = pimg.to_vec();
        let base_len = model.param_names.len();
        if seeds.len() != self.fine_names.len() {
            if model.compressive_nonlinearity && seeds.len() == base_len {
                seeds.push(1.0);
            }
            if self.fitting_hrf && seeds.len() == self.fine_names.len().saturating_sub(HRF_SEEDS.len()) {
                seeds.extend_from_slice(&HRF_SEEDS);
            }
        }
        if seeds.len() != self.fine_names.len() {
            return Err(Error::Shape(format!("{} seed parameters for {} fitted parameters", seeds.len(), self.fine_names.len())));
        }
        let fine_kernel = self.vertex_hrf.as_ref().map(|vh| vh.kernel_at(model.tr, vertex));
        let errfun_hrf = if self.fitting_hrf {
            ErrfunHrf::Fit { tr: model.tr }
        } else if let Some(kernel) = &fine_kernel {
            ErrfunHrf::Kernel(kernel.clone())
        } else {
            ErrfunHrf::Kernel(self.coarse_hrf.clone())
        };
        let nonlinearity = self.nonlinearity();
        let (mut fp, mut fr) = if rimg >= model.fine_fit_threshold {
            let mut failure: Option<Error> = None;
            let mut errfun = |p: &[f64]| match prf::errfun_with_nonlinearity(&model.prf_function, &self.apertures, &self.xy_points, &errfun_hrf, p, y, model.downsample_predictions, nonlinearity, model.data_precision, model.css_convention, model.arithmetic_reference) {
                Ok(value) => value,
                Err(error) => {
                    failure.get_or_insert(error);
                    Complex64::new(f64::NAN, 0.0)
                }
            };
            let complex_objective = model.compressive_nonlinearity && model.css_convention == css::Convention::Samsrf;
            let (fp, err) = match &self.fine_fit_plan {
                FineFitPlan::CoarseOnly => unreachable!("coarse_fit_only returned earlier"),
                FineFitPlan::HookeJeeves { steps, max_iterations, max_shrinks } => {
                    let only_positive: Vec<bool> = self.fine_only_positive.iter().map(|flag| *flag != 0).collect();
                    // On the extended CSS/HRF/DN path, fold `Only_Positive == -1` seeds before searching
                    // so negative seeds exceeding the initial step are not rejected on every Hooke-Jeeves trial.
                    // Keep standard non-DN `E == 0` untouched to preserve exact legacy MATLAB Hooke-Jeeves trajectories.
                    let mut hj_seeds = seeds.clone();
                    if self.fine_names.len() > model.param_names.len() || model.divisive_normalisation {
                        for (val, &flag) in hj_seeds.iter_mut().zip(&self.fine_only_positive) {
                            if flag == -1 && val.is_finite() {
                                *val = val.abs();
                            }
                        }
                    }
                    if complex_objective {
                        optim::hooke_jeeves(&mut errfun, &hj_seeds, steps, &only_positive, *max_iterations, *max_shrinks)
                    } else {
                        let (params, value) = optim::hooke_jeeves(|p| errfun(p).re, &hj_seeds, steps, &only_positive, *max_iterations, *max_shrinks);
                        (params, Complex64::new(value, 0.0))
                    }
                }
                FineFitPlan::NelderMead { tol_x } => {
                    let options = FminsearchOptions { tol_x: *tol_x, stop_when_not_finite: true, ..Default::default() };
                    if complex_objective {
                        let result = optim::fminsearch(&mut errfun, &seeds, &options);
                        (result.x, result.fval)
                    } else {
                        let result = optim::fminsearch(|p| errfun(p).re, &seeds, &options);
                        (result.x, Complex64::new(result.fval, 0.0))
                    }
                }
                FineFitPlan::Bobyqa { lower, upper, options } => {
                    let mut start = seeds.clone();
                    for (val, &flag) in start.iter_mut().zip(&self.fine_only_positive) {
                        if flag == -1 && val.is_finite() {
                            *val = val.abs();
                        }
                    }
                    let scales = parameter_scales(model, &self.fine_scaled, self.fitting_hrf, &start);
                    let result = optim::bobyqa(|p| errfun(p).re, &start, lower, upper, &scales, options);
                    (result.x, Complex64::new(result.fval, 0.0))
                }
                FineFitPlan::BoundedLm { lower, upper, options } => {
                    let mut start = seeds.clone();
                    for (val, &flag) in start.iter_mut().zip(&self.fine_only_positive) {
                        if flag == -1 && val.is_finite() {
                            *val = val.abs();
                        }
                    }
                    let scales = parameter_scales(model, &self.fine_scaled, self.fitting_hrf, &start);
                    if let Some(y_unit) = prf::centre_unit(y) {
                        let eval = |p: &[f64]| match prf::errfun_and_residual_with_nonlinearity(
                            &model.prf_function,
                            &self.apertures,
                            &self.xy_points,
                            &errfun_hrf,
                            p,
                            y,
                            &y_unit,
                            model.downsample_predictions,
                            nonlinearity,
                            model.data_precision,
                            model.arithmetic_reference,
                        ) {
                            Ok((val, Some(res))) => Some((val, res)),
                            Ok((_, None)) => None,
                            Err(error) => {
                                failure.get_or_insert(error);
                                None
                            }
                        };
                        let result = optim::bounded_lm(eval, &start, lower, upper, &scales, options);
                        (result.x, Complex64::new(result.fval, 0.0))
                    } else {
                        (start, Complex64::new(f64::NAN, 0.0))
                    }
                }
            };
            if let Some(error) = failure {
                return Err(error);
            }
            // `fRimg(1,v) = 1 - fR`, the real 1 taken as 1 + 0i.
            let precision = model.data_precision;
            (fp, Complex64::new(precision.round(1.0 - err.re), precision.round(0.0 - err.im)))
        } else {
            (vec![0.0; self.fine_names.len()], Complex64::new(0.0, 0.0))
        };
        // samsrf_fit_prf's filter, parameter by parameter in order (a -1 flag sets the
        // flag back to true, as the MATLAB loop does). MATLAB's `>` compares real parts.
        let mut good = fr.re > 0.0;
        let mut folded = false;
        if good {
            for ((value, scaled), only_positive) in fp.iter_mut().zip(&self.fine_scaled).zip(&self.fine_only_positive) {
                if *scaled && value.abs() > 2.0 * model.scaling_factor {
                    good = false;
                }
                if *only_positive != 0 && *value <= 0.0 {
                    if *only_positive == 1 {
                        good = false;
                    } else {
                        *value = value.abs();
                        folded = true;
                        good = true;
                    }
                }
            }
        }
        if good && model.divisive_normalisation && folded {
            let folded_err = prf::errfun_with_nonlinearity(
                &model.prf_function,
                &self.apertures,
                &self.xy_points,
                &errfun_hrf,
                &fp,
                y,
                model.downsample_predictions,
                nonlinearity,
                model.data_precision,
                model.css_convention,
                model.arithmetic_reference,
            )?;
            let precision = model.data_precision;
            fr = Complex64::new(precision.round(1.0 - folded_err.re), precision.round(0.0 - folded_err.im));
            good = fr.re > 0.0;
        }
        let mut prediction = None;
        let mut legacy_exponent = None;
        if good {
            if let Some(mut fx) = self.predict(&fp)? {
                if model.compressive_nonlinearity {
                    if model.css_convention == css::Convention::Samsrf {
                        // Pinned samsrf_fit_prf uses the final parameter here. With a
                        // fitted HRF this is AmpRat, unlike the optimizer's exponent.
                        legacy_exponent = fp.last().copied();
                    } else if model.arithmetic_reference == crate::arithmetic::ArithmeticReference::Current {
                        prf::compress(&mut fx, fp[model.param_names.len()]);
                    } else {
                        prf::compress_matlab(&mut fx, fp[model.param_names.len()]);
                    }
                }
                prediction = Some(fx);
            } else {
                good = false;
            }
        }
        if !good {
            if model.replace_bad_fits {
                if let Some(fx) = self.predict(&seeds)? {
                    prediction = Some(fx);
                    fp = seeds.clone();
                    fr = Complex64::new(rimg, 0.0);
                } else {
                    fr = Complex64::new(0.0, 0.0);
                    fp = vec![0.0; fp.len()];
                }
            } else {
                fr = Complex64::new(0.0, 0.0);
                fp = vec![0.0; fp.len()];
            }
        }
        let real = |(beta, baseline): (f64, f64)| (Complex64::new(beta, 0.0), Complex64::new(baseline, 0.0));
        let (beta, baseline) = match prediction {
            Some(fx) => {
                let kernel = if self.fitting_hrf {
                    hrf::doublegamma(model.tr, &fp[fp.len() - 5..])
                } else if let Some(kernel) = fine_kernel {
                    kernel
                } else {
                    self.coarse_hrf.clone()
                };
                if let Some(exponent) = legacy_exponent {
                    let fx = css::predict(&fx, exponent, &kernel, model.downsample_predictions);
                    css::fit_betas_with_reference(&fx, y, model.data_precision, model.arithmetic_reference)
                } else {
                    let fx = hrf::convolve(&fx, &kernel, model.downsample_predictions);
                    real(fit_betas_reference(&fx, y, model.data_precision, model.arithmetic_reference))
                }
            }
            None => real((0.0, 0.0)),
        };
        let mut row = vec![fr];
        row.extend(fp.into_iter().map(|value| Complex64::new(value, 0.0)));
        row.push(beta);
        row.push(baseline);
        Ok(row)
    }
}

/// `n x 2` points as the column-major `Value` the pRF functions take.
pub fn xy_value(points: &[[f64; 2]]) -> Value {
    let mut data = Vec::with_capacity(points.len() * 2);
    data.extend(points.iter().map(|p| p[0]));
    data.extend(points.iter().map(|p| p[1]));
    Value { rows: points.len(), cols: 2, data }
}

/// Centres a course and scales it to unit norm, so a dot product is `corr`; `None` for a
/// constant course or one with a NaN (MATLAB `corr` gives NaN there).
pub fn normalise(x: &[f64]) -> Option<Vec<f64>> {
    if x.len() < 2 || x.iter().any(|value| !value.is_finite()) {
        return None;
    }
    let mean = x.iter().sum::<f64>() / x.len() as f64;
    let centred: Vec<f64> = x.iter().map(|value| value - mean).collect();
    let norm = centred.iter().map(|value| value * value).sum::<f64>().sqrt();
    if norm == 0.0 {
        return None;
    }
    Some(centred.into_iter().map(|value| value / norm).collect())
}

pub fn dot(a: &[f64], b: &[f64]) -> f64 {
    let (chunks_a, rest_a) = a.as_chunks::<4>();
    let (chunks_b, rest_b) = b.as_chunks::<4>();
    let mut sums = [0.0; 4];
    for (x, y) in chunks_a.iter().zip(chunks_b) {
        for i in 0..4 {
            sums[i] += x[i] * y[i];
        }
    }
    let mut total = (sums[0] + sums[1]) + (sums[2] + sums[3]);
    for (x, y) in rest_a.iter().zip(rest_b) {
        total += x * y;
    }
    total
}

/// MATLAB `max` of a vector: ignores NaN; NaN only when every value is NaN.
pub fn nan_max(values: &[f64]) -> f64 {
    values.iter().copied().filter(|value| !value.is_nan()).fold(f64::NAN, |best, value| if best.is_nan() || value > best { value } else { best })
}

/// MATLAB `prctile(x, p)` on a vector: NaNs dropped, the sorted values placed at
/// `100 * (0.5:n - 0.5) / n` and linearly interpolated, clamped at both ends.
pub fn prctile(values: &[f64], p: f64) -> f64 {
    let mut sorted: Vec<f64> = values.iter().copied().filter(|value| !value.is_nan()).collect();
    if sorted.is_empty() {
        return f64::NAN;
    }
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let n = sorted.len();
    let positions = |i: usize| 100.0 * (i as f64 + 0.5) / n as f64;
    if p <= positions(0) {
        return sorted[0];
    }
    if p >= positions(n - 1) {
        return sorted[n - 1];
    }
    let mut i = 0;
    while positions(i + 1) < p {
        i += 1;
    }
    let (lo, hi) = (positions(i), positions(i + 1));
    sorted[i] + (p - lo) / (hi - lo) * (sorted[i + 1] - sorted[i])
}

/// `[ones(n,1) x] \ y` as `(amplitude, intercept)` in double precision. MATLAB
/// solves it by QR with column pivoting; see `lstsq`. A prediction that is
/// constant, or constant to rounding, is rank deficient and only the column with
/// the larger norm gets a coefficient.
pub fn fit_betas(x: &[f64], y: &[f64]) -> (f64, f64) {
    fit_betas_precision(x, y, Precision::Double)
}

fn fit_betas_precision(x: &[f64], y: &[f64], precision: Precision) -> (f64, f64) {
    fit_betas_reference(x, y, precision, crate::arithmetic::ArithmeticReference::Current)
}

fn fit_betas_reference(x: &[f64], y: &[f64], precision: Precision, reference: crate::arithmetic::ArithmeticReference) -> (f64, f64) {
    if x.is_empty() || x.len() != y.len() {
        return (f64::NAN, f64::NAN);
    }
    let x: Vec<num_complex::Complex64> = x.iter().map(|&value| num_complex::Complex64::new(value, 0.0)).collect();
    let (amplitude, intercept) = crate::lstsq::regress_on_ones_with_reference(&x, y, precision, reference);
    (amplitude.re, intercept.re)
}

/// `samsrf_normr2` after the noise ceiling row has been appended: `R^2` becomes `nR^2`
/// (`R^2 / Noise Ceiling`, 0 where the ceiling is `<= 0`) and the raw `R^2` moves to a
/// new last row. `known` says which vertices have a computed ceiling; the others get 0.
/// `imaginary` holds the imaginary parts of `maps.data` in its layout and follows it.
pub fn normr2(maps: &mut crate::mapset::Maps, imaginary: &mut Vec<f64>, known: &[bool]) {
    let vertices = maps.vertices;
    let ceiling_row = maps.values.iter().position(|value| value.eq_ignore_ascii_case("Noise Ceiling")).expect("a noise ceiling row");
    let mut r2 = maps.row(0).to_vec();
    let mut r2_imaginary = imaginary[..vertices].to_vec();
    let ceiling = maps.row(ceiling_row).to_vec();
    for v in 0..vertices {
        if ceiling[v] <= 0.0 {
            r2[v] = 0.0;
            r2_imaginary[v] = 0.0;
        }
    }
    let normalised: Vec<(f64, f64)> = (0..vertices).map(|v| if known[v] { divide_by_real(r2[v], r2_imaginary[v], ceiling[v]) } else { (0.0, 0.0) }).collect();
    maps.values[0] = "nR^2".into();
    maps.values.push("R^2".into());
    maps.data.extend(r2);
    imaginary.extend(r2_imaginary);
    for (v, (re, im)) in normalised.into_iter().enumerate() {
        maps.data[v] = re;
        imaginary[v] = im;
    }
}

/// MATLAB's `z ./ d` for one element of a complex array `z` and a real `d`: the real part
/// is `re / d`, and a zero imaginary part stays `+0` rather than taking the quotient's sign.
/// In the SamSrfAnalysis CSS recording a zeroed R^2 over a negative noise ceiling gives
/// `nR^2 = -0 + 0i`, and every nonzero part is the plain quotient. A zero real part
/// with a nonzero imaginary part was not recorded; it takes the quotient here.
fn divide_by_real(re: f64, im: f64, d: f64) -> (f64, f64) {
    (re / d, if im == 0.0 { 0.0 } else { im / d })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parity_glm_preserves_small_full_rank_variation() {
        let x: Vec<f64> = (0..64).map(|i| 100.0 * (1.0 + 1e-9 * ((i % 4) as f64 - 1.5))).collect();
        let y: Vec<f64> = x.iter().map(|v| 2.0 * v - 197.0).collect();
        let (amplitude, baseline) = fit_betas(&x, &y);
        assert!((amplitude - 2.0).abs() < 1e-6, "amplitude {amplitude}");
        assert!((baseline + 197.0).abs() < 1e-4, "baseline {baseline}");
    }

    #[test]
    fn prctile_matches_matlab() {
        let x = [5.0, 1.0, 3.0, 2.0, 4.0];
        assert_eq!(prctile(&x, 100.0), 5.0);
        assert_eq!(prctile(&x, 0.0), 1.0);
        assert_eq!(prctile(&x, 50.0), 3.0);
        assert!((prctile(&x, 25.0) - 1.75).abs() < 1e-15);
        assert!((prctile(&x, 99.0) - 5.0).abs() < 1e-15);
        assert!((prctile(&x, 85.0) - 4.75).abs() < 1e-15);
        assert!(prctile(&[f64::NAN], 50.0).is_nan());
        assert_eq!(prctile(&[f64::NAN, 2.0], 100.0), 2.0);
    }

    #[test]
    fn betas_are_the_least_squares_amplitude_and_intercept() {
        let x = [1.0, 2.0, 3.0, 4.0];
        let y: Vec<f64> = x.iter().map(|v| 2.0 * v + 1.0).collect();
        let (amplitude, intercept) = fit_betas(&x, &y);
        assert!((amplitude - 2.0).abs() < 1e-14 && (intercept - 1.0).abs() < 1e-14);
        assert_eq!(fit_betas(&[0.0; 4], &y), (0.0, 6.0));
        assert_eq!(fit_betas(&[2.0; 4], &y), (3.0, 0.0));
        assert_eq!(fit_betas(&[0.5; 4], &y), (0.0, 6.0));
        // Constant to rounding is rank deficient too, not an amplitude of 1e20.
        assert_eq!(fit_betas(&[1e-20, -2e-20, 3e-20, 0.0], &y), (0.0, 6.0));
    }

    #[test]
    fn nan_max_ignores_nan() {
        assert_eq!(nan_max(&[f64::NAN, 1.0, 3.0, 2.0]), 3.0);
        assert!(nan_max(&[f64::NAN, f64::NAN]).is_nan());
        assert!(nan_max(&[]).is_nan());
    }

    #[test]
    fn normr2_divides_by_the_ceiling() {
        let mut maps = crate::mapset::Maps { values: vec!["R^2".into(), "x0".into(), "Noise Ceiling".into()], vertices: 3, data: vec![0.5, 0.2, 0.3, 1.0, 2.0, 3.0, 0.5, -0.1, 0.6] };
        let mut imaginary = vec![0.0; 9];
        normr2(&mut maps, &mut imaginary, &[true, true, false]);
        assert_eq!(maps.values, vec!["nR^2", "x0", "Noise Ceiling", "R^2"]);
        assert_eq!(maps.row(0), &[1.0, 0.0, 0.0]);
        assert_eq!(maps.row(3), &[0.5, 0.0, 0.3]);
        assert_eq!(maps.row(0)[1].to_bits(), (-0.0f64).to_bits(), "0 / negative ceiling");
        assert!(imaginary.iter().all(|value| value.to_bits() == 0), "real maps stay real");
    }

    #[test]
    fn complex_normr2_keeps_matlabs_zero_signs() {
        // R^2 of 0.5 - 0.25i, a zeroed R^2 over a negative ceiling, and one with a ceiling.
        let mut maps = crate::mapset::Maps { values: vec!["R^2".into(), "Noise Ceiling".into()], vertices: 3, data: vec![0.5, 0.4, 0.3, 0.5, -0.1, 0.6] };
        let mut imaginary = vec![-0.25, 0.125, 0.0, 0.0, 0.0, 0.0];
        normr2(&mut maps, &mut imaginary, &[true, true, true]);
        let bits = |values: &[f64]| values.iter().map(|value| value.to_bits()).collect::<Vec<_>>();
        assert_eq!(bits(maps.row(0)), bits(&[1.0, -0.0, 0.5]));
        assert_eq!(bits(&imaginary[..3]), bits(&[-0.5, 0.0, 0.0]), "-0 + 0i where MATLAB stores it");
        assert_eq!(bits(maps.row(2)), bits(&[0.5, 0.0, 0.3]));
        assert_eq!(bits(&imaginary[6..]), bits(&[-0.25, 0.0, 0.0]));
    }
}
