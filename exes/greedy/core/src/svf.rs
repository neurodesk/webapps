use crate::ncc::ncc_gradient_masked;
use crate::nmi::{
    check_mask_grid, corner_gradient, histogram_sample, joint_histogram, mask_bins, masked_pyramid,
    score_gradient_from_histogram,
};
use crate::par::for_each_z;
use crate::reslice::trilinear_scalar;
use crate::{
    Channel, Error, Grid, NiftiImage, Result, VectorField, bin_image, build_pyramid, grids_match,
};

/// The similarity metric of a stationary-velocity registration.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SvfMetric {
    /// Greedy's `-m NMI`.
    Nmi,
    /// Greedy's `-m NCC rxryrz`: the box-window radius in voxels.
    Ncc([usize; 3]),
}

/// The forward and inverse physical-LPS displacement fields of a stationary-velocity registration.
#[derive(Clone, Debug)]
pub struct SvfWarps {
    pub forward: VectorField,
    pub inverse: VectorField,
}

fn sample_voxel(field: &VectorField, voxel: [f64; 3]) -> [f32; 3] {
    let base = voxel.map(f64::floor);
    let fraction = [voxel[0] - base[0], voxel[1] - base[1], voxel[2] - base[2]];
    let one_minus = fraction.map(|f| 1.0 - f);
    let base = base.map(|x| x as isize);
    let dims = field.grid.dims;
    let (wx, wy, wz) = (
        [one_minus[0], fraction[0]],
        [one_minus[1], fraction[1]],
        [one_minus[2], fraction[2]],
    );
    let weight = |dx: usize, dy: usize, dz: usize| wx[dx] * wy[dy] * wz[dz];
    let mut value = [0.0_f64; 3];
    if (0..3).all(|axis| base[axis] >= 0 && base[axis] + 1 < dims[axis] as isize) {
        let origin = base[0] as usize + dims[0] * (base[1] as usize + dims[1] * base[2] as usize);
        let (step_y, step_z) = (dims[0], dims[0] * dims[1]);
        for dz in 0..2 {
            for dy in 0..2 {
                for dx in 0..2 {
                    let sample = field.data[origin + dx + step_y * dy + step_z * dz];
                    let weight = weight(dx, dy, dz);
                    for (value, sample) in value.iter_mut().zip(sample) {
                        *value += sample as f64 * weight;
                    }
                }
            }
        }
        return value.map(|v| v as f32);
    }
    for dz in 0..2_usize {
        for dy in 0..2_usize {
            for dx in 0..2_usize {
                let (x, y, z) = (
                    base[0] + dx as isize,
                    base[1] + dy as isize,
                    base[2] + dz as isize,
                );
                if x < 0
                    || y < 0
                    || z < 0
                    || x >= dims[0] as isize
                    || y >= dims[1] as isize
                    || z >= dims[2] as isize
                {
                    continue;
                }
                let sample = field.data[x as usize + dims[0] * (y as usize + dims[1] * z as usize)];
                let weight = weight(dx, dy, dz);
                for (value, sample) in value.iter_mut().zip(sample) {
                    *value += sample as f64 * weight;
                }
            }
        }
    }
    value.map(|v| v as f32)
}

/// `output = field + field(id + field)`, Greedy's one squaring step.
fn compose_voxel(field: &VectorField, output: &mut [[f32; 3]]) {
    let dims = field.grid.dims;
    for_each_z(output, dims[2], |z, slab| {
        for (row, y) in slab.chunks_exact_mut(dims[0]).zip(0..dims[1]) {
            let line = dims[0] * (y + dims[1] * z);
            for (x, out) in row.iter_mut().enumerate() {
                let current = field.data[line + x];
                let sampled = sample_voxel(
                    field,
                    [
                        x as f64 + current[0] as f64,
                        y as f64 + current[1] as f64,
                        z as f64 + current[2] as f64,
                    ],
                );
                *out = std::array::from_fn(|axis| current[axis] + sampled[axis]);
            }
        }
    });
}

