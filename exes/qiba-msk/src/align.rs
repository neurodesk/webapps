//! DESS-to-MAPSS cartilage mask alignment using DICOM `FrameOfReferenceUID` physical LPS
//! coordinates with cross-axis Jacobian sub-voxel supersampling.

use std::collections::BTreeMap;

use crate::geometry::{SingleVolume, StackGeometry};
use ndarray::Array3;
use serde::{Deserialize, Serialize};

use crate::{QibaError, Result};

const MIN_SUPERSAMPLE_FACTOR: usize = 9;
const MAX_SUPERSAMPLE_FACTOR: usize = 15;
const BOUNDARY_OVERSAMPLE_MULTIPLIER: f64 = 8.0;
const AXIS_ALIGNED_TOLERANCE: f64 = 1e-9;
const COARSE_SAMPLE_BUDGET: usize = 6_000;
const FINE_SAMPLE_BUDGET: usize = 24_000;

/// Supported DESS-to-MAPSS alignment strategies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AlignmentMode {
    /// Physical LPS identity mapping requiring identical `FrameOfReferenceUID` on DESS and MAPSS.
    ForIdentity,
    /// Bounded 6-DOF rigid intensity-based NCC registration (target MAPSS -> moving DESS in LPS),
    /// supporting differing `FrameOfReferenceUID`s and inter-scan patient motion.
    Rigid,
}

impl AlignmentMode {
    /// Parse an option string from `app.toml` / PRIDE XML.
    ///
    /// # Errors
    /// Returns [`QibaError::InvalidAlignment`] for unsupported alignment mode names.
    pub fn parse(raw: &str) -> Result<Self> {
        match raw {
            "for-identity" => Ok(Self::ForIdentity),
            "rigid" => Ok(Self::Rigid),
            other => Err(QibaError::InvalidAlignment {
                reason: format!(
                    "unsupported registration mode '{other}' (supported: 'for-identity', 'rigid')"
                ),
            }),
        }
    }
}

/// 6-DOF rigid transform in patient LPS coordinates mapping a target (MAPSS) physical coordinate
/// to a source (DESS) physical coordinate:
/// `p_source = R_z(rz) * R_y(ry) * R_x(rx) * (p_target - center_lps) + center_lps + translation_mm`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct RigidTransform3D {
    /// Translation vector `[tx, ty, tz]` in LPS millimeters.
    pub translation_mm: [f64; 3],
    /// Intrinsic XYZ rotation angles `[rx, ry, rz]` in degrees about `center_lps`.
    pub rotation_deg: [f64; 3],
    /// Rotation pivot in LPS millimeters (typically the target foreground centroid).
    pub center_lps: [f64; 3],
}

impl RigidTransform3D {
    /// Identity transform about `center_lps`.
    pub fn identity(center_lps: [f64; 3]) -> Self {
        Self {
            translation_mm: [0.0, 0.0, 0.0],
            rotation_deg: [0.0, 0.0, 0.0],
            center_lps,
        }
    }

    /// 3x3 proper rotation matrix `R = R_z(rz) * R_y(ry) * R_x(rx)`.
    pub fn rotation_matrix(&self) -> [[f64; 3]; 3] {
        let rx = self.rotation_deg[0].to_radians();
        let ry = self.rotation_deg[1].to_radians();
        let rz = self.rotation_deg[2].to_radians();
        let (sx, cx) = rx.sin_cos();
        let (sy, cy) = ry.sin_cos();
        let (sz, cz) = rz.sin_cos();
        [
            [cy * cz, cz * sx * sy - cx * sz, cx * cz * sy + sx * sz],
            [cy * sz, cx * cz + sx * sy * sz, cx * sy * sz - cz * sx],
            [-sy, cy * sx, cx * cy],
        ]
    }

    /// 4x4 homogeneous target-to-source LPS transform matrix.
    pub fn matrix_target_to_source_lps(&self) -> [[f64; 4]; 4] {
        let r = self.rotation_matrix();
        let c = self.center_lps;
        let t = self.translation_mm;
        let offset = std::array::from_fn::<f64, 3, _>(|row| {
            c[row] + t[row] - (r[row][0] * c[0] + r[row][1] * c[1] + r[row][2] * c[2])
        });
        [
            [r[0][0], r[0][1], r[0][2], offset[0]],
            [r[1][0], r[1][1], r[1][2], offset[1]],
            [r[2][0], r[2][1], r[2][2], offset[2]],
            [0.0, 0.0, 0.0, 1.0],
        ]
    }

    /// Map one target (MAPSS) physical LPS coordinate (mm) to source (DESS) physical LPS (mm).
    pub fn transform_lps(&self, p: [f64; 3]) -> [f64; 3] {
        let r = self.rotation_matrix();
        let d = [
            p[0] - self.center_lps[0],
            p[1] - self.center_lps[1],
            p[2] - self.center_lps[2],
        ];
        [
            r[0][0] * d[0]
                + r[0][1] * d[1]
                + r[0][2] * d[2]
                + self.center_lps[0]
                + self.translation_mm[0],
            r[1][0] * d[0]
                + r[1][1] * d[1]
                + r[1][2] * d[2]
                + self.center_lps[1]
                + self.translation_mm[1],
            r[2][0] * d[0]
                + r[2][1] * d[1]
                + r[2][2] * d[2]
                + self.center_lps[2]
                + self.translation_mm[2],
        ]
    }
}

/// Search bounds and fail-closed quality gates for rigid DESS-to-MAPSS registration.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct RigidRegistrationConfig {
    /// Maximum allowed absolute translation along each LPS axis (mm).
    pub max_translation_mm: f64,
    /// Maximum allowed absolute rotation about each LPS axis (degrees).
    pub max_rotation_deg: f64,
    /// Minimum required normalized cross-correlation after registration (`0..=1`).
    pub min_ncc: f64,
    /// Minimum number of overlapping foreground voxels required to accept registration.
    pub min_evaluated_voxels: usize,
    /// Minimum fraction of sampled MAPSS foreground voxels that must overlap DESS (`(0, 1]`),
    /// preventing high-NCC sliver-overlap false positives.
    pub min_overlap_fraction: f64,
}

impl Default for RigidRegistrationConfig {
    fn default() -> Self {
        Self {
            max_translation_mm: 30.0,
            max_rotation_deg: 15.0,
            min_ncc: 0.30,
            min_evaluated_voxels: 64,
            min_overlap_fraction: 0.75,
        }
    }
}

/// Summary of an executed rigid DESS-to-MAPSS registration recorded in `qiba-msk-metrics.json`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RigidRegistrationReport {
    /// Estimated target (MAPSS) -> source (DESS) rigid transform in LPS coordinates.
    pub transform: RigidTransform3D,
    /// Normalized cross-correlation before registration (identity transform).
    pub ncc_before: f64,
    /// Normalized cross-correlation after registration.
    pub ncc_after: f64,
    /// Number of NCC objective evaluations executed.
    pub iterations: usize,
    /// Number of foreground target voxels overlapping DESS at the accepted transform.
    pub evaluated_voxels: usize,
    /// Fraction (`0..=1`) of sampled MAPSS foreground voxels overlapping DESS at acceptance.
    pub overlap_fraction: f64,
}

