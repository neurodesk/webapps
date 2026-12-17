use crate::ncc::ncc_affine_voxel_sums;
use crate::nmi::{
    check_mask_grid, corner_gradient, histogram_sample, joint_histogram, mask_bins, masked_pyramid,
    score_from_histogram, score_gradient_from_histogram,
};
use crate::par::map_z;
use crate::reslice::{trilinear_scalar, trilinear_scalar_gradient};
use crate::{
    Channel, Error, Grid, Mat4, NiftiImage, PYRAMID_FACTORS, Result, bin_image, build_pyramid,
    downsample_grid, grids_match,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AffineMetric {
    Ssd,
    Nmi,
    /// Greedy's `-m NCC rxryrz`: the box-window radius in voxels.
    Ncc([usize; 3]),
}

#[derive(Clone, Copy, Debug)]
pub struct AffineOptions {
    pub iterations: usize,
    pub verbose: bool,
    /// Standard deviation, in moving voxels, of the fixed per-sample offset
    /// Greedy adds to every affine sample position (`-jitter`, default 0.5).
    /// Zero samples exactly at the mapped voxel centres.
    pub jitter: f64,
}

/// Greedy's default `-jitter`.
pub const DEFAULT_JITTER: f64 = 0.5;

impl Default for AffineOptions {
    fn default() -> Self {
        Self {
            iterations: 100,
            verbose: false,
            jitter: DEFAULT_JITTER,
        }
    }
}

/// Greedy's affine jitter image: one Gaussian offset per fixed voxel, drawn
/// once per pyramid level and added to the sample position in moving voxel
/// space (`MultiComponentImageMetricBase`). Partial-volume histograms have a
/// cusp wherever samples land on voxel centres, which on a shared grid makes
/// the identity a spurious local optimum; the offsets smooth it away.
/// Greedy seeds from the clock; greedy-rs seeds from the grid so every run
/// is reproducible.
fn jitter_field(dims: [usize; 3], sigma: f64) -> Option<Vec<[f64; 3]>> {
    if sigma <= 0.0 {
        return None;
    }
    let mut random = SplitMix(
        0x6a69_7474_6572 ^ ((dims[0] as u64) << 40 | (dims[1] as u64) << 20 | dims[2] as u64),
    );
    let count = dims[0] * dims[1] * dims[2];
    Some(
        (0..count)
            .map(|_| std::array::from_fn(|_| sigma * random.gaussian()))
            .collect(),
    )
}

/// SplitMix64: a small, fixed-seed generator for reproducible jitter.
struct SplitMix(u64);

impl SplitMix {
    fn unit(&mut self) -> f64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^= z >> 31;
        (z >> 11) as f64 / (1u64 << 53) as f64
    }

    /// Standard normal by Box--Muller.
    fn gaussian(&mut self) -> f64 {
        let radius = (-2.0 * (1.0 - self.unit()).ln()).sqrt();
        radius * (std::f64::consts::TAU * self.unit()).cos()
    }
}

fn jittered(position: [f64; 3], jitter: Option<&[[f64; 3]]>, sample: usize) -> [f64; 3] {
    match jitter {
        Some(offsets) => std::array::from_fn(|axis| position[axis] + offsets[sample][axis]),
        None => position,
    }
}

pub fn parameters(matrix: Mat4) -> [f64; 12] {
    let mut out = [0.0; 12];
    for row in 0..3 {
        out[row * 4] = matrix.0[row][3];
        for column in 0..3 {
            out[row * 4 + column + 1] = matrix.0[row][column];
        }
    }
    out
}

pub fn matrix(parameters: [f64; 12]) -> Mat4 {
    let mut matrix = Mat4::IDENTITY;
    for row in 0..3 {
        matrix.0[row][3] = parameters[row * 4];
        for column in 0..3 {
            matrix.0[row][column] = parameters[row * 4 + column + 1];
        }
    }
    matrix
}

/// Greedy's affine initialisation: the physical identity, its default, or
/// `-ia-image-centers`. On a whole-head T1 to template pair the masked NMI
/// landscape has a degenerate basin that an image-centres start can fall
/// into while the identity start converges (#623), so the two are not
/// interchangeable. Neither converges on every subject; `Matrix` (`-ia FILE`)
/// starts from a physical RAS matrix as `-o` writes it, such as the unmasked
/// affine of the same pair.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum AffineStart {
    Identity,
    ImageCenters,
    Matrix(Mat4),
}

/// Greedy's `-ia-image-centers`: voxel coordinates are `dims / 2`, not
/// `(dims - 1) / 2`; the returned transform is fixed RAS -> moving RAS.
pub fn image_centers(fixed: &Grid, moving: &Grid) -> Mat4 {
    let fixed_center = fixed.voxel_to_lps(fixed.dims.map(|x| x as f64 / 2.0));
    let moving_center = moving.voxel_to_lps(moving.dims.map(|x| x as f64 / 2.0));
    let fixed_center = Grid::ras_from_lps(fixed_center);
    let moving_center = Grid::ras_from_lps(moving_center);
    let mut matrix = Mat4::IDENTITY;
    for axis in 0..3 {
        matrix.0[axis][3] = moving_center[axis] - fixed_center[axis];
    }
    matrix
}

fn ras_from_voxel(grid: &Grid) -> Mat4 {
    let mut ras = grid.lps_from_voxel.0;
    for value in &mut ras[0] {
        *value = -*value;
    }
    for value in &mut ras[1] {
        *value = -*value;
    }
    Mat4(ras)
}

fn product(left: Mat4, right: Mat4) -> Mat4 {
    Mat4(std::array::from_fn(|row| {
        std::array::from_fn(|column| (0..4).map(|k| left.0[row][k] * right.0[k][column]).sum())
    }))
}

/// Greedy maps physical parameters in double then stores its voxel transform
/// in `MatrixOffsetTransformBase<float>` for a `-float` run.
fn voxel_transform(fixed: &Grid, moving: &Grid, matrix: Mat4) -> Result<Mat4> {
    let transform = product(
        product(ras_from_voxel(moving).inverse()?, matrix),
        ras_from_voxel(fixed),
    );
    let mut values = transform.0;
    for row in values.iter_mut().take(3) {
        for value in row {
            *value = *value as f32 as f64;
        }
    }
    Ok(Mat4(values))
}

/// Per-evaluation sums in fixed voxel space: `offset` = sum of sample
/// gradients, `linear[r][c]` = sum of gradient_r * index_c. Greedy accumulates
/// the same way and maps to physical parameters once per evaluation.
#[derive(Clone, Copy, Default)]
struct VoxelSums {
    offset: [f64; 3],
    linear: [[f64; 3]; 3],
}

impl VoxelSums {
    fn add(&mut self, gradient: [f64; 3], index: [f64; 3]) {
        for ((offset, row), g) in self.offset.iter_mut().zip(&mut self.linear).zip(gradient) {
            *offset += g;
            for (entry, i) in row.iter_mut().zip(index) {
                *entry += g * i;
            }
        }
    }
    fn merge(&mut self, other: &VoxelSums) {
        for r in 0..3 {
            self.offset[r] += other.offset[r];
            for c in 0..3 {
                self.linear[r][c] += other.linear[r][c];
            }
        }
    }
    /// Chain rule through `A_vox = Qm^-1 A Qf`, `b_vox = Qm^-1 (A s_f + b) + ...`
    /// for RAS parameters `[b0, A00, A01, A02, b1, ...]`.
    fn physical(&self, fixed: &Grid, moving: &Grid) -> Result<[f64; 12]> {
        let q_fixed = ras_from_voxel(fixed).0;
        let q_moving_inverse = ras_from_voxel(moving).inverse()?.0;
        let mut out = [0.0; 12];
        for r in 0..3 {
            // Rows of Qm^-T are the columns of Qm^-1.
            let weighted: [f64; 3] = std::array::from_fn(|k| q_moving_inverse[k][r]);
            out[r * 4] = (0..3).map(|k| weighted[k] * self.offset[k]).sum();
            for c in 0..3 {
                out[r * 4 + c + 1] = (0..3)
                    .map(|k| {
                        weighted[k]
                            * ((0..3)
                                .map(|j| self.linear[k][j] * q_fixed[c][j])
                                .sum::<f64>()
                                + self.offset[k] * q_fixed[c][3])
                    })
                    .sum();
            }
        }
        Ok(out)
    }
}