/// Greedy's `vimg_exp`: the stored velocity is already divided by 2^steps
/// (each update is scaled by 1/(2 << steps)), so squaring starts from it
/// directly and the field represents exp(2^steps * v).
pub(crate) fn exp(velocity: &VectorField, steps: usize) -> Result<VectorField> {
    let mut field = velocity.clone();
    let mut scratch = vec![[0.0_f32; 3]; field.data.len()];
    for _ in 0..steps {
        compose_voxel(&field, &mut scratch);
        std::mem::swap(&mut field.data, &mut scratch);
    }
    Ok(field)
}

fn resample_voxel(field: &VectorField, grid: Grid) -> Result<VectorField> {
    let field_from_lps = field.grid.lps_from_voxel.inverse()?;
    let per_slab = grid.dims[0] * grid.dims[1];
    let mut data = vec![[0.0_f32; 3]; grid.dims.iter().product()];
    for_each_z(&mut data, grid.dims[2], |z, slab| {
        for (offset, out) in slab.iter_mut().enumerate() {
            let lps = grid.voxel_to_lps(grid.voxel(z * per_slab + offset));
            *out = sample_voxel(field, field_from_lps.apply(lps));
        }
    });
    Ok(VectorField { grid, data })
}

fn smooth_field(field: &VectorField, sigma_vox: [f64; 3]) -> Result<VectorField> {
    let mut data = vec![[0.0; 3]; field.data.len()];
    for component in 0..3 {
        let values = field.data.iter().map(|v| v[component]).collect::<Vec<_>>();
        let smoothed = crate::gaussian::smooth_data(&values, field.grid.dims, sigma_vox);
        for (target, value) in data.iter_mut().zip(smoothed) {
            target[component] = value;
        }
    }
    Ok(VectorField {
        grid: field.grid.clone(),
        data,
    })
}

fn nmi_gradient(
    fixed: &NiftiImage,
    fixed_bins: &[u8],
    moving: &NiftiImage,
    moving_bins: &[u8],
    moving_mask: Option<&NiftiImage>,
    displacement: &VectorField,
) -> Result<(f64, VectorField)> {
    if !grids_match(&fixed.grid, &displacement.grid, 1e-4) {
        return Err(Error(
            "deformation grid must match the fixed image grid".into(),
        ));
    }
    if let Some(moving_mask) = moving_mask
        && !grids_match(&fixed.grid, &moving_mask.grid, 1e-4)
    {
        return Err(Error(
            "moving mask must be resampled onto the fixed grid".into(),
        ));
    }
    let dims = fixed.grid.dims;
    let position = |x: usize, y: usize, z: usize, index: usize| {
        let shift = displacement.data[index];
        [
            x as f64 + shift[0] as f64,
            y as f64 + shift[1] as f64,
            z as f64 + shift[2] as f64,
        ]
    };
    let (joint, sum) = joint_histogram(fixed_bins, dims, |line, y, z, corners| {
        for x in 0..dims[0] {
            let index = line + x;
            let pos = position(x, y, z, index);
            if moving_mask.is_some_and(|mm| trilinear_scalar(mm, pos) < 0.5) {
                corners(index, ([0; 8], [0.0; 8], [[0.0; 3]; 8]));
            } else {
                corners(
                    index,
                    histogram_sample::<false>(&moving.grid, moving_bins, pos),
                );
            }
        }
    })?;
    let (score, weights) = score_gradient_from_histogram(&joint, sum)?;
    let mut data = vec![[0.0_f32; 3]; fixed.data.len()];
    for_each_z(&mut data, dims[2], |z, slab| {
        for (row, y) in slab.chunks_exact_mut(dims[0]).zip(0..dims[1]) {
            let line = dims[0] * (y + dims[1] * z);
            for (x, out) in row.iter_mut().enumerate() {
                let index = line + x;
                let fixed_bin = fixed_bins[index] as usize;
                if fixed_bin == 0 {
                    continue;
                }
                let pos = position(x, y, z, index);
                if moving_mask.is_some_and(|mm| trilinear_scalar(mm, pos) < 0.5) {
                    continue;
                }
                let (corners, _, derivatives) =
                    histogram_sample::<true>(&moving.grid, moving_bins, pos);
                *out = corner_gradient(&weights, fixed_bin, corners, derivatives).map(|v| v as f32);
            }
        }
    });
    Ok((
        score,
        VectorField {
            grid: fixed.grid.clone(),
            data,
        },
    ))
}

