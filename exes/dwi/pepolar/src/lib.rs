// SPDX-License-Identifier: Apache-2.0
//! `pepolar`: the susceptibility field of two or more b0 volumes with different phase
//! encoding, and the head's movement between them.
//!
//! A clean-room implementation of the method of Andersson, Skare and Ashburner (2003),
//! NeuroImage 20:870-888, from the paper. No FSL code was read and nothing from FSL is linked
//! or shipped.
//!
//! - `spline`, `field`: the field's B-spline, its bending energy and their fast application.
//! - `image`: image interpolation (Unser 1999).
//! - `model`, `solve`: the objective and its minimisation at one resolution.
//! - `estimate` (here): the coarse-to-fine schedule, on plain arrays.
//! - `series`: the same on NIfTI files, for the command line and WebAssembly.

pub mod cli;
pub mod field;
pub mod image;
pub mod model;
#[path = "../../shoreline/src/nifti.rs"]
pub mod nifti;
#[path = "../../shoreline/src/rigid.rs"]
pub mod rigid;
pub mod series;
pub mod solve;
pub mod spline;

use rayon::prelude::*;

pub use model::Encoding;
pub use rigid::Rigid;

use field::{Channel, FieldBasis, Knots, knot_dims, refine};
use image::SplineImage;
use model::{Level, State};
use solve::Limits;
use spline::KnotAxis;

/// The spacing of the voxels that are compared at one step.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Sampling {
    /// mm along every axis (at least one voxel).
    Mm(f64),
    /// Every n-th voxel along every axis.
    Voxels(usize),
}

impl Sampling {
    fn stride(self, voxel_size: [f64; 3]) -> [usize; 3] {
        match self {
            Sampling::Mm(mm) => voxel_size.map(|v| ((mm / v + 1e-3) as usize).max(1)),
            Sampling::Voxels(n) => [n.max(1); 3],
        }
    }
}

/// One resolution of the schedule.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Step {
    /// Knot spacing, mm.
    pub knots: f64,
    /// Gaussian smoothing of the images, mm full width at half maximum.
    pub fwhm: f64,
    pub sampling: Sampling,
    /// Weight of the bending energy at this step, relative to `Options::lambda`.
    pub lambda: f64,
    /// Estimate the head's movement at this step (when `Options::motion` is set). At a step
    /// without it the movement stays as the steps before left it.
    pub motion: bool,
}

fn step(knots: f64, fwhm: f64, sampling: Sampling, lambda: f64, motion: bool) -> Step {
    Step {
        knots,
        fwhm,
        sampling,
        lambda,
        motion,
    }
}

#[derive(Clone, Debug)]
pub struct Options {
    pub schedule: Vec<Step>,
    /// Weight of the field's bending energy (the volume mean of its squared second
    /// derivatives in Hz/mm²) against half the images' squared differences, for images scaled
    /// to a mean of 100.
    pub lambda: f64,
    /// Estimate the head's movement between the volumes.
    pub motion: bool,
    pub limits: Limits,
}

/// The default schedule.
pub fn default_schedule() -> Vec<Step> {
    let mm = Sampling::Mm;
    vec![
        step(20.0, 8.0, mm(4.0), 4.0, true),
        step(16.0, 6.0, mm(4.0), 3.0, true),
        step(12.0, 4.0, mm(4.0), 2.0, true),
        step(8.0, 4.0, mm(4.0), 1.5, true),
        step(6.0, 2.0, mm(2.0), 1.0, true),
        step(4.0, 2.0, mm(2.0), 1.0, true),
        step(4.0, 0.0, mm(2.0), 1.0, true),
    ]
}

/// The resolutions of Synb0-DisCo's topup configuration (`synb0.cnf`): its knot spacing,
/// smoothing and subsampling, with the movement estimated at the first five steps only. Its
/// regularisation weights are not comparable with this estimator's, so the relative weights
/// follow the default schedule's by knot spacing.
pub fn synb0_schedule() -> Vec<Step> {
    let v = Sampling::Voxels;
    vec![
        step(20.0, 8.0, v(2), 4.0, true),
        step(16.0, 6.0, v(2), 3.0, true),
        step(14.0, 4.0, v(2), 2.5, true),
        step(12.0, 3.0, v(2), 2.0, true),
        step(10.0, 3.0, v(2), 1.75, true),
        step(6.0, 2.0, v(1), 1.0, false),
        step(4.0, 1.0, v(1), 1.0, false),
    ]
}