/// Estimate a bounded 6-DOF rigid LPS transform mapping `mapss_first_contrast` (fixed target) into
/// `dess` (moving source) by maximizing normalized cross-correlation (NCC) over foreground voxels.
///
/// Uses a deterministic coarse-to-fine multi-scale coordinate search with trilinear DESS sampling
/// and strict fail-closed bounds & minimum-NCC quality gates.
///
/// # Errors
/// Returns [`QibaError::DimensionMismatch`] or [`QibaError::InvalidAlignment`] if input arrays
/// mismatch geometry, overlap is insufficient, or the converged NCC falls below `cfg.min_ncc`.
pub fn estimate_rigid_dess_to_mapss(
    dess: &SingleVolume,
    mapss_first_contrast: &Array3<f32>,
    mapss_geom: &StackGeometry,
    cfg: &RigidRegistrationConfig,
) -> Result<RigidRegistrationReport> {
    if dess.data.dim() != dess.geometry.shape() {
        return Err(QibaError::DimensionMismatch {
            reason: format!(
                "DESS data shape {:?} does not match DESS geometry {:?}",
                dess.data.dim(),
                dess.geometry.shape()
            ),
        });
    }
    if mapss_first_contrast.dim() != mapss_geom.shape() {
        return Err(QibaError::DimensionMismatch {
            reason: format!(
                "MAPSS contrast shape {:?} does not match MAPSS geometry {:?}",
                mapss_first_contrast.dim(),
                mapss_geom.shape()
            ),
        });
    }
    if !cfg.max_translation_mm.is_finite()
        || cfg.max_translation_mm < 0.0
        || !cfg.max_rotation_deg.is_finite()
        || cfg.max_rotation_deg < 0.0
        || !cfg.min_ncc.is_finite()
        || cfg.min_ncc <= 0.0
        || cfg.min_ncc > 1.0
        || cfg.min_evaluated_voxels < 8
        || !cfg.min_overlap_fraction.is_finite()
        || cfg.min_overlap_fraction <= 0.0
        || cfg.min_overlap_fraction > 1.0
    {
        return Err(QibaError::InvalidAlignment {
            reason: "invalid RigidRegistrationConfig bounds or thresholds".to_string(),
        });
    }

    let fine_samples =
        collect_foreground_samples(mapss_first_contrast, mapss_geom, FINE_SAMPLE_BUDGET);
    if fine_samples.len() < cfg.min_evaluated_voxels {
        return Err(QibaError::InvalidAlignment {
            reason: format!(
                "MAPSS foreground contains only {} valid sample(s), fewer than required minimum {}",
                fine_samples.len(),
                cfg.min_evaluated_voxels
            ),
        });
    }
    let coarse_samples = if fine_samples.len() <= COARSE_SAMPLE_BUDGET {
        fine_samples.clone()
    } else {
        let step = (fine_samples.len() / COARSE_SAMPLE_BUDGET).max(1);
        fine_samples.iter().step_by(step).copied().collect()
    };

    let mut center_lps = [0.0_f64; 3];
    for &(p, _) in &fine_samples {
        center_lps[0] += p[0];
        center_lps[1] += p[1];
        center_lps[2] += p[2];
    }
    let inv_n = 1.0 / (fine_samples.len() as f64);
    center_lps = [
        center_lps[0] * inv_n,
        center_lps[1] * inv_n,
        center_lps[2] * inv_n,
    ];

    // During coarse search (Stages 1-2), allow lower intermediate overlap so large multi-axis
    // shifts can step across partial-overlap states into full alignment, while weighting the
    // coarse objective by sqrt(overlap_fraction) so search climbs toward high overlap + high NCC.
    // Stage 3 fine refinement and final acceptance strictly enforce `cfg.min_overlap_fraction`.
    let min_coarse_overlap = (cfg.min_evaluated_voxels / 4)
        .max(16)
        .min(coarse_samples.len());
    let min_fine_overlap = ((fine_samples.len() as f64 * cfg.min_overlap_fraction).ceil() as usize)
        .max(cfg.min_evaluated_voxels)
        .min(fine_samples.len());
    let coarse_objective = |ncc: f64, count: usize| -> f64 {
        let ov = (count as f64) / (coarse_samples.len().max(1) as f64);
        (ncc + 1.0) * ov.sqrt()
    };
    let mut eval_count = 0usize;

    let mut eval_params = |params: &[f64; 6],
                           samples: &[([f64; 3], f64)],
                           min_overlap: usize|
     -> Option<(f64, usize)> {
        eval_count += 1;
        let tf = RigidTransform3D {
            translation_mm: [params[0], params[1], params[2]],
            rotation_deg: [params[3], params[4], params[5]],
            center_lps,
        };
        compute_volume_ncc(&dess.data, &dess.geometry, &tf, samples, min_overlap)
    };

    let identity_params = [0.0_f64; 6];
    let ncc_before_fine = eval_params(&identity_params, &fine_samples, min_fine_overlap);
    let ncc_before = ncc_before_fine.map_or(0.0, |(ncc, _)| ncc);

    let mut best_params = identity_params;
    let mut best_score = eval_params(&best_params, &coarse_samples, min_coarse_overlap)
        .map_or(f64::NEG_INFINITY, |(ncc, count)| {
            coarse_objective(ncc, count)
        });

    let bounds = [
        cfg.max_translation_mm,
        cfg.max_translation_mm,
        cfg.max_translation_mm,
        cfg.max_rotation_deg,
        cfg.max_rotation_deg,
        cfg.max_rotation_deg,
    ];

    // Stage 1: Coarse translation-only search so large inter-scan shifts lock in first.
    for &t_step in &[8.0_f64, 4.0, 2.0] {
        if t_step > cfg.max_translation_mm && cfg.max_translation_mm > 0.0 {
            continue;
        }
        for _ in 0..8 {
            let mut improved = false;
            for axis in 0..3 {
                let cur = best_params[axis];
                for dir in [-1.0_f64, 1.0] {
                    let cand_val = (cur + dir * t_step).clamp(-bounds[axis], bounds[axis]);
                    if (cand_val - cur).abs() < 1e-9 {
                        continue;
                    }
                    let mut cand = best_params;
                    cand[axis] = cand_val;
                    if let Some((ncc, count)) =
                        eval_params(&cand, &coarse_samples, min_coarse_overlap)
                    {
                        let score = coarse_objective(ncc, count);
                        if score > best_score + 1e-7 {
                            best_score = score;
                            best_params = cand;
                            improved = true;
                        }
                    }
                }
            }
            if !improved {
                break;
            }
        }
    }

    // Stage 2: Joint 6-DOF coarse coordinate refinement.
    for &(t_step, r_step) in &[(4.0_f64, 4.0_f64), (2.0, 2.0), (1.0, 1.0)] {
        let steps = [t_step, t_step, t_step, r_step, r_step, r_step];
        for _ in 0..8 {
            let mut improved = false;
            for axis in 0..6 {
                let step = steps[axis];
                if bounds[axis] <= 0.0 || step <= 0.0 {
                    continue;
                }
                let cur = best_params[axis];
                for dir in [-1.0_f64, 1.0] {
                    let cand_val = (cur + dir * step).clamp(-bounds[axis], bounds[axis]);
                    if (cand_val - cur).abs() < 1e-9 {
                        continue;
                    }
                    let mut cand = best_params;
                    cand[axis] = cand_val;
                    if let Some((ncc, count)) =
                        eval_params(&cand, &coarse_samples, min_coarse_overlap)
                    {
                        let score = coarse_objective(ncc, count);
                        if score > best_score + 1e-7 {
                            best_score = score;
                            best_params = cand;
                            improved = true;
                        }
                    }
                }
            }
            if !improved {
                break;
            }
        }
    }

    // Stage 3: Fine 6-DOF refinement on the full fine sample set.
    let mut best_fine = eval_params(&best_params, &fine_samples, min_fine_overlap);
    if let (Some((id_ncc, _)), Some((cand_ncc, _))) = (ncc_before_fine, best_fine) {
        if id_ncc > cand_ncc {
            best_params = identity_params;
            best_fine = ncc_before_fine;
        }
    } else if best_fine.is_none() && ncc_before_fine.is_some() {
        best_params = identity_params;
        best_fine = ncc_before_fine;
    }

    let mut best_fine_ncc = best_fine.map_or(f64::NEG_INFINITY, |(ncc, _)| ncc);
    let mut best_fine_voxels = best_fine.map_or(0, |(_, count)| count);

    for &(t_step, r_step) in &[(1.0_f64, 1.0_f64), (0.5, 0.5), (0.25, 0.25), (0.1, 0.1)] {
        let steps = [t_step, t_step, t_step, r_step, r_step, r_step];
        for _ in 0..8 {
            let mut improved = false;
            for axis in 0..6 {
                let step = steps[axis];
                if bounds[axis] <= 0.0 || step <= 0.0 {
                    continue;
                }
                let cur = best_params[axis];
                for dir in [-1.0_f64, 1.0] {
                    let cand_val = (cur + dir * step).clamp(-bounds[axis], bounds[axis]);
                    if (cand_val - cur).abs() < 1e-9 {
                        continue;
                    }
                    let mut cand = best_params;
                    cand[axis] = cand_val;
                    if let Some((score, count)) =
                        eval_params(&cand, &fine_samples, min_fine_overlap)
                    {
                        if score > best_fine_ncc + 1e-7 {
                            best_fine_ncc = score;
                            best_fine_voxels = count;
                            best_params = cand;
                            improved = true;
                        }
                    }
                }
            }
            if !improved {
                break;
            }
        }
    }

    let overlap_fraction = best_fine_voxels as f64 / fine_samples.len() as f64;
    if !best_fine_ncc.is_finite()
        || best_fine_voxels < min_fine_overlap
        || overlap_fraction < cfg.min_overlap_fraction
    {
        return Err(QibaError::InvalidAlignment {
            reason: format!(
                "rigid DESS-to-MAPSS registration failed: insufficient overlapping foreground voxels ({best_fine_voxels}/{} = {:.1}%, required >= {min_fine_overlap} / {:.1}%)",
                fine_samples.len(),
                overlap_fraction * 100.0,
                cfg.min_overlap_fraction * 100.0
            ),
        });
    }
    if best_fine_ncc < cfg.min_ncc {
        return Err(QibaError::InvalidAlignment {
            reason: format!(
                "rigid DESS-to-MAPSS registration converged to NCC={best_fine_ncc:.4}, below fail-closed minimum {:.2} (before={ncc_before:.4})",
                cfg.min_ncc
            ),
        });
    }

    Ok(RigidRegistrationReport {
        transform: RigidTransform3D {
            translation_mm: [best_params[0], best_params[1], best_params[2]],
            rotation_deg: [best_params[3], best_params[4], best_params[5]],
            center_lps,
        },
        ncc_before,
        ncc_after: best_fine_ncc,
        iterations: eval_count,
        evaluated_voxels: best_fine_voxels,
        overlap_fraction,
    })
}

