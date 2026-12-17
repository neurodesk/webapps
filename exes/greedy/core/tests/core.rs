use greedy_rs_core::{
    AffineMetric, AffineStart, Channel, DEFAULT_AFFINE_JITTER, DeformableUpdate, Grid,
    Interpolation, Mat4, NiftiImage, NiftiSeries, ScalarType, SvfMetric, Transform, UNRESTRICTED,
    VectorField, affine_matrix, affine_parameters, decode_image, decode_series,
    decode_vector_field, downsample_grid, encode_image, encode_series, encode_vector_field,
    encode_vector_field_with_precision, gaussian_smooth, grids_match, image_centers, invert_warp,
    ncc_score_gradient_affine, nmi_score_gradient_affine, register_affine, register_affine_masked,
    register_affine_multichannel, register_deformable_multichannel, register_nmi_svf,
    register_nmi_svf_masked, register_rigid, register_rigid_masked, register_rigid_multichannel,
    register_svf, register_svf_multichannel, register_svf_multichannel_optional_inverse,
    register_svf_multichannel_restricted, register_svf_with_inverse, reslice,
    reslice_with_background, reslice_with_interpolation, score_affine, ssd_score_gradient,
};

fn grid(dims: [usize; 3]) -> Grid {
    Grid {
        dims,
        lps_from_voxel: Mat4::IDENTITY,
    }
}

#[test]
fn nifti_scalar_and_vector_round_trip() {
    let image = NiftiImage {
        grid: grid([2, 2, 2]),
        data: (0..8).map(|x| x as f32).collect(),
        scalar_type: ScalarType::I16,
    };
    let decoded = decode_image(&encode_image(&image, cfg!(feature = "gzip")).unwrap()).unwrap();
    assert_eq!(decoded.data, image.data);
    assert_eq!(decoded.scalar_type, ScalarType::I16);
    assert!(grids_match(&decoded.grid, &image.grid, 0.0));

    // MATLAB commonly writes a spatially 3-D image as dim[0]=4, dim[4]=1.
    let mut singleton_4d = encode_image(&image, false).unwrap();
    singleton_4d[40..42].copy_from_slice(&4_i16.to_le_bytes());
    assert_eq!(decode_image(&singleton_4d).unwrap().data, image.data);
    singleton_4d[48..50].copy_from_slice(&2_i16.to_le_bytes());
    assert!(decode_image(&singleton_4d).is_err());

    let field = VectorField {
        grid: grid([2, 2, 2]),
        data: vec![[1.0, -2.0, 3.0]; 8],
    };
    assert_eq!(
        decode_vector_field(&encode_vector_field(&field, false).unwrap())
            .unwrap()
            .data,
        field.data
    );

    let quantized = VectorField {
        grid: grid([1, 1, 1]),
        data: vec![[0.14, -0.16, 0.04]],
    };
    assert_eq!(
        decode_vector_field(&encode_vector_field(&quantized, false).unwrap())
            .unwrap()
            .data,
        vec![[0.1, -0.2, 0.0]]
    );

    let physical_grid = Grid {
        dims: [1, 1, 1],
        lps_from_voxel: Mat4([
            [2.0, 0.0, 0.0, 10.0],
            [0.0, -3.0, 0.0, 20.0],
            [0.0, 0.0, 4.0, 30.0],
            [0.0, 0.0, 0.0, 1.0],
        ]),
    };
    let physical = VectorField {
        grid: physical_grid,
        data: vec![[0.31, -0.61, 0.19]],
    };
    assert_eq!(
        decode_vector_field(&encode_vector_field(&physical, false).unwrap())
            .unwrap()
            .data,
        vec![[0.4, -0.6, 0.0]]
    );
}

#[test]
fn nifti_four_dimensional_series_round_trip() {
    let series = NiftiSeries {
        grid: grid([2, 2, 2]),
        data: (0..24).map(|value| value as f32).collect(),
        scalar_type: ScalarType::I16,
        timepoints: 3,
        time_spacing: 2.5,
        time_units: 8,
    };
    let decoded = decode_series(&encode_series(&series, cfg!(feature = "gzip")).unwrap()).unwrap();
    assert_eq!(decoded.data, series.data);
    assert_eq!(decoded.timepoints, 3);
    assert_eq!(decoded.time_spacing, 2.5);
    assert_eq!(decoded.time_units, 8);
    assert!(grids_match(&decoded.grid, &series.grid, 0.0));
}

#[test]
fn nifti_rejects_values_and_dimensions_it_cannot_represent() {
    let non_finite = NiftiImage {
        grid: grid([1, 1, 1]),
        data: vec![f32::NAN],
        scalar_type: ScalarType::F32,
    };
    assert!(encode_image(&non_finite, false).is_err());

    let oversized = NiftiImage {
        grid: grid([32_768, 1, 1]),
        data: vec![0.0; 32_768],
        scalar_type: ScalarType::F32,
    };
    assert!(encode_image(&oversized, false).is_err());
}

#[test]
fn matrix_reader_rejects_a_non_affine_final_row() {
    assert!(greedy_rs_core::read_matrix("1 0 0 0 0 1 0 0 0 0 1 0 0 0 1 1").is_err());
}

#[test]
fn nifti_form_precedence_follows_itk() {
    let image = NiftiImage {
        grid: Grid {
            dims: [1, 1, 1],
            lps_from_voxel: Mat4([
                [1.0, 0.0, 0.0, 1.0],
                [0.0, 1.0, 0.0, 2.0],
                [0.0, 0.0, 1.0, 3.0],
                [0.0, 0.0, 0.0, 1.0],
            ]),
        },
        data: vec![0.0],
        scalar_type: ScalarType::F32,
    };
    // Scanner-anatomical sform plus a qform with a different offset: ITK
    // takes the orthonormal sform, so the LPS origin stays (1, 2, 3).
    let mut raw = encode_image(&image, false).unwrap();
    raw[252..254].copy_from_slice(&1_i16.to_le_bytes());
    raw[268..272].copy_from_slice(&10.0_f32.to_le_bytes());
    let decoded = decode_image(&raw).unwrap();
    assert_eq!(decoded.grid.lps_from_voxel.0[0][3], 1.0);
    // A sheared sform is rejected and the qform (offset 10, 0, 0) wins.
    raw[284..288].copy_from_slice(&0.3_f32.to_le_bytes());
    let decoded = decode_image(&raw).unwrap();
    assert_eq!(decoded.grid.lps_from_voxel.0[0][3], -10.0);
    assert_eq!(decoded.grid.lps_from_voxel.0[0][1], 0.0);
    // Without a qform ITK refuses the sheared sform rather than guess.
    raw[252..254].copy_from_slice(&0_i16.to_le_bytes());
    assert!(decode_image(&raw).is_err());
}

#[test]
fn nifti_rejects_invalid_spatial_geometry() {
    let image = NiftiImage {
        grid: grid([1, 1, 1]),
        data: vec![0.0],
        scalar_type: ScalarType::F32,
    };
    let mut raw = encode_image(&image, false).unwrap();
    raw[80..84].copy_from_slice(&f32::NAN.to_le_bytes());
    assert!(decode_image(&raw).is_err());

    let mut raw = encode_image(&image, false).unwrap();
    raw[292..296].copy_from_slice(&f32::NAN.to_le_bytes());
    assert!(decode_image(&raw).is_err());
}

#[test]
fn identity_reslice_preserves_values_and_strict_grid_check() {
    let moving = NiftiImage {
        grid: grid([2, 2, 2]),
        data: (0..8).map(|x| x as f32).collect(),
        scalar_type: ScalarType::F32,
    };
    let output = reslice(
        &moving.grid,
        &moving,
        &[Transform::Affine(Mat4::IDENTITY)],
        Some(&moving.grid),
    )
    .unwrap();
    assert_eq!(output.data, moving.data);
    assert!(
        reslice(
            &moving.grid,
            &moving,
            &[Transform::Affine(Mat4::IDENTITY)],
            Some(&grid([3, 2, 2]))
        )
        .is_err()
    );
}

#[test]
fn nearest_reslice_preserves_discrete_values() {
    let moving = NiftiImage {
        grid: grid([2, 1, 1]),
        data: vec![0.0, 10.0],
        scalar_type: ScalarType::U8,
    };
    let mut fixed = moving.grid.clone();
    fixed.lps_from_voxel.0[0][3] = 0.4;
    let chain = [Transform::Affine(Mat4::IDENTITY)];
    let linear = reslice(&fixed, &moving, &chain, None).unwrap();
    let nearest =
        reslice_with_interpolation(&fixed, &moving, &chain, None, Interpolation::Nearest).unwrap();
    assert_eq!(linear.data, vec![4.0, 6.0]);
    assert_eq!(nearest.data, vec![0.0, 10.0]);
}

#[test]
fn reslice_uses_requested_background_outside_the_source_field_of_view() {
    let moving = NiftiImage {
        grid: grid([2, 1, 1]),
        data: vec![10.0, 20.0],
        scalar_type: ScalarType::I16,
    };
    let mut fixed = moving.grid.clone();
    fixed.lps_from_voxel.0[0][3] = -0.5;
    let chain = [Transform::Affine(Mat4::IDENTITY)];
    let linear = reslice_with_background(
        &fixed,
        &moving,
        &chain,
        None,
        Interpolation::Linear,
        -1000.0,
    )
    .unwrap();
    let nearest = reslice_with_background(
        &fixed,
        &moving,
        &chain,
        None,
        Interpolation::Nearest,
        -1000.0,
    )
    .unwrap();
    assert_eq!(linear.data, vec![-495.0, 15.0]);
    assert_eq!(nearest.data, vec![-1000.0, 20.0]);
}

#[test]
fn affine_scores_identity_and_image_center_initialization() {
    let image = NiftiImage {
        grid: grid([2, 2, 2]),
        data: (0..8).map(|x| x as f32).collect(),
        scalar_type: ScalarType::F32,
    };
    assert_eq!(
        score_affine(&image, &image, Mat4::IDENTITY, AffineMetric::Ssd).unwrap(),
        0.0
    );

    let mut moved_grid = grid([2, 2, 2]);
    moved_grid.lps_from_voxel.0[0][3] = 10.0;
    let init = image_centers(&image.grid, &moved_grid);
    assert_eq!(init.0[0][3], -10.0);
}