/// A named schedule (`default`, `synb0`) or a list of steps
/// `knots:fwhm:sampling:lambda:motion,...`, with the sampling in mm or, ending in `v`, in
/// voxels, and the motion 1 or 0.
pub fn parse_schedule(text: &str) -> Result<Vec<Step>, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("The schedule is empty.".into());
    }
    match trimmed {
        "default" => return Ok(default_schedule()),
        "synb0" => return Ok(synb0_schedule()),
        _ => {}
    }
    let bad = |part: &str| {
        format!(
            "The schedule step '{part}' is not knots:fwhm:sampling:lambda:motion (e.g. 20:8:2v:4:1)."
        )
    };
    trimmed
        .split(',')
        .map(|part| {
            let fields: Vec<&str> = part.trim().split(':').collect();
            let [knots, fwhm, sampling, lambda, motion] = fields[..] else {
                return Err(bad(part));
            };
            let number = |t: &str| t.parse::<f64>().map_err(|_| bad(part));
            let sampling = match sampling.strip_suffix('v') {
                Some(n) => Sampling::Voxels(n.parse().map_err(|_| bad(part))?),
                None => Sampling::Mm(number(sampling)?),
            };
            let motion = match motion {
                "1" => true,
                "0" => false,
                _ => return Err(bad(part)),
            };
            let step = step(
                number(knots)?,
                number(fwhm)?,
                sampling,
                number(lambda)?,
                motion,
            );
            let valid = (1.0..=40.0).contains(&step.knots)
                && step.fwhm.is_finite()
                && step.fwhm >= 0.0
                && step.lambda.is_finite()
                && step.lambda > 0.0
                && !matches!(step.sampling, Sampling::Voxels(0))
                && !matches!(step.sampling, Sampling::Mm(mm) if !(mm.is_finite() && mm > 0.0));
            if valid { Ok(step) } else { Err(bad(part)) }
        })
        .collect()
}

impl Default for Options {
    fn default() -> Self {
        Self {
            schedule: default_schedule(),
            lambda: 100.0,
            motion: true,
            limits: Limits {
                steps: 8,
                tolerance: 1e-3,
                cg_iterations: 30,
                cg_tolerance: 1e-2,
            },
        }
    }
}

impl Options {
    /// Ends the schedule at knots `mm` apart, and makes no step before that finer.
    pub fn set_knot_spacing(&mut self, mm: f64) -> Result<(), String> {
        if !(1.0..=40.0).contains(&mm) {
            return Err(format!("The knot spacing {mm} mm is not between 1 and 40."));
        }
        for step in &mut self.schedule {
            step.knots = step.knots.max(mm);
        }
        if let Some(last) = self.schedule.last_mut() {
            last.knots = mm;
        }
        Ok(())
    }

    pub fn set_lambda(&mut self, lambda: f64) -> Result<(), String> {
        if !(lambda.is_finite() && lambda > 0.0) {
            return Err(format!("The regularisation {lambda} is not positive."));
        }
        self.lambda = lambda;
        Ok(())
    }
}

/// Volumes on one grid (x fastest).
pub struct Input {
    pub volumes: Vec<Vec<f32>>,
    pub dims: [usize; 3],
    /// mm.
    pub voxel_size: [f64; 3],
    /// Whether the field's coefficients count x from the other end
    /// (`dwi_pe_field::fsl_flips_x`).
    pub flip_x: bool,
    /// One per volume.
    pub encodings: Vec<Encoding>,
}

pub struct Estimate {
    /// Hz, on the input grid.
    pub field: Vec<f32>,
    /// The field's coefficients in the layout of `dwi_pe_field::TopupCoefficients`.
    pub coefficients: Vec<f32>,
    pub coefficient_dims: [usize; 3],
    /// Voxels.
    pub knot_spacing: [usize; 3],
    /// The undistorted volumes in the position of the first, 0 outside the field of view.
    pub corrected: Vec<Vec<f32>>,
    /// Their mean over the volumes that cover each voxel.
    pub corrected_mean: Vec<f32>,
    /// For each volume, the movement from its undistorted position to the first volume's:
    /// mm and radians about the centre of the grid, along its voxel axes.
    pub motion: Vec<Rigid>,
}

/// Reverses the rows of a volume.
fn flip_rows<T>(volume: &mut [T], nx: usize) {
    for row in volume.chunks_exact_mut(nx) {
        row.reverse();
    }
}

fn flip_motion(m: &Rigid) -> Rigid {
    let ([tx, ty, tz], [rx, ry, rz]) = (m.translation, m.rotation);
    Rigid {
        translation: [-tx, ty, tz],
        rotation: [rx, -ry, -rz],
    }
}