fn collect_foreground_samples(
    volume: &Array3<f32>,
    geom: &StackGeometry,
    budget: usize,
) -> Vec<([f64; 3], f64)> {
    let (nx, ny, nz) = volume.dim();
    let max_val = volume
        .iter()
        .copied()
        .filter(|v| v.is_finite() && *v > 0.0)
        .fold(0.0_f32, f32::max);
    if max_val <= 0.0 {
        return Vec::new();
    }
    let thresh = max_val * 0.05;
    let mut all = Vec::new();
    for k in 0..nz {
        for r in 0..ny {
            for c in 0..nx {
                let v = volume[[c, r, k]];
                if v.is_finite() && v > thresh {
                    let p = geom.continuous_voxel_to_lps(c as f64, r as f64, k as f64);
                    all.push((p, f64::from(v)));
                }
            }
        }
    }
    if all.len() <= budget {
        all
    } else {
        let stride = (all.len() / budget).max(1);
        all.into_iter().step_by(stride).collect()
    }
}

fn sample_trilinear_array3(data: &Array3<f32>, vox: [f64; 3]) -> Option<f64> {
    let (nx, ny, nz) = data.dim();
    if nx == 0 || ny == 0 || nz == 0 {
        return None;
    }
    let [x, y, z] = vox;
    if !x.is_finite()
        || !y.is_finite()
        || !z.is_finite()
        || x < -0.5
        || y < -0.5
        || z < -0.5
        || x > (nx as f64) - 0.5
        || y > (ny as f64) - 0.5
        || z > (nz as f64) - 0.5
    {
        return None;
    }
    let xc = x.clamp(0.0, (nx - 1) as f64);
    let yc = y.clamp(0.0, (ny - 1) as f64);
    let zc = z.clamp(0.0, (nz - 1) as f64);
    let x0 = xc.floor() as usize;
    let y0 = yc.floor() as usize;
    let z0 = zc.floor() as usize;
    let x1 = (x0 + 1).min(nx - 1);
    let y1 = (y0 + 1).min(ny - 1);
    let z1 = (z0 + 1).min(nz - 1);
    let dx = xc - (x0 as f64);
    let dy = yc - (y0 as f64);
    let dz = zc - (z0 as f64);

    let mut acc = 0.0_f64;
    for (ix, wx) in [(x0, 1.0 - dx), (x1, dx)] {
        for (iy, wy) in [(y0, 1.0 - dy), (y1, dy)] {
            for (iz, wz) in [(z0, 1.0 - dz), (z1, dz)] {
                let w = wx * wy * wz;
                if w == 0.0 {
                    continue;
                }
                let val = data[[ix, iy, iz]];
                if !val.is_finite() {
                    return None;
                }
                acc += w * f64::from(val);
            }
        }
    }
    Some(acc)
}

fn compute_volume_ncc(
    moving: &Array3<f32>,
    moving_geom: &StackGeometry,
    tf: &RigidTransform3D,
    fixed_samples: &[([f64; 3], f64)],
    min_overlap: usize,
) -> Option<(f64, usize)> {
    let mut sum_f = 0.0_f64;
    let mut sum_m = 0.0_f64;
    let mut sum_ff = 0.0_f64;
    let mut sum_mm = 0.0_f64;
    let mut sum_fm = 0.0_f64;
    let mut count = 0usize;

    for &(p_fixed, f_val) in fixed_samples {
        let p_moving = tf.transform_lps(p_fixed);
        let vox = moving_geom.lps_to_continuous_voxel(p_moving);
        let Some(m_val) = sample_trilinear_array3(moving, vox) else {
            continue;
        };
        sum_f += f_val;
        sum_m += m_val;
        sum_ff += f_val * f_val;
        sum_mm += m_val * m_val;
        sum_fm += f_val * m_val;
        count += 1;
    }

    if count < min_overlap {
        return None;
    }
    let n = count as f64;
    let var_f = sum_ff - (sum_f * sum_f) / n;
    let var_m = sum_mm - (sum_m * sum_m) / n;
    let denom = (var_f * var_m).sqrt();
    if !denom.is_finite() || denom <= 1e-12 {
        return None;
    }
    let cov = sum_fm - (sum_f * sum_m) / n;
    let ncc = (cov / denom).clamp(-1.0, 1.0);
    ncc.is_finite().then_some((ncc, count))
}

/// Output of projecting a high-resolution DESS cartilage label map onto the MAPSS voxel grid.
#[derive(Debug, Clone)]
pub struct ProjectionSummary {
    /// Projected cartilage labels on the MAPSS grid `(columns, rows, slices)`.
    pub labels: Array3<u16>,
    /// Per-axis odd sub-voxel supersampling factors `[col, row, slice]` derived from the target-to-
    /// source Jacobian column norms (`ceil(8 * ||J_axis||)` forced odd in `9..=15`) used for
    /// non-axis-aligned oblique boundary voxels (axis/permutation-aligned voxels use exact
    /// analytical 3D box intersection).
    pub supersample_factors: [usize; 3],
    /// Count of positive (`> 0`) cartilage voxels on the target MAPSS grid.
    pub positive_voxels: usize,
}

