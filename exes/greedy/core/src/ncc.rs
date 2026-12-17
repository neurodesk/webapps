//! Greedy's `-m NCC rxryrz` for deformable registration
//! (`MultiComponentWeightedNCCImageMetric`, unweighted): the signed squared
//! correlation `cov * |cov| / (var_f * var_m)` over a box window, summed over
//! the fixed voxels, and its exact gradient from a second box pass.
use crate::par::{for_each_z, map_z};
use crate::reslice::mask_corners_all_zero;
use crate::{Error, Mat4, NiftiImage, Result, VectorField, grids_match};

/// Greedy's regulariser of both variances (`eps` in the weighted NCC metric).
const EPS: f64 = 1.0e-2;

/// Greedy's `AdjustNCCRadius`: a window never spans the whole image.
pub(crate) fn adjust_radius(radius: [usize; 3], dims: [usize; 3]) -> [usize; 3] {
    std::array::from_fn(|axis| {
        if radius[axis] * 2 + 1 >= dims[axis] {
            (dims[axis] - 1) / 2
        } else {
            radius[axis]
        }
    })
}

trait BoxScalar: Copy {
    fn from_f64(v: f64) -> Self;
    fn to_f64(self) -> f64;
}

impl BoxScalar for f32 {
    fn from_f64(v: f64) -> Self {
        v as f32
    }
    fn to_f64(self) -> f64 {
        self as f64
    }
}

impl BoxScalar for f64 {
    fn from_f64(v: f64) -> Self {
        v
    }
    fn to_f64(self) -> f64 {
        self
    }
}

/// In place: each value becomes the sum of the values within `radius` along
/// `axis`, the window cut off at the image edge (Greedy's
/// `OneDimensionalInPlaceAccumulateFilter`). Deformable SVF NCC stores `f32`
/// (matching C++ Greedy's `float` deformable metric and preserving downstream
/// pinned outputs); affine NCC stores `f64` so high-intensity flat regions do
/// not lose mantissa precision in `sum_ff` before subtracting `sum_f * sum_f`.
fn box_axis<T: BoxScalar>(
    data: &mut [T],
    dims: [usize; 3],
    axis: usize,
    radius: usize,
    line: &mut Vec<f64>,
) {
    if radius == 0 {
        return;
    }
    let stride = [1, dims[0], dims[0] * dims[1]][axis];
    let length = dims[axis];
    let (outer_a, outer_b) = match axis {
        0 => (dims[1], dims[2]),
        1 => (dims[0], dims[2]),
        _ => (dims[0], dims[1]),
    };
    for b in 0..outer_b {
        for a in 0..outer_a {
            let start = match axis {
                0 => dims[0] * (a + dims[1] * b),
                1 => a + dims[0] * dims[1] * b,
                _ => a + dims[0] * b,
            };
            line.clear();
            line.extend((0..length).map(|i| data[start + i * stride].to_f64()));
            let mut sum: f64 = line[..radius.min(length)].iter().sum();
            for i in 0..length {
                if i + radius < length {
                    sum += line[i + radius];
                }
                if i > radius {
                    sum -= line[i - radius - 1];
                }
                data[start + i * stride] = T::from_f64(sum);
            }
        }
    }
}

fn box_sum<T: BoxScalar>(data: &mut [T], dims: [usize; 3], radius: [usize; 3]) {
    let mut line = Vec::new();
    for (axis, &radius) in radius.iter().enumerate() {
        box_axis(data, dims, axis, radius, &mut line);
    }
}