#[test]
fn affine_ssd_derivative_matches_a_centered_difference() {
    let fixed = NiftiImage {
        grid: grid([4, 4, 4]),
        data: vec![0.0; 64],
        scalar_type: ScalarType::F32,
    };
    let moving = NiftiImage {
        grid: grid([4, 4, 4]),
        data: (0..64).map(|index| (index % 4) as f32).collect(),
        scalar_type: ScalarType::F32,
    };
    let mut matrix = Mat4::IDENTITY;
    matrix.0[0][3] = 0.25;
    let (_, gradient) = ssd_score_gradient(&fixed, &moving, matrix).unwrap();
    // The sampler stores its result in f32, so use a step above its local ULP.
    let step = 1e-3;
    let mut plus = matrix;
    plus.0[0][3] += step;
    let mut minus = matrix;
    minus.0[0][3] -= step;
    let numeric = (score_affine(&fixed, &moving, plus, AffineMetric::Ssd).unwrap()
        - score_affine(&fixed, &moving, minus, AffineMetric::Ssd).unwrap())
        / (2.0 * step);
    assert!(
        (gradient[0] - numeric).abs() < 1e-3,
        "{} != {numeric}",
        gradient[0]
    );
}

#[test]
fn affine_nmi_derivative_matches_a_centered_difference() {
    let fixed = NiftiImage {
        grid: grid([6, 6, 6]),
        data: (0..216)
            .map(|index| {
                let x = (index % 6) as f32;
                let y = ((index / 6) % 6) as f32;
                let z = (index / 36) as f32;
                x * 20.0 + y * 3.0 + z
            })
            .collect(),
        scalar_type: ScalarType::F32,
    };
    let mut moving = fixed.clone();
    moving.data.rotate_left(6);
    // A rotated moving grid exercises the full voxel-to-RAS gradient map.
    let (c, s) = (0.96_f64, 0.28_f64);
    moving.grid.lps_from_voxel = Mat4([
        [c, -s, 0.0, 0.2],
        [s, c, 0.0, -0.1],
        [0.0, 0.0, 1.0, 0.3],
        [0.0, 0.0, 0.0, 1.0],
    ]);
    let mut matrix = Mat4::IDENTITY;
    matrix.0[0][3] = 0.35;
    let (_, gradient) = nmi_score_gradient_affine(&fixed, &moving, matrix).unwrap();
    let step = 1e-3;
    for index in 0..12 {
        let mut parameters = affine_parameters(matrix);
        parameters[index] += step;
        let plus = score_affine(
            &fixed,
            &moving,
            affine_matrix(parameters),
            AffineMetric::Nmi,
        );
        parameters[index] -= 2.0 * step;
        let minus = score_affine(
            &fixed,
            &moving,
            affine_matrix(parameters),
            AffineMetric::Nmi,
        );
        let numeric = (plus.unwrap() - minus.unwrap()) / (2.0 * step);
        // The binned trilinear samples are f32, so the external finite
        // difference is intentionally looser than the f64 histogram-chain
        // derivative.
        assert!(
            (gradient[index] - numeric).abs() < 5e-2,
            "{index}: {} != {numeric}",
            gradient[index]
        );
    }
}

#[test]
fn affine_nmi_empty_overlap_is_a_nan_trial_not_an_error() {
    let image = NiftiImage {
        grid: grid([4, 4, 4]),
        data: (0..64).map(|index| index as f32).collect(),
        scalar_type: ScalarType::F32,
    };
    let mut outside = Mat4::IDENTITY;
    outside.0[0][3] = 100.0;
    assert!(
        score_affine(&image, &image, outside, AffineMetric::Nmi)
            .unwrap()
            .is_nan()
    );
    let (score, gradient) = nmi_score_gradient_affine(&image, &image, outside).unwrap();
    assert!(score.is_nan());
    assert!(gradient.iter().all(|value| value.is_nan()));
}

#[test]
fn affine_ssd_search_reduces_a_shifted_image_cost() {
    let fixed = NiftiImage {
        grid: grid([16, 16, 16]),
        data: (0..4096)
            .map(|index| {
                let x = (index % 16) as f32;
                let y = ((index / 16) % 16) as f32;
                (-0.1 * ((x - 7.0).powi(2) + (y - 8.0).powi(2))).exp()
            })
            .collect(),
        scalar_type: ScalarType::F32,
    };
    let mut moving = fixed.clone();
    for z in 0..16 {
        for y in 0..16 {
            for x in 0..16 {
                let target = x + 16 * (y + 16 * z);
                let source = (x + 2).min(15) + 16 * (y + 16 * z);
                moving.data[target] = fixed.data[source];
            }
        }
    }
    let initial = score_affine(&fixed, &moving, Mat4::IDENTITY, AffineMetric::Ssd).unwrap();
    // VNL checks its maximum after the trial evaluation, so one requested
    // evaluation still takes the first L-BFGS/More--Thuente step.
    let transform = register_affine(
        fixed.clone(),
        moving.clone(),
        AffineStart::ImageCenters,
        AffineMetric::Ssd,
        [0, 0, 1],
        false,
        0.0,
    )
    .unwrap();
    let final_score = score_affine(&fixed, &moving, transform, AffineMetric::Ssd).unwrap();
    assert!(
        final_score < initial,
        "{final_score} is not below {initial}"
    );
}

#[test]
fn rigid_search_stays_rigid_and_reduces_cost() {
    let fixed = NiftiImage {
        grid: grid([16, 16, 16]),
        data: (0..4096)
            .map(|index| {
                let x = (index % 16) as f32;
                let y = ((index / 16) % 16) as f32;
                (-0.1 * ((x - 7.0).powi(2) + (y - 8.0).powi(2))).exp()
            })
            .collect(),
        scalar_type: ScalarType::F32,
    };
    let mut moving = fixed.clone();
    for z in 0..16 {
        for y in 0..16 {
            for x in 0..16 {
                moving.data[x + 16 * (y + 16 * z)] =
                    fixed.data[(x + 2).min(15) + 16 * (y + 16 * z)];
            }
        }
    }
    let initial = score_affine(&fixed, &moving, Mat4::IDENTITY, AffineMetric::Ssd).unwrap();
    let transform = register_rigid(
        fixed.clone(),
        moving.clone(),
        AffineStart::ImageCenters,
        AffineMetric::Ssd,
        [0, 0, 10],
        false,
        0.0,
    )
    .unwrap();
    let final_score = score_affine(&fixed, &moving, transform, AffineMetric::Ssd).unwrap();
    assert!(
        final_score < initial,
        "{final_score} is not below {initial}"
    );
    for row in 0..3 {
        for other in 0..3 {
            let dot = (0..3)
                .map(|column| transform.0[row][column] * transform.0[other][column])
                .sum::<f64>();
            assert!((dot - if row == other { 1.0 } else { 0.0 }).abs() < 1e-10);
        }
    }
}

/// Asymmetric phantom of smooth blobs on a 1 mm grid whose voxel and LPS
/// coordinates coincide.
fn phantom(voxel: [f64; 3]) -> f32 {
    let blobs = [
        ([36.0, 33.0, 30.0], [13.5, 9.0, 10.5], 1.0),
        ([24.0, 45.0, 33.0], [6.0, 7.5, 6.0], 0.8),
        ([46.5, 22.5, 25.5], [7.5, 4.5, 9.0], 0.6),
        ([30.0, 21.0, 40.5], [4.5, 6.0, 4.5], 0.5),
    ];
    let mut value = 0.0;
    for (centre, width, weight) in blobs {
        let distance: f64 = (0..3)
            .map(|axis| ((voxel[axis] - centre[axis]) / width[axis]).powi(2))
            .sum();
        value += weight * (-0.5 * distance).exp();
    }
    value as f32
}

/// Fixed and moving share one grid and the moving image is the fixed one
/// rotated 8 degrees about z through the centre and shifted by (3, -2, 2)
/// voxels: moving(v) = fixed(R (v - c) + c + t), zero outside. Partial-volume
/// NMI has a spurious peak at the identity on a shared grid (samples land on
/// voxel centres): without Greedy's sample jitter the optimizer stays there.
#[test]
fn nmi_affine_recovers_a_known_rigid_displacement_on_a_shared_grid() {
    let dims = [60, 66, 60];
    let fixed = NiftiImage {
        grid: grid(dims),
        data: (0..dims[0] * dims[1] * dims[2])
            .map(|index| {
                let voxel = [
                    (index % dims[0]) as f64,
                    ((index / dims[0]) % dims[1]) as f64,
                    (index / (dims[0] * dims[1])) as f64,
                ];
                phantom(voxel)
            })
            .collect(),
        scalar_type: ScalarType::F32,
    };
    let angle = 8.0_f64.to_radians();
    let (sin, cos) = angle.sin_cos();
    let centre = dims.map(|n| (n as f64 - 1.0) / 2.0);
    let translation = [3.0, -2.0, 2.0];
    let sample = |voxel: [f64; 3]| {
        let offset = [voxel[0] - centre[0], voxel[1] - centre[1]];
        [
            cos * offset[0] - sin * offset[1] + centre[0] + translation[0],
            sin * offset[0] + cos * offset[1] + centre[1] + translation[1],
            voxel[2] + translation[2],
        ]
    };
    let mut moving = fixed.clone();
    for (index, value) in moving.data.iter_mut().enumerate() {
        let voxel = [
            (index % dims[0]) as f64,
            ((index / dims[0]) % dims[1]) as f64,
            (index / (dims[0] * dims[1])) as f64,
        ];
        let source = sample(voxel);
        let inside =
            (0..3).all(|axis| source[axis] >= 0.0 && source[axis] <= (dims[axis] - 1) as f64);
        *value = if inside { phantom(source) } else { 0.0 };
    }
    // The anatomy at fixed voxel p sits at moving voxel S^-1 p, and RAS is
    // LPS with x and y negated, so fixed RAS q maps to moving RAS
    // (Rz^T(-q_xy - c - t) + c) negated in x and y.
    let expected = |ras: [f64; 3]| {
        let voxel = [-ras[0], -ras[1], ras[2]];
        let shifted = [
            voxel[0] - centre[0] - translation[0],
            voxel[1] - centre[1] - translation[1],
        ];
        [
            -(cos * shifted[0] + sin * shifted[1] + centre[0]),
            -(-sin * shifted[0] + cos * shifted[1] + centre[1]),
            voxel[2] - translation[2],
        ]
    };
    let transform = register_affine(
        fixed.clone(),
        moving.clone(),
        AffineStart::ImageCenters,
        AffineMetric::Nmi,
        [100, 50, 10],
        false,
        DEFAULT_AFFINE_JITTER,
    )
    .unwrap();
    // Worst point error over the corners of the grid's central half, in mm
    // (= voxels here). The identity is 7.0 mm off; measured 0.82 mm with
    // Greedy's default jitter and 4.26 mm without. Smooth blobs bound how
    // well an affine can be pinned down, hence 1 mm rather than less.
    let mut worst = 0.0_f64;
    for corner in 0..8 {
        let voxel: [f64; 3] = std::array::from_fn(|axis| {
            let fraction = if (corner >> axis) & 1 == 1 {
                0.75
            } else {
                0.25
            };
            (dims[axis] - 1) as f64 * fraction
        });
        let ras = [-voxel[0], -voxel[1], voxel[2]];
        let recovered = transform.apply(ras);
        let truth = expected(ras);
        let distance = (0..3)
            .map(|axis| (recovered[axis] - truth[axis]).powi(2))
            .sum::<f64>()
            .sqrt();
        worst = worst.max(distance);
    }
    assert!(
        worst < 1.0,
        "affine is {worst} mm from the known displacement: {transform:?}"
    );
}

