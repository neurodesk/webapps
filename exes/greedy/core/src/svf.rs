use crate::ncc::ncc_gradient_masked;
use crate::nmi::{
    check_mask_grid, corner_gradient, histogram_sample, joint_histogram, mask_bins, masked_pyramid,
    score_gradient_from_histogram,
};
use crate::par::{for_each_z, map_z};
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

/// Per-axis update weights that leave the registration unrestricted.
pub const UNRESTRICTED: [f64; 3] = [1.0, 1.0, 1.0];

/// How each iteration's smoothed, normalized update enters the deformation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeformableUpdate {
    /// Greedy's `-sv`: the update, scaled by 1/128, is added to a stationary velocity field `v`,
    /// and the warp is `exp(v)` by six squarings. The inverse is `exp(-v)`.
    Stationary,
    /// Greedy's default (no `-sv`): the update `g` is composed into the displacement field,
    /// `u ← g + u∘(id + g)`, as compositive demons and ANTs do. The inverse is solved per voxel,
    /// as Greedy's `-iw` does.
    Compositive,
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

/// `output = update + field(id + update)`, Greedy's compositive update
/// (`interp_vimg(uk, viTemp)` then `vimg_add_in_place`): samples outside the
/// field count as zero, as in `compose_voxel`.
fn compose_update(field: &VectorField, update: &VectorField, output: &mut [[f32; 3]]) {
    let dims = field.grid.dims;
    for_each_z(output, dims[2], |z, slab| {
        for (row, y) in slab.chunks_exact_mut(dims[0]).zip(0..dims[1]) {
            let line = dims[0] * (y + dims[1] * z);
            for (x, out) in row.iter_mut().enumerate() {
                let step = update.data[line + x];
                let sampled = sample_voxel(
                    field,
                    [
                        x as f64 + step[0] as f64,
                        y as f64 + step[1] as f64,
                        z as f64 + step[2] as f64,
                    ],
                );
                *out = std::array::from_fn(|axis| step[axis] + sampled[axis]);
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

/// Clamped-to-edge trilinear value and exact 3×3 Jacobian `du[component][axis]`
/// of `field` at voxel coordinates. Inside `[0, dims - 1]` this matches
/// `sample_voxel` identically; outside the grid it extends boundary values
/// constantly with zero normal derivative so diffeomorphisms with large border
/// displacements (e.g. rotations) do not hit a zero-padding cliff.
fn sample_voxel_clamped_with_jacobian(
    field: &VectorField,
    voxel: [f64; 3],
) -> ([f64; 3], [[f64; 3]; 3]) {
    let dims = field.grid.dims;
    let mut base = [0_usize; 3];
    let mut fraction = [0.0_f64; 3];
    let mut clamped = [false; 3];
    for axis in 0..3 {
        if dims[axis] <= 1 {
            base[axis] = 0;
            fraction[axis] = 0.0;
            clamped[axis] = true;
        } else {
            let max_coord = (dims[axis] - 1) as f64;
            if voxel[axis] < 0.0 {
                base[axis] = 0;
                fraction[axis] = 0.0;
                clamped[axis] = true;
            } else if voxel[axis] > max_coord {
                base[axis] = dims[axis] - 2;
                fraction[axis] = 1.0;
                clamped[axis] = true;
            } else if voxel[axis] == max_coord {
                base[axis] = dims[axis] - 2;
                fraction[axis] = 1.0;
            } else {
                let floor = voxel[axis].floor();
                base[axis] = floor as usize;
                fraction[axis] = voxel[axis] - floor;
            }
        }
    }
    let mut value = [0.0_f64; 3];
    let mut jacobian = [[0.0_f64; 3]; 3];
    let step_x = usize::from(dims[0] > 1);
    let step_y = usize::from(dims[1] > 1);
    let step_z = usize::from(dims[2] > 1);
    for dz in 0..2_usize {
        let wz = if dz == 1 {
            fraction[2]
        } else {
            1.0 - fraction[2]
        };
        let sz = if clamped[2] {
            0.0
        } else if dz == 1 {
            1.0
        } else {
            -1.0
        };
        let z = base[2] + dz * step_z;
        for dy in 0..2_usize {
            let wy = if dy == 1 {
                fraction[1]
            } else {
                1.0 - fraction[1]
            };
            let sy = if clamped[1] {
                0.0
            } else if dy == 1 {
                1.0
            } else {
                -1.0
            };
            let y = base[1] + dy * step_y;
            for dx in 0..2_usize {
                let wx = if dx == 1 {
                    fraction[0]
                } else {
                    1.0 - fraction[0]
                };
                let sx = if clamped[0] {
                    0.0
                } else if dx == 1 {
                    1.0
                } else {
                    -1.0
                };
                let x = base[0] + dx * step_x;
                let sample = field.data[x + dims[0] * (y + dims[1] * z)];
                let w = wx * wy * wz;
                let gx = sx * wy * wz;
                let gy = wx * sy * wz;
                let gz = wx * wy * sz;
                for c in 0..3 {
                    let s = sample[c] as f64;
                    value[c] += s * w;
                    jacobian[c][0] += s * gx;
                    jacobian[c][1] += s * gy;
                    jacobian[c][2] += s * gz;
                }
            }
        }
    }
    (value, jacobian)
}

fn cell_jacobian_det(corners: &[[[[f64; 3]; 2]; 2]; 2], f: [f64; 3]) -> f64 {
    let mut du = [[0.0_f64; 3]; 3];
    for (dz, z_plane) in corners.iter().enumerate() {
        let wz = if dz == 1 { f[2] } else { 1.0 - f[2] };
        let sz = if dz == 1 { 1.0 } else { -1.0 };
        for (dy, y_row) in z_plane.iter().enumerate() {
            let wy = if dy == 1 { f[1] } else { 1.0 - f[1] };
            let sy = if dy == 1 { 1.0 } else { -1.0 };
            for (dx, &sample) in y_row.iter().enumerate() {
                let wx = if dx == 1 { f[0] } else { 1.0 - f[0] };
                let sx = if dx == 1 { 1.0 } else { -1.0 };
                let gx = sx * wy * wz;
                let gy = wx * sy * wz;
                let gz = wx * wy * sz;
                for c in 0..3 {
                    du[c][0] += sample[c] * gx;
                    du[c][1] += sample[c] * gy;
                    du[c][2] += sample[c] * gz;
                }
            }
        }
    }
    let j = [
        [1.0 + du[0][0], du[0][1], du[0][2]],
        [du[1][0], 1.0 + du[1][1], du[1][2]],
        [du[2][0], du[2][1], 1.0 + du[2][2]],
    ];
    j[0][0] * (j[1][1] * j[2][2] - j[1][2] * j[2][1])
        - j[0][1] * (j[1][0] * j[2][2] - j[1][2] * j[2][0])
        + j[0][2] * (j[1][0] * j[2][1] - j[1][1] * j[2][0])
}

type Bezier222 = [[[f64; 3]; 3]; 3];

fn eval_bezier_center(b: &Bezier222) -> f64 {
    const W: [f64; 3] = [0.25, 0.5, 0.25];
    let mut sum = 0.0;
    for (iz, z_plane) in b.iter().enumerate() {
        for (iy, y_row) in z_plane.iter().enumerate() {
            for (ix, &val) in y_row.iter().enumerate() {
                sum += W[iz] * W[iy] * W[ix] * val;
            }
        }
    }
    sum
}

fn split_bezier_axis(b: &Bezier222, axis: usize) -> (Bezier222, Bezier222) {
    let mut left = [[[0.0; 3]; 3]; 3];
    let mut right = [[[0.0; 3]; 3]; 3];
    for a in 0..3 {
        for c in 0..3 {
            let [b0, b1, b2] = match axis {
                0 => [b[a][c][0], b[a][c][1], b[a][c][2]],
                1 => [b[a][0][c], b[a][1][c], b[a][2][c]],
                _ => [b[0][a][c], b[1][a][c], b[2][a][c]],
            };
            let m01 = 0.5 * (b0 + b1);
            let m12 = 0.5 * (b1 + b2);
            let mid = 0.5 * (m01 + m12);
            match axis {
                0 => {
                    left[a][c] = [b0, m01, mid];
                    right[a][c] = [mid, m12, b2];
                }
                1 => {
                    left[a][0][c] = b0;
                    left[a][1][c] = m01;
                    left[a][2][c] = mid;
                    right[a][0][c] = mid;
                    right[a][1][c] = m12;
                    right[a][2][c] = b2;
                }
                _ => {
                    left[0][a][c] = b0;
                    left[1][a][c] = m01;
                    left[2][a][c] = mid;
                    right[0][a][c] = mid;
                    right[1][a][c] = m12;
                    right[2][a][c] = b2;
                }
            }
        }
    }
    (left, right)
}

#[allow(clippy::needless_range_loop)]
fn sharpest_axis(b: &Bezier222) -> usize {
    let mut curv = [0.0_f64; 3];
    for a in 0..3 {
        for c in 0..3 {
            curv[0] = curv[0].max((b[a][c][0] - 2.0 * b[a][c][1] + b[a][c][2]).abs());
            curv[1] = curv[1].max((b[a][0][c] - 2.0 * b[a][1][c] + b[a][2][c]).abs());
            curv[2] = curv[2].max((b[0][a][c] - 2.0 * b[1][a][c] + b[2][a][c]).abs());
        }
    }
    if curv[0] >= curv[1] && curv[0] >= curv[2] {
        0
    } else if curv[1] >= curv[2] {
        1
    } else {
        2
    }
}

/// Certifies that the degree-(2,2,2) Bernstein polynomial `b` is strictly
/// positive on `[0, 1]^3`, returning `Some(value <= 0)` if a non-positive
/// value or uncertified near-zero fold is found.
fn find_nonpositive_bezier(b: &Bezier222, depth: usize) -> Option<f64> {
    for &iz in &[0, 2] {
        for &iy in &[0, 2] {
            for &ix in &[0, 2] {
                let v = b[iz][iy][ix];
                if !v.is_finite() || v <= 0.0 {
                    return Some(v);
                }
            }
        }
    }
    let center = eval_bezier_center(b);
    if !center.is_finite() || center <= 0.0 {
        return Some(center);
    }
    let mut min_ctrl = f64::INFINITY;
    for z_plane in b {
        for y_row in z_plane {
            for &val in y_row {
                if !val.is_finite() {
                    return Some(val);
                }
                min_ctrl = min_ctrl.min(val);
            }
        }
    }
    if min_ctrl > 0.0 {
        return None;
    }
    if depth == 0 {
        return Some(min_ctrl);
    }
    let axis = sharpest_axis(b);
    let (left, right) = split_bezier_axis(b, axis);
    find_nonpositive_bezier(&left, depth - 1).or_else(|| find_nonpositive_bezier(&right, depth - 1))
}

#[allow(clippy::needless_range_loop)]
fn cell_fold_det(corners: &[[[[f64; 3]; 2]; 2]; 2]) -> Option<f64> {
    const COORDS: [f64; 3] = [0.0, 0.5, 1.0];
    let mut b: Bezier222 = [[[0.0; 3]; 3]; 3];
    for (iz, &fz) in COORDS.iter().enumerate() {
        for (iy, &fy) in COORDS.iter().enumerate() {
            for (ix, &fx) in COORDS.iter().enumerate() {
                let det = cell_jacobian_det(corners, [fx, fy, fz]);
                if !det.is_finite() || det <= 0.0 {
                    return Some(det);
                }
                b[iz][iy][ix] = det;
            }
        }
    }
    // Convert (0, 0.5, 1)^3 nodal samples of the degree-(2,2,2) determinant
    // polynomial into its exact tensor-product Bernstein control points.
    for z_plane in &mut b {
        for y_row in z_plane {
            y_row[1] = 2.0 * y_row[1] - 0.5 * (y_row[0] + y_row[2]);
        }
    }
    for z_plane in &mut b {
        for ix in 0..3 {
            z_plane[1][ix] = 2.0 * z_plane[1][ix] - 0.5 * (z_plane[0][ix] + z_plane[2][ix]);
        }
    }
    for iy in 0..3 {
        for ix in 0..3 {
            b[1][iy][ix] = 2.0 * b[1][iy][ix] - 0.5 * (b[0][iy][ix] + b[2][iy][ix]);
        }
    }
    find_nonpositive_bezier(&b, 18)
}

/// Certifies that `det(I + Du) > 0` throughout every trilinear cell `[0, 1]^3`
/// using the exact degree-(2,2,2) Bernstein representation of the Jacobian
/// determinant with adaptive de Casteljau subdivision.
fn check_invertible(forward: &VectorField) -> Result<()> {
    let dims = forward.grid.dims;
    if dims.iter().any(|&d| d < 2) {
        return Ok(());
    }
    let slab_errors = map_z(dims[2] - 1, |z| {
        for y in 0..dims[1] - 1 {
            for x in 0..dims[0] - 1 {
                let mut corners = [[[[0.0_f64; 3]; 2]; 2]; 2];
                for (dz, z_plane) in corners.iter_mut().enumerate() {
                    for (dy, y_row) in z_plane.iter_mut().enumerate() {
                        for (dx, slot) in y_row.iter_mut().enumerate() {
                            let s =
                                forward.data[(x + dx) + dims[0] * ((y + dy) + dims[1] * (z + dz))];
                            *slot = [s[0] as f64, s[1] as f64, s[2] as f64];
                        }
                    }
                }
                if let Some(det) = cell_fold_det(&corners) {
                    return Some((x, y, z, det));
                }
            }
        }
        None
    });
    if let Some((x, y, z, det)) = slab_errors.into_iter().flatten().next() {
        return Err(Error(format!(
            "warp is non-invertible (Jacobian determinant {det:.4} <= 0 at cell ({x}, {y}, {z}))"
        )));
    }
    Ok(())
}

fn solve_3x3(a: [[f64; 3]; 3], b: [f64; 3]) -> Option<[f64; 3]> {
    let c00 = a[1][1] * a[2][2] - a[1][2] * a[2][1];
    let c01 = a[1][2] * a[2][0] - a[1][0] * a[2][2];
    let c02 = a[1][0] * a[2][1] - a[1][1] * a[2][0];
    let det = a[0][0] * c00 + a[0][1] * c01 + a[0][2] * c02;
    if !det.is_finite() || det.abs() <= 1e-12 {
        return None;
    }
    let c10 = a[0][2] * a[2][1] - a[0][1] * a[2][2];
    let c11 = a[0][0] * a[2][2] - a[0][2] * a[2][0];
    let c12 = a[0][1] * a[2][0] - a[0][0] * a[2][1];
    let c20 = a[0][1] * a[1][2] - a[0][2] * a[1][1];
    let c21 = a[0][2] * a[1][0] - a[0][0] * a[1][2];
    let c22 = a[0][0] * a[1][1] - a[0][1] * a[1][0];
    let inv = 1.0 / det;
    Some([
        (c00 * b[0] + c10 * b[1] + c20 * b[2]) * inv,
        (c01 * b[0] + c11 * b[1] + c21 * b[2]) * inv,
        (c02 * b[0] + c12 * b[1] + c22 * b[2]) * inv,
    ])
}

fn vec3_norm(v: [f64; 3]) -> f64 {
    (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt()
}

fn eval_residual(forward: &VectorField, pos: [f64; 3], v: [f64; 3]) -> ([f64; 3], f64) {
    let (u, _) =
        sample_voxel_clamped_with_jacobian(forward, [pos[0] + v[0], pos[1] + v[1], pos[2] + v[2]]);
    let r = [v[0] + u[0], v[1] + u[1], v[2] + u[2]];
    (r, vec3_norm(r))
}

fn solve_voxel_inverse(
    forward: &VectorField,
    pos: [f64; 3],
    initial: [f64; 3],
    steps: usize,
) -> ([f64; 3], f64) {
    let mut v = initial;
    let (mut r, mut err) = eval_residual(forward, pos, v);
    for _ in 0..steps {
        if err < 1e-6 {
            break;
        }
        let (_, du) = sample_voxel_clamped_with_jacobian(
            forward,
            [pos[0] + v[0], pos[1] + v[1], pos[2] + v[2]],
        );
        let jacobian = [
            [1.0 + du[0][0], du[0][1], du[0][2]],
            [du[1][0], 1.0 + du[1][1], du[1][2]],
            [du[2][0], du[2][1], 1.0 + du[2][2]],
        ];
        let step = solve_3x3(jacobian, [-r[0], -r[1], -r[2]]).unwrap_or_else(|| {
            let grad = [
                jacobian[0][0] * r[0] + jacobian[1][0] * r[1] + jacobian[2][0] * r[2],
                jacobian[0][1] * r[0] + jacobian[1][1] * r[1] + jacobian[2][1] * r[2],
                jacobian[0][2] * r[0] + jacobian[1][2] * r[1] + jacobian[2][2] * r[2],
            ];
            let g2 = grad[0] * grad[0] + grad[1] * grad[1] + grad[2] * grad[2];
            if g2 > 1e-18 {
                let scale = (err * err) / g2;
                [-grad[0] * scale, -grad[1] * scale, -grad[2] * scale]
            } else {
                [-r[0], -r[1], -r[2]]
            }
        });
        let mut accepted = false;
        let mut alpha = 1.0_f64;
        for _ in 0..12 {
            let cand = [
                v[0] + alpha * step[0],
                v[1] + alpha * step[1],
                v[2] + alpha * step[2],
            ];
            let (cand_r, cand_err) = eval_residual(forward, pos, cand);
            if cand_err < err {
                v = cand;
                r = cand_r;
                err = cand_err;
                accepted = true;
                break;
            }
            alpha *= 0.5;
        }
        if !accepted {
            let mut fp_alpha = 0.5_f64;
            for _ in 0..12 {
                let cand = [
                    v[0] - fp_alpha * r[0],
                    v[1] - fp_alpha * r[1],
                    v[2] - fp_alpha * r[2],
                ];
                let (cand_r, cand_err) = eval_residual(forward, pos, cand);
                if cand_err < err {
                    v = cand;
                    r = cand_r;
                    err = cand_err;
                    accepted = true;
                    break;
                }
                fp_alpha *= 0.5;
            }
        }
        if !accepted {
            break;
        }
    }
    (v, err)
}

/// The per-voxel inverse of a voxel-unit displacement field: solves `v(x) + u(x + v(x)) = 0`
/// by damped Newton iteration against the edge-clamped field, restarting from the clamped
/// target where the first solve leaves a residual above 1e-5 voxels. Returns the best estimate
/// at every voxel without checking it; `invert_warp` adds the invertibility and residual checks.
fn invert_voxel_field(forward: &VectorField, iterations: usize) -> VectorField {
    let dims = forward.grid.dims;
    let steps = iterations.max(1);
    let mut inverse = VectorField {
        grid: forward.grid.clone(),
        data: vec![[0.0_f32; 3]; forward.data.len()],
    };
    for_each_z(&mut inverse.data, dims[2], |z, slab| {
        for (row, y) in slab.chunks_exact_mut(dims[0]).zip(0..dims[1]) {
            let line = dims[0] * (y + dims[1] * z);
            for (x, out) in row.iter_mut().enumerate() {
                let pos = [x as f64, y as f64, z as f64];
                let (mut best_v, best_err) = solve_voxel_inverse(forward, pos, [0.0; 3], steps);
                if best_err > 1e-5 {
                    let u0 = forward.data[line + x];
                    let clamped = std::array::from_fn(|axis| {
                        let target = (pos[axis] - u0[axis] as f64)
                            .clamp(0.0, (dims[axis].saturating_sub(1)) as f64);
                        target - pos[axis]
                    });
                    let (alt_v, alt_err) = solve_voxel_inverse(forward, pos, clamped, steps);
                    if alt_err < best_err {
                        best_v = alt_v;
                    }
                }
                *out = [best_v[0] as f32, best_v[1] as f32, best_v[2] as f32];
            }
        }
    });
    inverse
}

/// Computes the inverse of a saved physical-LPS displacement field by solving
/// `v(x) + u(x + v(x)) = 0` in voxel space against the edge-clamped field
/// extension using per-voxel damped 3D Newton iteration. Rejects non-invertible
/// (folded or collapsing) fields where `det(I + Du) <= 0` at any cell corner,
/// face centre, or cell centre, and fails if the final composition residual
/// exceeds 0.01 voxels.
pub fn invert_warp(field: &VectorField, iterations: usize) -> Result<VectorField> {
    let forward = lps_to_voxel(field)?;
    check_invertible(&forward)?;
    let inverse = invert_voxel_field(&forward, iterations);
    let dims = forward.grid.dims;
    let mut max_residual = 0.0_f64;
    for z in 0..dims[2] {
        for y in 0..dims[1] {
            let line = dims[0] * (y + dims[1] * z);
            for x in 0..dims[0] {
                let index = line + x;
                let pos = [x as f64, y as f64, z as f64];
                let v = inverse.data[index];
                let (_, err) =
                    eval_residual(&forward, pos, [v[0] as f64, v[1] as f64, v[2] as f64]);
                if !err.is_finite() {
                    return Err(Error(
                        "warp inversion produced non-finite displacement".into(),
                    ));
                }
                max_residual = max_residual.max(err);
            }
        }
    }
    if max_residual > 1e-2 {
        return Err(Error(format!(
            "warp inversion did not converge (max composition residual {max_residual:.4} voxels)"
        )));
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
        UNRESTRICTED,
        DeformableUpdate::Stationary,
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
/// optional fixed (`-gm`) and moving (`-mm`) masks, computing the inverse warp
/// (`exp(-v, 6)`) only when `compute_inverse` is true.
#[allow(clippy::too_many_arguments)]
pub fn register_svf_multichannel_optional_inverse(
    channels: Vec<Channel>,
    fixed_mask: Option<NiftiImage>,
    moving_mask: Option<NiftiImage>,
    metric: SvfMetric,
    iterations: [usize; 3],
    verbose: bool,
    compute_inverse: bool,
    dump: impl FnMut(&str, &VectorField),
) -> Result<(VectorField, Option<VectorField>)> {
    register_svf_internal(
        channels,
        fixed_mask,
        moving_mask,
        metric,
        iterations,
        UNRESTRICTED,
        DeformableUpdate::Stationary,
        verbose,
        compute_inverse,
        dump,
    )
}

/// `register_svf_multichannel_optional_inverse` with ANTs' `--restrict-deformation`:
/// each iteration's metric gradient is scaled per axis of the fixed image's voxel
/// grid (i, j, k) before it is smoothed and normalized. A weight of 0 freezes that
/// axis; sdcflows' SyN-SDC uses 1 on the phase-encoding axis and 0.1 on the others.
/// Weights must be finite, non-negative and not all zero; `[1, 1, 1]` is the
/// unrestricted registration, bit for bit.
#[allow(clippy::too_many_arguments)]
pub fn register_svf_multichannel_restricted(
    channels: Vec<Channel>,
    fixed_mask: Option<NiftiImage>,
    moving_mask: Option<NiftiImage>,
    metric: SvfMetric,
    iterations: [usize; 3],
    restrict: [f64; 3],
    verbose: bool,
    compute_inverse: bool,
    dump: impl FnMut(&str, &VectorField),
) -> Result<(VectorField, Option<VectorField>)> {
    register_svf_internal(
        channels,
        fixed_mask,
        moving_mask,
        metric,
        iterations,
        restrict,
        DeformableUpdate::Stationary,
        verbose,
        compute_inverse,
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
    let (forward, inverse) = register_svf_multichannel_optional_inverse(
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

/// Multichannel deformable registration with either update: Greedy's `-sv`
/// (`DeformableUpdate::Stationary`, what the `register_svf*` functions run) or its default
/// (`DeformableUpdate::Compositive`). Masks, restriction weights and the inverse are as in
/// `register_svf_multichannel_restricted`. With the compositive update the inverse is solved per
/// voxel like Greedy's `-iw`; it returns the best estimate where a voxel does not converge, as
/// Greedy does, rather than failing as `invert_warp` does.
#[allow(clippy::too_many_arguments)]
pub fn register_deformable_multichannel(
    channels: Vec<Channel>,
    fixed_mask: Option<NiftiImage>,
    moving_mask: Option<NiftiImage>,
    metric: SvfMetric,
    iterations: [usize; 3],
    restrict: [f64; 3],
    update: DeformableUpdate,
    verbose: bool,
    compute_inverse: bool,
    dump: impl FnMut(&str, &VectorField),
) -> Result<(VectorField, Option<VectorField>)> {
    register_svf_internal(
        channels,
        fixed_mask,
        moving_mask,
        metric,
        iterations,
        restrict,
        update,
        verbose,
        compute_inverse,
        dump,
    )
}

#[allow(clippy::too_many_arguments)]
fn register_svf_internal(
    channels: Vec<Channel>,
    fixed_mask: Option<NiftiImage>,
    moving_mask: Option<NiftiImage>,
    metric: SvfMetric,
    iterations: [usize; 3],
    restrict: [f64; 3],
    update: DeformableUpdate,
    verbose: bool,
    compute_inverse: bool,
    mut dump: impl FnMut(&str, &VectorField),
) -> Result<(VectorField, Option<VectorField>)> {
    let weights_f32 = restrict.map(|w| w as f32);
    if restrict.iter().any(|w| !w.is_finite() || *w < 0.0)
        || weights_f32.iter().any(|w| !w.is_finite())
        || weights_f32.iter().all(|w| *w == 0.0)
    {
        return Err(Error(
            "deformation restriction weights must be finite, non-negative and not all zero".into(),
        ));
    }
    let restrict_weights = (restrict != UNRESTRICTED).then_some(weights_f32);
    if matches!(metric, SvfMetric::Ncc([0, 0, 0])) {
        return Err(Error(
            "NCC radius must have at least one non-zero component".into(),
        ));
    }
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
        let has_foreground = match metric {
            SvfMetric::Nmi => mask.data.iter().any(|&v| v > 0.0),
            SvfMetric::Ncc(_) => mask.data.iter().any(|&v| v >= 0.5),
        };
        if !has_foreground {
            return Err(Error(
                "fixed mask (-gm) contains no foreground voxels".into(),
            ));
        }
    }
    if let Some(mask) = &moving_mask {
        if !grids_match(&fixed_grid, &mask.grid, 1e-4) {
            return Err(Error(
                "SV registration requires moving mask resampled onto the fixed grid".into(),
            ));
        }
        if mask.data.iter().all(|&v| v < 0.5) {
            return Err(Error(
                "moving mask (-mm) contains no foreground voxels".into(),
            ));
        }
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
    let moving_mask_levels = match metric {
        SvfMetric::Ncc(_) => moving_mask.map(crate::pyramid::build_ncc_mask),
        SvfMetric::Nmi => moving_mask.map(build_pyramid),
    }
    .transpose()?;
    if let Some(level_masks) = &masks {
        let any_active_level = iterations.iter().any(|&n| n > 0);
        let any_active_foreground = iterations
            .iter()
            .enumerate()
            .any(|(level, &n)| n > 0 && level_masks[level].iter().any(|&v| v));
        if any_active_level && !any_active_foreground {
            return Err(Error(
                "fixed mask (-gm) has no foreground voxels at any active resolution level".into(),
            ));
        }
    }
    if let Some(level_mm) = &moving_mask_levels {
        let any_active_level = iterations.iter().any(|&n| n > 0);
        let any_active_foreground = iterations
            .iter()
            .enumerate()
            .any(|(level, &n)| n > 0 && level_mm[level].data.iter().any(|&v| v >= 0.5));
        if any_active_level && !any_active_foreground {
            return Err(Error(
                "moving mask (-mm) has no foreground voxels at any active resolution level".into(),
            ));
        }
    }
    if let (Some(level_masks), Some(level_mm)) = (&masks, &moving_mask_levels) {
        let any_active_level = iterations.iter().any(|&n| n > 0);
        let any_shared_foreground = iterations.iter().enumerate().any(|(level, &n)| {
            n > 0
                && level_masks[level].iter().any(|&v| v)
                && level_mm[level].data.iter().any(|&v| v >= 0.5)
        });
        if any_active_level && !any_shared_foreground {
            return Err(Error(
                "fixed mask (-gm) and moving mask (-mm) share no active resolution level with foreground voxels"
                    .into(),
            ));
        }
    }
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
        if mask.is_some_and(|m| m.iter().all(|&v| !v)) {
            continue;
        }
        let moving_mask_level = moving_mask_levels.as_ref().map(|m| &m[level]);
        if moving_mask_level.is_some_and(|m| m.data.iter().all(|&v| v < 0.5)) {
            continue;
        }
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
        let mut composed_scratch = (update == DeformableUpdate::Compositive)
            .then(|| vec![[0.0_f32; 3]; velocity.data.len()]);
        for iteration in 0..iterations[level] {
            // `velocity` holds the stationary velocity (Stationary) or the displacement itself
            // (Compositive), in voxels of this level.
            let exponentiated;
            let displacement = match update {
                DeformableUpdate::Stationary => {
                    exponentiated = exp(&velocity, 6)?;
                    &exponentiated
                }
                DeformableUpdate::Compositive => &velocity,
            };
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
                        displacement,
                    )?,
                    (SvfMetric::Ncc(radius), _) => {
                        let (sum_ncc, valid, field) = ncc_gradient_masked(
                            &fixed_pyramids[ch][level],
                            &moving_pyramids[ch][level],
                            mask,
                            moving_mask_level,
                            radius,
                            displacement,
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
            if !total_score.is_finite()
                || gradient
                    .data
                    .iter()
                    .any(|v| !v[0].is_finite() || !v[1].is_finite() || !v[2].is_finite())
            {
                return Err(Error(
                    "SV registration metric is undefined (no valid overlapping voxels)".into(),
                ));
            }
            if verbose {
                println!("Level {level:03}  Iter {iteration:05}    Energy = {total_score:.6}");
            }
            dump(
                &format!("gradient_lev{level:02}_iter{iteration:04}"),
                &gradient,
            );
            if let Some(weights) = restrict_weights {
                for g in &mut gradient.data {
                    for axis in 0..3 {
                        g[axis] *= weights[axis];
                    }
                }
            }
            gradient = smooth_field(&gradient, [1.732_050_8; 3])?;
            normalize(&mut gradient, 1.0);
            dump(
                &format!("optflow_lev{level:02}_iter{iteration:04}"),
                &gradient,
            );
            match update {
                DeformableUpdate::Stationary => {
                    for (velocity, gradient) in velocity.data.iter_mut().zip(gradient.data) {
                        for component in 0..3 {
                            velocity[component] += gradient[component] / 128.0;
                        }
                    }
                }
                DeformableUpdate::Compositive => {
                    let scratch = composed_scratch
                        .as_mut()
                        .expect("compositive scratch allocated");
                    compose_update(&velocity, &gradient, scratch);
                    std::mem::swap(&mut velocity.data, scratch);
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
    if update == DeformableUpdate::Compositive {
        let inverse = compute_inverse.then(|| voxel_to_lps(invert_voxel_field(&velocity, 40)));
        return Ok((voxel_to_lps(velocity), inverse));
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