/// Trilinear value and gradient (per voxel step) of `image` at a voxel
/// position; corners outside the image count as zero.
fn sample_with_gradient(image: &NiftiImage, voxel: [f64; 3]) -> (f64, [f64; 3]) {
    let dims = image.grid.dims;
    let base = voxel.map(f64::floor);
    let fraction = [voxel[0] - base[0], voxel[1] - base[1], voxel[2] - base[2]];
    let base = base.map(|x| x as isize);
    let mut value = 0.0;
    let mut gradient = [0.0; 3];
    for dz in 0..2_usize {
        for dy in 0..2_usize {
            for dx in 0..2_usize {
                let corner = [
                    base[0] + dx as isize,
                    base[1] + dy as isize,
                    base[2] + dz as isize,
                ];
                if (0..3).any(|axis| corner[axis] < 0 || corner[axis] >= dims[axis] as isize) {
                    continue;
                }
                let sample = image.data[corner[0] as usize
                    + dims[0] * (corner[1] as usize + dims[1] * corner[2] as usize)]
                    as f64;
                let offset = [dx, dy, dz];
                let weight = |axis: usize| {
                    if offset[axis] == 1 {
                        fraction[axis]
                    } else {
                        1.0 - fraction[axis]
                    }
                };
                let slope = |axis: usize| if offset[axis] == 1 { 1.0 } else { -1.0 };
                value += sample * weight(0) * weight(1) * weight(2);
                gradient[0] += sample * slope(0) * weight(1) * weight(2);
                gradient[1] += sample * weight(0) * slope(1) * weight(2);
                gradient[2] += sample * weight(0) * weight(1) * slope(2);
            }
        }
    }
    (value, gradient)
}

/// Shared two-pass box-window NCC computation over `fixed` and `warped`.
/// Returns `(metric_sum, valid_voxel_count, second_pass_terms)`.
fn ncc_window_terms<T: BoxScalar>(
    fixed: &NiftiImage,
    warped: impl Iterator<Item = f64>,
    mask: Option<&[bool]>,
    radius: [usize; 3],
) -> (f64, usize, [Vec<T>; 3]) {
    let dims = fixed.grid.dims;
    let radius = adjust_radius(radius, dims);
    let patch = radius.iter().map(|&r| (2 * r + 1) as f64).product::<f64>();
    let count = fixed.data.len();
    // First pass: the window sums of f, m, f², m² and fm.
    let mut sums: [Vec<T>; 5] = std::array::from_fn(|_| Vec::with_capacity(count));
    for (&f, m) in fixed.data.iter().zip(warped) {
        let f = f as f64;
        sums[0].push(T::from_f64(f));
        sums[1].push(T::from_f64(m));
        sums[2].push(T::from_f64(f * f));
        sums[3].push(T::from_f64(m * m));
        sums[4].push(T::from_f64(f * m));
    }
    for sum in &mut sums {
        box_sum(sum, dims, radius);
    }
    // Per voxel: the metric, and the three second-pass terms written in place
    // over `sums[0..3]` so `sums[3..5]` can be freed before the second pass.
    let mut metric = 0.0;
    let mut valid = 0_usize;
    for index in 0..count {
        if mask.is_some_and(|mask| !mask[index]) {
            sums[0][index] = T::from_f64(0.0);
            sums[1][index] = T::from_f64(0.0);
            sums[2][index] = T::from_f64(0.0);
            continue;
        }
        valid += 1;
        let [sum_f, sum_m, sum_ff, sum_mm, sum_fm] = sums.each_ref().map(|s| s[index].to_f64());
        let var_f = patch * sum_ff - sum_f * sum_f + EPS;
        let var_m = patch * sum_mm - sum_m * sum_m + EPS;
        let cov = patch * sum_fm - sum_f * sum_m;
        let one_over_denominator = 1.0 / (var_f * var_m);
        let ncc = cov.abs() * cov * one_over_denominator;
        metric += ncc;
        let q_fm = cov.abs() * one_over_denominator;
        let q_m = ncc / var_m;
        sums[0][index] = T::from_f64(patch * q_fm);
        sums[1][index] = T::from_f64(patch * q_m);
        sums[2][index] = T::from_f64(sum_m * q_m - sum_f * q_fm);
    }
    let [mut t0, mut t1, mut t2, drop3, drop4] = sums;
    drop((drop3, drop4));
    box_sum(&mut t0, dims, radius);
    box_sum(&mut t1, dims, radius);
    box_sum(&mut t2, dims, radius);
    (metric, valid, [t0, t1, t2])
}

/// The NCC metric summed over the fixed voxels inside `mask` (all when
/// `None`), and its gradient with respect to the voxel displacement of every
/// fixed voxel. `moving` is already on the fixed grid.
#[cfg(test)]
pub(crate) fn ncc_gradient(
    fixed: &NiftiImage,
    moving: &NiftiImage,
    mask: Option<&[bool]>,
    radius: [usize; 3],
    displacement: &VectorField,
) -> Result<(f64, VectorField)> {
    let (metric, _, field) = ncc_gradient_masked(fixed, moving, mask, None, radius, displacement)?;
    Ok((metric, field))
}

