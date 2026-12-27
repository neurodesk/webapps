use std::{env, fs, process::Command};

use greedy_rs_core::{
    Grid, Mat4, NiftiImage, NiftiSeries, ScalarType, decode_image, decode_series,
    decode_vector_field, encode_image, encode_series,
};

fn image() -> NiftiImage {
    NiftiImage {
        grid: Grid {
            dims: [4, 4, 4],
            lps_from_voxel: Mat4::IDENTITY,
        },
        data: (0..64).map(|value| value as f32).collect(),
        scalar_type: ScalarType::F32,
    }
}

fn run(arguments: &[&str]) {
    assert!(
        Command::new(env!("CARGO_BIN_EXE_greedy-rs"))
            .args(arguments)
            .status()
            .unwrap()
            .success(),
        "greedy-rs failed: {arguments:?}"
    );
}

#[test]
fn help_and_version_are_available() {
    for arguments in [&[][..], &["-h"][..], &["--help"][..]] {
        let output = Command::new(env!("CARGO_BIN_EXE_greedy-rs"))
            .args(arguments)
            .output()
            .unwrap();
        assert!(output.status.success());
        let help = String::from_utf8(output.stdout).unwrap();
        assert!(help.contains("Usage:"));
        assert!(help.contains("Paul Yushkevich"));
        assert!(help.contains("https://sites.google.com/view/greedyreg/about"));
        assert!(help.contains("https://github.com/pyushkevich/greedy"));
    }

    let output = Command::new(env!("CARGO_BIN_EXE_greedy-rs"))
        .arg("--version")
        .output()
        .unwrap();
    assert!(output.status.success());
    assert_eq!(
        String::from_utf8(output.stdout).unwrap(),
        format!("greedy-rs {}\n", env!("CARGO_PKG_VERSION"))
    );
}