fn voxel_to_lps(warp: VectorField) -> VectorField {
    let linear = warp.grid.lps_from_voxel.0;
    VectorField {
        grid: warp.grid,
        data: warp
            .data
            .into_iter()
            .map(|voxel| {
                std::array::from_fn(|row| {
                    (0..3)
                        .map(|column| linear[row][column] * voxel[column] as f64)
                        .sum::<f64>() as f32
                })
            })
            .collect(),
    }
}

fn lps_to_voxel(field: &VectorField) -> Result<VectorField> {
    let inverse = field.grid.lps_from_voxel.inverse()?.0;
    Ok(VectorField {
        grid: field.grid.clone(),
        data: field
            .data
            .iter()
            .map(|lps| {
                std::array::from_fn(|row| {
                    (0..3)
                        .map(|column| inverse[row][column] * lps[column] as f64)
                        .sum::<f64>() as f32
                })
            })
            .collect(),
    })
}

/// Computes the inverse of a saved physical-LPS displacement field using
/// damped fixed-point iteration in voxel space (`v_{k+1}(x) = -u(x + v_k(x))`).
/// Triggers relaxation whenever the step residual stalls or grows so 2-cycle
/// oscillations (e.g. uniform linear expansion `u(x) = x - c`) converge cleanly.
pub fn invert_warp(field: &VectorField, iterations: usize) -> Result<VectorField> {
    let forward = lps_to_voxel(field)?;
    let dims = forward.grid.dims;
    let mut inverse = VectorField {
        grid: forward.grid.clone(),
        data: forward.data.iter().map(|v| [-v[0], -v[1], -v[2]]).collect(),
    };
    let mut next = vec![[0.0_f32; 3]; inverse.data.len()];
    let mut previous_residual = f64::INFINITY;
    let mut relaxation = 1.0_f32;
    let steps = iterations.max(1);
    for _ in 0..steps {
        for_each_z(&mut next, dims[2], |z, slab| {
            for (row, y) in slab.chunks_exact_mut(dims[0]).zip(0..dims[1]) {
                let line = dims[0] * (y + dims[1] * z);
                for (x, out) in row.iter_mut().enumerate() {
                    let v = inverse.data[line + x];
                    let u = sample_voxel(
                        &forward,
                        [
                            x as f64 + v[0] as f64,
                            y as f64 + v[1] as f64,
                            z as f64 + v[2] as f64,
                        ],
                    );
                    *out = [-u[0], -u[1], -u[2]];
                }
            }
        });
        let residual = inverse
            .data
            .iter()
            .zip(&next)
            .map(|(old, candidate)| {
                let dx = (candidate[0] - old[0]) as f64;
                let dy = (candidate[1] - old[1]) as f64;
                let dz = (candidate[2] - old[2]) as f64;
                (dx * dx + dy * dy + dz * dz).sqrt()
            })
            .fold(0.0_f64, f64::max);
        if residual < 1e-5 {
            std::mem::swap(&mut inverse.data, &mut next);
            break;
        }
        if residual >= 0.99 * previous_residual {
            relaxation = (relaxation * 0.5).max(0.125);
        }
        if relaxation < 1.0 {
            let keep = 1.0 - relaxation;
            for (old, candidate) in inverse.data.iter_mut().zip(&next) {
                for axis in 0..3 {
                    old[axis] = keep * old[axis] + relaxation * candidate[axis];
                }
            }
        } else {
            std::mem::swap(&mut inverse.data, &mut next);
        }
        previous_residual = residual;
    }
    Ok(voxel_to_lps(inverse))
}

fn normalize(field: &mut VectorField, length: f64) {
    let maximum = field
        .data
        .iter()
        .map(|value| {
            (value[0] as f64 * value[0] as f64
                + value[1] as f64 * value[1] as f64
                + value[2] as f64 * value[2] as f64)
                .sqrt()
        })
        .fold(0.0_f64, f64::max);
    if maximum > 0.0 {
        let scale = (length / maximum) as f32;
        for value in &mut field.data {
            for component in value {
                *component *= scale;
            }
        }
    }
}