fn check(input: &Input) -> Result<(), String> {
    let Input {
        volumes,
        dims,
        voxel_size,
        encodings,
        ..
    } = input;
    if volumes.len() < 2 {
        return Err("At least two volumes are needed.".into());
    }
    if encodings.len() != volumes.len() {
        return Err(format!(
            "{} volumes but {} phase encodings.",
            volumes.len(),
            encodings.len()
        ));
    }
    if dims.iter().any(|d| *d < 4) {
        return Err(format!(
            "A {}x{}x{} image is too small; each axis needs at least 4 voxels.",
            dims[0], dims[1], dims[2]
        ));
    }
    let voxels = dims
        .iter()
        .try_fold(1usize, |acc, &d| acc.checked_mul(d))
        .ok_or_else(|| {
            format!(
                "Dimensions {}x{}x{} overflow memory.",
                dims[0], dims[1], dims[2]
            )
        })?;
    for (m, v) in volumes.iter().enumerate() {
        if v.len() != voxels {
            return Err(format!(
                "Volume {} has {} voxels, expected {} ({}x{}x{}).",
                m + 1,
                v.len(),
                voxels,
                dims[0],
                dims[1],
                dims[2]
            ));
        }
    }
    if voxel_size.iter().any(|v| !(v.is_finite() && *v > 0.0)) {
        return Err(format!("The voxel size {voxel_size:?} mm is not positive."));
    }
    for (m, e) in encodings.iter().enumerate() {
        let length = e.direction.iter().map(|v| v * v).sum::<f64>().sqrt();
        if !length.is_finite() || (length - 1.0).abs() > 1e-3 {
            return Err(format!(
                "The phase encoding direction {:?} of volume {} is not a unit vector.",
                e.direction,
                m + 1
            ));
        }
        // A readout time of 0 is an undistorted image, such as a synthetic b0 (Synb0-DisCo).
        if !e.readout_time.is_finite() {
            return Err(format!(
                "The total readout time {} s of volume {} is not finite.",
                e.readout_time,
                m + 1
            ));
        }
        if e.readout_time < 0.0 {
            return Err(format!(
                "The total readout time {} s of volume {} is negative.",
                e.readout_time,
                m + 1
            ));
        }
    }
    let shift = |e: &Encoding| e.direction.map(|p| p * e.readout_time);
    let first = shift(&encodings[0]);
    if encodings.iter().all(|e| {
        shift(e)
            .iter()
            .zip(first)
            .all(|(a, b)| (a - b).abs() < 1e-6)
    }) {
        return Err(
            "All volumes have the same phase encoding, so they do not show the field.".into(),
        );
    }
    Ok(())
}

/// Estimates the field and the movement. `log` gets progress lines; "level i/n: ..." starts
/// each resolution.
pub fn estimate(
    input: Input,
    options: &Options,
    log: &mut dyn FnMut(&str),
) -> Result<Estimate, String> {
    check(&input)?;
    let Input {
        mut volumes,
        dims,
        voxel_size,
        flip_x,
        mut encodings,
    } = input;

    // The coefficients' x axis may run against the file's. Work along theirs.
    volumes.par_iter_mut().for_each(|v| {
        for x in v.iter_mut().filter(|x| !x.is_finite()) {
            *x = 0.0;
        }
        if flip_x {
            flip_rows(v, dims[0]);
        }
    });
    if flip_x {
        for e in &mut encodings {
            e.direction[0] = -e.direction[0];
        }
    }

    let (sum, count) = volumes
        .iter()
        .flatten()
        .filter(|v| **v > 0.0)
        .fold((0.0, 0usize), |(s, n), v| (s + *v as f64, n + 1));
    if count == 0 {
        return Err("The images have no positive values.".into());
    }
    let intensity = sum / count as f64 / 100.0;
    let to_unit = (1.0 / intensity) as f32;
    for v in volumes.iter_mut().flatten() {
        *v *= to_unit;
    }

    let mut state = State {
        coefficients: Vec::new(),
        motion: vec![Rigid::default(); volumes.len()],
    };
    let mut previous: Option<Knots> = None;
    let levels = options.schedule.len();
    for (i, step) in options.schedule.iter().enumerate() {
        let spacing = voxel_size.map(|v| ((step.knots / v).round() as usize).max(1));
        let knots: Knots = std::array::from_fn(|a| KnotAxis::new(dims[a], spacing[a]));
        let stride = step.sampling.stride(voxel_size);
        state.coefficients = match &previous {
            Some(coarse) => refine(&state.coefficients, coarse, &knots),
            None => vec![0.0; knot_dims(&knots).iter().product()],
        };
        log(&format!(
            "level {}/{levels}: knots {} mm, smoothing {} mm, every {}x{}x{} voxels{}",
            i + 1,
            step.knots,
            step.fwhm,
            stride[0],
            stride[1],
            stride[2],
            if options.motion && !step.motion {
                ", movement fixed"
            } else {
                ""
            }
        ));
        let level = Level::new(
            &volumes,
            dims,
            voxel_size,
            &encodings,
            &knots,
            step.fwhm,
            stride,
            options.lambda * step.lambda,
            options.motion && step.motion,
        );
        let (before, after, steps) =
            solve::minimise(&level, &mut state, &options.limits, &mut |s, objective| {
                log(&format!(
                    "level {}/{levels}: step {s}, objective {objective:.4}",
                    i + 1
                ))
            })?;
        log(&format!(
            "level {}/{levels}: done after {steps} steps, objective {before:.4} to {after:.4}",
            i + 1
        ));
        previous = Some(knots);
    }
    let knots = previous.ok_or("The schedule is empty.")?;
    log("resampling");
    Ok(finish(
        volumes, dims, voxel_size, flip_x, &encodings, &knots, &state, intensity,
    ))
}