/// Project `source_labels` (on `source_geom`, e.g. thin-slice DESS) onto `target_geom` (e.g. thick-
/// slice MAPSS T1rho) via physical LPS identity coordinates (`FrameOfReferenceUID` must match).
///
/// # Errors
/// Returns [`QibaError::DimensionMismatch`], [`QibaError::FrameOfReferenceMismatch`], or
/// [`QibaError::InvalidAlignment`].
pub fn project_labels_for_identity(
    source_labels: &Array3<u16>,
    source_geom: &StackGeometry,
    target_geom: &StackGeometry,
) -> Result<ProjectionSummary> {
    project_labels_with_transform(source_labels, source_geom, target_geom, None)
}

/// Project `source_labels` (on `source_geom`, e.g. thin-slice DESS) onto `target_geom` (e.g. thick-
/// slice MAPSS T1rho) via physical LPS coordinates, optionally applying a 6-DOF [`RigidTransform3D`]
/// (`target LPS -> source LPS`).
///
/// When `rigid` is `None`, enforces matching `FrameOfReferenceUID`. When `rigid` is `Some(_)`,
/// differing `FrameOfReferenceUID`s are permitted and the rigid rotation is composed into the
/// target-to-source Jacobian so sub-voxel supersampling and boundary voting stay exact.
///
/// # Errors
/// Returns [`QibaError::DimensionMismatch`], [`QibaError::FrameOfReferenceMismatch`], or
/// [`QibaError::InvalidAlignment`].
pub fn project_labels_with_transform(
    source_labels: &Array3<u16>,
    source_geom: &StackGeometry,
    target_geom: &StackGeometry,
    rigid: Option<&RigidTransform3D>,
) -> Result<ProjectionSummary> {
    if source_labels.dim() != source_geom.shape() {
        return Err(QibaError::DimensionMismatch {
            reason: format!(
                "source label shape {:?} does not match DESS geometry {:?}",
                source_labels.dim(),
                source_geom.shape()
            ),
        });
    }
    if rigid.is_none() && source_geom.frame_of_reference_uid != target_geom.frame_of_reference_uid {
        return Err(QibaError::FrameOfReferenceMismatch {
            dess: source_geom.frame_of_reference_uid.clone(),
            mapss: target_geom.frame_of_reference_uid.clone(),
        });
    }

    let jacobian = target_to_source_jacobian(source_geom, target_geom, rigid);
    let axis_aligned = is_axis_or_permutation_aligned(&jacobian);
    let [sub_col, sub_row, sub_slc] = jacobian_supersample_factors(&jacobian)?;
    let total_sub = sub_col * sub_row * sub_slc;
    let col_offsets = subvoxel_offsets(sub_col);
    let row_offsets = subvoxel_offsets(sub_row);
    let slc_offsets = subvoxel_offsets(sub_slc);

    let (src_nx, src_ny, src_nz) = source_labels.dim();
    let (tgt_nx, tgt_ny, tgt_nz) = target_geom.shape();
    let mut out = Array3::<u16>::zeros((tgt_nx, tgt_ny, tgt_nz));
    let mut positive_voxels = 0usize;
    let mut counts: BTreeMap<u16, usize> = BTreeMap::new();
    let mut frac_volumes: BTreeMap<u16, f64> = BTreeMap::new();

    for tk in 0..tgt_nz {
        for tr in 0..tgt_ny {
            for tc in 0..tgt_nx {
                let bounds =
                    target_voxel_source_bounds(source_geom, target_geom, rigid, tc, tr, tk);
                if let Some(fast_label) = fast_classify_from_bounds(source_labels, &bounds) {
                    if fast_label > 0 {
                        out[[tc, tr, tk]] = fast_label;
                        positive_voxels += 1;
                    }
                    continue;
                }

                let winner = if axis_aligned {
                    exact_axis_aligned_overlap_vote(source_labels, &bounds, &mut frac_volumes)
                } else {
                    counts.clear();
                    for &dk in &slc_offsets {
                        for &dr in &row_offsets {
                            for &dc in &col_offsets {
                                let tgt_lps = target_geom.continuous_voxel_to_lps(
                                    tc as f64 + dc,
                                    tr as f64 + dr,
                                    tk as f64 + dk,
                                );
                                let src_lps = match rigid {
                                    Some(tf) => tf.transform_lps(tgt_lps),
                                    None => tgt_lps,
                                };
                                let sv = source_geom.lps_to_continuous_voxel(src_lps);
                                let sc = sv[0].round();
                                let sr = sv[1].round();
                                let sk = sv[2].round();
                                if sc < 0.0 || sr < 0.0 || sk < 0.0 {
                                    continue;
                                }
                                let (scu, sru, sku) = (sc as usize, sr as usize, sk as usize);
                                if scu >= src_nx || sru >= src_ny || sku >= src_nz {
                                    continue;
                                }
                                let lbl = source_labels[[scu, sru, sku]];
                                if lbl > 0 {
                                    *counts.entry(lbl).or_insert(0) += 1;
                                }
                            }
                        }
                    }

                    // Single unambiguous voting rule: positive label must occupy >= 50% of sub-voxels
                    // (deterministic tie-break by smallest label ID if two labels hit exact 50%).
                    counts
                        .iter()
                        .filter(|(_, &cnt)| cnt * 2 >= total_sub)
                        .max_by(|(la, ca), (lb, cb)| ca.cmp(cb).then_with(|| lb.cmp(la)))
                        .map(|(&lbl, _)| lbl)
                        .unwrap_or(0)
                };

                if winner > 0 {
                    out[[tc, tr, tk]] = winner;
                    positive_voxels += 1;
                }
            }
        }
    }

    Ok(ProjectionSummary {
        labels: out,
        supersample_factors: [sub_col, sub_row, sub_slc],
        positive_voxels,
    })
}

struct SourceBounds {
    min_s: [f64; 3],
    max_s: [f64; 3],
}

fn target_voxel_source_bounds(
    source_geom: &StackGeometry,
    target_geom: &StackGeometry,
    rigid: Option<&RigidTransform3D>,
    tc: usize,
    tr: usize,
    tk: usize,
) -> SourceBounds {
    let mut min_s = [f64::INFINITY; 3];
    let mut max_s = [f64::NEG_INFINITY; 3];
    for dc in [-0.5_f64, 0.5] {
        for dr in [-0.5_f64, 0.5] {
            for dk in [-0.5_f64, 0.5] {
                let tgt_lps = target_geom.continuous_voxel_to_lps(
                    tc as f64 + dc,
                    tr as f64 + dr,
                    tk as f64 + dk,
                );
                let src_lps = match rigid {
                    Some(tf) => tf.transform_lps(tgt_lps),
                    None => tgt_lps,
                };
                let sv = source_geom.lps_to_continuous_voxel(src_lps);
                for axis in 0..3 {
                    min_s[axis] = min_s[axis].min(sv[axis]);
                    max_s[axis] = max_s[axis].max(sv[axis]);
                }
            }
        }
    }
    SourceBounds { min_s, max_s }
}