#[test]
fn downsample_grid_preserves_voxel_bounding_box() {
    let source = grid([4, 4, 4]);
    let coarse = downsample_grid(&source, 4);
    assert_eq!(coarse.dims, [1, 1, 1]);
    assert_eq!(coarse.lps_from_voxel.0[0][0], 4.0);
    assert_eq!(coarse.lps_from_voxel.0[0][3], 1.5);
    assert_eq!(
        source.voxel_to_lps([-0.5, 0.0, 0.0])[0],
        coarse.voxel_to_lps([-0.5, 0.0, 0.0])[0]
    );
}

#[test]
fn downsample_grid_reduces_factors_on_short_axes() {
    let source = grid([3, 8, 1]);
    let coarse = downsample_grid(&source, 4);
    assert_eq!(coarse.dims, [2, 2, 1]);
    assert_eq!(coarse.lps_from_voxel.0[0][0], 1.5);
    assert_eq!(coarse.lps_from_voxel.0[1][1], 4.0);
    assert_eq!(coarse.lps_from_voxel.0[2][2], 1.0);
}

#[test]
fn nmi_svf_zero_iterations_returns_an_identity_warp() {
    let image = NiftiImage {
        grid: grid([4, 4, 4]),
        data: (0..64).map(|index| index as f32).collect(),
        scalar_type: ScalarType::F32,
    };
    let warp = register_nmi_svf(image.clone(), image.clone(), [0, 0, 0], false, |_, _| {}).unwrap();
    assert_eq!(warp.grid.dims, image.grid.dims);
    assert_eq!(warp.data, vec![[0.0; 3]; 64]);
}

#[test]
fn nmi_svf_runs_one_coarse_update() {
    let image = NiftiImage {
        grid: grid([16, 16, 16]),
        data: (0..4096)
            .map(|index| ((index % 16) + 16 * ((index / 256) % 16)) as f32)
            .collect(),
        scalar_type: ScalarType::F32,
    };
    let mut moving = image.clone();
    for z in 0..16 {
        for y in 0..16 {
            for x in 0..16 {
                let target = x + 16 * (y + 16 * z);
                let source = (x + 1).min(15) + 16 * (y + 16 * z);
                moving.data[target] = image.data[source];
            }
        }
    }
    let warp = register_nmi_svf(image, moving, [1, 0, 0], false, |_, _| {}).unwrap();
    assert!(warp.data.iter().flatten().all(|value| value.is_finite()));
}

#[test]
fn gaussian_smoothing_preserves_a_constant_interior() {
    let image = NiftiImage {
        grid: grid([9, 9, 9]),
        data: vec![3.0; 729],
        scalar_type: ScalarType::F32,
    };
    let smoothed = gaussian_smooth(&image, [1.0, 1.0, 1.0]).unwrap();
    let center = 4 + 9 * (4 + 9 * 4);
    assert!(
        (smoothed.data[center] - 3.0).abs() < 1e-6,
        "{}",
        smoothed.data[center]
    );
}

#[test]
fn nifti_spatial_units_normalize_spacing_and_origin_to_millimetres() {
    for (unit, factor) in [(1_u8, 1000.0_f32), (2, 1.0), (3, 0.001)] {
        let mut image = NiftiImage {
            grid: grid([2, 2, 2]),
            data: vec![7.0; 8],
            scalar_type: ScalarType::I16,
        };
        image.grid.lps_from_voxel.0[0][3] = 12.0;
        let mut bytes = encode_image(&image, false).unwrap();
        bytes[123] = unit | 8;
        for axis in 0..3 {
            bytes[80 + axis * 4..84 + axis * 4].copy_from_slice(&(1.0 / factor).to_le_bytes());
            for column in 0..4 {
                let offset = 280 + (axis * 4 + column) * 4;
                let value =
                    f32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap()) / factor;
                bytes[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
            }
        }
        let decoded = decode_image(&bytes).unwrap();
        for row in 0..4 {
            for column in 0..4 {
                assert!(
                    (decoded.grid.lps_from_voxel.0[row][column]
                        - image.grid.lps_from_voxel.0[row][column])
                        .abs()
                        < 1e-5,
                    "unit {unit}, row {row}, column {column}"
                );
            }
        }
    }
}

#[test]
fn scaled_integer_identity_reslice_preserves_physical_intensity() {
    for scalar_type in [
        ScalarType::U8,
        ScalarType::I8,
        ScalarType::I16,
        ScalarType::U16,
        ScalarType::I32,
        ScalarType::U32,
        ScalarType::I64,
        ScalarType::U64,
    ] {
        let image = NiftiImage {
            grid: grid([2, 2, 2]),
            data: vec![7.0; 8],
            scalar_type,
        };
        let mut bytes = encode_image(&image, false).unwrap();
        bytes[112..116].copy_from_slice(&0.1_f32.to_le_bytes());
        bytes[116..120].copy_from_slice(&0.05_f32.to_le_bytes());
        let decoded = decode_image(&bytes).unwrap();
        let resliced = reslice_with_interpolation(
            &decoded.grid,
            &decoded,
            &[Transform::Affine(Mat4::IDENTITY)],
            None,
            Interpolation::Nearest,
        )
        .unwrap();
        let output = decode_image(&encode_image(&resliced, false).unwrap()).unwrap();
        assert_eq!(output.scalar_type, ScalarType::F32);
        assert!(output.data.iter().all(|value| (*value - 0.75).abs() < 1e-6));
    }
}

fn blob(dims: usize, centre: [f32; 3], radius: f32) -> impl Fn(usize) -> f32 {
    move |index| {
        let p = [index % dims, (index / dims) % dims, index / (dims * dims)].map(|v| v as f32);
        let r2 = (0..3).map(|a| (p[a] - centre[a]).powi(2)).sum::<f32>();
        100.0 * (-r2 / (2.0 * radius * radius)).exp()
    }
}

fn mask_image(dims: usize, inside: impl Fn([usize; 3]) -> bool) -> NiftiImage {
    NiftiImage {
        grid: grid([dims; 3]),
        data: (0..dims * dims * dims)
            .map(|i| inside([i % dims, (i / dims) % dims, i / (dims * dims)]) as u8 as f32)
            .collect(),
        scalar_type: ScalarType::F32,
    }
}

#[test]
fn full_fixed_mask_reproduces_unmasked_svf() {
    let n = 24;
    let fixed = NiftiImage {
        grid: grid([n; 3]),
        data: (0..n * n * n)
            .map(blob(n, [11.0, 12.0, 12.0], 4.0))
            .collect(),
        scalar_type: ScalarType::F32,
    };
    let moving = NiftiImage {
        grid: grid([n; 3]),
        data: (0..n * n * n)
            .map(blob(n, [13.0, 12.0, 12.0], 4.0))
            .collect(),
        scalar_type: ScalarType::F32,
    };
    let plain =
        register_nmi_svf(fixed.clone(), moving.clone(), [5, 5, 2], false, |_, _| {}).unwrap();
    let all = mask_image(n, |_| true);
    let masked =
        register_nmi_svf_masked(fixed, moving, Some(all), [5, 5, 2], false, |_, _| {}).unwrap();
    assert_eq!(plain.data, masked.data);
}

#[test]
fn ncc_svf_follows_a_shifted_blob_whatever_its_contrast() {
    // NCC is invariant to a linear change of intensity, so the moving blob is
    // brighter and offset; the warp must still carry the fixed centre towards
    // it. A 5-voxel window sees a shifted smooth ramp only as an offset, so the
    // field stops short of the 2-voxel shift: upstream Greedy 1.4 (-m NCC
    // 2x2x2 -n 50x50x50) gives 0.8 voxels here, greedy-rs 0.89.
    let n = 24;
    let fixed = NiftiImage {
        grid: grid([n; 3]),
        data: (0..n * n * n)
            .map(blob(n, [11.0, 12.0, 12.0], 4.0))
            .collect(),
        scalar_type: ScalarType::F32,
    };
    let moving = NiftiImage {
        grid: grid([n; 3]),
        data: (0..n * n * n)
            .map(|i| 3.0 * blob(n, [13.0, 12.0, 12.0], 4.0)(i) + 50.0)
            .collect(),
        scalar_type: ScalarType::F32,
    };
    let warp = register_svf(
        fixed,
        moving,
        None,
        SvfMetric::Ncc([2; 3]),
        [50, 50, 50],
        false,
        |_, _| {},
    )
    .unwrap();
    let centre = warp.data[11 + n * (12 + n * 12)];
    assert!((0.6..1.2).contains(&centre[0]), "{centre:?}");
    assert!(
        centre[1].abs() < 0.15 && centre[2].abs() < 0.15,
        "{centre:?}"
    );
}

#[test]
fn fixed_mask_ignores_structure_outside_it() {
    // Both images share a central blob; only the fixed image has a second blob
    // near the +x edge. Unmasked NMI pulls tissue towards it; masking that
    // corner out leaves the field there close to zero.
    let n = 24;
    let centre = blob(n, [8.0, 12.0, 12.0], 3.0);
    let extra = blob(n, [19.0, 12.0, 12.0], 2.5);
    let fixed = NiftiImage {
        grid: grid([n; 3]),
        data: (0..n * n * n).map(|i| centre(i) + extra(i)).collect(),
        scalar_type: ScalarType::F32,
    };
    let moving = NiftiImage {
        grid: grid([n; 3]),
        data: (0..n * n * n).map(&centre).collect(),
        scalar_type: ScalarType::F32,
    };
    let near_extra = |field: &VectorField| {
        (0..n * n * n)
            .filter(|i| i % n >= 16)
            .map(|i| field.data[i].iter().map(|v| v * v).sum::<f32>().sqrt())
            .fold(0.0_f32, f32::max)
    };
    let plain =
        register_nmi_svf(fixed.clone(), moving.clone(), [10, 10, 5], false, |_, _| {}).unwrap();
    let mask = mask_image(n, |[x, _, _]| x < 15);
    let masked =
        register_nmi_svf_masked(fixed, moving, Some(mask), [10, 10, 5], false, |_, _| {}).unwrap();
    assert!(
        near_extra(&masked) < 0.5 * near_extra(&plain),
        "{} vs {}",
        near_extra(&masked),
        near_extra(&plain)
    );
}