#[allow(clippy::too_many_arguments)]
fn finish(
    volumes: Vec<Vec<f32>>,
    dims: [usize; 3],
    voxel_size: [f64; 3],
    flip_x: bool,
    encodings: &[Encoding],
    knots: &Knots,
    state: &State,
    intensity: f64,
) -> Estimate {
    let basis = FieldBasis::new(knots, [1; 3]);
    let w = &state.coefficients;
    let field = basis.evaluate(w, Channel::Value);
    let slopes: Vec<Option<Vec<f64>>> = (0..3)
        .map(|a| {
            encodings
                .iter()
                .any(|e| e.readout_time > 0.0 && e.direction[a] != 0.0)
                .then(|| basis.evaluate(w, Channel::Slope(a)))
        })
        .collect();
    let n = dims[0] * dims[1];
    let centre = dims.map(|d| (d as f64 - 1.0) / 2.0);
    let mut covered = vec![0u32; field.len()];
    let mut corrected_mean = vec![0.0f32; field.len()];
    let mut corrected = Vec::with_capacity(volumes.len());
    for ((volume, e), pose) in volumes.into_iter().zip(encodings).zip(&state.motion) {
        let image = SplineImage::new(&volume, dims, voxel_size, 0.0);
        let mut out = volume;
        out.par_chunks_exact_mut(n)
            .zip(corrected_mean.par_chunks_exact_mut(n))
            .zip(covered.par_chunks_exact_mut(n))
            .enumerate()
            .for_each(|(z, ((slice, mean), covered))| {
                let matrix = pose.matrix();
                for (i, v) in slice.iter_mut().enumerate() {
                    let at = z * n + i;
                    let voxel = [i % dims[0], i / dims[0], z].map(|v| v as f64);
                    let mm = std::array::from_fn(|a| voxel_size[a] * (voxel[a] - centre[a]));
                    let moved = rigid::apply(&matrix, mm);
                    let shift = e.readout_time * field[at];
                    let position = std::array::from_fn(|a| {
                        centre[a]
                            + (moved[a] + pose.translation[a]) / voxel_size[a]
                            + shift * e.direction[a]
                    });
                    *v = 0.0;
                    if let Some((y, _)) = image.sample(position) {
                        let jacobian = 1.0
                            + (0..3)
                                .filter_map(|a| {
                                    Some(e.readout_time * e.direction[a] * slopes[a].as_ref()?[at])
                                })
                                .sum::<f64>();
                        // The images are magnitudes: spline overshoot below 0 is not signal.
                        *v = (intensity * y.max(0.0) * jacobian.max(0.0)) as f32;
                        mean[i] += *v;
                        covered[i] += 1;
                    }
                }
            });
        corrected.push(out);
    }
    for (v, n) in corrected_mean.iter_mut().zip(covered) {
        *v /= n.max(1) as f32;
    }
    let mut field: Vec<f32> = field.into_iter().map(|v| v as f32).collect();
    let mut motion = state.motion.clone();
    if flip_x {
        for v in corrected
            .iter_mut()
            .chain([&mut field, &mut corrected_mean])
        {
            flip_rows(v, dims[0]);
        }
        motion = motion.iter().map(flip_motion).collect();
    }
    Estimate {
        field,
        coefficients: w.iter().map(|v| *v as f32).collect(),
        coefficient_dims: knot_dims(knots),
        knot_spacing: knots.map(|axis| axis.spacing),
        corrected,
        corrected_mean,
        motion,
    }
}