/// `ncc_gradient` with an optional moving-image mask (`-mm`, already on the
/// fixed grid). A moving sample is zeroed along with its gradient only when all
/// 8 trilinear corners of the mask are zero; otherwise it is the plain,
/// unmasked interpolation. The unweighted window sums and denominator are kept.
/// This matches C++ Greedy 1.3's `FastLinearInterpolator` +
/// `MultiComponentWeightedNCCImageMetric` (status OUTSIDE versus BORDER).
pub(crate) fn ncc_gradient_masked(
    fixed: &NiftiImage,
    moving: &NiftiImage,
    mask: Option<&[bool]>,
    moving_mask: Option<&NiftiImage>,
    radius: [usize; 3],
    displacement: &VectorField,
) -> Result<(f64, usize, VectorField)> {
    if radius == [0, 0, 0] {
        return Err(Error(
            "NCC radius must have at least one non-zero component".into(),
        ));
    }
    if !grids_match(&fixed.grid, &displacement.grid, 1e-4)
        || !grids_match(&fixed.grid, &moving.grid, 1e-4)
    {
        return Err(Error(
            "NCC needs the moving image and the deformation on the fixed grid".into(),
        ));
    }
    if let Some(moving_mask) = moving_mask
        && !grids_match(&fixed.grid, &moving_mask.grid, 1e-4)
    {
        return Err(Error(
            "NCC moving mask must be resampled onto the fixed grid".into(),
        ));
    }
    let count = fixed.data.len();
    let mut warped = Vec::with_capacity(count);
    let mut moving_gradient = Vec::with_capacity(count);
    for index in 0..count {
        let voxel = fixed.grid.voxel(index);
        let shift = displacement.data[index];
        let position = std::array::from_fn(|axis| voxel[axis] + shift[axis] as f64);
        if moving_mask.is_some_and(|mm| mask_corners_all_zero(mm, position)) {
            warped.push(0.0);
            moving_gradient.push([0.0; 3]);
        } else {
            let (value, gradient) = sample_with_gradient(moving, position);
            warped.push(value);
            moving_gradient.push(gradient);
        }
    }
    let (metric, valid, terms) =
        ncc_window_terms::<f32>(fixed, warped.iter().copied(), mask, radius);
    let data = (0..count)
        .map(|index| {
            let f = fixed.data[index] as f64;
            let m = warped[index];
            let derivative = 2.0
                * (terms[0][index] as f64 * f - terms[1][index] as f64 * m
                    + terms[2][index] as f64);
            moving_gradient[index].map(|g| (g * derivative) as f32)
        })
        .collect();
    Ok((
        metric,
        valid,
        VectorField {
            grid: fixed.grid.clone(),
            data,
        },
    ))
}