/// Evaluates one full-resolution affine metric. This is the shared, testable
/// objective used by the affine optimizer.
pub fn score(
    fixed: &NiftiImage,
    moving: &NiftiImage,
    matrix: Mat4,
    metric: AffineMetric,
) -> Result<f64> {
    let voxel_matrix = voxel_transform(&fixed.grid, &moving.grid, matrix)?;
    let dims = fixed.grid.dims;
    match metric {
        AffineMetric::Ssd => {
            let slabs = map_z(dims[2], |z| {
                let mut ssd = 0.0;
                for y in 0..dims[1] {
                    let line = dims[0] * (y + dims[1] * z);
                    for x in 0..dims[0] {
                        let voxel = voxel_matrix.apply([x as f64, y as f64, z as f64]);
                        let delta =
                            fixed.data[line + x] as f64 - trilinear_scalar(moving, voxel) as f64;
                        ssd += delta * delta;
                    }
                }
                ssd
            });
            Ok(slabs.iter().sum::<f64>() / fixed.data.len() as f64)
        }
        AffineMetric::Nmi => {
            let fixed_bins = bin_image(fixed)?;
            let moving_bins = bin_image(moving)?;
            let step = [
                voxel_matrix.0[0][0],
                voxel_matrix.0[1][0],
                voxel_matrix.0[2][0],
            ];
            let (joint, sum) = joint_histogram(&fixed_bins, dims, |line, y, z, corners| {
                let mut position = voxel_matrix.apply([0.0, y as f64, z as f64]);
                for x in 0..dims[0] {
                    corners(
                        line + x,
                        histogram_sample::<false>(&moving.grid, &moving_bins, position),
                    );
                    for axis in 0..3 {
                        position[axis] += step[axis];
                    }
                }
            })?;
            score_from_histogram(&joint, sum)
        }
        AffineMetric::Ncc(radius) => {
            let (value, _, _) =
                ncc_affine_voxel_sums(fixed, moving, None, None, radius, voxel_matrix, None, None)?;
            Ok(value)
        }
    }
}

/// NCC value and derivative with respect to the 12 physical-RAS affine
/// parameters `[b0, A00, A01, A02, b1, ...]`.
pub fn ncc_score_gradient_affine(
    fixed: &NiftiImage,
    moving: &NiftiImage,
    radius: [usize; 3],
    transform: Mat4,
) -> Result<(f64, [f64; 12])> {
    ncc_score_gradient_masked(fixed, moving, None, None, radius, transform, None)
}

#[allow(clippy::too_many_arguments)]
fn ncc_score_gradient_masked(
    fixed: &NiftiImage,
    moving: &NiftiImage,
    fixed_mask: Option<&[bool]>,
    moving_mask: Option<&NiftiImage>,
    radius: [usize; 3],
    transform: Mat4,
    jitter: Option<&[[f64; 3]]>,
) -> Result<(f64, [f64; 12])> {
    let voxel_matrix = voxel_transform(&fixed.grid, &moving.grid, transform)?;
    let mask_matrix = moving_mask
        .map(|mm| voxel_transform(&fixed.grid, &mm.grid, transform))
        .transpose()?;
    let (value, offset, linear) = ncc_affine_voxel_sums(
        fixed,
        moving,
        fixed_mask,
        moving_mask,
        radius,
        voxel_matrix,
        mask_matrix,
        jitter,
    )?;
    let sums = VoxelSums { offset, linear };
    Ok((value, sums.physical(&fixed.grid, &moving.grid)?))
}

/// SSD value and derivative with respect to the 12 physical-RAS affine
/// parameters `[b0, A00, A01, A02, b1, ...]`.
pub fn ssd_score_gradient(
    fixed: &NiftiImage,
    moving: &NiftiImage,
    transform: Mat4,
) -> Result<(f64, [f64; 12])> {
    ssd_score_gradient_jittered(fixed, moving, None, transform, None)
}

fn ssd_score_gradient_jittered(
    fixed: &NiftiImage,
    moving: &NiftiImage,
    moving_mask: Option<&NiftiImage>,
    transform: Mat4,
    jitter: Option<&[[f64; 3]]>,
) -> Result<(f64, [f64; 12])> {
    let voxel_matrix = voxel_transform(&fixed.grid, &moving.grid, transform)?;
    let mask_matrix = moving_mask
        .map(|mm| voxel_transform(&fixed.grid, &mm.grid, transform))
        .transpose()?;
    let dims = fixed.grid.dims;
    let slabs = map_z(dims[2], |z| {
        let mut value = 0.0;
        let mut sums = VoxelSums::default();
        let mut count = 0_usize;
        for y in 0..dims[1] {
            let line = dims[0] * (y + dims[1] * z);
            for x in 0..dims[0] {
                let index = [x as f64, y as f64, z as f64];
                if let (Some(mm), Some(mm_matrix)) = (moving_mask, mask_matrix) {
                    let mask_pos = jittered(mm_matrix.apply(index), jitter, line + x);
                    if trilinear_scalar(mm, mask_pos) < 0.5 {
                        continue;
                    }
                }
                count += 1;
                let (sample, voxel_gradient) = trilinear_scalar_gradient(
                    moving,
                    jittered(voxel_matrix.apply(index), jitter, line + x),
                );
                let delta = sample as f64 - fixed.data[line + x] as f64;
                value += delta * delta;
                sums.add(voxel_gradient.map(|g| 2.0 * delta * g), index);
            }
        }
        (value, sums, count)
    });
    let mut total_value = 0.0;
    let mut sums = VoxelSums::default();
    let mut valid = 0_usize;
    for (slab_value, slab_sums, slab_count) in &slabs {
        total_value += slab_value;
        sums.merge(slab_sums);
        valid += slab_count;
    }
    if valid == 0 {
        return Ok((f64::NAN, [f64::NAN; 12]));
    }
    let count = valid as f64;
    Ok((
        total_value / count,
        sums.physical(&fixed.grid, &moving.grid)?.map(|g| g / count),
    ))
}

fn merge(slabs: Vec<(f64, VoxelSums)>) -> (f64, VoxelSums) {
    let mut value = 0.0;
    let mut sums = VoxelSums::default();
    for (slab_value, slab_sums) in &slabs {
        value += slab_value;
        sums.merge(slab_sums);
    }
    (value, sums)
}