/// Greedy's default start is the physical identity; `-ia-image-centers`
/// translates the fixed centre onto the moving one.
#[test]
fn affine_start_is_the_identity_or_the_image_centres() {
    let n = 8;
    let fixed = NiftiImage {
        grid: grid([n; 3]),
        data: (0..n * n * n).map(|i| i as f32).collect(),
        scalar_type: ScalarType::F32,
    };
    let mut moving = fixed.clone();
    for (axis, offset) in [10.0, -6.0, 4.0].into_iter().enumerate() {
        moving.grid.lps_from_voxel.0[axis][3] = offset;
    }
    for register in [register_affine_masked, register_rigid_masked] {
        let identity = register(
            fixed.clone(),
            moving.clone(),
            None,
            AffineStart::Identity,
            AffineMetric::Nmi,
            [0, 0, 0],
            false,
            DEFAULT_AFFINE_JITTER,
        )
        .unwrap();
        assert_eq!(identity, Mat4::IDENTITY);
        let centres = register(
            fixed.clone(),
            moving.clone(),
            None,
            AffineStart::ImageCenters,
            AffineMetric::Nmi,
            [0, 0, 0],
            false,
            DEFAULT_AFFINE_JITTER,
        )
        .unwrap();
        // RAS negates the first two LPS offsets.
        for (row, expected) in centres.0.iter().zip([-10.0, 6.0, 4.0]) {
            assert!((row[3] - expected).abs() < 1e-9, "{centres:?}");
        }
        for row in 0..3 {
            for column in 0..3 {
                let expected = (row == column) as u8 as f64;
                assert!((centres.0[row][column] - expected).abs() < 1e-12);
            }
        }
    }
}

#[test]
fn fixed_mask_requires_nmi_and_the_fixed_grid() {
    let n = 8;
    let image = NiftiImage {
        grid: grid([n; 3]),
        data: (0..n * n * n).map(|i| i as f32).collect(),
        scalar_type: ScalarType::F32,
    };
    let ssd = register_affine_masked(
        image.clone(),
        image.clone(),
        Some(mask_image(n, |_| true)),
        AffineStart::ImageCenters,
        AffineMetric::Ssd,
        [1, 1, 1],
        false,
        DEFAULT_AFFINE_JITTER,
    );
    assert!(ssd.is_err());
    let wrong = mask_image(n + 1, |_| true);
    assert!(
        register_nmi_svf_masked(
            image.clone(),
            image,
            Some(wrong),
            [1, 0, 0],
            false,
            |_, _| {}
        )
        .is_err()
    );
}

#[test]
fn zero_iteration_registration_validates_fixed_masks() {
    let n = 8;
    let image = NiftiImage {
        grid: grid([n; 3]),
        data: (0..n * n * n).map(|i| i as f32).collect(),
        scalar_type: ScalarType::F32,
    };
    for register in [register_affine_masked, register_rigid_masked] {
        let ssd = register(
            image.clone(),
            image.clone(),
            Some(mask_image(n, |_| true)),
            AffineStart::ImageCenters,
            AffineMetric::Ssd,
            [0, 0, 0],
            false,
            DEFAULT_AFFINE_JITTER,
        );
        assert_eq!(
            ssd.unwrap_err().to_string(),
            "-gm is supported with -m NMI or NCC"
        );
        let wrong_grid = register(
            image.clone(),
            image.clone(),
            Some(mask_image(n + 1, |_| true)),
            AffineStart::ImageCenters,
            AffineMetric::Nmi,
            [0, 0, 0],
            false,
            DEFAULT_AFFINE_JITTER,
        );
        assert_eq!(
            wrong_grid.unwrap_err().to_string(),
            "-gm mask must be on the fixed image grid"
        );
    }
}

/// Parity gate against ANTs `antsApplyTransforms` (`-n BSpline[3|4|5]` and
/// `-n Gaussian[1,2]` / `-n Gaussian[2.0,1.0]`) on a non-isotropic 8x7x6 volume
/// with spacing `(1.5, 2.0, 3.0)` mm shifted by `(0.5, -0.7, 1.1)` mm.
#[test]
fn bspline_and_gaussian_reslice_match_ants_apply_transforms() {
    let dims = [8, 7, 6];
    let mut data = Vec::with_capacity(dims.iter().product());
    for z in 0..dims[2] {
        for y in 0..dims[1] {
            for x in 0..dims[0] {
                let value = 10.0
                    + 3.0 * (0.7 * x as f64).sin()
                    + 2.0 * (0.5 * y as f64).cos()
                    + 1.5 * z as f64
                    + 0.4 * (x * y) as f64;
                data.push(value as f32);
            }
        }
    }
    // RAS sform diag(1.5, 2.0, 3.0) with origin (0,0,0) -> LPS negates x, y.
    let moving = NiftiImage {
        grid: Grid {
            dims,
            lps_from_voxel: Mat4([
                [-1.5, 0.0, 0.0, 0.0],
                [0.0, -2.0, 0.0, 0.0],
                [0.0, 0.0, 3.0, 0.0],
                [0.0, 0.0, 0.0, 1.0],
            ]),
        },
        data,
        scalar_type: ScalarType::F32,
    };
    let fixed_grid = Grid {
        dims,
        lps_from_voxel: Mat4([
            [-1.5, 0.0, 0.0, -0.5],
            [0.0, -2.0, 0.0, 0.7],
            [0.0, 0.0, 3.0, 1.1],
            [0.0, 0.0, 0.0, 1.0],
        ]),
    };
    let chain = [Transform::Affine(Mat4::IDENTITY)];
    let points = [
        (0, 0, 0),
        (3, 3, 2),
        (7, 6, 5),
        (0, 0, 5),
        (4, 2, 3),
        (1, 5, 4),
    ];
    let cases: [(Interpolation, [f64; 6]); 5] = [
        (
            Interpolation::BSpline { order: 3 },
            [
                12.617_561, 19.725_032, 28.259_599, 19.526_006, 19.609_047, 20.414_646,
            ],
        ),
        (
            Interpolation::BSpline { order: 4 },
            [
                12.577_480, 19.717_006, 28.327_922, 19.515_412, 19.623_619, 20.480_264,
            ],
        ),
        (
            Interpolation::BSpline { order: 5 },
            [
                12.573_416, 19.711_338, 28.336_305, 19.513_607, 19.635_065, 20.507_578,
            ],
        ),
        (
            Interpolation::Gaussian {
                sigma: 1.0,
                alpha: 2.0,
            },
            [
                13.427_226, 19.442_990, 28.091_254, 20.408_271, 19.487_026, 19.819_931,
            ],
        ),
        (
            Interpolation::Gaussian {
                sigma: 2.0,
                alpha: 1.0,
            },
            [
                14.015_850, 19.415_575, 27.511_265, 20.858_687, 19.659_527, 19.931_615,
            ],
        ),
    ];
    for (interpolation, expected) in cases {
        let out = reslice_with_background(&fixed_grid, &moving, &chain, None, interpolation, -5.0)
            .unwrap();
        for (&(x, y, z), &target) in points.iter().zip(&expected) {
            let actual = out.data[x + dims[0] * (y + dims[1] * z)] as f64;
            assert!(
                (actual - target).abs() < 1e-5,
                "{interpolation:?} at ({x},{y},{z}): got {actual}, expected {target}"
            );
        }
    }
    // Out-of-bounds points receive the background value.
    let mut oob_grid = fixed_grid.clone();
    oob_grid.lps_from_voxel.0[0][3] = 50.0;
    for interp in [
        Interpolation::BSpline { order: 4 },
        Interpolation::Gaussian {
            sigma: 1.0,
            alpha: 2.0,
        },
    ] {
        let out = reslice_with_background(&oob_grid, &moving, &chain, None, interp, -7.5).unwrap();
        assert!(out.data.iter().all(|&v| v == -7.5));
    }
    // Invalid parameters are rejected.
    assert!(
        reslice_with_background(
            &fixed_grid,
            &moving,
            &chain,
            None,
            Interpolation::BSpline { order: 6 },
            0.0,
        )
        .is_err()
    );
    assert!(
        reslice_with_background(
            &fixed_grid,
            &moving,
            &chain,
            None,
            Interpolation::Gaussian {
                sigma: 0.0,
                alpha: 2.0,
            },
            0.0,
        )
        .is_err()
    );
}

#[test]
fn affine_ncc_derivative_matches_centered_differences() {
    let dims = [10, 9, 8];
    let g = Grid {
        dims,
        lps_from_voxel: Mat4([
            [-2.0, 0.0, 0.0, 10.0],
            [0.0, -2.0, 0.0, 10.0],
            [0.0, 0.0, 2.0, -8.0],
            [0.0, 0.0, 0.0, 1.0],
        ]),
    };
    let make = |shift: [f64; 3]| NiftiImage {
        grid: g.clone(),
        data: (0..dims.iter().product())
            .map(|i| {
                let [x, y, z] = g.voxel(i);
                (50.0
                    + 25.0 * (0.45 * (x + shift[0])).sin()
                    + 20.0 * (0.55 * (y + shift[1])).cos()
                    + 15.0 * (0.35 * (z + shift[2])).sin()
                    + 0.3 * x * y) as f32
            })
            .collect(),
        scalar_type: ScalarType::F32,
    };
    let fixed = make([0.0, 0.0, 0.0]);
    let moving = make([0.35, -0.25, 0.4]);
    let base = Mat4([
        [1.01, 0.02, -0.01, 0.3],
        [-0.015, 0.99, 0.01, -0.2],
        [0.01, -0.02, 1.02, 0.25],
        [0.0, 0.0, 0.0, 1.0],
    ]);
    let (_, gradient) = ncc_score_gradient_affine(&fixed, &moving, [2, 2, 2], base).unwrap();
    let base_params = affine_parameters(base);
    // `voxel_transform` and box sums use f32, so match `ncc::tests`'s step scale.
    let step = 1e-3;
    for index in 0..12 {
        let mut plus = base_params;
        let mut minus = base_params;
        let h = if index % 4 == 0 { 1e-2 } else { step };
        plus[index] += h;
        minus[index] -= h;
        let up = score_affine(
            &fixed,
            &moving,
            affine_matrix(plus),
            AffineMetric::Ncc([2; 3]),
        )
        .unwrap();
        let down = score_affine(
            &fixed,
            &moving,
            affine_matrix(minus),
            AffineMetric::Ncc([2; 3]),
        )
        .unwrap();
        let numeric = (up - down) / (2.0 * h);
        assert!(
            (gradient[index] - numeric).abs() <= 5e-3 * numeric.abs().max(1.0),
            "param {index}: analytic={} numeric={numeric}",
            gradient[index]
        );
    }
}