/// Fast exact classification of a target voxel from its projected 8-corner source bounding box:
/// - Returns `Some(0)` if the bounding box contains no positive source labels.
/// - Returns `Some(L)` if the target voxel lies completely inside the source volume and every
///   source voxel in its bounding box carries the exact same positive label `L`.
/// - Returns `None` for boundary/mixed voxels requiring exact overlap or sub-voxel quadrature.
fn fast_classify_from_bounds(source_labels: &Array3<u16>, bounds: &SourceBounds) -> Option<u16> {
    let (src_nx, src_ny, src_nz) = source_labels.dim();
    let dims = [src_nx, src_ny, src_nz];
    let completely_inside =
        (0..3).all(|a| bounds.min_s[a] >= -0.5 && bounds.max_s[a] <= (dims[a] as f64) - 0.5);

    let lo_c = (bounds.min_s[0].floor() as isize - 1).max(0) as usize;
    let hi_c = (bounds.max_s[0].ceil() as isize + 1).min(src_nx as isize - 1);
    let lo_r = (bounds.min_s[1].floor() as isize - 1).max(0) as usize;
    let hi_r = (bounds.max_s[1].ceil() as isize + 1).min(src_ny as isize - 1);
    let lo_k = (bounds.min_s[2].floor() as isize - 1).max(0) as usize;
    let hi_k = (bounds.max_s[2].ceil() as isize + 1).min(src_nz as isize - 1);

    if hi_c < lo_c as isize || hi_r < lo_r as isize || hi_k < lo_k as isize {
        return Some(0);
    }

    let mut seen_label: Option<u16> = None;
    let mut any_zero = false;
    for sk in lo_k..=(hi_k as usize) {
        for sr in lo_r..=(hi_r as usize) {
            for sc in lo_c..=(hi_c as usize) {
                let lbl = source_labels[[sc, sr, sk]];
                if lbl == 0 {
                    any_zero = true;
                } else {
                    match seen_label {
                        None => seen_label = Some(lbl),
                        Some(prev) if prev == lbl => {}
                        Some(_) => return None,
                    }
                }
            }
        }
    }

    match seen_label {
        None => Some(0),
        Some(lbl) if completely_inside && !any_zero => Some(lbl),
        Some(_) => None,
    }
}

/// Exact analytical 3D box-intersection occupancy vote for axis-aligned or permutation-aligned
/// target/source grids (zero quadrature error at the 50% coverage cutoff).
fn exact_axis_aligned_overlap_vote(
    source_labels: &Array3<u16>,
    bounds: &SourceBounds,
    volumes: &mut BTreeMap<u16, f64>,
) -> u16 {
    volumes.clear();
    let total_vol = (bounds.max_s[0] - bounds.min_s[0])
        * (bounds.max_s[1] - bounds.min_s[1])
        * (bounds.max_s[2] - bounds.min_s[2]);
    if !total_vol.is_finite() || total_vol <= 0.0 {
        return 0;
    }

    let (src_nx, src_ny, src_nz) = source_labels.dim();
    let lo_c = (bounds.min_s[0] + 0.5).floor().max(0.0) as usize;
    let hi_c = ((bounds.max_s[0] + 0.5).ceil() as isize - 1).min(src_nx as isize - 1);
    let lo_r = (bounds.min_s[1] + 0.5).floor().max(0.0) as usize;
    let hi_r = ((bounds.max_s[1] + 0.5).ceil() as isize - 1).min(src_ny as isize - 1);
    let lo_k = (bounds.min_s[2] + 0.5).floor().max(0.0) as usize;
    let hi_k = ((bounds.max_s[2] + 0.5).ceil() as isize - 1).min(src_nz as isize - 1);

    if hi_c < lo_c as isize || hi_r < lo_r as isize || hi_k < lo_k as isize {
        return 0;
    }

    for sk in lo_k..=(hi_k as usize) {
        let ov_k =
            (bounds.max_s[2].min(sk as f64 + 0.5) - bounds.min_s[2].max(sk as f64 - 0.5)).max(0.0);
        if ov_k <= 0.0 {
            continue;
        }
        for sr in lo_r..=(hi_r as usize) {
            let ov_r = (bounds.max_s[1].min(sr as f64 + 0.5)
                - bounds.min_s[1].max(sr as f64 - 0.5))
            .max(0.0);
            if ov_r <= 0.0 {
                continue;
            }
            for sc in lo_c..=(hi_c as usize) {
                let lbl = source_labels[[sc, sr, sk]];
                if lbl == 0 {
                    continue;
                }
                let ov_c = (bounds.max_s[0].min(sc as f64 + 0.5)
                    - bounds.min_s[0].max(sc as f64 - 0.5))
                .max(0.0);
                if ov_c > 0.0 {
                    *volumes.entry(lbl).or_insert(0.0) += ov_c * ov_r * ov_k;
                }
            }
        }
    }

    let threshold = total_vol * (0.5 - 1e-12);
    volumes
        .iter()
        .filter(|(_, &vol)| vol >= threshold)
        .max_by(|(la, va), (lb, vb)| va.total_cmp(vb).then_with(|| lb.cmp(la)))
        .map(|(&lbl, _)| lbl)
        .unwrap_or(0)
}