/// NMI value and derivative with respect to the 12 physical-RAS affine
/// parameters. Histogram derivatives follow Greedy's eight-corner spatial
/// partial-volume accumulation.
pub fn nmi_score_gradient_affine(
    fixed: &NiftiImage,
    moving: &NiftiImage,
    transform: Mat4,
) -> Result<(f64, [f64; 12])> {
    nmi_score_gradient_binned(
        fixed,
        &bin_image(fixed)?,
        moving,
        &bin_image(moving)?,
        None,
        transform,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
fn nmi_score_gradient_binned(
    fixed: &NiftiImage,
    fixed_bins: &[u8],
    moving: &NiftiImage,
    moving_bins: &[u8],
    moving_mask: Option<&NiftiImage>,
    transform: Mat4,
    jitter: Option<&[[f64; 3]]>,
) -> Result<(f64, [f64; 12])> {
    let voxel_matrix = voxel_transform(&fixed.grid, &moving.grid, transform)?;
    let mask_matrix = moving_mask
        .map(|mm| voxel_transform(&fixed.grid, &mm.grid, transform))
        .transpose()?;
    let dims = fixed.grid.dims;
    // Sample positions advance by one matrix column per x, like Greedy.
    let step = [
        voxel_matrix.0[0][0],
        voxel_matrix.0[1][0],
        voxel_matrix.0[2][0],
    ];
    let mask_step = mask_matrix.map(|m| [m.0[0][0], m.0[1][0], m.0[2][0]]);
    let line_start = |y: usize, z: usize| voxel_matrix.apply([0.0, y as f64, z as f64]);
    // Two passes over the samples: the histogram first, then its per-bin
    // derivatives spread back to the voxels. Recomputing the eight corners is
    // far cheaper than storing them.
    let (joint, sum) = joint_histogram(fixed_bins, dims, |line, y, z, corners| {
        let mut position = line_start(y, z);
        let mut mask_pos = mask_matrix.map(|m| m.apply([0.0, y as f64, z as f64]));
        for x in 0..dims[0] {
            let masked_out = if let (Some(mm), Some(mpos)) = (moving_mask, mask_pos) {
                trilinear_scalar(mm, jittered(mpos, jitter, line + x)) < 0.5
            } else {
                false
            };
            if masked_out {
                corners(line + x, ([0; 8], [0.0; 8], [[0.0; 3]; 8]));
            } else {
                corners(
                    line + x,
                    histogram_sample::<false>(
                        &moving.grid,
                        moving_bins,
                        jittered(position, jitter, line + x),
                    ),
                );
            }
            for axis in 0..3 {
                position[axis] += step[axis];
            }
            if let (Some(mpos), Some(mstep)) = (mask_pos.as_mut(), mask_step) {
                for axis in 0..3 {
                    mpos[axis] += mstep[axis];
                }
            }
        }
    })?;
    let (value, weights) = score_gradient_from_histogram(&joint, sum)?;
    let slabs = map_z(dims[2], |z| {
        let mut sums = VoxelSums::default();
        for y in 0..dims[1] {
            let line = dims[0] * (y + dims[1] * z);
            let mut position = line_start(y, z);
            let mut mask_pos = mask_matrix.map(|m| m.apply([0.0, y as f64, z as f64]));
            for x in 0..dims[0] {
                let fixed_bin = fixed_bins[line + x] as usize;
                let masked_out = if let (Some(mm), Some(mpos)) = (moving_mask, mask_pos) {
                    trilinear_scalar(mm, jittered(mpos, jitter, line + x)) < 0.5
                } else {
                    false
                };
                if fixed_bin != 0 && !masked_out {
                    let (corners, _, derivatives) = histogram_sample::<true>(
                        &moving.grid,
                        moving_bins,
                        jittered(position, jitter, line + x),
                    );
                    sums.add(
                        corner_gradient(&weights, fixed_bin, corners, derivatives),
                        [x as f64, y as f64, z as f64],
                    );
                }
                for axis in 0..3 {
                    position[axis] += step[axis];
                }
                if let (Some(mpos), Some(mstep)) = (mask_pos.as_mut(), mask_step) {
                    for axis in 0..3 {
                        mpos[axis] += mstep[axis];
                    }
                }
            }
        }
        (0.0, sums)
    });
    Ok((value, merge(slabs).1.physical(&fixed.grid, &moving.grid)?))
}

struct LevelChannel<'a> {
    fixed: &'a NiftiImage,
    moving: &'a NiftiImage,
    weight: f64,
    bins: Option<(Vec<u8>, Vec<u8>)>,
}

fn evaluate_channel(
    channel: &LevelChannel<'_>,
    fixed_mask: Option<&[bool]>,
    moving_mask: Option<&NiftiImage>,
    jitter: Option<&[[f64; 3]]>,
    transform: Mat4,
    metric: AffineMetric,
) -> Result<(f64, [f64; 12])> {
    match (metric, &channel.bins) {
        (AffineMetric::Ssd, _) => ssd_score_gradient_jittered(
            channel.fixed,
            channel.moving,
            moving_mask,
            transform,
            jitter,
        ),
        // Greedy minimizes -10000 times NMI or NCC rather than maximizing an
        // unscaled score. The constant changes its first Netlib step.
        (AffineMetric::Nmi, Some((fixed_bins, moving_bins))) => {
            let (value, gradient) = nmi_score_gradient_binned(
                channel.fixed,
                fixed_bins,
                channel.moving,
                moving_bins,
                moving_mask,
                transform,
                jitter,
            )?;
            Ok((-10_000.0 * value, gradient.map(|entry| -10_000.0 * entry)))
        }
        (AffineMetric::Nmi, None) => unreachable!("NMI bins are computed per level"),
        (AffineMetric::Ncc(radius), _) => {
            let (value, gradient) = ncc_score_gradient_masked(
                channel.fixed,
                channel.moving,
                fixed_mask,
                moving_mask,
                radius,
                transform,
                jitter,
            )?;
            Ok((-10_000.0 * value, gradient.map(|entry| -10_000.0 * entry)))
        }
    }
}

fn evaluate_channels(
    channels: &[LevelChannel<'_>],
    fixed_mask: Option<&[bool]>,
    moving_mask: Option<&NiftiImage>,
    jitter: Option<&[[f64; 3]]>,
    transform: Mat4,
    metric: AffineMetric,
) -> Result<(f64, [f64; 12])> {
    if channels.len() == 1 && channels[0].weight == 1.0 {
        return evaluate_channel(
            &channels[0],
            fixed_mask,
            moving_mask,
            jitter,
            transform,
            metric,
        );
    }
    let mut total_value = 0.0;
    let mut total_gradient = [0.0; 12];
    for channel in channels {
        let (value, gradient) =
            evaluate_channel(channel, fixed_mask, moving_mask, jitter, transform, metric)?;
        total_value += channel.weight * value;
        for (acc, entry) in total_gradient.iter_mut().zip(gradient) {
            *acc += channel.weight * entry;
        }
    }
    Ok((total_value, total_gradient))
}

#[allow(clippy::too_many_arguments)]
fn evaluate(
    channels: &[LevelChannel<'_>],
    fixed_mask: Option<&[bool]>,
    moving_mask: Option<&NiftiImage>,
    jitter: Option<&[[f64; 3]]>,
    scaled: [f64; 12],
    scale: [f64; 12],
    metric: AffineMetric,
) -> Result<(f64, [f64; 12])> {
    let parameters = std::array::from_fn(|index| scaled[index] / scale[index]);
    let (value, gradient) = evaluate_channels(
        channels,
        fixed_mask,
        moving_mask,
        jitter,
        matrix(parameters),
        metric,
    )?;
    Ok((
        value,
        std::array::from_fn(|index| gradient[index] / scale[index]),
    ))
}

fn rigid_matrix(parameters: [f64; 6]) -> Mat4 {
    let [tx, ty, tz, rx, ry, rz] = parameters;
    let (sx, cx) = rx.sin_cos();
    let (sy, cy) = ry.sin_cos();
    let (sz, cz) = rz.sin_cos();
    Mat4([
        [cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx, tx],
        [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx, ty],
        [-sy, cy * sx, cy * cx, tz],
        [0.0, 0.0, 0.0, 1.0],
    ])
}

fn rigid_parameters(matrix: Mat4) -> [f64; 6] {
    let ry = (-matrix.0[2][0]).clamp(-1.0, 1.0).asin();
    let cy = ry.cos();
    let (rx, rz) = if cy.abs() > 1e-8 {
        (
            matrix.0[2][1].atan2(matrix.0[2][2]),
            matrix.0[1][0].atan2(matrix.0[0][0]),
        )
    } else {
        (0.0, (-matrix.0[0][1]).atan2(matrix.0[1][1]))
    };
    [matrix.0[0][3], matrix.0[1][3], matrix.0[2][3], rx, ry, rz]
}

#[allow(clippy::too_many_arguments)]
fn evaluate_rigid(
    channels: &[LevelChannel<'_>],
    fixed_mask: Option<&[bool]>,
    moving_mask: Option<&NiftiImage>,
    jitter: Option<&[[f64; 3]]>,
    scaled: [f64; 12],
    scale: [f64; 12],
    metric: AffineMetric,
) -> Result<(f64, [f64; 12])> {
    let rigid = std::array::from_fn(|index| scaled[index] / scale[index]);
    let transform = rigid_matrix(rigid);
    let (value, affine_gradient) =
        evaluate_channels(channels, fixed_mask, moving_mask, jitter, transform, metric)?;
    let mut gradient = [0.0; 12];
    gradient[0] = affine_gradient[0];
    gradient[1] = affine_gradient[4];
    gradient[2] = affine_gradient[8];
    let epsilon = 1e-6;
    for angle in 3..6 {
        let mut before = rigid;
        let mut after = rigid;
        before[angle] -= epsilon;
        after[angle] += epsilon;
        let before = rigid_matrix(before);
        let after = rigid_matrix(after);
        gradient[angle] = (0..3)
            .flat_map(|row| (0..3).map(move |column| (row, column)))
            .map(|(row, column)| {
                affine_gradient[row * 4 + column + 1]
                    * (after.0[row][column] - before.0[row][column])
                    / (2.0 * epsilon)
            })
            .sum();
    }
    Ok((
        value,
        std::array::from_fn(|index| gradient[index] / scale[index]),
    ))
}

fn dot(left: [f64; 12], right: [f64; 12]) -> f64 {
    left.into_iter().zip(right).map(|(a, b)| a * b).sum()
}

fn norm(values: [f64; 12]) -> f64 {
    dot(values, values).sqrt()
}

type ValueGradient = (f64, [f64; 12]);
type LineSearchResult = ([f64; 12], f64, [f64; 12], f64);

// Direct translation of Netlib's LBFGS / MCSRCH / MCSTEP (Nocedal; More and
// Thuente). Keeping its state transitions intact matters because Greedy's
// accepted affine parameters depend on this exact trial-step sequence.
#[allow(clippy::too_many_arguments)]
fn mcstep(
    stx: &mut f64,
    fx: &mut f64,
    dx: &mut f64,
    sty: &mut f64,
    fy: &mut f64,
    dy: &mut f64,
    stp: &mut f64,
    fp: f64,
    dp: f64,
    brackt: &mut bool,
    stpmin: f64,
    stpmax: f64,
) -> bool {
    if (*brackt && (*stp <= stx.min(*sty) || *stp >= stx.max(*sty)))
        || *dx * (*stp - *stx) >= 0.0
        || stpmax < stpmin
    {
        return false;
    }
    let sgnd = dp * (*dx / dx.abs());
    let (stpf, bound) = if fp > *fx {
        let theta = 3.0 * (*fx - fp) / (*stp - *stx) + *dx + dp;
        let s = theta.abs().max(dx.abs()).max(dp.abs());
        let mut gamma = s * ((theta / s).powi(2) - (*dx / s) * (dp / s)).sqrt();
        if *stp < *stx {
            gamma = -gamma;
        }
        let p = (gamma - *dx) + theta;
        let q = ((gamma - *dx) + gamma) + dp;
        let stpc = *stx + (p / q) * (*stp - *stx);
        let stpq = *stx + (*dx / ((*fx - fp) / (*stp - *stx) + *dx) / 2.0) * (*stp - *stx);
        *brackt = true;
        (
            if (stpc - *stx).abs() < (stpq - *stx).abs() {
                stpc
            } else {
                stpc + (stpq - stpc) / 2.0
            },
            true,
        )
    } else if sgnd < 0.0 {
        let theta = 3.0 * (*fx - fp) / (*stp - *stx) + *dx + dp;
        let s = theta.abs().max(dx.abs()).max(dp.abs());
        let mut gamma = s * ((theta / s).powi(2) - (*dx / s) * (dp / s)).sqrt();
        if *stp > *stx {
            gamma = -gamma;
        }
        let p = (gamma - dp) + theta;
        let q = ((gamma - dp) + gamma) + *dx;
        let stpc = *stp + (p / q) * (*stx - *stp);
        let stpq = *stp + (dp / (dp - *dx)) * (*stx - *stp);
        *brackt = true;
        (
            if (stpc - *stp).abs() > (stpq - *stp).abs() {
                stpc
            } else {
                stpq
            },
            false,
        )
    } else if dp.abs() < dx.abs() {
        let theta = 3.0 * (*fx - fp) / (*stp - *stx) + *dx + dp;
        let s = theta.abs().max(dx.abs()).max(dp.abs());
        let mut gamma = s * ((theta / s).powi(2) - (*dx / s) * (dp / s)).max(0.0).sqrt();
        if *stp > *stx {
            gamma = -gamma;
        }
        let p = (gamma - dp) + theta;
        let q = (gamma + (*dx - dp)) + gamma;
        let r = p / q;
        let stpc = if r < 0.0 && gamma != 0.0 {
            *stp + r * (*stx - *stp)
        } else if *stp > *stx {
            stpmax
        } else {
            stpmin
        };
        let stpq = *stp + (dp / (dp - *dx)) * (*stx - *stp);
        let step = if *brackt {
            if (*stp - stpc).abs() < (*stp - stpq).abs() {
                stpc
            } else {
                stpq
            }
        } else if (*stp - stpc).abs() > (*stp - stpq).abs() {
            stpc
        } else {
            stpq
        };
        (step, true)
    } else if *brackt {
        let theta = 3.0 * (fp - *fy) / (*sty - *stp) + *dy + dp;
        let s = theta.abs().max(dy.abs()).max(dp.abs());
        let mut gamma = s * ((theta / s).powi(2) - (*dy / s) * (dp / s)).sqrt();
        if *stp > *sty {
            gamma = -gamma;
        }
        let p = (gamma - dp) + theta;
        let q = ((gamma - dp) + gamma) + *dy;
        (*stp + (p / q) * (*sty - *stp), false)
    } else if *stp > *stx {
        (stpmax, false)
    } else {
        (stpmin, false)
    };
    if fp > *fx {
        *sty = *stp;
        *fy = fp;
        *dy = dp;
    } else {
        if sgnd < 0.0 {
            *sty = *stx;
            *fy = *fx;
            *dy = *dx;
        }
        *stx = *stp;
        *fx = fp;
        *dx = dp;
    }
    *stp = stpf.clamp(stpmin, stpmax);
    if *brackt && bound {
        *stp = if *sty > *stx {
            (*stx + 0.66 * (*sty - *stx)).min(*stp)
        } else {
            (*stx + 0.66 * (*sty - *stx)).max(*stp)
        };
    }
    true
}

fn line_search(
    base: [f64; 12],
    f0: f64,
    g0: [f64; 12],
    direction: [f64; 12],
    initial_step: f64,
    evaluate: &mut impl FnMut([f64; 12]) -> Result<Option<ValueGradient>>,
) -> Result<Option<LineSearchResult>> {
    let dginit = dot(g0, direction);
    if dginit >= 0.0 {
        return Ok(None);
    }
    let (mut stx, mut fx, mut dx): (f64, f64, f64) = (0.0, f0, dginit);
    let (mut sty, mut fy, mut dy): (f64, f64, f64) = (0.0, f0, dginit);
    let (mut step, mut brackt, mut stage1) = (initial_step, false, true);
    let (mut width, mut width1) = (1e20, 2e20);
    let dgtest = 1e-4 * dginit;
    let mut nfev = 0;
    loop {
        let (stmin, stmax) = if brackt {
            (stx.min(sty), stx.max(sty))
        } else {
            (stx, step + 4.0 * (step - stx))
        };
        step = step.clamp(1e-20, 1e20);
        if brackt && (step <= stmin || step >= stmax || stmax - stmin <= 1e-16 * stmax)
            || nfev >= 19
        {
            step = stx;
        }
        let trial = std::array::from_fn(|index| base[index] + step * direction[index]);
        let Some((fp, gp)) = evaluate(trial)? else {
            return Ok(None);
        };
        nfev += 1;
        let dp = dot(gp, direction);
        let ftest1 = f0 + step * dgtest;
        if fp <= ftest1 && dp.abs() <= 0.9 * -dginit {
            return Ok(Some((trial, fp, gp, step)));
        }
        if (brackt && (step <= stmin || step >= stmax || stmax - stmin <= 1e-16 * stmax))
            || nfev >= 20
            || (step == 1e20 && fp <= ftest1 && dp <= dgtest)
            || (step == 1e-20 && (fp > ftest1 || dp >= dgtest))
        {
            return Ok(None);
        }
        if stage1 && fp <= ftest1 && dp >= 1e-4_f64.min(0.9) * dginit {
            stage1 = false;
        }
        let info = if stage1 && fp <= fx && fp > ftest1 {
            let fm = fp - step * dgtest;
            let mut fxm = fx - stx * dgtest;
            let mut fym = fy - sty * dgtest;
            let dgm = dp - dgtest;
            let mut dxm = dx - dgtest;
            let mut dym = dy - dgtest;
            let info = mcstep(
                &mut stx,
                &mut fxm,
                &mut dxm,
                &mut sty,
                &mut fym,
                &mut dym,
                &mut step,
                fm,
                dgm,
                &mut brackt,
                stmin,
                stmax,
            );
            fx = fxm + stx * dgtest;
            fy = fym + sty * dgtest;
            dx = dxm + dgtest;
            dy = dym + dgtest;
            info
        } else {
            mcstep(
                &mut stx,
                &mut fx,
                &mut dx,
                &mut sty,
                &mut fy,
                &mut dy,
                &mut step,
                fp,
                dp,
                &mut brackt,
                stmin,
                stmax,
            )
        };
        if !info {
            return Ok(None);
        }
        if brackt {
            if (sty - stx).abs() >= 0.66 * width1 {
                step = stx + 0.5 * (sty - stx);
            }
            width1 = width;
            width = (sty - stx).abs();
        }
    }
}

fn lbfgs(
    mut x: [f64; 12],
    options: AffineOptions,
    active: usize,
    mut evaluate: impl FnMut([f64; 12]) -> Result<ValueGradient>,
) -> Result<[f64; 12]> {
    let (mut value, mut gradient) = evaluate(x)?;
    if !value.is_finite() || gradient.iter().any(|entry| !entry.is_finite()) {
        return Err(Error(
            "registration metric is undefined at the starting transform (no valid overlapping voxels)"
                .into(),
        ));
    }
    let (mut best_value, mut best_x) = (value, x);
    if options.verbose {
        println!(
            "  N={active}   NUMBER OF CORRECTIONS=5       INITIAL VALUES F= {:.6}   GNORM= {:.6}\n   I   NFN    FUNC        GNORM       STEPLENGTH",
            value,
            norm(gradient)
        );
    }
    if norm(gradient) == 0.0 {
        return Ok(x);
    }
    // `vnl_lbfgs` checks its limit after each evaluation. Consequently a
    // limit of one still evaluates the initial More--Thuente trial; preserve
    // that slightly surprising but consequential behavior.
    let mut evaluations = 1;
    let mut history: Vec<([f64; 12], [f64; 12])> = Vec::new();
    let mut iteration = 0;
    loop {
        iteration += 1;
        let direction = if history.is_empty() {
            gradient.map(|value| -value)
        } else {
            let (last_s, last_y) = history.last().unwrap();
            let gamma = dot(*last_s, *last_y) / dot(*last_y, *last_y);
            let mut q = gradient.map(|value| -value);
            let mut alpha = Vec::with_capacity(history.len());
            for (s, y) in history.iter().rev() {
                let a = dot(*s, q) / dot(*y, *s);
                alpha.push(a);
                q = std::array::from_fn(|index| q[index] - a * y[index]);
            }
            q = q.map(|entry| gamma * entry);
            for ((s, y), a) in history.iter().zip(alpha.into_iter().rev()) {
                let beta = dot(*y, q) / dot(*y, *s);
                q = std::array::from_fn(|index| q[index] + (a - beta) * s[index]);
            }
            q
        };
        let first_step = 1.0 / norm(gradient);
        let start_step = if history.is_empty() { first_step } else { 1.0 };
        let outcome = {
            let mut trial = |candidate| {
                let result = evaluate(candidate)?;
                evaluations += 1;
                if result.0 < best_value {
                    best_value = result.0;
                    best_x = candidate;
                }
                Ok((evaluations <= options.iterations).then_some(result))
            };
            line_search(x, value, gradient, direction, start_step, &mut trial)?
        };
        let Some((next_x, next_value, next_gradient, step)) = outcome else {
            if options.verbose {
                println!(" IFLAG= -1  LINE SEARCH FAILED");
            }
            break;
        };
        if options.verbose {
            println!(
                "{:4} {:4}    {:.3}  {:.3}       {:.3}",
                iteration,
                evaluations,
                next_value,
                norm(next_gradient),
                step
            );
        }
        let s = std::array::from_fn(|index| next_x[index] - x[index]);
        let y = std::array::from_fn(|index| next_gradient[index] - gradient[index]);
        if history.len() == 5 {
            history.remove(0);
        }
        history.push((s, y));
        x = next_x;
        value = next_value;
        gradient = next_gradient;
        if norm(gradient) / norm(x).max(1.0) <= 1e-5 {
            break;
        }
    }
    Ok(best_x)
}

/// Optimizer coordinates of the 12 affine parameters: translations in mm and
/// matrix entries times the fixed dimension they multiply, as Greedy's
/// `GetOptimalParameterScaling`.
fn affine_scale(fixed: &Grid) -> [f64; 12] {
    let [nx, ny, nz] = fixed.dims.map(|n| n as f64);
    [1.0, nx, ny, nz, 1.0, nx, ny, nz, 1.0, nx, ny, nz]
}

/// Optimizer coordinates of the six rigid parameters: translations in mm
/// and rotations times the largest fixed extent in mm.
fn rigid_scale(fixed: &Grid) -> [f64; 12] {
    let extent = (0..3)
        .map(|column| {
            let spacing = (0..3)
                .map(|row| fixed.lps_from_voxel.0[row][column].powi(2))
                .sum::<f64>()
                .sqrt();
            spacing * fixed.dims[column] as f64
        })
        .fold(1.0, f64::max);
    [
        1.0, 1.0, 1.0, extent, extent, extent, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0,
    ]
}

/// Greedy's `InitializeAffineTransform`: when the starting transform is the
/// identity in voxel space, every fixed sample lands exactly on a moving
/// voxel centre. Partial-volume NMI then has a cusp-shaped maximum there
/// (no descent direction, so the first line search fails and the start is
/// returned), and Greedy adds U(-0.4, 0.4) to each scaled optimizer
/// coefficient. `to_coefficients` and `from_coefficients` map between the
/// physical-RAS transform and those coefficients.
fn jitter_identity_start(
    fixed: &Grid,
    moving: &Grid,
    start: Mat4,
    to_coefficients: impl Fn(Mat4) -> [f64; 12],
    from_coefficients: impl Fn([f64; 12]) -> Mat4,
) -> Result<Mat4> {
    let voxel_identity = product(ras_from_voxel(moving), ras_from_voxel(fixed).inverse()?);
    let identity = to_coefficients(voxel_identity);
    let mut coefficients = to_coefficients(start);
    let distance = identity
        .iter()
        .zip(&coefficients)
        .map(|(a, b)| (a - b).abs())
        .fold(0.0, f64::max);
    if distance >= 1e-4 {
        return Ok(start);
    }
    // Greedy draws U(-0.4, 0.4) from a clock-seeded mt19937; the seed here
    // is fixed so every run is reproducible.
    let mut random = SplitMix(0x6772_6565_6479);
    for value in &mut coefficients {
        *value += 0.8 * random.unit() - 0.4;
    }
    Ok(from_coefficients(coefficients))
}

/// Greedy's Netlib L-BFGS path: five corrections, More--Thuente line search,
/// and an evaluation (not iteration) budget.
pub fn optimize(
    fixed: &NiftiImage,
    moving: &NiftiImage,
    initial: Mat4,
    metric: AffineMetric,
    options: AffineOptions,
) -> Result<Mat4> {
    let channels = [(fixed, moving, 1.0)];
    optimize_channels(&channels, None, None, initial, metric, options)
}

fn prepare_level_channels<'a>(
    channels: &[(&'a NiftiImage, &'a NiftiImage, f64)],
    fixed_mask: Option<&[bool]>,
    metric: AffineMetric,
) -> Result<Vec<LevelChannel<'a>>> {
    channels
        .iter()
        .map(|&(fixed, moving, weight)| {
            let bins = match metric {
                AffineMetric::Nmi => {
                    Some((mask_bins(bin_image(fixed)?, fixed_mask), bin_image(moving)?))
                }
                AffineMetric::Ssd | AffineMetric::Ncc(_) => None,
            };
            Ok(LevelChannel {
                fixed,
                moving,
                weight,
                bins,
            })
        })
        .collect()
}

fn optimize_channels(
    channels: &[(&NiftiImage, &NiftiImage, f64)],
    fixed_mask: Option<&[bool]>,
    moving_mask: Option<&NiftiImage>,
    initial: Mat4,
    metric: AffineMetric,
    options: AffineOptions,
) -> Result<Mat4> {
    if options.iterations == 0 {
        return Ok(initial);
    }
    let fixed_grid = &channels[0].0.grid;
    let scale = affine_scale(fixed_grid);
    let x = std::array::from_fn(|index| parameters(initial)[index] * scale[index]);
    let prepared = prepare_level_channels(channels, fixed_mask, metric)?;
    let jitter = jitter_field(fixed_grid.dims, options.jitter);
    let best = lbfgs(x, options, 12, |candidate| {
        evaluate(
            &prepared,
            fixed_mask,
            moving_mask,
            jitter.as_deref(),
            candidate,
            scale,
            metric,
        )
    })?;
    Ok(matrix(std::array::from_fn(|index| {
        best[index] / scale[index]
    })))
}

pub fn optimize_rigid(
    fixed: &NiftiImage,
    moving: &NiftiImage,
    initial: Mat4,
    metric: AffineMetric,
    options: AffineOptions,
) -> Result<Mat4> {
    let channels = [(fixed, moving, 1.0)];
    optimize_rigid_channels(&channels, None, None, initial, metric, options)
}

fn optimize_rigid_channels(
    channels: &[(&NiftiImage, &NiftiImage, f64)],
    fixed_mask: Option<&[bool]>,
    moving_mask: Option<&NiftiImage>,
    initial: Mat4,
    metric: AffineMetric,
    options: AffineOptions,
) -> Result<Mat4> {
    if options.iterations == 0 {
        return Ok(initial);
    }
    let fixed_grid = &channels[0].0.grid;
    let scale = rigid_scale(fixed_grid);
    let parameters = rigid_parameters(initial);
    let x = std::array::from_fn(|index| {
        if index < 6 {
            parameters[index] * scale[index]
        } else {
            0.0
        }
    });
    let prepared = prepare_level_channels(channels, fixed_mask, metric)?;
    let jitter = jitter_field(fixed_grid.dims, options.jitter);
    let best = lbfgs(x, options, 6, |candidate| {
        evaluate_rigid(
            &prepared,
            fixed_mask,
            moving_mask,
            jitter.as_deref(),
            candidate,
            scale,
            metric,
        )
    })?;
    Ok(rigid_matrix(std::array::from_fn(|index| {
        best[index] / scale[index]
    })))
}

pub fn register(
    fixed: NiftiImage,
    moving: NiftiImage,
    start: AffineStart,
    metric: AffineMetric,
    iterations: [usize; 3],
    verbose: bool,
    jitter: f64,
) -> Result<Mat4> {
    register_masked(
        fixed, moving, None, start, metric, iterations, verbose, jitter,
    )
}

/// `register` with Greedy's `-gm`: the NMI/NCC metric only counts fixed voxels inside `mask`.
#[allow(clippy::too_many_arguments)] // one parameter per Greedy flag
pub fn register_masked(
    fixed: NiftiImage,
    moving: NiftiImage,
    mask: Option<NiftiImage>,
    start: AffineStart,
    metric: AffineMetric,
    iterations: [usize; 3],
    verbose: bool,
    jitter: f64,
) -> Result<Mat4> {
    register_multichannel(
        vec![Channel {
            fixed,
            moving,
            weight: 1.0,
        }],
        mask,
        None,
        start,
        metric,
        iterations,
        verbose,
        jitter,
    )
}

type ChannelPyramids = (
    Vec<[NiftiImage; 3]>,
    Vec<[NiftiImage; 3]>,
    Vec<f64>,
    Option<[Vec<bool>; 3]>,
    Option<[NiftiImage; 3]>,
);

fn validate_and_build_pyramids(
    channels: Vec<Channel>,
    mask: Option<NiftiImage>,
    moving_mask: Option<NiftiImage>,
    metric: AffineMetric,
) -> Result<ChannelPyramids> {
    let mut fixed_pyramids = Vec::with_capacity(channels.len());
    let mut moving_pyramids = Vec::with_capacity(channels.len());
    let mut weights = Vec::with_capacity(channels.len());
    let mut masks: Option<[Vec<bool>; 3]> = None;
    for (index, channel) in channels.into_iter().enumerate() {
        let (fixed_levels, channel_masks) = match metric {
            AffineMetric::Nmi => masked_pyramid(channel.fixed, mask.clone())?,
            AffineMetric::Ncc(_) => {
                let channel_masks =
                    if index == 0 {
                        match &mask {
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
            AffineMetric::Ssd => (build_pyramid(channel.fixed)?, None),
        };
        if index == 0 {
            masks = channel_masks;
        }
        fixed_pyramids.push(fixed_levels);
        moving_pyramids.push(build_pyramid(channel.moving)?);
        weights.push(channel.weight);
    }
    if let Some(mm) = &moving_mask
        && mm.data.iter().all(|&v| v < 0.5)
    {
        return Err(Error(
            "moving mask (-mm) contains no foreground voxels".into(),
        ));
    }
    let moving_mask_levels = match metric {
        AffineMetric::Ncc(_) => moving_mask.map(crate::pyramid::build_ncc_mask),
        _ => moving_mask.map(build_pyramid),
    }
    .transpose()?;
    Ok((
        fixed_pyramids,
        moving_pyramids,
        weights,
        masks,
        moving_mask_levels,
    ))
}

fn validate_channels(channels: &[Channel]) -> Result<()> {
    if channels.is_empty() {
        return Err(Error(
            "affine registration requires at least one -i FIXED MOVING pair".into(),
        ));
    }
    let fixed_grid = &channels[0].fixed.grid;
    for channel in channels {
        if !channel.weight.is_finite() || channel.weight <= 0.0 {
            return Err(Error(
                "channel weight -w must be finite and positive".into(),
            ));
        }
        if !grids_match(fixed_grid, &channel.fixed.grid, 1e-4) {
            return Err(Error(
                "all fixed images in multichannel registration must share the same grid".into(),
            ));
        }
    }
    Ok(())
}

/// Multichannel 12-DOF affine registration (`-w W -i FIXED MOVING`) with
/// optional fixed (`-gm`) and moving (`-mm`) masks.
#[allow(clippy::too_many_arguments)]
pub fn register_multichannel(
    channels: Vec<Channel>,
    mask: Option<NiftiImage>,
    moving_mask: Option<NiftiImage>,
    start: AffineStart,
    metric: AffineMetric,
    iterations: [usize; 3],
    verbose: bool,
    jitter: f64,
) -> Result<Mat4> {
    validate_channels(&channels)?;
    if matches!(metric, AffineMetric::Ncc([0, 0, 0])) {
        return Err(Error(
            "NCC radius must have at least one non-zero component".into(),
        ));
    }
    let mask = fixed_mask(mask, &channels[0].fixed.grid, metric)?;
    let mut transform = start_transform(start, &channels[0].fixed.grid, &channels[0].moving.grid);
    if iterations == [0, 0, 0] {
        return Ok(transform);
    }
    let (fixed_pyramids, moving_pyramids, weights, masks, moving_mask_levels) =
        validate_and_build_pyramids(channels, mask, moving_mask, metric)?;
    if let Some(level_masks) = &masks
        && !iterations
            .iter()
            .enumerate()
            .any(|(level, &n)| n > 0 && level_masks[level].iter().any(|&v| v))
    {
        return Err(Error(
            "fixed mask (-gm) has no foreground voxels at any active resolution level".into(),
        ));
    }
    if let Some(level_mm) = &moving_mask_levels
        && !iterations
            .iter()
            .enumerate()
            .any(|(level, &n)| n > 0 && level_mm[level].data.iter().any(|&v| v >= 0.5))
    {
        return Err(Error(
            "moving mask (-mm) has no foreground voxels at any active resolution level".into(),
        ));
    }
    if let (Some(level_masks), Some(level_mm)) = (&masks, &moving_mask_levels)
        && !iterations.iter().enumerate().any(|(level, &n)| {
            n > 0
                && level_masks[level].iter().any(|&v| v)
                && level_mm[level].data.iter().any(|&v| v >= 0.5)
        })
    {
        return Err(Error(
            "fixed mask (-gm) and moving mask (-mm) share no active resolution level with foreground voxels"
                .into(),
        ));
    }
    let scale = affine_scale(&fixed_pyramids[0][0].grid);
    transform = jitter_identity_start(
        &fixed_pyramids[0][0].grid,
        &moving_pyramids[0][0].grid,
        transform,
        |start| std::array::from_fn(|index| parameters(start)[index] * scale[index]),
        |coefficients| {
            matrix(std::array::from_fn(|index| {
                coefficients[index] / scale[index]
            }))
        },
    )?;
    for level in 0..3 {
        let level_mask = masks.as_ref().map(|m| m[level].as_slice());
        if level_mask.is_some_and(|m| m.iter().all(|&v| !v)) {
            continue;
        }
        let level_moving_mask = moving_mask_levels.as_ref().map(|m| &m[level]);
        if level_moving_mask.is_some_and(|m| m.data.iter().all(|&v| v < 0.5)) {
            continue;
        }
        let level_channels: Vec<(&NiftiImage, &NiftiImage, f64)> = (0..weights.len())
            .map(|ch| {
                (
                    &fixed_pyramids[ch][level],
                    &moving_pyramids[ch][level],
                    weights[ch],
                )
            })
            .collect();
        transform = optimize_channels(
            &level_channels,
            level_mask,
            level_moving_mask,
            transform,
            metric,
            AffineOptions {
                iterations: iterations[level],
                verbose,
                jitter,
            },
        )?;
        if verbose {
            println!("END OF LEVEL {level:3}\nLevel {level:3}  Final RAS Transform:");
            for row in transform.0 {
                println!("{:9.4}{:9.4}{:9.4}{:9.4}", row[0], row[1], row[2], row[3]);
            }
        }
    }
    Ok(transform)
}

pub fn register_rigid(
    fixed: NiftiImage,
    moving: NiftiImage,
    start: AffineStart,
    metric: AffineMetric,
    iterations: [usize; 3],
    verbose: bool,
    jitter: f64,
) -> Result<Mat4> {
    register_rigid_masked(
        fixed, moving, None, start, metric, iterations, verbose, jitter,
    )
}

/// `register_rigid` with Greedy's `-gm` fixed-image mask.
#[allow(clippy::too_many_arguments)] // one parameter per Greedy flag
pub fn register_rigid_masked(
    fixed: NiftiImage,
    moving: NiftiImage,
    mask: Option<NiftiImage>,
    start: AffineStart,
    metric: AffineMetric,
    iterations: [usize; 3],
    verbose: bool,
    jitter: f64,
) -> Result<Mat4> {
    register_rigid_multichannel(
        vec![Channel {
            fixed,
            moving,
            weight: 1.0,
        }],
        mask,
        None,
        start,
        metric,
        iterations,
        verbose,
        jitter,
    )
}

/// Multichannel 6-DOF rigid registration (`-dof 6 -w W -i FIXED MOVING`) with
/// optional fixed (`-gm`) and moving (`-mm`) masks.
#[allow(clippy::too_many_arguments)]
pub fn register_rigid_multichannel(
    channels: Vec<Channel>,
    mask: Option<NiftiImage>,
    moving_mask: Option<NiftiImage>,
    start: AffineStart,
    metric: AffineMetric,
    iterations: [usize; 3],
    verbose: bool,
    jitter: f64,
) -> Result<Mat4> {
    validate_channels(&channels)?;
    if matches!(metric, AffineMetric::Ncc([0, 0, 0])) {
        return Err(Error(
            "NCC radius must have at least one non-zero component".into(),
        ));
    }
    let mask = fixed_mask(mask, &channels[0].fixed.grid, metric)?;
    let mut transform = rigid_start(start_transform(
        start,
        &channels[0].fixed.grid,
        &channels[0].moving.grid,
    ))?;
    if iterations == [0, 0, 0] {
        return Ok(transform);
    }
    let (fixed_pyramids, moving_pyramids, weights, masks, moving_mask_levels) =
        validate_and_build_pyramids(channels, mask, moving_mask, metric)?;
    if let Some(level_masks) = &masks
        && !iterations
            .iter()
            .enumerate()
            .any(|(level, &n)| n > 0 && level_masks[level].iter().any(|&v| v))
    {
        return Err(Error(
            "fixed mask (-gm) has no foreground voxels at any active resolution level".into(),
        ));
    }
    if let Some(level_mm) = &moving_mask_levels
        && !iterations
            .iter()
            .enumerate()
            .any(|(level, &n)| n > 0 && level_mm[level].data.iter().any(|&v| v >= 0.5))
    {
        return Err(Error(
            "moving mask (-mm) has no foreground voxels at any active resolution level".into(),
        ));
    }
    if let (Some(level_masks), Some(level_mm)) = (&masks, &moving_mask_levels)
        && !iterations.iter().enumerate().any(|(level, &n)| {
            n > 0
                && level_masks[level].iter().any(|&v| v)
                && level_mm[level].data.iter().any(|&v| v >= 0.5)
        })
    {
        return Err(Error(
            "fixed mask (-gm) and moving mask (-mm) share no active resolution level with foreground voxels"
                .into(),
        ));
    }
    let scale = rigid_scale(&fixed_pyramids[0][0].grid);
    transform = jitter_identity_start(
        &fixed_pyramids[0][0].grid,
        &moving_pyramids[0][0].grid,
        transform,
        |start| {
            let rigid = rigid_parameters(start);
            std::array::from_fn(|index| {
                if index < 6 {
                    rigid[index] * scale[index]
                } else {
                    0.0
                }
            })
        },
        |coefficients| {
            rigid_matrix(std::array::from_fn(|index| {
                coefficients[index] / scale[index]
            }))
        },
    )?;
    for level in 0..3 {
        let level_mask = masks.as_ref().map(|m| m[level].as_slice());
        if level_mask.is_some_and(|m| m.iter().all(|&v| !v)) {
            continue;
        }
        let level_moving_mask = moving_mask_levels.as_ref().map(|m| &m[level]);
        if level_moving_mask.is_some_and(|m| m.data.iter().all(|&v| v < 0.5)) {
            continue;
        }
        let level_channels: Vec<(&NiftiImage, &NiftiImage, f64)> = (0..weights.len())
            .map(|ch| {
                (
                    &fixed_pyramids[ch][level],
                    &moving_pyramids[ch][level],
                    weights[ch],
                )
            })
            .collect();
        transform = optimize_rigid_channels(
            &level_channels,
            level_mask,
            level_moving_mask,
            transform,
            metric,
            AffineOptions {
                iterations: iterations[level],
                verbose,
                jitter,
            },
        )?;
        if verbose {
            println!("END OF LEVEL {level:3}\nLevel {level:3}  Final RAS Transform:");
            for row in transform.0 {
                println!("{:9.4}{:9.4}{:9.4}{:9.4}", row[0], row[1], row[2], row[3]);
            }
        }
    }
    Ok(transform)
}

/// Greedy's rigid start keeps the translation and the rotation of the polar
/// decomposition `A = R S`, dropping the scale and shear of an `-ia` matrix.
/// `R` is found by Newton's iteration `R <- (R + R^-T) / 2`. Greedy reflects a
/// negative determinant into a flip parameter that greedy-rs's rigid lacks.
fn rigid_start(matrix: Mat4) -> Result<Mat4> {
    let mut rotation = matrix;
    for row in 0..3 {
        rotation.0[row][3] = 0.0;
    }
    let m = rotation.0;
    let determinant = m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
        - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
        + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    if determinant <= 0.0 {
        return Err(Error(
            "a rigid start needs a matrix with a positive determinant".into(),
        ));
    }
    for _ in 0..100 {
        let inverse = rotation.inverse()?;
        let mut next = rotation;
        let mut change: f64 = 0.0;
        for row in 0..3 {
            for column in 0..3 {
                next.0[row][column] = 0.5 * (rotation.0[row][column] + inverse.0[column][row]);
                change = change.max((next.0[row][column] - rotation.0[row][column]).abs());
            }
        }
        rotation = next;
        if change < 1e-15 {
            break;
        }
    }
    for row in 0..3 {
        rotation.0[row][3] = matrix.0[row][3];
    }
    Ok(rotation)
}

/// Greedy initializes at the coarsest reference spaces, not the original
/// input grids; the physical matrix is then carried to finer levels.
fn start_transform(start: AffineStart, fixed: &Grid, moving: &Grid) -> Mat4 {
    match start {
        AffineStart::Identity => Mat4::IDENTITY,
        AffineStart::ImageCenters => image_centers(
            &downsample_grid(fixed, PYRAMID_FACTORS[0]),
            &downsample_grid(moving, PYRAMID_FACTORS[0]),
        ),
        AffineStart::Matrix(matrix) => matrix,
    }
}

/// Validates the `-gm` mask before any pyramid is built.
fn fixed_mask(
    mask: Option<NiftiImage>,
    fixed: &Grid,
    metric: AffineMetric,
) -> Result<Option<NiftiImage>> {
    match (mask, metric) {
        (None, _) => Ok(None),
        (Some(_), AffineMetric::Ssd) => Err(Error("-gm is supported with -m NMI or NCC".into())),
        (Some(mask), AffineMetric::Nmi | AffineMetric::Ncc(_)) => {
            check_mask_grid(&mask, fixed)?;
            let has_foreground = match metric {
                AffineMetric::Nmi => mask.data.iter().any(|&v| v > 0.0),
                AffineMetric::Ncc(_) => mask.data.iter().any(|&v| v >= 0.5),
                AffineMetric::Ssd => unreachable!(),
            };
            if !has_foreground {
                return Err(Error(
                    "fixed mask (-gm) contains no foreground voxels".into(),
                ));
            }
            Ok(Some(mask))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        AffineMetric, LevelChannel, dot, evaluate_rigid, line_search, norm, rigid_matrix, score,
    };
    use crate::{Grid, Mat4, NiftiImage, ScalarType};

    #[test]
    fn rigid_ssd_gradient_matches_centered_differences() {
        let grid = Grid {
            dims: [6, 5, 4],
            lps_from_voxel: Mat4::IDENTITY,
        };
        let fixed = NiftiImage {
            grid: grid.clone(),
            data: (0..120)
                .map(|index| {
                    let x = (index % 6) as f32;
                    let y = ((index / 6) % 5) as f32;
                    let z = (index / 30) as f32;
                    x * x + 2.0 * y + 0.5 * z * z
                })
                .collect(),
            scalar_type: ScalarType::F32,
        };
        let mut moving = fixed.clone();
        moving.data.rotate_left(7);
        let parameters = [0.2, -0.1, 0.3, 0.02, -0.03, 0.04];
        let scaled = std::array::from_fn(|index| if index < 6 { parameters[index] } else { 0.0 });
        let channels = [LevelChannel {
            fixed: &fixed,
            moving: &moving,
            weight: 1.0,
            bins: None,
        }];
        let (_, gradient) = evaluate_rigid(
            &channels,
            None,
            None,
            None,
            scaled,
            [1.0; 12],
            AffineMetric::Ssd,
        )
        .unwrap();
        let step = 1e-3;
        for index in 0..6 {
            let mut plus = parameters;
            let mut minus = parameters;
            plus[index] += step;
            minus[index] -= step;
            let numeric = (score(&fixed, &moving, rigid_matrix(plus), AffineMetric::Ssd).unwrap()
                - score(&fixed, &moving, rigid_matrix(minus), AffineMetric::Ssd).unwrap())
                / (2.0 * step);
            assert!(
                (gradient[index] - numeric).abs() < 0.02,
                "parameter {index}: {} != {numeric}",
                gradient[index]
            );
        }
    }

    #[test]
    fn more_thuente_accepts_a_strong_wolfe_quadratic_step() {
        let target = [3.0; 12];
        let base = [0.0; 12];
        let gradient = target.map(|value| -2.0 * value);
        let direction = gradient.map(|value| -value);
        let mut evaluations = 0;
        let result = line_search(
            base,
            dot(target, target),
            gradient,
            direction,
            1.0 / norm(gradient),
            &mut |candidate| {
                evaluations += 1;
                let delta = std::array::from_fn(|index| candidate[index] - target[index]);
                Ok(Some((dot(delta, delta), delta.map(|value| 2.0 * value))))
            },
        )
        .unwrap()
        .unwrap();

        assert!(evaluations > 1);
        assert!(result.1 < dot(target, target), "{}", result.1);
        let result_gradient = std::array::from_fn(|index| 2.0 * (result.0[index] - target[index]));
        assert!(dot(result_gradient, direction).abs() <= 0.9 * -dot(gradient, direction));
    }

    #[test]
    fn masked_jittered_ncc_gradient_matches_centered_differences() {
        let dims = [10, 9, 8];
        let count = dims[0] * dims[1] * dims[2];
        let grid = Grid {
            dims,
            lps_from_voxel: Mat4::IDENTITY,
        };
        let fixed = NiftiImage {
            grid: grid.clone(),
            data: (0..count)
                .map(|i| {
                    let x = (i % dims[0]) as f32;
                    let y = ((i / dims[0]) % dims[1]) as f32;
                    let z = (i / (dims[0] * dims[1])) as f32;
                    (0.4 * x).sin() * 20.0 + (0.3 * y).cos() * 15.0 + 3.0 * z
                })
                .collect(),
            scalar_type: ScalarType::F32,
        };
        let moving = NiftiImage {
            grid: grid.clone(),
            data: (0..count)
                .map(|i| {
                    let x = (i % dims[0]) as f32;
                    let y = ((i / dims[0]) % dims[1]) as f32;
                    let z = (i / (dims[0] * dims[1])) as f32;
                    (0.35 * x + 0.2).sin() * 18.0 + (0.25 * y - 0.1).cos() * 12.0 + 2.5 * z
                })
                .collect(),
            scalar_type: ScalarType::F32,
        };
        let fixed_mask: Vec<bool> = (0..count)
            .map(|i| {
                let x = i % dims[0];
                let y = (i / dims[0]) % dims[1];
                let z = i / (dims[0] * dims[1]);
                (1..dims[0] - 1).contains(&x)
                    && (1..dims[1] - 1).contains(&y)
                    && (1..dims[2] - 1).contains(&z)
            })
            .collect();
        // Moving mask strictly inside the interior away from any sampled step boundary.
        let moving_mask = NiftiImage {
            grid,
            data: (0..count)
                .map(|i| {
                    if (i % dims[0]) < dims[0] - 2 {
                        1.0
                    } else {
                        0.0
                    }
                })
                .collect(),
            scalar_type: ScalarType::F32,
        };
        let jitter: Vec<[f64; 3]> = (0..count)
            .map(|i| {
                [
                    0.0731 * ((i % 5) as f64 - 2.0),
                    0.0517 * (((i / 5) % 5) as f64 - 2.0),
                    0.0619 * (((i / 25) % 5) as f64 - 2.0),
                ]
            })
            .collect();
        let params = [
            0.1371, 1.0213, -0.0117, 0.0231, -0.1837, 0.0131, 0.9873, -0.0219, 0.1237, -0.0137,
            0.0217, 1.0131,
        ];
        let (_, gradient) = super::ncc_score_gradient_masked(
            &fixed,
            &moving,
            Some(&fixed_mask),
            Some(&moving_mask),
            [1, 1, 1],
            super::matrix(params),
            Some(&jitter),
        )
        .unwrap();
        let step = 1e-4;
        for index in 0..12 {
            let mut plus = params;
            let mut minus = params;
            plus[index] += step;
            minus[index] -= step;
            let (vp, _) = super::ncc_score_gradient_masked(
                &fixed,
                &moving,
                Some(&fixed_mask),
                Some(&moving_mask),
                [1, 1, 1],
                super::matrix(plus),
                Some(&jitter),
            )
            .unwrap();
            let (vm, _) = super::ncc_score_gradient_masked(
                &fixed,
                &moving,
                Some(&fixed_mask),
                Some(&moving_mask),
                [1, 1, 1],
                super::matrix(minus),
                Some(&jitter),
            )
            .unwrap();
            let numeric = (vp - vm) / (2.0 * step);
            let tol = 1e-3 * gradient[index].abs().max(1.0);
            assert!(
                (gradient[index] - numeric).abs() < tol,
                "masked+jittered NCC parameter {index}: {} != {numeric}",
                gradient[index]
            );
        }
    }
}