#[test]
fn svf_inverse_warp_inverts_forward_warp_and_wp_zero_avoids_quantization() {
    let n = 16;
    let fixed = NiftiImage {
        grid: grid([n; 3]),
        data: (0..n * n * n).map(blob(n, [7.5, 8.0, 8.0], 3.5)).collect(),
        scalar_type: ScalarType::F32,
    };
    let moving = NiftiImage {
        grid: grid([n; 3]),
        data: (0..n * n * n).map(blob(n, [9.0, 8.0, 8.0], 3.5)).collect(),
        scalar_type: ScalarType::F32,
    };
    let warps = register_svf_with_inverse(
        fixed.clone(),
        moving.clone(),
        None,
        None,
        SvfMetric::Ncc([2; 3]),
        [10, 10, 5],
        false,
        |_, _| {},
    )
    .unwrap();
    // Composing forward then inverse reslices the fixed image back to itself.
    let round_trip = reslice(
        &fixed.grid,
        &fixed,
        &[
            Transform::Warp(warps.forward.clone()),
            Transform::Warp(warps.inverse.clone()),
        ],
        None,
    )
    .unwrap();
    let max_round_trip = fixed
        .data
        .iter()
        .zip(&round_trip.data)
        .map(|(a, b)| (a - b).abs())
        .fold(0.0_f32, f32::max);
    assert!(
        max_round_trip < 2.0,
        "forward+inverse round-trip error too large: {max_round_trip}"
    );
    // Standalone invert_warp closely matches the velocity-negated inverse warp
    // across the interior where the displacement stays inside the image domain.
    let standalone_inv = invert_warp(&warps.forward, 40).unwrap();
    let mut sum_sq = 0.0;
    let mut interior_count = 0_usize;
    for z in 3..n - 3 {
        for y in 3..n - 3 {
            for x in 3..n - 3 {
                let idx = x + n * (y + n * z);
                let a = warps.inverse.data[idx];
                let b = standalone_inv.data[idx];
                sum_sq += (0..3).map(|c| ((a[c] - b[c]) as f64).powi(2)).sum::<f64>();
                interior_count += 1;
            }
        }
    }
    let rms_diff = (sum_sq / interior_count as f64).sqrt();
    assert!(
        rms_diff < 5e-2,
        "standalone invert_warp interior RMS diff from exp(-v): {rms_diff}"
    );
    // `-wp 0` preserves exact f32 displacement vectors without 0.1-voxel quantization.
    let lossless = decode_vector_field(
        &encode_vector_field_with_precision(&warps.inverse, false, 0.0).unwrap(),
    )
    .unwrap();
    assert_eq!(lossless.data, warps.inverse.data);
}