/// Evaluates mean box-window NCC and its voxel-space affine gradient sums
/// `(mean_ncc, offset_sum, linear_sum)` for an affine transform mapping fixed
/// voxels to moving voxels. Moving samples whose 8 mask corners are all zero are
/// zeroed along with their gradient, matching C++ Greedy's affine NCC metric.
#[allow(clippy::too_many_arguments)]
pub(crate) fn ncc_affine_voxel_sums(
    fixed: &NiftiImage,
    moving: &NiftiImage,
    fixed_mask: Option<&[bool]>,
    moving_mask: Option<&NiftiImage>,
    radius: [usize; 3],
    voxel_matrix: Mat4,
    mask_matrix: Option<Mat4>,
    jitter: Option<&[[f64; 3]]>,
) -> Result<(f64, [f64; 3], [[f64; 3]; 3])> {
    if radius == [0, 0, 0] {
        return Err(Error(
            "NCC radius must have at least one non-zero component".into(),
        ));
    }
    let dims = fixed.grid.dims;
    let count = fixed.data.len();
    let mut sampled = vec![(0.0_f64, [0.0_f64; 3]); count];
    for_each_z(&mut sampled, dims[2], |z, slab| {
        for (row, y) in slab.chunks_exact_mut(dims[0]).zip(0..dims[1]) {
            let line = dims[0] * (y + dims[1] * z);
            for (x, out) in row.iter_mut().enumerate() {
                let index = line + x;
                let fixed_voxel = [x as f64, y as f64, z as f64];
                let mut position = voxel_matrix.apply(fixed_voxel);
                if let Some(offsets) = jitter {
                    for axis in 0..3 {
                        position[axis] += offsets[index][axis];
                    }
                }
                let masked_out = if let (Some(mm), Some(mm_matrix)) = (moving_mask, mask_matrix) {
                    let mut mask_pos = mm_matrix.apply(fixed_voxel);
                    if let Some(offsets) = jitter {
                        for axis in 0..3 {
                            mask_pos[axis] += offsets[index][axis];
                        }
                    }
                    mask_corners_all_zero(mm, mask_pos)
                } else {
                    false
                };
                if !masked_out {
                    *out = sample_with_gradient(moving, position);
                }
            }
        }
    });
    let (metric, valid, terms) =
        ncc_window_terms::<f64>(fixed, sampled.iter().map(|s| s.0), fixed_mask, radius);
    if valid == 0 {
        return Err(Error(
            "fixed mask (-gm) leaves no foreground voxels for NCC".into(),
        ));
    }
    let grad_slabs = map_z(dims[2], |z| {
        let mut offset = [0.0; 3];
        let mut linear = [[0.0; 3]; 3];
        for y in 0..dims[1] {
            let line = dims[0] * (y + dims[1] * z);
            for x in 0..dims[0] {
                let index = line + x;
                let f = fixed.data[index] as f64;
                let (m, g) = sampled[index];
                let derivative =
                    2.0 * (terms[0][index] * f - terms[1][index] * m + terms[2][index]);
                let coords = [x as f64, y as f64, z as f64];
                for axis in 0..3 {
                    let weighted = g[axis] * derivative;
                    offset[axis] += weighted;
                    for col in 0..3 {
                        linear[axis][col] += weighted * coords[col];
                    }
                }
            }
        }
        (offset, linear)
    });
    let mut offset = [0.0; 3];
    let mut linear = [[0.0; 3]; 3];
    for (slab_off, slab_lin) in grad_slabs {
        for axis in 0..3 {
            offset[axis] += slab_off[axis];
            for col in 0..3 {
                linear[axis][col] += slab_lin[axis][col];
            }
        }
    }
    let denom = valid as f64;
    Ok((
        metric / denom,
        offset.map(|v| v / denom),
        linear.map(|row| row.map(|v| v / denom)),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Grid, Mat4, ScalarType};

    fn image(dims: [usize; 3], value: impl Fn([f64; 3]) -> f64) -> NiftiImage {
        let grid = Grid {
            dims,
            lps_from_voxel: Mat4::IDENTITY,
        };
        let data = (0..dims.iter().product())
            .map(|index| value(grid.voxel(index)) as f32)
            .collect();
        NiftiImage {
            grid,
            data,
            scalar_type: ScalarType::F32,
        }
    }

    #[test]
    fn box_sums_cut_the_window_at_the_edge() {
        let mut data = vec![1.0_f64; 5];
        box_sum(&mut data, [5, 1, 1], [1, 0, 0]);
        assert_eq!(data, [2.0, 3.0, 3.0, 3.0, 2.0]);
    }

    #[test]
    fn identical_images_correlate_perfectly_in_every_window() {
        let dims = [12, 11, 10];
        let fixed = image(dims, |[x, y, z]| {
            (0.3 * x).sin() + 0.2 * y * y - (0.4 * z).cos()
        });
        let zero = VectorField {
            grid: fixed.grid.clone(),
            data: vec![[0.0; 3]; fixed.data.len()],
        };
        let (metric, _) = ncc_gradient(&fixed, &fixed, None, [2, 2, 2], &zero).unwrap();
        // Each window's NCC is 1 up to the variance regulariser.
        let voxels = fixed.data.len() as f64;
        assert!((metric / voxels - 1.0).abs() < 1e-3, "{}", metric / voxels);
    }

    #[test]
    fn the_gradient_is_the_derivative_of_the_metric() {
        let dims = [10, 9, 8];
        let fixed = image(dims, |[x, y, z]| {
            (0.5 * x).sin() + 0.3 * (0.7 * y).cos() + 0.1 * z
        });
        let moving = image(dims, |[x, y, z]| {
            (0.5 * x + 0.4).sin() + 0.25 * (0.6 * y).cos() + 0.15 * z + 0.05 * x * y
        });
        let mask: Vec<bool> = (0..fixed.data.len()).map(|i| i % 7 != 0).collect();
        let field = |data: Vec<[f32; 3]>| VectorField {
            grid: fixed.grid.clone(),
            data,
        };
        // Off the voxel lattice, where trilinear interpolation is smooth.
        let shift: Vec<[f32; 3]> = (0..fixed.data.len())
            .map(|i| [0.3 + 0.01 * (i % 5) as f32, -0.2, 0.15])
            .collect();
        let (_, gradient) = ncc_gradient(
            &fixed,
            &moving,
            Some(&mask),
            [1, 2, 1],
            &field(shift.clone()),
        )
        .unwrap();
        let step = 2e-2_f32;
        for &(index, axis) in &[
            (5 + 10 * (4 + 9 * 3), 0),
            (3 + 10 * (2 + 9 * 5), 1),
            (7 + 10 * (6 + 9 * 4), 2),
        ] {
            let mut plus = shift.clone();
            plus[index][axis] += step;
            let mut minus = shift.clone();
            minus[index][axis] -= step;
            let (up, _) =
                ncc_gradient(&fixed, &moving, Some(&mask), [1, 2, 1], &field(plus)).unwrap();
            let (down, _) =
                ncc_gradient(&fixed, &moving, Some(&mask), [1, 2, 1], &field(minus)).unwrap();
            let numeric = (up - down) / (2.0 * step as f64);
            let analytic = gradient.data[index][axis] as f64;
            assert!(
                (numeric - analytic).abs() <= 2e-3 * analytic.abs().max(1.0),
                "voxel {index} axis {axis}: {numeric} vs {analytic}"
            );
        }
    }

    #[test]
    fn mask_corners_decide_like_cpp_greedy_status() {
        let mask = image([6, 4, 4], |[x, _, _]| if x <= 2.0 { 1.0 } else { 0.0 });
        // Interpolated mask 0.1, but corner x = 2 is non-zero: kept (C++ BORDER).
        assert!(!mask_corners_all_zero(&mask, [2.9, 1.0, 1.0]));
        // Exactly on x = 3: corners 3 and 4 are both zero, although the weight of 4 is 0.
        assert!(mask_corners_all_zero(&mask, [3.0, 1.0, 1.0]));
        // Corners outside the image count as zero.
        assert!(!mask_corners_all_zero(&mask, [-0.5, 1.0, 1.0]));
        assert!(mask_corners_all_zero(&mask, [-1.5, 1.0, 1.0]));
    }

    #[test]
    fn a_moving_sample_with_any_mask_corner_is_not_masked() {
        // Odd x columns are outside the mask. A 0.9 voxel shift samples between an
        // in-mask and an out-of-mask column everywhere, with interpolated mask 0.1 or
        // 0.9, so no sample is dropped and the result equals the unmasked one.
        let dims = [9, 6, 5];
        let fixed = image(dims, |[x, y, z]| 1.0 + 0.3 * x + 0.1 * y * z);
        let moving = image(dims, |[x, y, z]| 2.0 + 0.2 * x * x - 0.1 * y + 0.05 * z);
        let moving_mask = image(
            dims,
            |[x, _, _]| if x as usize % 2 == 0 { 1.0 } else { 0.0 },
        );
        let shift = VectorField {
            grid: fixed.grid.clone(),
            data: vec![[0.9, 0.0, 0.0]; fixed.data.len()],
        };
        let run = |mm| ncc_gradient_masked(&fixed, &moving, None, mm, [1, 1, 1], &shift).unwrap();
        let (masked, _, masked_field) = run(Some(&moving_mask));
        let (plain, _, plain_field) = run(None);
        assert_eq!(masked, plain);
        assert_eq!(masked_field.data, plain_field.data);
    }

    #[test]
    fn ncc_moving_mask_pyramid_thresholds_coarse_levels_only() {
        let mask = image([16, 16, 16], |[x, y, _]| {
            if x < 7.0 && y < 9.0 {
                1.0
            } else if x < 8.0 {
                0.3
            } else {
                0.0
            }
        });
        let levels = crate::pyramid::build_ncc_mask(mask.clone()).unwrap();
        for level in &levels[..2] {
            assert!(level.data.iter().all(|&v| v == 0.0 || v == 1.0));
            assert!(level.data.contains(&1.0));
        }
        assert_eq!(levels[2].data, mask.data);
    }
}