#[test]
fn reslice_warns_when_itk_discards_the_sform() {
    let dir = env::temp_dir().join(format!("greedy-rs-forms-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let mut bytes = encode_image(&image(), false).unwrap();
    // Identity qform, with a competing aligned-space sform in the second run.
    bytes[252..254].copy_from_slice(&1i16.to_le_bytes());
    bytes[254..256].copy_from_slice(&2i16.to_le_bytes());
    fs::write(dir.join("id.mat"), "1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n").unwrap();
    for (offset, warn) in [(0.0f32, false), (12.0, true)] {
        bytes[280..284].copy_from_slice(&1.0f32.to_le_bytes());
        bytes[300..304].copy_from_slice(&1.0f32.to_le_bytes());
        bytes[292..296].copy_from_slice(&offset.to_le_bytes());
        fs::write(dir.join("input.nii"), &bytes).unwrap();
        let result = Command::new(env!("CARGO_BIN_EXE_greedy-rs"))
            .current_dir(&dir)
            .args([
                "-d",
                "3",
                "-rf",
                "input.nii",
                "-rm",
                "input.nii",
                "out.nii",
                "-r",
                "id.mat",
            ])
            .output()
            .unwrap();
        let stderr = String::from_utf8(result.stderr).unwrap();
        assert!(result.status.success(), "{stderr}");
        assert_eq!(stderr.contains("using qform"), warn, "{stderr}");
        let out = decode_image(&fs::read(dir.join("out.nii")).unwrap()).unwrap();
        assert_eq!(out.grid.lps_from_voxel.0[0][3], 0.0);
        assert_eq!(out.data, image().data);
    }
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn affine_svf_and_reslice_workflow() {
    let directory = env::temp_dir().join(format!("greedy-rs-cli-test-{}", std::process::id()));
    let _ = fs::remove_dir_all(&directory);
    fs::create_dir(&directory).unwrap();
    let fixed = directory.join("fixed.nii.gz");
    let moving = directory.join("moving.nii.gz");
    let matrix = directory.join("aff.mat");
    let warp = directory.join("warp.nii.gz");
    let output = directory.join("resliced.nii.gz");
    let bytes = encode_image(&image(), true).unwrap();
    fs::write(&fixed, &bytes).unwrap();
    fs::write(&moving, bytes).unwrap();

    run(&[
        "-V",
        "0",
        "-d",
        "3",
        "-a",
        "-jitter",
        "0",
        "-m",
        "NMI",
        "-i",
        fixed.to_str().unwrap(),
        moving.to_str().unwrap(),
        "-o",
        matrix.to_str().unwrap(),
        "-ia-image-centers",
        "-n",
        "0x0x0",
    ]);
    assert_eq!(fs::read_to_string(&matrix).unwrap().lines().count(), 4);

    run(&[
        "-V",
        "0",
        "-d",
        "3",
        "-m",
        "NMI",
        "-i",
        fixed.to_str().unwrap(),
        moving.to_str().unwrap(),
        "-it",
        matrix.to_str().unwrap(),
        "-o",
        warp.to_str().unwrap(),
        "-sv",
        "-n",
        "0x0x0",
    ]);
    assert!(
        decode_vector_field(&fs::read(&warp).unwrap())
            .unwrap()
            .data
            .iter()
            .all(|v| *v == [0.0; 3])
    );

    run(&[
        "-V",
        "0",
        "-d",
        "3",
        "-rf",
        fixed.to_str().unwrap(),
        "-rm",
        moving.to_str().unwrap(),
        output.to_str().unwrap(),
        "--verify-aligned",
        moving.to_str().unwrap(),
        "-ri",
        "NN",
        "-r",
        warp.to_str().unwrap(),
        matrix.to_str().unwrap(),
    ]);
    assert_eq!(
        decode_image(&fs::read(&output).unwrap()).unwrap().grid.dims,
        [4, 4, 4]
    );
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn auto_background_uses_the_source_minimum_below_zero() {
    let directory =
        env::temp_dir().join(format!("greedy-rs-background-test-{}", std::process::id()));
    let _ = fs::remove_dir_all(&directory);
    fs::create_dir(&directory).unwrap();
    let mut fixed_image = image();
    fixed_image.grid.lps_from_voxel.0[0][3] = -1.0;
    let mut moving_image = image();
    moving_image.data[0] = -1000.0;
    let fixed = directory.join("fixed.nii.gz");
    let moving = directory.join("moving.nii.gz");
    let matrix = directory.join("identity.mat");
    let output = directory.join("resliced.nii.gz");
    fs::write(&fixed, encode_image(&fixed_image, true).unwrap()).unwrap();
    fs::write(&moving, encode_image(&moving_image, true).unwrap()).unwrap();
    fs::write(&matrix, "1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n").unwrap();

    run(&[
        "-d",
        "3",
        "-rf",
        fixed.to_str().unwrap(),
        "-rm",
        moving.to_str().unwrap(),
        output.to_str().unwrap(),
        "-rb",
        "auto",
        "-r",
        matrix.to_str().unwrap(),
    ]);
    assert_eq!(
        decode_image(&fs::read(&output).unwrap()).unwrap().data[0],
        -1000.0
    );
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn rigid_registration_and_four_dimensional_reslice_work() {
    let directory = env::temp_dir().join(format!("greedy-rs-4d-test-{}", std::process::id()));
    let _ = fs::remove_dir_all(&directory);
    fs::create_dir(&directory).unwrap();
    let fixed = directory.join("fixed.nii.gz");
    let moving = directory.join("moving.nii.gz");
    let matrix = directory.join("rigid.mat");
    let output = directory.join("resliced.nii.gz");
    let source = image();
    let mut values = source.data.clone();
    values.extend(source.data.iter().map(|value| value + 100.0));
    let series = NiftiSeries {
        grid: source.grid.clone(),
        data: values.clone(),
        scalar_type: ScalarType::F32,
        timepoints: 2,
        time_spacing: 3.0,
        time_units: 8,
    };
    let mut target = source.clone();
    target.grid.dims = [3, 3, 3];
    target.data.truncate(27);
    fs::write(&fixed, encode_image(&target, true).unwrap()).unwrap();
    fs::write(&moving, encode_series(&series, true).unwrap()).unwrap();
    run(&[
        "-V",
        "0",
        "-d",
        "3",
        "-a",
        "-jitter",
        "0",
        "-dof",
        "6",
        "-m",
        "NMI",
        "-i",
        fixed.to_str().unwrap(),
        fixed.to_str().unwrap(),
        "-o",
        matrix.to_str().unwrap(),
        "-ia-image-centers",
        "-n",
        "0x0x0",
    ]);
    run(&[
        "-d",
        "3",
        "-rf",
        fixed.to_str().unwrap(),
        "-rm",
        moving.to_str().unwrap(),
        output.to_str().unwrap(),
        "-r",
        matrix.to_str().unwrap(),
    ]);
    let decoded = decode_series(&fs::read(&output).unwrap()).unwrap();
    let mut expected = Vec::new();
    for offset in [0.0, 100.0] {
        for z in 0..3 {
            for y in 0..3 {
                for x in 0..3 {
                    expected.push(source.data[x + 4 * (y + 4 * z)] + offset);
                }
            }
        }
    }
    assert_eq!(decoded.grid.dims, [3, 3, 3]);
    assert_eq!(decoded.data, expected);
    assert_eq!(decoded.timepoints, 2);
    assert_eq!(decoded.time_spacing, 3.0);
    assert_eq!(decoded.time_units, 8);
    fs::remove_dir_all(directory).unwrap();
}

/// Without `-ia-image-centers` the affine starts from Greedy's physical identity;
/// `-ia FILE` starts from that matrix, and `-dof 6` from its rotation.
#[test]
fn affine_start_follows_the_initialization_flag() {
    let directory = env::temp_dir().join(format!("greedy-rs-cli-start-{}", std::process::id()));
    let _ = fs::remove_dir_all(&directory);
    fs::create_dir(&directory).unwrap();
    let fixed = directory.join("fixed.nii.gz");
    let moving = directory.join("moving.nii.gz");
    fs::write(&fixed, encode_image(&image(), true).unwrap()).unwrap();
    let mut shifted = image();
    shifted.grid.lps_from_voxel.0[2][3] = 5.0;
    fs::write(&moving, encode_image(&shifted, true).unwrap()).unwrap();
    let initial = directory.join("initial.mat");
    let rotation = "0 -1 0 2\n1 0 0 -3\n0 0 1 4\n0 0 0 1\n";
    fs::write(&initial, rotation).unwrap();
    // The same rotation after anisotropic scaling: a rigid start keeps only the
    // rotation of its polar decomposition, as Greedy's does.
    let affine = directory.join("affine.mat");
    fs::write(&affine, "0 -3 0 2\n2 0 0 -3\n0 0 1.5 4\n0 0 0 1\n").unwrap();
    let starts = [
        vec![],
        vec!["-ia-image-centers"],
        vec!["-ia-identity"],
        vec!["-ia", initial.to_str().unwrap()],
        vec!["-ia", affine.to_str().unwrap(), "-dof", "6"],
    ];
    let mut results = Vec::new();
    for (index, flags) in starts.iter().enumerate() {
        let matrix = directory.join(format!("{index}.mat"));
        let mut arguments = vec![
            "-V",
            "0",
            "-d",
            "3",
            "-a",
            "-m",
            "NMI",
            "-i",
            fixed.to_str().unwrap(),
            moving.to_str().unwrap(),
            "-o",
            matrix.to_str().unwrap(),
            "-n",
            "0x0x0",
        ];
        arguments.extend(flags);
        run(&arguments);
        results.push(greedy_rs_core::read_matrix(&fs::read_to_string(&matrix).unwrap()).unwrap());
    }
    assert_eq!(results[0], Mat4::IDENTITY);
    assert_eq!(results[1].0[2][3], 5.0);
    assert_eq!(results[1].0[0][3], 0.0);
    assert_eq!(results[2], Mat4::IDENTITY);
    let rotation = greedy_rs_core::read_matrix(rotation).unwrap();
    assert_eq!(results[3], rotation);
    for (row, expected) in results[4].0.iter().zip(rotation.0) {
        for (value, expected) in row.iter().zip(expected) {
            assert!((value - expected).abs() < 1e-12, "{:?}", results[4]);
        }
    }
    fs::remove_dir_all(directory).unwrap();
}

/// Regression gate for #623 on the whole-head T1 to ICBM 2009c pair: the
/// masked NMI affine collapsed (determinant 4 to 240) while Greedy gives
/// 0.73, and the unmasked one 0.62. Runs only when `GREEDY_T1_TEMPLATE_DIR`
/// holds the three decompressed files named in `tests/reference/README.md`.
#[test]
#[ignore = "requires GREEDY_T1_TEMPLATE_DIR to hold the issue #623 pair"]
fn masked_nmi_affine_on_a_whole_head_pair_matches_greedy() {
    let data = env::var("GREEDY_T1_TEMPLATE_DIR")
        .expect("GREEDY_T1_TEMPLATE_DIR must hold the issue #623 pair");
    let output = env::temp_dir().join(format!("greedy-rs-nmi-623-{}.mat", std::process::id()));
    for (mask, bounds) in [(true, 0.65..0.80), (false, 0.55..0.70)] {
        let mut arguments = vec![
            "-V",
            "0",
            "-d",
            "3",
            "-a",
            "-m",
            "NMI",
            "-i",
            &format!("{data}/mni_icbm152_t1_tal_nlin_sym_09c.nii"),
            &format!("{data}/sub-HML0541_ses-01_rec-defaced_T1w.nii"),
            "-o",
            output.to_str().unwrap(),
            "-n",
            "100x50x10",
        ]
        .into_iter()
        .map(String::from)
        .collect::<Vec<_>>();
        let mask_path = format!("{data}/mni_icbm152_t1_tal_nlin_sym_09c_mask.nii");
        if mask {
            arguments.extend(["-gm".to_string(), mask_path]);
        }
        run(&arguments.iter().map(String::as_str).collect::<Vec<_>>());
        let m = greedy_rs_core::read_matrix(&fs::read_to_string(&output).unwrap())
            .unwrap()
            .0;
        let determinant = m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
            - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
            + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
        assert!(
            bounds.contains(&determinant),
            "mask {mask}: determinant {determinant} outside {bounds:?}"
        );
    }
    fs::remove_file(output).unwrap();
}

/// On these two ds007522 T1s the masked NMI affine collapses from the identity
/// start (determinants 29.8 and 2.24; Greedy 1.4 collapses too), while starting
/// it from the unmasked affine with `-ia` converges (#623): determinants 0.72
/// and 0.64. The corners of a box around the template brain land 3.0 and 9.7 mm
/// on average from where the unmasked affine puts them (534 and 63 mm from the
/// identity start; 5.5 to 7.0 mm on three subjects where both starts converge).
#[test]
#[ignore = "requires GREEDY_T1_TEMPLATE_DIR to hold the whole-head T1s"]
fn masked_nmi_affine_from_the_unmasked_one_on_whole_head_t1s() {
    let data = env::var("GREEDY_T1_TEMPLATE_DIR")
        .expect("GREEDY_T1_TEMPLATE_DIR must hold the whole-head T1s");
    let template = format!("{data}/mni_icbm152_t1_tal_nlin_sym_09c.nii");
    let mask = format!("{data}/mni_icbm152_t1_tal_nlin_sym_09c_mask.nii");
    let directory = env::temp_dir().join(format!("greedy-rs-staged-{}", std::process::id()));
    let _ = fs::remove_dir_all(&directory);
    fs::create_dir(&directory).unwrap();
    for (subject, bounds) in [("0689", 0.65..0.80), ("0962", 0.58..0.72)] {
        let t1 = format!("{data}/sub-HML{subject}_ses-01_rec-defaced_T1w.nii");
        let unmasked = directory.join(format!("{subject}-unmasked.mat"));
        let masked = directory.join(format!("{subject}-masked.mat"));
        let common = ["-V", "0", "-d", "3", "-a", "-m", "NMI", "-n", "100x50x10"];
        let mut arguments = common.to_vec();
        arguments.extend(["-i", &template, &t1, "-o", unmasked.to_str().unwrap()]);
        run(&arguments);
        let mut arguments = common.to_vec();
        arguments.extend(["-i", &template, &t1, "-gm", &mask]);
        arguments.extend([
            "-ia",
            unmasked.to_str().unwrap(),
            "-o",
            masked.to_str().unwrap(),
        ]);
        run(&arguments);
        let read = |path: &std::path::Path| {
            greedy_rs_core::read_matrix(&fs::read_to_string(path).unwrap()).unwrap()
        };
        let (unmasked, masked) = (read(&unmasked), read(&masked));
        let m = masked.0;
        let determinant = m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
            - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
            + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
        assert!(
            bounds.contains(&determinant),
            "sub-HML{subject}: determinant {determinant} outside {bounds:?}"
        );
        let mut total = 0.0;
        for x in [-70.0, 70.0] {
            for y in [-100.0, 70.0] {
                for z in [-60.0, 80.0] {
                    let (a, b) = (masked.apply([x, y, z]), unmasked.apply([x, y, z]));
                    total += (0..3).map(|i| (a[i] - b[i]).powi(2)).sum::<f64>().sqrt();
                }
            }
        }
        assert!(
            total / 8.0 < 15.0,
            "sub-HML{subject}: box corners {} mm from the unmasked affine",
            total / 8.0
        );
    }
    fs::remove_dir_all(directory).unwrap();
}

/// Regression gate against Greedy 1.3 (double, `-threads 1 -jitter 0`) on the
/// 2 mm benchmark pair. Runs only when `GREEDY_BENCH_DIR` points at
/// allineate-benchmark; the bar is Greedy's own float-versus-double spread.
#[test]
#[ignore = "requires GREEDY_BENCH_DIR to point at allineate-benchmark"]
fn nmi_affine_2mm_matches_greedy_within_float_double_spread() {
    let bench =
        env::var("GREEDY_BENCH_DIR").expect("GREEDY_BENCH_DIR must point at allineate-benchmark");
    let output = env::temp_dir().join(format!("greedy-rs-nmi-2mm-{}.mat", std::process::id()));
    run(&[
        "-V",
        "0",
        "-d",
        "3",
        "-a",
        "-jitter",
        "0",
        "-m",
        "NMI",
        "-i",
        &format!("{bench}/MNI152_T1_2mm.nii.gz"),
        &format!("{bench}/T1_head_2mm.nii.gz"),
        "-o",
        output.to_str().unwrap(),
        "-ia-image-centers",
        "-n",
        "100x50x10",
    ]);
    let ours = greedy_rs_core::read_matrix(&fs::read_to_string(&output).unwrap()).unwrap();
    let reference =
        greedy_rs_core::read_matrix(include_str!("../../tests/reference/nmi_aff_2mm_double.mat"))
            .unwrap();
    let float =
        greedy_rs_core::read_matrix(include_str!("../../tests/reference/nmi_aff_2mm_float.mat"))
            .unwrap();
    let difference = |candidate: Mat4| {
        let mut linear = 0.0_f64;
        let mut translation = 0.0_f64;
        for r in 0..3 {
            translation += (candidate.0[r][3] - reference.0[r][3]).powi(2);
            for c in 0..3 {
                linear = linear.max((candidate.0[r][c] - reference.0[r][c]).abs());
            }
        }
        (linear, translation.sqrt())
    };
    let (linear, translation) = difference(ours);
    let (float_linear, float_translation) = difference(float);
    assert!(
        linear <= float_linear,
        "linear part differs by {linear}, above float's {float_linear}"
    );
    assert!(
        translation <= float_translation,
        "translation differs by {translation} mm, above float's {float_translation} mm"
    );
    fs::remove_file(output).unwrap();
}

/// End-to-end CLI parity test for issues #1041, #1042, and #1043:
/// - two-channel affine NCC with `-gm`, `-mm`, `-w`/`-i` pairs vs C++ Greedy;
/// - two-channel deformable NCC writing `-o` and `-iw` (with `-wp 0`, without `-sv`) vs C++ Greedy `-oinv`;
/// - standalone `-iw IN OUT` warp inversion;
/// - reslicing with `affine.mat,-1`, `-ri BSPLINE 4`, and `-ri GAUSSIAN 1 2`.
#[test]
fn multichannel_inverse_warp_and_higher_order_reslice_match_cpp_greedy() {
    let directory = env::temp_dir().join(format!("greedy-rs-parity-{}", std::process::id()));
    let _ = fs::remove_dir_all(&directory);
    fs::create_dir(&directory).unwrap();
    let dims = [24, 24, 24];
    let grid = Grid {
        dims,
        // RAS sform diag(2,2,2) origin (-24,-24,-24) => LPS negates x, y.
        lps_from_voxel: Mat4([
            [-2.0, 0.0, 0.0, 24.0],
            [0.0, -2.0, 0.0, 24.0],
            [0.0, 0.0, 2.0, -24.0],
            [0.0, 0.0, 0.0, 1.0],
        ]),
    };
    let make = |shift_x: f64, shift_y: f64, shift_z: f64, warp_amp: f64| {
        let count = dims.iter().product();
        let (mut t1, mut fa, mut mask) = (
            Vec::with_capacity(count),
            Vec::with_capacity(count),
            Vec::with_capacity(count),
        );
        for z in 0..24 {
            for y in 0..24 {
                for x in 0..24 {
                    let (xf, yf, zf) = (x as f64, y as f64, z as f64);
                    let px = xf - shift_x
                        + warp_amp
                            * ((yf - 12.0) * 0.3).sin()
                            * (-((xf - 12.0).powi(2) + (yf - 12.0).powi(2) + (zf - 12.0).powi(2))
                                / 40.0)
                                .exp();
                    let py = yf - shift_y;
                    let pz = zf - shift_z;
                    let r_brain = (((px - 12.0) / 7.5).powi(2)
                        + ((py - 12.0) / 6.5).powi(2)
                        + ((pz - 12.0) / 6.0).powi(2))
                    .sqrt();
                    let r_wm = (((px - 12.0) / 4.5).powi(2)
                        + ((py - 12.0) / 3.5).powi(2)
                        + ((pz - 12.0) / 3.0).powi(2))
                    .sqrt();
                    t1.push(
                        (100.0 / (1.0 + ((r_brain - 1.0) * 6.0).exp())
                            + 20.0
                                * (-((px - 10.0).powi(2)
                                    + (py - 12.0).powi(2)
                                    + (pz - 12.0).powi(2))
                                    / 10.0)
                                    .exp()) as f32,
                    );
                    fa.push(
                        (0.8 / (1.0 + ((r_wm - 1.0) * 8.0).exp())
                            + 0.3
                                * (-((px - 14.0).powi(2)
                                    + (py - 11.0).powi(2)
                                    + (pz - 13.0).powi(2))
                                    / 6.0)
                                    .exp()) as f32,
                    );
                    mask.push(if r_brain < 1.15 { 1.0 } else { 0.0 });
                }
            }
        }
        let wrap = |data| NiftiImage {
            grid: grid.clone(),
            data,
            scalar_type: ScalarType::F32,
        };
        (wrap(t1), wrap(fa), wrap(mask))
    };
    let (f_t1, f_fa, f_mask) = make(0.0, 0.0, 0.0, 0.0);
    let (m_t1, m_fa, m_mask) = make(1.2, -0.8, 0.6, 1.5);
    let write = |name: &str, image: &NiftiImage| {
        let path = directory.join(name);
        fs::write(&path, encode_image(image, false).unwrap()).unwrap();
        path
    };
    let f_t1_p = write("f_t1.nii", &f_t1);
    let f_fa_p = write("f_fa.nii", &f_fa);
    let f_mask_p = write("f_mask.nii", &f_mask);
    let m_t1_p = write("m_t1.nii", &m_t1);
    let m_fa_p = write("m_fa.nii", &m_fa);
    let m_mask_p = write("m_mask.nii", &m_mask);
    let init_p = directory.join("init.mat");
    fs::write(&init_p, "1 0 0 0.5\n0 1 0 -0.3\n0 0 1 0.2\n0 0 0 1\n").unwrap();
    let aff_p = directory.join("aff.mat");

    // 1. Two-channel affine NCC with -gm and -mm.
    run(&[
        "-V",
        "0",
        "-threads",
        "1",
        "-d",
        "3",
        "-a",
        "-dof",
        "12",
        "-m",
        "NCC",
        "2x2x2",
        "-n",
        "30x20x10",
        "-jitter",
        "0",
        "-ia",
        init_p.to_str().unwrap(),
        "-gm",
        f_mask_p.to_str().unwrap(),
        "-mm",
        m_mask_p.to_str().unwrap(),
        "-w",
        "1",
        "-i",
        f_t1_p.to_str().unwrap(),
        m_t1_p.to_str().unwrap(),
        "-w",
        "1",
        "-i",
        f_fa_p.to_str().unwrap(),
        m_fa_p.to_str().unwrap(),
        "-o",
        aff_p.to_str().unwrap(),
    ]);
    let aff = greedy_rs_core::read_matrix(&fs::read_to_string(&aff_p).unwrap()).unwrap();
    // C++ Greedy 1.3 reference matrix on this exact fixture (both linear and translation).
    let cpp_matrix = [
        [1.04048_f64, -0.03224, -0.0368598, 2.66586],
        [-0.0885545, 1.04251, 0.00803897, -1.60037],
        [0.0171627, -0.000543001, 1.05557, 1.22746],
    ];
    let max_da = (0..3)
        .flat_map(|r| (0..3).map(move |c| (aff.0[r][c] - cpp_matrix[r][c]).abs()))
        .fold(0.0_f64, f64::max);
    let dt = (0..3)
        .map(|r| (aff.0[r][3] - cpp_matrix[r][3]).powi(2))
        .sum::<f64>()
        .sqrt();
    assert!(
        max_da < 0.05 && dt < 0.25,
        "2-channel affine NCC differs from C++ Greedy (max_dA={max_da}, dT={dt} mm): {:?}",
        aff.0
    );

    // 2. Two-channel deformable NCC writing both forward (-o) and inverse (-iw) with -wp 0
    // using the C++ Greedy reference affine (so the full-res SVF warp matches C++ Greedy directly).
    let cpp_aff_p = directory.join("cpp_aff.mat");
    fs::write(
        &cpp_aff_p,
        "1.04048 -0.03224 -0.0368598 2.66586\n\
         -0.0885545 1.04251 0.00803897 -1.60037\n\
         0.0171627 -0.000543001 1.05557 1.22746\n\
         0 0 0 1\n",
    )
    .unwrap();
    let warp_p = directory.join("warp.nii");
    let inv_p = directory.join("inv.nii");
    run(&[
        "-V",
        "0",
        "-threads",
        "1",
        "-d",
        "3",
        "-m",
        "NCC",
        "2x2x2",
        "-n",
        "0x0x5",
        "-it",
        cpp_aff_p.to_str().unwrap(),
        "-w",
        "1",
        "-i",
        f_t1_p.to_str().unwrap(),
        m_t1_p.to_str().unwrap(),
        "-w",
        "2",
        "-i",
        f_fa_p.to_str().unwrap(),
        m_fa_p.to_str().unwrap(),
        "-o",
        warp_p.to_str().unwrap(),
        "-iw",
        inv_p.to_str().unwrap(),
        "-wp",
        "0",
    ]);
    let warp = decode_vector_field(&fs::read(&warp_p).unwrap()).unwrap();
    let inv = decode_vector_field(&fs::read(&inv_p).unwrap()).unwrap();
    let center = 12 + 24 * (12 + 24 * 12);
    // C++ Greedy 1.3 reference center vectors on this exact fixture (-o and -oinv, -wp 0).
    let cpp_w = [-0.182_666_99_f32, -0.018_402_29, 0.011_114_09];
    let cpp_i = [0.206_025_21_f32, 0.031_323_27, -0.015_812_78];
    for c in 0..3 {
        assert!(
            (warp.data[center][c] - cpp_w[c]).abs() < 1e-4,
            "forward warp center[{c}]: {:?} vs {cpp_w:?}",
            warp.data[center]
        );
        assert!(
            (inv.data[center][c] - cpp_i[c]).abs() < 1e-4,
            "inverse warp center[{c}]: {:?} vs {cpp_i:?}",
            inv.data[center]
        );
    }

    // 3. Deformable run writing only -iw (no -o) and standalone -iw IN OUT.
    let inv_only_p = directory.join("inv_only.nii");
    run(&[
        "-V",
        "0",
        "-threads",
        "1",
        "-d",
        "3",
        "-m",
        "NCC",
        "2x2x2",
        "-n",
        "0x0x5",
        "-it",
        cpp_aff_p.to_str().unwrap(),
        "-w",
        "1",
        "-i",
        f_t1_p.to_str().unwrap(),
        m_t1_p.to_str().unwrap(),
        "-w",
        "2",
        "-i",
        f_fa_p.to_str().unwrap(),
        m_fa_p.to_str().unwrap(),
        "-iw",
        inv_only_p.to_str().unwrap(),
        "-wp",
        "0",
    ]);
    assert_eq!(fs::read(&inv_only_p).unwrap(), fs::read(&inv_p).unwrap());

    let standalone_inv_p = directory.join("standalone_inv.nii");
    run(&[
        "-d",
        "3",
        "-iw",
        warp_p.to_str().unwrap(),
        standalone_inv_p.to_str().unwrap(),
        "-wp",
        "0",
    ]);
    let standalone_inv = decode_vector_field(&fs::read(&standalone_inv_p).unwrap()).unwrap();
    for c in 0..3 {
        assert!(
            (standalone_inv.data[center][c] - inv.data[center][c]).abs() < 5e-2,
            "standalone -iw center[{c}]: {:?} vs {:?}",
            standalone_inv.data[center],
            inv.data[center]
        );
    }

    // 4. Reslice with affine.mat,-1 + inverse warp using -ri BSPLINE 4 and -ri GAUSSIAN 1 2.
    let back_bspline_p = directory.join("back_bspline.nii");
    let back_gaussian_p = directory.join("back_gaussian.nii");
    let aff_inv_spec = format!("{},-1", cpp_aff_p.to_str().unwrap());
    run(&[
        "-d",
        "3",
        "-rf",
        m_t1_p.to_str().unwrap(),
        "-rm",
        f_t1_p.to_str().unwrap(),
        back_bspline_p.to_str().unwrap(),
        "-ri",
        "BSPLINE",
        "4",
        "-r",
        &aff_inv_spec,
        inv_p.to_str().unwrap(),
    ]);
    run(&[
        "-d",
        "3",
        "-rf",
        m_t1_p.to_str().unwrap(),
        "-rm",
        f_fa_p.to_str().unwrap(),
        back_gaussian_p.to_str().unwrap(),
        "-ri",
        "GAUSSIAN",
        "1",
        "2",
        "-r",
        &aff_inv_spec,
        inv_p.to_str().unwrap(),
    ]);
    let back_t1 = decode_image(&fs::read(&back_bspline_p).unwrap()).unwrap();
    let back_fa = decode_image(&fs::read(&back_gaussian_p).unwrap()).unwrap();
    // Moving and back-warped fixed images should correlate strongly inside the mask.
    let mean_t1_err = back_t1
        .data
        .iter()
        .zip(&m_t1.data)
        .map(|(a, b)| (a - b).abs())
        .sum::<f32>()
        / back_t1.data.len() as f32;
    let baseline_t1_err = f_t1
        .data
        .iter()
        .zip(&m_t1.data)
        .map(|(a, b)| (a - b).abs())
        .sum::<f32>()
        / f_t1.data.len() as f32;
    let mean_fa_err = back_fa
        .data
        .iter()
        .zip(&m_fa.data)
        .map(|(a, b)| (a - b).abs())
        .sum::<f32>()
        / back_fa.data.len() as f32;
    let baseline_fa_err = f_fa
        .data
        .iter()
        .zip(&m_fa.data)
        .map(|(a, b)| (a - b).abs())
        .sum::<f32>()
        / f_fa.data.len() as f32;
    assert!(
        mean_t1_err < 0.35 * baseline_t1_err,
        "BSpline back-warped T1 MAE {mean_t1_err} did not improve strongly over unwarped {baseline_t1_err}"
    );
    assert!(
        mean_fa_err < 0.35 * baseline_fa_err,
        "Gaussian back-warped FA MAE {mean_fa_err} did not improve strongly over unwarped {baseline_fa_err}"
    );

    // 5. CLI error checks: dangling -w and unsupported transform exponent fail cleanly.
    let dangling_w = Command::new(env!("CARGO_BIN_EXE_greedy-rs"))
        .args([
            "-d",
            "3",
            "-a",
            "-m",
            "NMI",
            "-i",
            f_t1_p.to_str().unwrap(),
            m_t1_p.to_str().unwrap(),
            "-w",
            "2",
            "-o",
            aff_p.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(!dangling_w.status.success());
    assert!(String::from_utf8_lossy(&dangling_w.stderr).contains("-w must be followed by an -i"));

    let bad_exp = Command::new(env!("CARGO_BIN_EXE_greedy-rs"))
        .args([
            "-d",
            "3",
            "-rf",
            m_t1_p.to_str().unwrap(),
            "-rm",
            f_t1_p.to_str().unwrap(),
            back_bspline_p.to_str().unwrap(),
            "-r",
            &format!("{},-2", cpp_aff_p.to_str().unwrap()),
        ])
        .output()
        .unwrap();
    assert!(!bad_exp.status.success());
    assert!(
        String::from_utf8_lossy(&bad_exp.stderr).contains("unsupported transform exponent"),
        "{}",
        String::from_utf8_lossy(&bad_exp.stderr)
    );

    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn restrict_deformation_keeps_the_warp_on_the_weighted_axis() {
    let directory = env::temp_dir().join(format!("greedy-rs-restrict-{}", std::process::id()));
    let _ = fs::remove_dir_all(&directory);
    fs::create_dir(&directory).unwrap();
    let n = 16;
    let blob = |centre: [f32; 3]| NiftiImage {
        grid: Grid {
            dims: [n; 3],
            lps_from_voxel: Mat4::IDENTITY,
        },
        data: (0..n * n * n)
            .map(|index| {
                let p = [index % n, (index / n) % n, index / (n * n)].map(|v| v as f32);
                let r2 = (0..3).map(|a| (p[a] - centre[a]).powi(2)).sum::<f32>();
                100.0 * (-r2 / 18.0).exp()
            })
            .collect(),
        scalar_type: ScalarType::F32,
    };
    let fixed = directory.join("fixed.nii.gz");
    let moving = directory.join("moving.nii.gz");
    let warp = directory.join("warp.nii.gz");
    fs::write(&fixed, encode_image(&blob([7.0, 7.0, 8.0]), true).unwrap()).unwrap();
    fs::write(&moving, encode_image(&blob([9.0, 9.0, 8.0]), true).unwrap()).unwrap();
    let arguments = |restrict: &'static str| {
        vec![
            "-V".to_string(),
            "0".into(),
            "-d".into(),
            "3".into(),
            "-m".into(),
            "NCC".into(),
            "2x2x2".into(),
            "-i".into(),
            fixed.to_str().unwrap().into(),
            moving.to_str().unwrap().into(),
            "-o".into(),
            warp.to_str().unwrap().into(),
            "-wp".into(),
            "0".into(),
            "-n".into(),
            "0x20x20".into(),
            "-restrict-deformation".into(),
            restrict.into(),
        ]
    };
    let ok = arguments("0x1x0");
    run(&ok.iter().map(String::as_str).collect::<Vec<_>>());
    let field = decode_vector_field(&fs::read(&warp).unwrap()).unwrap();
    assert!(field.data.iter().all(|v| v[0] == 0.0 && v[2] == 0.0));
    assert!(field.data.iter().any(|v| v[1].abs() > 0.3));
    for bad in ["0x0x0", "1x1", "1x-1x1"] {
        let status = Command::new(env!("CARGO_BIN_EXE_greedy-rs"))
            .args(arguments(bad))
            .output()
            .unwrap()
            .status;
        assert!(
            !status.success(),
            "-restrict-deformation {bad} was accepted"
        );
    }
    fs::remove_dir_all(directory).unwrap();
}