#[test]
fn multichannel_and_moving_mask_improve_two_channel_registration() {
    let n = 20;
    let g = Grid {
        dims: [n; 3],
        lps_from_voxel: Mat4([
            [-2.0, 0.0, 0.0, 20.0],
            [0.0, -2.0, 0.0, 20.0],
            [0.0, 0.0, 2.0, -20.0],
            [0.0, 0.0, 0.0, 1.0],
        ]),
    };
    let make = |shift: [f64; 3]| -> (NiftiImage, NiftiImage, NiftiImage) {
        let mut t1 = Vec::with_capacity(n * n * n);
        let mut fa = Vec::with_capacity(n * n * n);
        let mut mask = Vec::with_capacity(n * n * n);
        for z in 0..n {
            for y in 0..n {
                for x in 0..n {
                    let px = x as f64 - shift[0];
                    let py = y as f64 - shift[1];
                    let pz = z as f64 - shift[2];
                    let r = (((px - 10.0) / 6.0).powi(2)
                        + ((py - 10.0) / 5.5).powi(2)
                        + ((pz - 10.0) / 5.0).powi(2))
                    .sqrt();
                    let r_wm = (((px - 10.0) / 3.5).powi(2)
                        + ((py - 10.0) / 3.0).powi(2)
                        + ((pz - 10.0) / 2.5).powi(2))
                    .sqrt();
                    t1.push(
                        (100.0 / (1.0 + ((r - 1.0) * 6.0).exp())
                            + 15.0
                                * (-((px - 8.5).powi(2)
                                    + (py - 10.0).powi(2)
                                    + (pz - 10.0).powi(2))
                                    / 8.0)
                                    .exp()) as f32,
                    );
                    fa.push(
                        (0.8 / (1.0 + ((r_wm - 1.0) * 8.0).exp())
                            + 0.3
                                * (-((px - 11.5).powi(2)
                                    + (py - 9.0).powi(2)
                                    + (pz - 11.0).powi(2))
                                    / 5.0)
                                    .exp()) as f32,
                    );
                    mask.push(if r < 1.2 { 1.0 } else { 0.0 });
                }
            }
        }
        (
            NiftiImage {
                grid: g.clone(),
                data: t1,
                scalar_type: ScalarType::F32,
            },
            NiftiImage {
                grid: g.clone(),
                data: fa,
                scalar_type: ScalarType::F32,
            },
            NiftiImage {
                grid: g.clone(),
                data: mask,
                scalar_type: ScalarType::F32,
            },
        )
    };
    let (f_t1, f_fa, f_mask) = make([0.0, 0.0, 0.0]);
    let (m_t1, m_fa, m_mask) = make([1.0, -0.5, 0.5]);
    // Known translation in RAS: fixed_vox -> moving_vox + (1, -0.5, 0.5) => RAS (+2, -1, +1) mm.
    let matrix = register_affine_multichannel(
        vec![
            Channel {
                fixed: f_t1.clone(),
                moving: m_t1.clone(),
                weight: 1.0,
            },
            Channel {
                fixed: f_fa.clone(),
                moving: m_fa.clone(),
                weight: 1.0,
            },
        ],
        Some(f_mask.clone()),
        Some(m_mask.clone()),
        AffineStart::Identity,
        AffineMetric::Ncc([2; 3]),
        [20, 15, 5],
        false,
        0.0,
    )
    .unwrap();
    assert!(
        (matrix.0[0][3] - 2.0).abs() < 0.5
            && (matrix.0[1][3] + 1.0).abs() < 0.5
            && (matrix.0[2][3] - 1.0).abs() < 0.5,
        "multichannel affine translation mismatch: {:?}",
        [matrix.0[0][3], matrix.0[1][3], matrix.0[2][3]]
    );
    // Two-channel deformable SVF with -gm and -mm produces non-trivial forward and inverse warps.
    let warps = register_svf_multichannel(
        vec![
            Channel {
                fixed: f_t1,
                moving: m_t1,
                weight: 1.0,
            },
            Channel {
                fixed: f_fa,
                moving: m_fa,
                weight: 2.0,
            },
        ],
        Some(f_mask),
        Some(m_mask),
        SvfMetric::Ncc([2; 3]),
        [0, 5, 3],
        false,
        |_, _| {},
    )
    .unwrap();
    let max_fwd = warps
        .forward
        .data
        .iter()
        .map(|v| (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt())
        .fold(0.0_f32, f32::max);
    let max_inv = warps
        .inverse
        .data
        .iter()
        .map(|v| (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt())
        .fold(0.0_f32, f32::max);
    assert!(max_fwd > 0.2 && max_inv > 0.2, "{max_fwd} / {max_inv}");
}

#[test]
fn bspline_order_zero_handles_half_voxel_and_low_orders_preserve_constants() {
    let dims = [5, 5, 5];
    let constant = NiftiImage {
        grid: grid(dims),
        data: vec![7.0; dims.iter().product()],
        scalar_type: ScalarType::F32,
    };
    let mut shifted = constant.grid.clone();
    shifted.lps_from_voxel.0[0][3] = 0.5;
    let chain = [Transform::Affine(Mat4::IDENTITY)];
    for order in 0..=2 {
        let out = reslice_with_background(
            &shifted,
            &constant,
            &chain,
            None,
            Interpolation::BSpline { order },
            -1.0,
        )
        .unwrap();
        // Voxels x=0..=3 map to moving x=0.5..=3.5, all inside [-0.5, 4.5).
        for z in 0..5 {
            for y in 0..5 {
                for x in 0..4 {
                    let val = out.data[x + 5 * (y + 5 * z)];
                    assert!(
                        (val - 7.0).abs() < 1e-4,
                        "order {order} at ({x},{y},{z}): got {val}, expected 7.0"
                    );
                }
            }
        }
    }
}

#[test]
fn invert_warp_handles_two_cycle_linear_expansion() {
    // u(x) = (x - c, 0, 0) doubles distance from center c along x.
    // Exact inverse displacement is -(x - c) / 2; undamped fixed-point
    // iteration oscillates in a 2-cycle between -(x - c) and 0.
    let dims = [13, 5, 5];
    let c = 6.0_f32;
    let mut data = Vec::with_capacity(dims.iter().product());
    for _z in 0..dims[2] {
        for _y in 0..dims[1] {
            for x in 0..dims[0] {
                data.push([x as f32 - c, 0.0, 0.0]);
            }
        }
    }
    let field = VectorField {
        grid: grid(dims),
        data,
    };
    let inv = invert_warp(&field, 40).unwrap();
    for x in 2..=10 {
        let idx = x + dims[0] * (2 + dims[1] * 2);
        let expected = -(x as f32 - c) * 0.5;
        assert!(
            (inv.data[idx][0] - expected).abs() < 1e-4,
            "x={x}: got {:?}, expected {expected}",
            inv.data[idx]
        );
    }
}

#[test]
fn single_channel_affine_and_rigid_ncc_with_fixed_mask_recover_shift() {
    let n = 16;
    let fixed = NiftiImage {
        grid: grid([n; 3]),
        data: (0..n * n * n)
            .map(|i| blob(n, [7.5, 8.0, 8.0], 3.5)(i) + 20.0)
            .collect(),
        scalar_type: ScalarType::F32,
    };
    let moving = NiftiImage {
        grid: grid([n; 3]),
        data: (0..n * n * n)
            .map(|i| 2.0 * blob(n, [9.5, 8.0, 8.0], 3.5)(i) + 5.0)
            .collect(),
        scalar_type: ScalarType::F32,
    };
    let mask = mask_image(n, |[x, y, z]| {
        (x as f64 - 8.0).powi(2) + (y as f64 - 8.0).powi(2) + (z as f64 - 8.0).powi(2) <= 36.0
    });
    // LPS identity grid => RAS x is -LPS x, so moving blob at +2 LPS x is -2 RAS x.
    let affine = register_affine_masked(
        fixed.clone(),
        moving.clone(),
        Some(mask.clone()),
        AffineStart::Identity,
        AffineMetric::Ncc([2; 3]),
        [25, 15, 5],
        false,
        0.0,
    )
    .unwrap();
    let rigid = register_rigid_masked(
        fixed,
        moving,
        Some(mask),
        AffineStart::Identity,
        AffineMetric::Ncc([2; 3]),
        [25, 15, 5],
        false,
        0.0,
    )
    .unwrap();
    assert!(
        (affine.0[0][3] + 2.0).abs() < 0.6,
        "affine NCC x translation: {}",
        affine.0[0][3]
    );
    assert!(
        (rigid.0[0][3] + 2.0).abs() < 0.6,
        "rigid NCC x translation: {}",
        rigid.0[0][3]
    );
    // Rigid linear block must remain orthonormal.
    for i in 0..3 {
        for j in 0..3 {
            let dot: f64 = (0..3).map(|r| rigid.0[r][i] * rigid.0[r][j]).sum();
            let expected = if i == j { 1.0 } else { 0.0 };
            assert!((dot - expected).abs() < 1e-9, "rigid dot({i},{j}) = {dot}");
        }
    }
}

#[test]
fn moving_mask_affects_affine_nmi_and_ssd_with_unmasked_distractor() {
    let n = 24;
    // Two separated blobs in fixed (at y=6 and y=18); in moving, the y=6 blob shifts +2 in x
    // while the y=18 blob shifts -2 in x. By symmetry, unmasked registration stays near tx=0,
    // whereas masking out y>=12 with -mm lets both NMI and SSD recover the -2 shift of the y=6 blob.
    let fixed_a = blob(n, [12.0, 6.0, 12.0], 2.2);
    let fixed_b = blob(n, [12.0, 18.0, 12.0], 2.2);
    let moving_a = blob(n, [14.0, 6.0, 12.0], 2.2);
    let moving_b = blob(n, [10.0, 18.0, 12.0], 2.2);
    let fixed = NiftiImage {
        grid: grid([n; 3]),
        data: (0..n * n * n).map(|i| fixed_a(i) + fixed_b(i)).collect(),
        scalar_type: ScalarType::F32,
    };
    let moving = NiftiImage {
        grid: grid([n; 3]),
        data: (0..n * n * n).map(|i| moving_a(i) + moving_b(i)).collect(),
        scalar_type: ScalarType::F32,
    };
    let moving_mask = mask_image(n, |[_, y, _]| y < 12);
    for metric in [AffineMetric::Nmi, AffineMetric::Ssd] {
        let jitter = if matches!(metric, AffineMetric::Nmi) {
            DEFAULT_AFFINE_JITTER
        } else {
            0.0
        };
        let unmasked = register_rigid_multichannel(
            vec![Channel {
                fixed: fixed.clone(),
                moving: moving.clone(),
                weight: 1.0,
            }],
            None,
            None,
            AffineStart::Identity,
            metric,
            [50, 30, 10],
            false,
            jitter,
        )
        .unwrap();
        let masked = register_rigid_multichannel(
            vec![Channel {
                fixed: fixed.clone(),
                moving: moving.clone(),
                weight: 1.0,
            }],
            None,
            Some(moving_mask.clone()),
            AffineStart::Identity,
            metric,
            [50, 30, 10],
            false,
            jitter,
        )
        .unwrap();
        assert!(
            (masked.0[0][3] + 2.0).abs() < 0.5,
            "{metric:?} with -mm failed to recover -2 shift: {}",
            masked.0[0][3]
        );
        assert!(
            (unmasked.0[0][3] + 2.0).abs() > 1.0,
            "{metric:?} unmasked control unexpectedly matched -mm: masked={}, unmasked={}",
            masked.0[0][3],
            unmasked.0[0][3]
        );
    }
}

#[test]
fn invert_warp_converges_on_steep_20x_expansion_and_3x_diffeomorphism_and_rejects_folded() {
    // 1. Steep 20x expansion: u_x(x) = 19(x - 12) on 24^3; analytic inverse is -0.95(x - 12).
    let n = 24_usize;
    let steep = VectorField {
        grid: grid([n; 3]),
        data: (0..n * n * n)
            .map(|i| {
                let x = (i % n) as f32;
                [19.0 * (x - 12.0), 0.0, 0.0]
            })
            .collect(),
    };
    let inv_steep = invert_warp(&steep, 40).unwrap();
    let idx13 = 13 + n * (12 + n * 12);
    assert!(
        (inv_steep.data[idx13][0] - (-0.95)).abs() < 1e-4,
        "expected -0.95 at x=13, got {}",
        inv_steep.data[idx13][0]
    );

    // 2. Smooth 3x local expansion diffeomorphism vanishing at boundaries:
    //    u_x(x) = 2 * (x - 12) * exp(-((x - 12)/4)^2), so max 1 + du/dx = 3.0 and min > 0.
    let smooth_3x = VectorField {
        grid: grid([n; 3]),
        data: (0..n * n * n)
            .map(|i| {
                let x = (i % n) as f64;
                let dx = x - 12.0;
                let u = 2.0 * dx * (-(dx / 4.0).powi(2)).exp();
                [u as f32, 0.0, 0.0]
            })
            .collect(),
    };
    let inv_3x = invert_warp(&smooth_3x, 40).unwrap();
    let idx14 = 14 + n * (12 + n * 12);
    let v14 = inv_3x.data[idx14][0] as f64;
    let y = 14.0 + v14;
    let x0 = y.floor() as usize;
    let frac = y - x0 as f64;
    let u0 = smooth_3x.data[x0 + n * (12 + n * 12)][0] as f64;
    let u1 = smooth_3x.data[(x0 + 1) + n * (12 + n * 12)][0] as f64;
    let u_trilinear = u0 * (1.0 - frac) + u1 * frac;
    assert!(
        (v14 + u_trilinear).abs() < 1e-5,
        "3x expansion discrete residual too large: v={v14}, u(x+v)={u_trilinear}"
    );

    // 3. Non-invertible collapsing field u_x(x) = -(x - 12) must fail.
    let collapsing = VectorField {
        grid: grid([n; 3]),
        data: (0..n * n * n)
            .map(|i| {
                let x = (i % n) as f32;
                [-(x - 12.0), 0.0, 0.0]
            })
            .collect(),
    };
    let collapse_err = invert_warp(&collapsing, 40).unwrap_err();
    assert!(
        collapse_err.to_string().contains("non-invertible"),
        "unexpected collapsing error: {collapse_err}"
    );

    // 4. Folded non-injective bump u_x(x) = 4 * exp(-((x - 12)/2)^2) has min(1 + du/dx) < 0 and must fail.
    let folded = VectorField {
        grid: grid([n; 3]),
        data: (0..n * n * n)
            .map(|i| {
                let x = (i % n) as f64;
                let dx = x - 12.0;
                let u = 4.0 * (-(dx / 2.0).powi(2)).exp();
                [u as f32, 0.0, 0.0]
            })
            .collect(),
    };
    let folded_err = invert_warp(&folded, 40).unwrap_err();
    assert!(
        folded_err.to_string().contains("non-invertible"),
        "unexpected folded error: {folded_err}"
    );

    // 5. Single-voxel fold spike u_x(2,2,2) = -1.5 on 5^3 (cell centres stay > 0, edge folds):
    //    corner Jacobian check must reject it as non-invertible.
    let mut spike = VectorField {
        grid: grid([5, 5, 5]),
        data: vec![[0.0_f32; 3]; 125],
    };
    spike.data[2 + 5 * (2 + 5 * 2)] = [-1.5, 0.0, 0.0];
    let spike_err = invert_warp(&spike, 40).unwrap_err();
    assert!(
        spike_err.to_string().contains("non-invertible"),
        "single-voxel fold spike was not rejected: {spike_err}"
    );

    // 5b. Interior-cell quadratic fold u(x,y,z) = (2, -4xy, -5xz) on 2x2x2:
    //     det(I + Du) = (1 - 4x)(1 - 5x) is > 0 at all 15 corner/face/centre samples
    //     but negative on 0.2 < x < 0.25; Bernstein certification must reject it.
    let mut interior_fold = VectorField {
        grid: grid([2, 2, 2]),
        data: vec![[0.0_f32; 3]; 8],
    };
    for z in 0..2_usize {
        for y in 0..2_usize {
            for x in 0..2_usize {
                interior_fold.data[x + 2 * (y + 2 * z)] =
                    [2.0, -4.0 * (x * y) as f32, -5.0 * (x * z) as f32];
            }
        }
    }
    let interior_fold_err = invert_warp(&interior_fold, 40).unwrap_err();
    assert!(
        interior_fold_err.to_string().contains("non-invertible"),
        "interior-cell quadratic fold was not rejected: {interior_fold_err}"
    );

    // 6. Rigid 25-degree rotation on 48x40x36 (large border displacements leaving the domain):
    //    must succeed and match the analytic inverse rotation in the interior.
    let rdims = [48_usize, 40, 36];
    let angle = 25.0_f64.to_radians();
    let (s, c) = (angle.sin(), angle.cos());
    let (cx, cy) = (24.0_f64, 20.0_f64);
    let rot_field = VectorField {
        grid: grid(rdims),
        data: (0..rdims[0] * rdims[1] * rdims[2])
            .map(|i| {
                let x = (i % rdims[0]) as f64 - cx;
                let y = ((i / rdims[0]) % rdims[1]) as f64 - cy;
                let ux = (c * x - s * y) - x;
                let uy = (s * x + c * y) - y;
                [ux as f32, uy as f32, 0.0]
            })
            .collect(),
    };
    let inv_rot = invert_warp(&rot_field, 40).unwrap();
    let test_pt = [28_usize, 22, 18];
    let idx = test_pt[0] + rdims[0] * (test_pt[1] + rdims[1] * test_pt[2]);
    let rx = test_pt[0] as f64 - cx;
    let ry = test_pt[1] as f64 - cy;
    let expected_vx = (c * rx + s * ry) - rx;
    let expected_vy = (-s * rx + c * ry) - ry;
    assert!(
        (inv_rot.data[idx][0] as f64 - expected_vx).abs() < 1e-4
            && (inv_rot.data[idx][1] as f64 - expected_vy).abs() < 1e-4,
        "25-deg rotation inverse mismatch: {:?} vs ({expected_vx}, {expected_vy})",
        inv_rot.data[idx]
    );

    // 7. Smooth 3D sine diffeomorphism with 4-voxel amplitude (both float and 0.1-quantized):
    //    must succeed despite non-zero border displacement.
    let sn = 32_usize;
    let make_sines = |quantize: bool| VectorField {
        grid: grid([sn; 3]),
        data: (0..sn * sn * sn)
            .map(|i| {
                let x = (i % sn) as f64;
                let y = ((i / sn) % sn) as f64;
                let z = (i / (sn * sn)) as f64;
                let k = 2.0 * std::f64::consts::PI / (sn as f64 * 2.0);
                let mut u = [
                    4.0 * (k * y).sin() * (k * z).cos(),
                    4.0 * (k * z).sin() * (k * x).cos(),
                    4.0 * (k * x).sin() * (k * y).cos(),
                ];
                if quantize {
                    for v in &mut u {
                        *v = (*v * 10.0).round() / 10.0;
                    }
                }
                [u[0] as f32, u[1] as f32, u[2] as f32]
            })
            .collect(),
    };
    assert!(invert_warp(&make_sines(false), 40).is_ok());
    assert!(invert_warp(&make_sines(true), 40).is_ok());
}

#[test]
fn affine_ncc_constant_images_1000_and_1001_have_no_spurious_interior_correlation() {
    let n = 24_usize;
    let make_const = |val: f32| NiftiImage {
        grid: grid([n; 3]),
        data: vec![val; n * n * n],
        scalar_type: ScalarType::F32,
    };
    let c1000 = make_const(1000.0);
    let c1001 = make_const(1001.0);
    let (s1000, g1000) =
        ncc_score_gradient_affine(&c1000, &c1000, [4, 4, 4], Mat4::IDENTITY).unwrap();
    let (s1001, g1001) =
        ncc_score_gradient_affine(&c1001, &c1001, [4, 4, 4], Mat4::IDENTITY).unwrap();
    let expected_boundary_fraction = (n.pow(3) - (n - 8).pow(3)) as f64 / n.pow(3) as f64;
    assert!(
        (s1000 - expected_boundary_fraction).abs() < 1e-4,
        "const 1000 NCC {s1000} != {expected_boundary_fraction}"
    );
    assert!(
        (s1001 - expected_boundary_fraction).abs() < 1e-4,
        "const 1001 NCC {s1001} != {expected_boundary_fraction}"
    );
    assert!(
        (s1000 - s1001).abs() < 1e-6,
        "const 1000 ({s1000}) and 1001 ({s1001}) diverged"
    );
    assert!(g1000.iter().all(|v| v.is_finite()));
    assert!(g1001.iter().all(|v| v.is_finite()));
}

#[test]
fn empty_masks_coarse_vanishing_mask_and_zero_ncc_radius_are_handled() {
    let n = 16_usize;
    let fixed = NiftiImage {
        grid: grid([n; 3]),
        data: (0..n * n * n).map(blob(n, [8.0, 8.0, 8.0], 3.0)).collect(),
        scalar_type: ScalarType::F32,
    };
    let moving = NiftiImage {
        grid: grid([n; 3]),
        data: (0..n * n * n).map(blob(n, [9.0, 8.0, 8.0], 3.0)).collect(),
        scalar_type: ScalarType::F32,
    };
    let empty_mask = mask_image(n, |_| false);

    // 1. All-zero -gm mask must fail cleanly instead of returning a jittered non-identity matrix.
    for metric in [AffineMetric::Ncc([2; 3]), AffineMetric::Nmi] {
        let err = register_affine_masked(
            fixed.clone(),
            moving.clone(),
            Some(empty_mask.clone()),
            AffineStart::Identity,
            metric,
            [1, 1, 1],
            false,
            0.0,
        )
        .unwrap_err();
        assert!(
            err.to_string().contains("no foreground voxels"),
            "affine {metric:?} empty -gm: {err}"
        );
        let rig_err = register_rigid_masked(
            fixed.clone(),
            moving.clone(),
            Some(empty_mask.clone()),
            AffineStart::Identity,
            metric,
            [1, 1, 1],
            false,
            0.0,
        )
        .unwrap_err();
        assert!(
            rig_err.to_string().contains("no foreground voxels"),
            "rigid {metric:?} empty -gm: {rig_err}"
        );
    }

    // 2. Empty -mm mask must fail cleanly.
    let mm_err = register_affine_multichannel(
        vec![Channel {
            fixed: fixed.clone(),
            moving: moving.clone(),
            weight: 1.0,
        }],
        None,
        Some(empty_mask.clone()),
        AffineStart::Identity,
        AffineMetric::Ssd,
        [2, 2, 2],
        false,
        0.0,
    )
    .unwrap_err();
    assert!(
        mm_err.to_string().contains("no foreground voxels"),
        "empty -mm: {mm_err}"
    );

    // 3. Tiny 1-voxel mask vanishes at coarse levels: level-0-only must error, [2, 2, 2] skips
    //    empty coarse levels and succeeds on the full-resolution level.
    let tiny_mask = mask_image(n, |[x, y, z]| x == 8 && y == 8 && z == 8);
    let coarse_only_err = register_affine_masked(
        fixed.clone(),
        moving.clone(),
        Some(tiny_mask.clone()),
        AffineStart::Identity,
        AffineMetric::Ncc([2; 3]),
        [2, 0, 0],
        false,
        0.0,
    )
    .unwrap_err();
    assert!(
        coarse_only_err
            .to_string()
            .contains("no foreground voxels at any active resolution level"),
        "tiny mask coarse-only: {coarse_only_err}"
    );
    let tiny_ok = register_affine_masked(
        fixed.clone(),
        moving.clone(),
        Some(tiny_mask.clone()),
        AffineStart::Identity,
        AffineMetric::Ncc([2; 3]),
        [2, 2, 2],
        false,
        0.0,
    )
    .unwrap();
    assert!(tiny_ok.0.iter().flatten().all(|v| v.is_finite()));

    // 3b. A small 2x2x2 moving mask (-mm) vanishes at 4x coarse level 0, skips empty coarse
    //     levels for NMI/SSD instead of failing with NaN, and fails explicitly if only level 0 runs.
    let tiny_mm = mask_image(n, |[x, y, z]| {
        (7..=8).contains(&x) && (7..=8).contains(&y) && (7..=8).contains(&z)
    });
    let tiny_mm_coarse_err = register_affine_multichannel(
        vec![Channel {
            fixed: fixed.clone(),
            moving: moving.clone(),
            weight: 1.0,
        }],
        None,
        Some(tiny_mm.clone()),
        AffineStart::Identity,
        AffineMetric::Ssd,
        [2, 0, 0],
        false,
        0.0,
    )
    .unwrap_err();
    assert!(
        tiny_mm_coarse_err
            .to_string()
            .contains("no foreground voxels at any active resolution level"),
        "tiny -mm coarse-only: {tiny_mm_coarse_err}"
    );
    for metric in [AffineMetric::Nmi, AffineMetric::Ssd] {
        let tiny_mm_ok = register_affine_multichannel(
            vec![Channel {
                fixed: fixed.clone(),
                moving: moving.clone(),
                weight: 1.0,
            }],
            None,
            Some(tiny_mm.clone()),
            AffineStart::Identity,
            metric,
            [2, 2, 2],
            false,
            0.0,
        )
        .unwrap();
        assert!(tiny_mm_ok.0.iter().flatten().all(|v| v.is_finite()));
    }

    // 3c. SVF NMI with a tiny mask must never return an all-NaN warp: a 2x2x2 -mm either skips
    //     empty coarse levels and produces finite warps or errors cleanly, and a 1-voxel -mm/-gm
    //     (single-bin histogram, 0/0 NMI) must fail explicitly with an undefined-metric error.
    for iters in [[2, 2, 2], [0, 0, 2]] {
        let (fwd, inv) = register_svf_multichannel_optional_inverse(
            vec![Channel {
                fixed: fixed.clone(),
                moving: moving.clone(),
                weight: 1.0,
            }],
            None,
            Some(tiny_mm.clone()),
            SvfMetric::Nmi,
            iters,
            false,
            true,
            |_, _| {},
        )
        .unwrap();
        assert!(
            fwd.data.iter().all(|v| v.iter().all(|c| c.is_finite()))
                && inv
                    .unwrap()
                    .data
                    .iter()
                    .all(|v| v.iter().all(|c| c.is_finite())),
            "tiny -mm SVF NMI ({iters:?}) returned non-finite warp"
        );
    }
    let single_vox_mm_err = register_svf_multichannel_optional_inverse(
        vec![Channel {
            fixed: fixed.clone(),
            moving: moving.clone(),
            weight: 1.0,
        }],
        None,
        Some(tiny_mask.clone()),
        SvfMetric::Nmi,
        [0, 0, 2],
        false,
        true,
        |_, _| {},
    )
    .unwrap_err();
    assert!(
        single_vox_mm_err.to_string().contains("undefined"),
        "1-voxel -mm SVF NMI did not return undefined metric error: {single_vox_mm_err}"
    );
    let single_vox_gm_err = register_svf_multichannel_optional_inverse(
        vec![Channel {
            fixed: fixed.clone(),
            moving: moving.clone(),
            weight: 1.0,
        }],
        Some(tiny_mask),
        None,
        SvfMetric::Nmi,
        [0, 0, 2],
        false,
        true,
        |_, _| {},
    )
    .unwrap_err();
    assert!(
        single_vox_gm_err.to_string().contains("undefined"),
        "1-voxel -gm SVF NMI did not return undefined metric error: {single_vox_gm_err}"
    );

    // 4. NCC radius 0x0x0 must fail in affine, rigid, and SVF modes.
    let zero_aff = register_affine(
        fixed.clone(),
        moving.clone(),
        AffineStart::Identity,
        AffineMetric::Ncc([0, 0, 0]),
        [1, 0, 0],
        false,
        0.0,
    )
    .unwrap_err();
    assert!(zero_aff.to_string().contains("non-zero"));

    let zero_rig = register_rigid_multichannel(
        vec![Channel {
            fixed: fixed.clone(),
            moving: moving.clone(),
            weight: 1.0,
        }],
        None,
        None,
        AffineStart::Identity,
        AffineMetric::Ncc([0, 0, 0]),
        [1, 0, 0],
        false,
        0.0,
    )
    .unwrap_err();
    assert!(zero_rig.to_string().contains("non-zero"));

    let zero_svf = register_svf_multichannel_optional_inverse(
        vec![Channel {
            fixed: fixed.clone(),
            moving: moving.clone(),
            weight: 1.0,
        }],
        None,
        None,
        SvfMetric::Ncc([0, 0, 0]),
        [0, 0, 1],
        false,
        false,
        |_, _| {},
    )
    .unwrap_err();
    assert!(zero_svf.to_string().contains("non-zero"));

    // 5. Forward-only optional inverse skips computing the inverse field.
    let (fwd, inv) = register_svf_multichannel_optional_inverse(
        vec![Channel {
            fixed,
            moving,
            weight: 1.0,
        }],
        None,
        None,
        SvfMetric::Ncc([2; 3]),
        [0, 0, 1],
        false,
        false,
        |_, _| {},
    )
    .unwrap();
    assert_eq!(fwd.data.len(), n * n * n);
    assert!(inv.is_none());
}

/// A blob at `fixed_centre` and one shifted by `shift` voxels, on `grid`, as one channel.
fn shifted_blob_channel(grid: Grid, fixed_centre: [f32; 3], shift: [f32; 3]) -> Vec<Channel> {
    let n = grid.dims[0];
    let image = |centre: [f32; 3]| NiftiImage {
        grid: grid.clone(),
        data: (0..n * n * n).map(blob(n, centre, 4.0)).collect(),
        scalar_type: ScalarType::F32,
    };
    let moving_centre = [0, 1, 2].map(|a| fixed_centre[a] + shift[a]);
    vec![Channel {
        fixed: image(fixed_centre),
        moving: image(moving_centre),
        weight: 1.0,
    }]
}

fn restricted_warp(
    channels: Vec<Channel>,
    restrict: [f64; 3],
    iterations: [usize; 3],
) -> VectorField {
    register_svf_multichannel_restricted(
        channels,
        None,
        None,
        SvfMetric::Ncc([2; 3]),
        iterations,
        restrict,
        false,
        false,
        |_, _| {},
    )
    .unwrap()
    .0
}

#[test]
fn restricted_svf_moves_only_along_weighted_voxel_axes() {
    // The moving blob is shifted 2 voxels along i and along j. Weights 0x1x0 (ANTs
    // --restrict-deformation) leave i and k exactly still while j follows the shift.
    // sdcflows' 0.1x1x0.1 is soft: it slows i (here after 5 iterations) but, given
    // enough iterations on an easy shift, i still converges, as in ANTs.
    let n = 24;
    let channels = shifted_blob_channel(grid([n; 3]), [11.0, 11.0, 12.0], [2.0, 2.0, 0.0]);
    let centre = 11 + n * (11 + n * 12);
    let long = [0, 30, 30];
    let free = restricted_warp(channels.clone(), [1.0, 1.0, 1.0], long);
    let only_j = restricted_warp(channels.clone(), [0.0, 1.0, 0.0], long);
    assert!(
        free.data[centre][0] > 0.3 && free.data[centre][1] > 0.3,
        "{:?}",
        free.data[centre]
    );
    assert!(only_j.data.iter().all(|v| v[0] == 0.0 && v[2] == 0.0));
    assert!(only_j.data[centre][1] > 0.3, "{:?}", only_j.data[centre]);
    let short = [0, 0, 5];
    let free = restricted_warp(channels.clone(), [1.0, 1.0, 1.0], short).data[centre];
    let damped = restricted_warp(channels, [0.1, 1.0, 0.1], short).data[centre];
    assert!(
        damped[0] > 0.0 && damped[0] < 0.5 * free[0] && damped[0] < 0.5 * damped[1],
        "{free:?} {damped:?}"
    );
}

#[test]
fn unit_restriction_is_the_unrestricted_registration_bit_for_bit() {
    let n = 24;
    let channels = shifted_blob_channel(grid([n; 3]), [11.0, 11.0, 12.0], [2.0, 2.0, 0.0]);
    let (plain, plain_inverse) = register_svf_multichannel_optional_inverse(
        channels.clone(),
        None,
        None,
        SvfMetric::Nmi,
        [0, 5, 3],
        false,
        true,
        |_, _| {},
    )
    .unwrap();
    let (unit, unit_inverse) = register_svf_multichannel_restricted(
        channels,
        None,
        None,
        SvfMetric::Nmi,
        [0, 5, 3],
        [1.0, 1.0, 1.0],
        false,
        true,
        |_, _| {},
    )
    .unwrap();
    assert_eq!(plain.data, unit.data);
    assert_eq!(plain_inverse.unwrap().data, unit_inverse.unwrap().data);
}

#[test]
fn restriction_weights_follow_voxel_axes_not_physical_axes() {
    // Voxel axis i runs along physical (LPS) y and j along x. The blob is shifted 2 voxels
    // along j only, so 0x1x0 must recover it, as a physical displacement along x.
    let n = 24;
    let mut swapped = grid([n; 3]);
    swapped.lps_from_voxel.0[0] = [0.0, 1.0, 0.0, 0.0];
    swapped.lps_from_voxel.0[1] = [1.0, 0.0, 0.0, 0.0];
    let channels = shifted_blob_channel(swapped, [11.0, 11.0, 12.0], [0.0, 2.0, 0.0]);
    let warp = restricted_warp(channels, [0.0, 1.0, 0.0], [0, 30, 30]);
    let centre = warp.data[11 + n * (11 + n * 12)];
    assert!(centre[0] > 0.3, "{centre:?}");
    assert!(warp.data.iter().all(|v| v[1] == 0.0 && v[2] == 0.0));
}

#[test]
fn restriction_weights_must_be_non_negative_and_not_all_zero() {
    let n = 8;
    let channels = shifted_blob_channel(grid([n; 3]), [3.0, 3.0, 3.0], [1.0, 0.0, 0.0]);
    for weights in [
        [0.0, 0.0, 0.0],
        [1.0, -0.1, 1.0],
        [f64::NAN, 1.0, 1.0],
        [1e300, 1.0, 1.0],
        [1e-50, 0.0, 0.0],
    ] {
        let error = register_svf_multichannel_restricted(
            channels.clone(),
            None,
            None,
            SvfMetric::Nmi,
            [0, 0, 1],
            weights,
            false,
            false,
            |_, _| {},
        )
        .unwrap_err();
        assert!(error.to_string().contains("restriction weights"), "{error}");
    }
}

fn deformable_warp(
    channels: Vec<Channel>,
    update: DeformableUpdate,
    iterations: [usize; 3],
) -> (VectorField, VectorField) {
    let (forward, inverse) = register_deformable_multichannel(
        channels,
        None,
        None,
        SvfMetric::Ncc([2; 3]),
        iterations,
        UNRESTRICTED,
        update,
        false,
        true,
        |_, _| {},
    )
    .unwrap();
    (forward, inverse.unwrap())
}

/// Trilinear sample of a voxel-grid field (identity geometry) at a voxel position.
fn sample_field(field: &VectorField, p: [f64; 3]) -> [f64; 3] {
    let n = field.grid.dims;
    let b = p.map(|x| x.floor() as usize);
    let f = [0, 1, 2].map(|a| p[a] - b[a] as f64);
    let mut out = [0.0; 3];
    for dz in 0..2 {
        for dy in 0..2 {
            for dx in 0..2 {
                let w = (if dx == 1 { f[0] } else { 1.0 - f[0] })
                    * (if dy == 1 { f[1] } else { 1.0 - f[1] })
                    * (if dz == 1 { f[2] } else { 1.0 - f[2] });
                let v = field.data[(b[0] + dx) + n[0] * ((b[1] + dy) + n[1] * (b[2] + dz))];
                for a in 0..3 {
                    out[a] += w * v[a] as f64;
                }
            }
        }
    }
    out
}

#[test]
fn compositive_update_follows_the_shift_faster_and_inverts() {
    // Greedy's default update moves up to 1 voxel per iteration, `-sv` up to half a voxel (the
    // update is scaled by 1/128 into exp(64 v)), so after a few iterations the compositive warp
    // has carried the fixed centre further along the 2-voxel shift. Its inverse is solved per
    // voxel: composing the two returns each point to where it started.
    let n = 24;
    let channels = shifted_blob_channel(grid([n; 3]), [11.0, 12.0, 12.0], [2.0, 0.0, 0.0]);
    let centre = 11 + n * (12 + n * 12);
    let (stationary, _) =
        deformable_warp(channels.clone(), DeformableUpdate::Stationary, [0, 0, 3]);
    let (compositive, inverse) =
        deformable_warp(channels.clone(), DeformableUpdate::Compositive, [0, 0, 3]);
    let (sv, comp) = (stationary.data[centre][0], compositive.data[centre][0]);
    assert!(sv > 0.5 && sv < 1.5, "-sv after 3 iterations: {sv}");
    assert!(
        comp > 1.5 && comp > 1.5 * sv,
        "compositive {comp} vs -sv {sv}"
    );
    let mut worst = 0.0_f64;
    for z in 6..18 {
        for y in 6..18 {
            for x in 6..18 {
                let v = inverse.data[x + n * (y + n * z)];
                let p = [
                    x as f64 + v[0] as f64,
                    y as f64 + v[1] as f64,
                    z as f64 + v[2] as f64,
                ];
                let u = sample_field(&compositive, p);
                let r = (0..3)
                    .map(|a| (v[a] as f64 + u[a]).powi(2))
                    .sum::<f64>()
                    .sqrt();
                worst = worst.max(r);
            }
        }
    }
    assert!(worst < 1e-3, "inverse ∘ forward residual {worst} voxels");
    let (long, _) = deformable_warp(channels, DeformableUpdate::Compositive, [0, 0, 30]);
    let settled = long.data[centre][0];
    assert!(
        settled > 1.8 && settled < 2.1,
        "compositive after 30 iterations: {settled}"
    );
}