fn target_to_source_jacobian(
    source_geom: &StackGeometry,
    target_geom: &StackGeometry,
    rigid: Option<&RigidTransform3D>,
) -> [[f64; 3]; 3] {
    let inv_src = source_geom.inv_lps_affine();
    let tgt = target_geom.lps_affine();
    let r = rigid.map_or(
        [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
        RigidTransform3D::rotation_matrix,
    );
    let rt: [[f64; 3]; 3] = std::array::from_fn(|row| {
        std::array::from_fn(|col| (0..3).map(|m| r[row][m] * tgt[m][col]).sum::<f64>())
    });
    std::array::from_fn(|src_axis| {
        std::array::from_fn(|tgt_axis| {
            (0..3)
                .map(|k| inv_src[src_axis][k] * rt[k][tgt_axis])
                .sum::<f64>()
        })
    })
}

/// Returns `true` when every column of `jacobian` has exactly one dominant non-zero entry (i.e.
/// the target grid axes are parallel/anti-parallel to source grid axes, including 90-degree
/// axis permutations such as axial-to-sagittal).
fn is_axis_or_permutation_aligned(jacobian: &[[f64; 3]; 3]) -> bool {
    let mut used_src_axes = [false; 3];
    for tgt_axis in 0..3 {
        let mut max_abs = 0.0_f64;
        let mut max_row = 0usize;
        let mut sum_abs = 0.0_f64;
        for (src_axis, row) in jacobian.iter().enumerate() {
            let v = row[tgt_axis].abs();
            sum_abs += v;
            if v > max_abs {
                max_abs = v;
                max_row = src_axis;
            }
        }
        if max_abs <= 0.0 || (sum_abs - max_abs) > max_abs * AXIS_ALIGNED_TOLERANCE {
            return false;
        }
        if used_src_axes[max_row] {
            return false;
        }
        used_src_axes[max_row] = true;
    }
    true
}

/// Compute per-axis sub-voxel supersampling factors from the 3x3 target-to-source Jacobian
/// `J = inv(source_lps_affine) * target_lps_affine` so cross-axis resolution ratios on oblique
/// stacks are captured accurately.
fn jacobian_supersample_factors(jacobian: &[[f64; 3]; 3]) -> Result<[usize; 3]> {
    let mut factors = [MIN_SUPERSAMPLE_FACTOR; 3];
    for (tgt_axis, factor_slot) in factors.iter_mut().enumerate() {
        let sq_norm: f64 = jacobian.iter().map(|row| row[tgt_axis].powi(2)).sum();
        let span = sq_norm.sqrt();
        if !span.is_finite() || span <= 0.0 {
            return Err(QibaError::InvalidAlignment {
                reason: format!(
                    "degenerate Jacobian column norm ({span}) on target axis {tgt_axis}"
                ),
            });
        }
        let raw = ((span * BOUNDARY_OVERSAMPLE_MULTIPLIER).ceil() as usize)
            .clamp(MIN_SUPERSAMPLE_FACTOR, MAX_SUPERSAMPLE_FACTOR);
        *factor_slot = if raw.is_multiple_of(2) {
            (raw + 1).min(MAX_SUPERSAMPLE_FACTOR)
        } else {
            raw
        };
    }
    Ok(factors)
}

fn subvoxel_offsets(n: usize) -> Vec<f64> {
    (0..n)
        .map(|i| ((i as f64) + 0.5) / (n as f64) - 0.5)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestStackSpec<'a> {
        for_uid: &'a str,
        cols: usize,
        rows: usize,
        pixel_mm: f64,
        origin_xy: [f64; 2],
        iop: [f64; 6],
        slice_origins: &'a [[f64; 3]],
        thickness_mm: f64,
    }

    fn make_oriented_geom(spec: TestStackSpec<'_>) -> StackGeometry {
        let p0 = [
            spec.slice_origins[0][0] + spec.origin_xy[0],
            spec.slice_origins[0][1] + spec.origin_xy[1],
            spec.slice_origins[0][2],
        ];
        let step = if spec.slice_origins.len() >= 2 {
            let n = (spec.slice_origins.len() - 1) as f64;
            let last = spec.slice_origins[spec.slice_origins.len() - 1];
            let first = spec.slice_origins[0];
            [
                (last[0] - first[0]) / n,
                (last[1] - first[1]) / n,
                (last[2] - first[2]) / n,
            ]
        } else {
            let r = [spec.iop[0], spec.iop[1], spec.iop[2]];
            let c = [spec.iop[3], spec.iop[4], spec.iop[5]];
            let n = [
                r[1] * c[2] - r[2] * c[1],
                r[2] * c[0] - r[0] * c[2],
                r[0] * c[1] - r[1] * c[0],
            ];
            [
                n[0] * spec.thickness_mm,
                n[1] * spec.thickness_mm,
                n[2] * spec.thickness_mm,
            ]
        };
        let lps_affine = [
            [
                spec.iop[0] * spec.pixel_mm,
                spec.iop[3] * spec.pixel_mm,
                step[0],
                p0[0],
            ],
            [
                spec.iop[1] * spec.pixel_mm,
                spec.iop[4] * spec.pixel_mm,
                step[1],
                p0[1],
            ],
            [
                spec.iop[2] * spec.pixel_mm,
                spec.iop[5] * spec.pixel_mm,
                step[2],
                p0[2],
            ],
            [0.0, 0.0, 0.0, 1.0],
        ];
        StackGeometry::from_lps_affine(
            (spec.cols, spec.rows, spec.slice_origins.len()),
            lps_affine,
            spec.for_uid.to_string(),
        )
        .unwrap()
    }

    fn make_geom(
        for_uid: &str,
        cols: usize,
        rows: usize,
        pixel_mm: f64,
        slice_zs: &[f64],
        thickness_mm: f64,
    ) -> StackGeometry {
        let origins: Vec<[f64; 3]> = slice_zs.iter().map(|&z| [0.0, 0.0, z]).collect();
        make_oriented_geom(TestStackSpec {
            for_uid,
            cols,
            rows,
            pixel_mm,
            origin_xy: [0.0, 0.0],
            iop: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
            slice_origins: &origins,
            thickness_mm,
        })
    }

    #[test]
    fn supersamples_thin_dess_into_thick_mapss_with_half_coverage_threshold() {
        // Thin DESS: 0.5 mm in-plane, 0.75 mm slices.
        let dess_zs: Vec<f64> = (0..8).map(|i| i as f64 * 0.75).collect();
        let dess_geom = make_geom("2.25.999", 8, 8, 0.5, &dess_zs, 0.75);
        // Thick MAPSS: 1.0 mm in-plane, 3.0 mm slice step.
        let mapss_geom = make_geom("2.25.999", 4, 4, 1.0, &[1.125, 4.125], 3.0);

        let mut dess_labels = Array3::<u16>::zeros((8, 8, 8));
        // Fill full MAPSS voxel (col=1, row=1, slice=0) with label 1 (100% coverage -> label 1).
        for k in 0..4 {
            for r in 1..4 {
                for c in 1..4 {
                    dess_labels[[c, r, k]] = 1;
                }
            }
        }
        // Only fill 1 thin slice at MAPSS voxel (col=3, row=3, slice=1) -> 25% coverage -> 0.
        dess_labels[[6, 6, 4]] = 2;

        let proj = project_labels_for_identity(&dess_labels, &dess_geom, &mapss_geom).unwrap();
        assert_eq!(proj.supersample_factors, [15, 15, 15]);
        assert_eq!(proj.labels[[1, 1, 0]], 1);
        assert_eq!(proj.labels[[3, 3, 1]], 0);
    }

    #[test]
    fn translated_grid_rejects_37_and_38_percent_overlap_and_accepts_above_50_percent() {
        // Source: 1 mm isotropic cells at x = 0, 1, 2; label 1 only at (0, 0, 0) covering x in [-0.5, 0.5].
        let src_geom = make_geom("2.25.777", 3, 2, 1.0, &[0.0, 1.0], 1.0);
        let mut src_labels = Array3::<u16>::zeros((3, 2, 2));
        src_labels[[0, 0, 0]] = 1;
        src_labels[[0, 1, 0]] = 1;

        // Equal 1 mm grid shifted to x = 0.62 -> spans [0.12, 1.12], overlapping [-0.5, 0.5]
        // by exactly 0.38 / 1.0 = 38% (< 50%) -> MUST be rejected (0).
        let tgt_38 = make_oriented_geom(TestStackSpec {
            for_uid: "2.25.777",
            cols: 2,
            rows: 1,
            pixel_mm: 1.0,
            origin_xy: [0.62, 0.0],
            iop: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
            slice_origins: &[[0.0, 0.0, 0.0], [0.0, 0.0, 1.0]],
            thickness_mm: 1.0,
        });
        let proj_38 = project_labels_for_identity(&src_labels, &src_geom, &tgt_38).unwrap();
        assert_eq!(proj_38.labels[[0, 0, 0]], 0);

        // Equal 1 mm grid shifted to x = 0.49 -> spans [-0.01, 0.99], overlapping [-0.5, 0.5]
        // by 0.51 / 1.0 = 51% (>= 50%) -> MUST be accepted (1).
        let tgt_51 = make_oriented_geom(TestStackSpec {
            for_uid: "2.25.777",
            cols: 2,
            rows: 1,
            pixel_mm: 1.0,
            origin_xy: [0.49, 0.0],
            iop: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
            slice_origins: &[[0.0, 0.0, 0.0], [0.0, 0.0, 1.0]],
            thickness_mm: 1.0,
        });
        let proj_51 = project_labels_for_identity(&src_labels, &src_geom, &tgt_51).unwrap();
        assert_eq!(proj_51.labels[[0, 0, 0]], 1);

        // Target cell width = 2 mm centered at x = 0.76 -> spans [-0.24, 1.76], overlapping source
        // cell [-0.5, 0.5] by 0.74 / 2.0 = 37% (< 50%) -> MUST be rejected (0).
        let tgt_37 = make_oriented_geom(TestStackSpec {
            for_uid: "2.25.777",
            cols: 2,
            rows: 1,
            pixel_mm: 2.0,
            origin_xy: [0.76, 0.5],
            iop: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
            slice_origins: &[[0.0, 0.0, 0.0], [0.0, 0.0, 1.0]],
            thickness_mm: 1.0,
        });
        let proj_37 = project_labels_for_identity(&src_labels, &src_geom, &tgt_37).unwrap();
        assert_eq!(proj_37.labels[[0, 0, 0]], 0);

        // Source label across x = 0, 1 ([-0.5, 1.5]) with target 2 mm cell centered at x = 0.25
        // ([-0.75, 1.25]) -> overlap = 1.75 / 2.0 = 87.5% -> MUST be accepted (1).
        src_labels[[1, 0, 0]] = 1;
        src_labels[[1, 1, 0]] = 1;
        let tgt_hi = make_oriented_geom(TestStackSpec {
            for_uid: "2.25.777",
            cols: 2,
            rows: 1,
            pixel_mm: 2.0,
            origin_xy: [0.25, 0.5],
            iop: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
            slice_origins: &[[0.0, 0.0, 0.0], [0.0, 0.0, 1.0]],
            thickness_mm: 1.0,
        });
        let proj_hi = project_labels_for_identity(&src_labels, &src_geom, &tgt_hi).unwrap();
        assert_eq!(proj_hi.labels[[0, 0, 0]], 1);
    }

    #[test]
    fn oblique_cross_axis_grid_computes_jacobian_supersampling_and_classifies_accurately() {
        // Source: axial stack with coarse in-plane 2.0 mm and fine Z slices every 0.5 mm.
        let src_zs: Vec<f64> = (0..8).map(|i| i as f64 * 0.5).collect();
        let src_geom = make_geom("2.25.888", 4, 4, 2.0, &src_zs, 0.5);
        // Target: orthogonal (sagittal-like) orientation whose column axis runs along source Z
        // (cross-axis ratio = 2.0 / 0.5 = 4.0 even though nominal pixel spacing is 2.0 vs 2.0!).
        // slice_normal = [0,0,1] x [0,1,0] = [-1,0,0], so x=2 -> x=0 ascends along slice_normal.
        let tgt_geom = make_oriented_geom(TestStackSpec {
            for_uid: "2.25.888",
            cols: 2,
            rows: 2,
            pixel_mm: 2.0,
            origin_xy: [0.0, 0.0],
            iop: [0.0, 0.0, 1.0, 0.0, 1.0, 0.0],
            slice_origins: &[[2.0, 0.0, 0.75], [0.0, 0.0, 0.75]],
            thickness_mm: 2.0,
        });
        let mut src_labels = Array3::<u16>::zeros((4, 4, 8));
        // Label 1 occupies z = 0.0, 0.5, 1.0 (3 thin slices = 1.5 mm out of target col span 2.0 mm = 75%).
        for k in 0..3 {
            for r in 0..2 {
                src_labels[[0, r, k]] = 1;
            }
        }
        // Label 2 occupies only 1 thin slice at x=2.0 (z = 0.0 -> 0.5 mm out of 2.0 mm = 25% -> 0).
        for r in 0..2 {
            src_labels[[1, r, 0]] = 2;
        }

        let proj = project_labels_for_identity(&src_labels, &src_geom, &tgt_geom).unwrap();
        // Target col axis spans 4 source Z voxels -> Jacobian supersampling caps at odd max 15.
        assert_eq!(proj.supersample_factors[0], 15);
        // Target slice 1 sits at x=0, z in [-0.25, 1.75] (75% label 1) -> accepted as 1.
        assert_eq!(proj.labels[[0, 0, 1]], 1);
        // Target slice 0 sits at x=2, z in [-0.25, 1.75] (25% label 2) -> rejected as 0.
        assert_eq!(proj.labels[[0, 0, 0]], 0);
    }

    #[test]
    fn tilted_oblique_grid_uses_odd_supersampling_and_classifies_rotated_boundary() {
        // 30-degree in-plane rotation with 1.2x spacing ratio (ceil(1.2*8)=10 -> forced odd 11).
        let src_geom = make_geom("2.25.889", 6, 6, 1.0, &[0.0, 1.0], 1.0);
        let mut src_labels = Array3::<u16>::zeros((6, 6, 2));
        // Solid 3x3 block of label 1 over x in [0..=2], y in [0..=2], z=0.
        for r in 0..3 {
            for c in 0..3 {
                src_labels[[c, r, 0]] = 1;
            }
        }
        let cos30 = 30.0_f64.to_radians().cos();
        let sin30 = 30.0_f64.to_radians().sin();
        let tgt_geom = make_oriented_geom(TestStackSpec {
            for_uid: "2.25.889",
            cols: 4,
            rows: 4,
            pixel_mm: 1.2,
            origin_xy: [1.0, 1.0],
            iop: [cos30, sin30, 0.0, -sin30, cos30, 0.0],
            slice_origins: &[[0.0, 0.0, 0.0], [0.0, 0.0, 1.0]],
            thickness_mm: 1.0,
        });
        let proj = project_labels_for_identity(&src_labels, &src_geom, &tgt_geom).unwrap();
        assert!(proj
            .supersample_factors
            .iter()
            .all(|&f| f >= 9 && f % 2 == 1));
        assert_eq!(proj.supersample_factors[0], 11);
        // Voxel (0, 0, 0) centered at (1, 1, 0) is strictly inside the 3x3 block -> label 1.
        assert_eq!(proj.labels[[0, 0, 0]], 1);
        // Voxel (3, 3, 0) is well outside the block -> label 0.
        assert_eq!(proj.labels[[3, 3, 0]], 0);

        // Even a tiny 5e-5 rad tilt must NOT trigger the axis-aligned box shortcut.
        let eps = 5e-5_f64;
        let tiny_tilt = make_oriented_geom(TestStackSpec {
            for_uid: "2.25.889",
            cols: 2,
            rows: 2,
            pixel_mm: 1.0,
            origin_xy: [0.0, 0.0],
            iop: [eps.cos(), eps.sin(), 0.0, -eps.sin(), eps.cos(), 0.0],
            slice_origins: &[[0.0, 0.0, 0.0], [0.0, 0.0, 1.0]],
            thickness_mm: 1.0,
        });
        let j = target_to_source_jacobian(&src_geom, &tiny_tilt, None);
        assert!(!is_axis_or_permutation_aligned(&j));
    }

    #[test]
    fn rejects_mismatched_frame_of_reference_uid() {
        let dess = make_geom("2.25.100", 4, 4, 0.5, &[0.0, 1.0], 1.0);
        let mapss = make_geom("2.25.200", 4, 4, 0.5, &[0.0, 1.0], 1.0);
        let labels = Array3::<u16>::zeros((4, 4, 2));
        let err = project_labels_for_identity(&labels, &dess, &mapss).unwrap_err();
        assert!(matches!(err, QibaError::FrameOfReferenceMismatch { .. }));
    }

    #[test]
    fn rigid_registration_recovers_translation_and_rotation_across_distinct_fors() {
        // Synthetic asymmetric multi-lobe knee-like intensity volume in LPS coordinates.
        let dess_z: Vec<f64> = (0..16).map(|k| k as f64 * 1.5).collect();
        let mapss_z: Vec<f64> = (0..8).map(|k| 1.5 + k as f64 * 3.0).collect();
        let dess_geom = make_geom("2.25.300", 24, 24, 1.0, &dess_z, 1.5);
        let mapss_geom = make_geom("2.25.400", 24, 24, 1.0, &mapss_z, 3.0);

        let eval_anatomy = |p: [f64; 3]| -> f32 {
            let d1 = ((p[0] - 11.0) / 5.5).powi(2)
                + ((p[1] - 10.0) / 4.5).powi(2)
                + ((p[2] - 11.0) / 6.0).powi(2);
            let d2 = ((p[0] - 15.0) / 3.0).powi(2)
                + ((p[1] - 14.5) / 2.5).powi(2)
                + ((p[2] - 13.5) / 3.5).powi(2);
            let g1 = (-d1 * 1.8).exp() * 900.0;
            let g2 = (-d2 * 2.5).exp() * 550.0;
            (g1 + g2) as f32
        };

        let true_tf = RigidTransform3D {
            translation_mm: [3.2, -2.4, 1.8],
            rotation_deg: [0.0, 0.0, 4.0],
            center_lps: [11.5, 11.5, 12.0],
        };

        let dess_data = Array3::from_shape_fn(dess_geom.shape(), |(c, r, k)| {
            let p = dess_geom.continuous_voxel_to_lps(c as f64, r as f64, k as f64);
            eval_anatomy(p)
        });
        let mapss_data = Array3::from_shape_fn(mapss_geom.shape(), |(c, r, k)| {
            let p_tgt = mapss_geom.continuous_voxel_to_lps(c as f64, r as f64, k as f64);
            let p_src = true_tf.transform_lps(p_tgt);
            eval_anatomy(p_src)
        });

        let dess_vol = SingleVolume {
            geometry: dess_geom.clone(),
            data: dess_data,
            reference_slice_paths: Vec::new(),
            reference_frame_indices: Vec::new(),
            echo_count: 2,
        };
        let report = estimate_rigid_dess_to_mapss(
            &dess_vol,
            &mapss_data,
            &mapss_geom,
            &RigidRegistrationConfig::default(),
        )
        .unwrap();

        assert!(
            report.ncc_after > 0.98 && report.ncc_after > report.ncc_before + 0.15,
            "expected rigid registration to converge near NCC=1.0, got before={:.4} after={:.4}",
            report.ncc_before,
            report.ncc_after
        );
        // Verify point mapping accuracy at a landmark near the center is within 0.5 mm.
        let probe = [14.0, 13.0, 12.0];
        let expected_src = true_tf.transform_lps(probe);
        let recovered_src = report.transform.transform_lps(probe);
        let err_mm = ((expected_src[0] - recovered_src[0]).powi(2)
            + (expected_src[1] - recovered_src[1]).powi(2)
            + (expected_src[2] - recovered_src[2]).powi(2))
        .sqrt();
        assert!(
            err_mm < 0.5,
            "recovered rigid transform point error {err_mm:.3} mm exceeds 0.5 mm"
        );

        // Project a DESS label block using the recovered transform across distinct FoR UIDs.
        let dess_labels = Array3::from_shape_fn(dess_geom.shape(), |(c, r, k)| {
            let p = dess_geom.continuous_voxel_to_lps(c as f64, r as f64, k as f64);
            let d2 = ((p[0] - 15.0) / 3.0).powi(2)
                + ((p[1] - 14.5) / 2.5).powi(2)
                + ((p[2] - 13.5) / 3.5).powi(2);
            u16::from(d2 <= 1.0)
        });
        let proj = project_labels_with_transform(
            &dess_labels,
            &dess_geom,
            &mapss_geom,
            Some(&report.transform),
        )
        .unwrap();
        assert!(proj.positive_voxels > 0);
    }

    #[test]
    fn rigid_registration_fails_closed_on_uncorrelated_constant_or_non_overlapping_volumes() {
        let dess_z: Vec<f64> = (0..6).map(|k| k as f64 * 1.0).collect();
        let far_z: Vec<f64> = (0..6).map(|k| 500.0 + k as f64 * 1.0).collect();
        let dess_geom = make_geom("2.25.500", 8, 8, 1.0, &dess_z, 1.0);
        let far_geom = make_geom("2.25.501", 8, 8, 1.0, &far_z, 1.0);
        let dess_vol = SingleVolume {
            geometry: dess_geom,
            data: Array3::from_elem((8, 8, 6), 100.0_f32),
            reference_slice_paths: Vec::new(),
            reference_frame_indices: Vec::new(),
            echo_count: 1,
        };
        let far_data = Array3::from_elem((8, 8, 6), 100.0_f32);
        let err = estimate_rigid_dess_to_mapss(
            &dess_vol,
            &far_data,
            &far_geom,
            &RigidRegistrationConfig::default(),
        )
        .unwrap_err();
        assert!(matches!(err, QibaError::InvalidAlignment { .. }));
    }

    #[test]
    fn rigid_registration_rejects_high_ncc_sliver_overlap() {
        // Place MAPSS so even at maximum allowed translation (5 mm), only a ~15% edge sliver of
        // MAPSS foreground overlaps DESS with perfect linear correlation (NCC = 1.0).
        let dess_z: Vec<f64> = (0..10).map(|k| k as f64 * 1.0).collect();
        let dess_geom = make_geom("2.25.600", 20, 20, 1.0, &dess_z, 1.0);
        let mapss_origins: Vec<[f64; 3]> = (0..10).map(|k| [22.0, 0.0, k as f64]).collect();
        let mapss_geom = make_oriented_geom(TestStackSpec {
            for_uid: "2.25.601",
            cols: 20,
            rows: 20,
            pixel_mm: 1.0,
            origin_xy: [0.0, 0.0],
            iop: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
            slice_origins: &mapss_origins,
            thickness_mm: 1.0,
        });
        let dess_data = Array3::from_shape_fn((20, 20, 10), |(c, r, k)| {
            100.0 + (c as f32) * 10.0 + (r as f32) * 5.0 + (k as f32) * 3.0
        });
        let mapss_data = Array3::from_shape_fn((20, 20, 10), |(c, r, k)| {
            100.0 + (c as f32) * 10.0 + (r as f32) * 5.0 + (k as f32) * 3.0
        });
        let dess_vol = SingleVolume {
            geometry: dess_geom,
            data: dess_data,
            reference_slice_paths: Vec::new(),
            reference_frame_indices: Vec::new(),
            echo_count: 1,
        };
        let cfg = RigidRegistrationConfig {
            max_translation_mm: 5.0,
            max_rotation_deg: 0.0,
            min_ncc: 0.30,
            min_evaluated_voxels: 64,
            min_overlap_fraction: 0.75,
        };
        let err =
            estimate_rigid_dess_to_mapss(&dess_vol, &mapss_data, &mapss_geom, &cfg).unwrap_err();
        assert!(
            matches!(err, QibaError::InvalidAlignment { .. }),
            "expected sliver overlap to be rejected fail-closed, got {err:?}"
        );
    }

    #[test]
    fn rigid_registration_recovers_large_two_axis_shift_with_low_initial_overlap() {
        // Identical 24x24x10 volume displaced by 14 mm along both X and Y (~17% initial overlap):
        // default config (min_overlap_fraction = 0.75) must step across intermediate low-overlap
        // states and converge to full 100% overlap with NCC ~= 1.0.
        let dess_z: Vec<f64> = (0..10).map(|k| k as f64 * 1.0).collect();
        let dess_geom = make_geom("2.25.700", 24, 24, 1.0, &dess_z, 1.0);
        let mapss_origins: Vec<[f64; 3]> = (0..10).map(|k| [14.0, 14.0, k as f64]).collect();
        let mapss_geom = make_oriented_geom(TestStackSpec {
            for_uid: "2.25.701",
            cols: 24,
            rows: 24,
            pixel_mm: 1.0,
            origin_xy: [0.0, 0.0],
            iop: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
            slice_origins: &mapss_origins,
            thickness_mm: 1.0,
        });
        let make_vol = || {
            Array3::from_shape_fn((24, 24, 10), |(c, r, k)| {
                let d1 = ((c as f64 - 10.0) / 5.0).powi(2)
                    + ((r as f64 - 11.0) / 4.5).powi(2)
                    + ((k as f64 - 5.0) / 3.0).powi(2);
                let d2 = ((c as f64 - 16.0) / 3.5).powi(2)
                    + ((r as f64 - 7.0) / 3.0).powi(2)
                    + ((k as f64 - 4.0) / 2.5).powi(2);
                (100.0 + (-d1 * 1.5).exp() * 900.0 + (-d2 * 2.0).exp() * 600.0) as f32
            })
        };
        let dess_vol = SingleVolume {
            geometry: dess_geom,
            data: make_vol(),
            reference_slice_paths: Vec::new(),
            reference_frame_indices: Vec::new(),
            echo_count: 1,
        };
        let mapss_data = make_vol();
        let report = estimate_rigid_dess_to_mapss(
            &dess_vol,
            &mapss_data,
            &mapss_geom,
            &RigidRegistrationConfig::default(),
        )
        .unwrap();
        assert!(
            report.ncc_after > 0.99 && report.overlap_fraction > 0.95,
            "expected full recovery of 14x14mm shift, got ncc={:.4} overlap={:.3} tf={:?}",
            report.ncc_after,
            report.overlap_fraction,
            report.transform
        );
        assert!(
            (report.transform.translation_mm[0] - (-14.0)).abs() < 0.25
                && (report.transform.translation_mm[1] - (-14.0)).abs() < 0.25,
            "expected translation near (-14, -14, 0), got {:?}",
            report.transform.translation_mm
        );
    }
}