/// Registers images already expressed on the same fixed grid using Greedy's
/// stationary-velocity update shape: NMI, pre/post smoothing, normalization,
/// and six-step scaling-and-squaring. The returned field is the residual
/// physical-LPS warp for use before the affine in a transform chain.
pub fn register_nmi_svf(
    fixed: NiftiImage,
    moving: NiftiImage,
    iterations: [usize; 3],
    verbose: bool,
    dump: impl FnMut(&str, &VectorField),
) -> Result<VectorField> {
    register_svf(
        fixed,
        moving,
        None,
        SvfMetric::Nmi,
        iterations,
        verbose,
        dump,
    )
}

/// `register_nmi_svf` with Greedy's `-gm`: the NMI metric and its gradient only
/// count fixed voxels inside `mask`; smoothing carries the field beyond it.
pub fn register_nmi_svf_masked(
    fixed: NiftiImage,
    moving: NiftiImage,
    mask: Option<NiftiImage>,
    iterations: [usize; 3],
    verbose: bool,
    dump: impl FnMut(&str, &VectorField),
) -> Result<VectorField> {
    register_svf(
        fixed,
        moving,
        mask,
        SvfMetric::Nmi,
        iterations,
        verbose,
        dump,
    )
}

/// A stationary-velocity registration with either metric. With `-gm`, NMI
/// downsamples the fixed image inside the mask (Greedy's masked downsampling);
/// NCC does not, as in Greedy, and scores only the windows centred where the
/// level's mask is at least 0.5. Greedy scores where it is 1 and keeps the
/// weights, so at coarse levels it drops boundary voxels this keeps
/// (README, `-m NCC`).
pub fn register_svf(
    fixed: NiftiImage,
    moving: NiftiImage,
    mask: Option<NiftiImage>,
    metric: SvfMetric,
    iterations: [usize; 3],
    verbose: bool,
    dump: impl FnMut(&str, &VectorField),
) -> Result<VectorField> {
    let (forward, _) = register_svf_internal(
        vec![Channel {
            fixed,
            moving,
            weight: 1.0,
        }],
        mask,
        None,
        metric,
        iterations,
        verbose,
        false,
        dump,
    )?;
    Ok(forward)
}

/// Single-channel stationary-velocity registration returning both the forward
/// warp (`exp(v, 6)`) and inverse warp (`exp(-v, 6)`).
#[allow(clippy::too_many_arguments)]
pub fn register_svf_with_inverse(
    fixed: NiftiImage,
    moving: NiftiImage,
    fixed_mask: Option<NiftiImage>,
    moving_mask: Option<NiftiImage>,
    metric: SvfMetric,
    iterations: [usize; 3],
    verbose: bool,
    dump: impl FnMut(&str, &VectorField),
) -> Result<SvfWarps> {
    register_svf_multichannel(
        vec![Channel {
            fixed,
            moving,
            weight: 1.0,
        }],
        fixed_mask,
        moving_mask,
        metric,
        iterations,
        verbose,
        dump,
    )
}

/// Multichannel stationary-velocity registration (`-w W -i FIXED MOVING`) with
/// optional fixed (`-gm`) and moving (`-mm`) masks, returning both the forward
/// warp (`exp(v, 6)`) and inverse warp (`exp(-v, 6)`). Every fixed image,
/// moving image, and mask must already lie on the fixed grid.
pub fn register_svf_multichannel(
    channels: Vec<Channel>,
    fixed_mask: Option<NiftiImage>,
    moving_mask: Option<NiftiImage>,
    metric: SvfMetric,
    iterations: [usize; 3],
    verbose: bool,
    dump: impl FnMut(&str, &VectorField),
) -> Result<SvfWarps> {
    let (forward, inverse) = register_svf_internal(
        channels,
        fixed_mask,
        moving_mask,
        metric,
        iterations,
        verbose,
        true,
        dump,
    )?;
    Ok(SvfWarps {
        forward,
        inverse: inverse.expect("inverse warp requested"),
    })
}

#[allow(clippy::too_many_arguments)]
fn register_svf_internal(
    channels: Vec<Channel>,
    fixed_mask: Option<NiftiImage>,
    moving_mask: Option<NiftiImage>,
    metric: SvfMetric,
    iterations: [usize; 3],
    verbose: bool,
    compute_inverse: bool,
    mut dump: impl FnMut(&str, &VectorField),
) -> Result<(VectorField, Option<VectorField>)> {
    if channels.is_empty() {
        return Err(Error(
            "SV registration requires at least one -i FIXED MOVING pair".into(),
        ));
    }
    let fixed_grid = channels[0].fixed.grid.clone();
    for channel in &channels {
        if !channel.weight.is_finite() || channel.weight <= 0.0 {
            return Err(Error(
                "channel weight -w must be finite and positive".into(),
            ));
        }
        if !grids_match(&fixed_grid, &channel.fixed.grid, 1e-4) {
            return Err(Error(
                "all fixed images in multichannel registration must share the same grid".into(),
            ));
        }
        if !grids_match(&fixed_grid, &channel.moving.grid, 1e-4) {
            return Err(Error(
                "SV registration requires moving resampled onto the fixed grid".into(),
            ));
        }
    }
    if let Some(mask) = &fixed_mask {
        check_mask_grid(mask, &fixed_grid)?;
    }
    if let Some(mask) = &moving_mask
        && !grids_match(&fixed_grid, &mask.grid, 1e-4)
    {
        return Err(Error(
            "SV registration requires moving mask resampled onto the fixed grid".into(),
        ));
    }
    let mut fixed_pyramids = Vec::with_capacity(channels.len());
    let mut moving_pyramids = Vec::with_capacity(channels.len());
    let mut weights = Vec::with_capacity(channels.len());
    let mut masks: Option<[Vec<bool>; 3]> = None;
    for (index, channel) in channels.into_iter().enumerate() {
        let (fixed_levels, channel_masks) = match metric {
            SvfMetric::Nmi => masked_pyramid(channel.fixed, fixed_mask.clone())?,
            SvfMetric::Ncc(_) => {
                let channel_masks =
                    if index == 0 {
                        match &fixed_mask {
                            Some(mask) => Some(build_pyramid(mask.clone())?.map(|level| {
                                level.data.iter().map(|&weight| weight >= 0.5).collect()
                            })),
                            None => None,
                        }
                    } else {
                        None
                    };
                (build_pyramid(channel.fixed)?, channel_masks)
            }
        };
        if index == 0 {
            masks = channel_masks;
        }
        fixed_pyramids.push(fixed_levels);
        moving_pyramids.push(build_pyramid(channel.moving)?);
        weights.push(channel.weight);
    }
    let moving_mask_levels = moving_mask.map(build_pyramid).transpose()?;
    let mut velocity = VectorField {
        grid: fixed_pyramids[0][0].grid.clone(),
        data: vec![[0.0; 3]; fixed_pyramids[0][0].data.len()],
    };
    let single_unit_weight = weights.len() == 1 && weights[0] == 1.0;
    for level in 0..3 {
        if level > 0 {
            velocity = resample_voxel(&velocity, fixed_pyramids[0][level].grid.clone())?;
            for vector in &mut velocity.data {
                for value in vector {
                    *value *= 2.0;
                }
            }
        }
        if iterations[level] == 0 {
            continue;
        }
        let mask = masks.as_ref().map(|m| m[level].as_slice());
        let moving_mask_level = moving_mask_levels.as_ref().map(|m| &m[level]);
        let bins: Option<Vec<(Vec<u8>, Vec<u8>)>> = match metric {
            SvfMetric::Nmi => Some(
                fixed_pyramids
                    .iter()
                    .zip(&moving_pyramids)
                    .map(|(f, m)| {
                        Ok((
                            mask_bins(bin_image(&f[level])?, mask),
                            bin_image(&m[level])?,
                        ))
                    })
                    .collect::<Result<Vec<_>>>()?,
            ),
            SvfMetric::Ncc(_) => None,
        };
        for iteration in 0..iterations[level] {
            let displacement = exp(&velocity, 6)?;
            let mut total_score = 0.0;
            let mut gradient = VectorField {
                grid: fixed_pyramids[0][level].grid.clone(),
                data: vec![[0.0_f32; 3]; fixed_pyramids[0][level].data.len()],
            };
            for ch in 0..weights.len() {
                let (score, channel_grad) = match (metric, &bins) {
                    (SvfMetric::Nmi, Some(bins)) => nmi_gradient(
                        &fixed_pyramids[ch][level],
                        &bins[ch].0,
                        &moving_pyramids[ch][level],
                        &bins[ch].1,
                        moving_mask_level,
                        &displacement,
                    )?,
                    (SvfMetric::Ncc(radius), _) => {
                        let (sum_ncc, valid, field) = ncc_gradient_masked(
                            &fixed_pyramids[ch][level],
                            &moving_pyramids[ch][level],
                            mask,
                            moving_mask_level,
                            radius,
                            &displacement,
                        )?;
                        let mean = if valid > 0 {
                            sum_ncc / valid as f64
                        } else {
                            0.0
                        };
                        (mean, field)
                    }
                    (SvfMetric::Nmi, None) => unreachable!("NMI bins are computed per level"),
                };
                total_score += weights[ch] * score;
                if single_unit_weight {
                    gradient = channel_grad;
                } else {
                    let w = weights[ch] as f32;
                    for (acc, g) in gradient.data.iter_mut().zip(channel_grad.data) {
                        for axis in 0..3 {
                            acc[axis] += w * g[axis];
                        }
                    }
                }
            }
            if verbose {
                println!("Level {level:03}  Iter {iteration:05}    Energy = {total_score:.6}");
            }
            dump(
                &format!("gradient_lev{level:02}_iter{iteration:04}"),
                &gradient,
            );
            gradient = smooth_field(&gradient, [1.732_050_8; 3])?;
            normalize(&mut gradient, 1.0);
            dump(
                &format!("optflow_lev{level:02}_iter{iteration:04}"),
                &gradient,
            );
            for (velocity, gradient) in velocity.data.iter_mut().zip(gradient.data) {
                for component in 0..3 {
                    velocity[component] += gradient[component] / 128.0;
                }
            }
            dump(&format!("uk1_lev{level:02}_iter{iteration:04}"), &velocity);
            velocity = smooth_field(&velocity, [std::f64::consts::FRAC_1_SQRT_2; 3])?;
        }
        if verbose {
            let max = velocity
                .data
                .iter()
                .map(|v| (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt())
                .fold(0.0_f32, f32::max);
            println!("END OF LEVEL {level:3}    max |v| = {max:.4} vox");
        }
    }
    let forward = voxel_to_lps(exp(&velocity, 6)?);
    let inverse = if compute_inverse {
        let neg_velocity = VectorField {
            grid: velocity.grid.clone(),
            data: velocity
                .data
                .iter()
                .map(|v| [-v[0], -v[1], -v[2]])
                .collect(),
        };
        Some(voxel_to_lps(exp(&neg_velocity, 6)?))
    } else {
        None
    };
    Ok((forward, inverse))
}

#[cfg(test)]
mod tests {
    use super::exp;
    use crate::{Grid, Mat4, VectorField};

    #[test]
    fn exponential_scales_a_constant_velocity_by_two_to_the_steps() {
        // The stored velocity is pre-divided by 2^6, as in Greedy's vimg_exp.
        let field = VectorField {
            grid: Grid {
                dims: [9, 9, 9],
                lps_from_voxel: Mat4::IDENTITY,
            },
            data: vec![[0.01, -0.01, 0.0]; 729],
        };
        let result = exp(&field, 6).unwrap();
        let vector = result.data[4 + 9 * (4 + 9 * 4)];
        for (actual, expected) in vector.into_iter().zip([0.64, -0.64, 0.0]) {
            assert!((actual - expected).abs() < 1e-4, "{actual} != {expected}");
        }
    }
}
