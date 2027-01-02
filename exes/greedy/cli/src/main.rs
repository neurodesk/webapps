use std::{
    env, fs,
    io::{BufWriter, Write},
    path::{Path, PathBuf},
};

use flate2::{Compression, write::GzEncoder};

use greedy_rs_core::{
    AffineMetric, AffineStart, Channel, DEFAULT_AFFINE_JITTER, DEFAULT_WARP_PRECISION, Error, Grid,
    Interpolation, Mat4, NiftiImage, NiftiSeries, ScalarType, SvfMetric, Transform, UNRESTRICTED,
    build_pyramid, decode_image, decode_series, decode_vector_field, encode_image,
    encode_series_header, encode_vector_field_with_precision, grids_match, image_centers,
    invert_warp, ncc_score_gradient_affine, nmi_score_gradient_affine, read_matrix,
    register_affine_multichannel, register_rigid_multichannel,
    register_svf_multichannel_restricted, reslice, reslice_with_background,
    reslice_with_interpolation, score_affine, ssd_score_gradient, write_scalars,
};

#[derive(Clone, Copy)]
enum ResliceBackground {
    Value(f32),
    Auto,
}

impl ResliceBackground {
    fn resolve(self, values: &[f32]) -> f32 {
        match self {
            Self::Value(value) => value,
            Self::Auto => values
                .iter()
                .copied()
                .filter(|value| value.is_finite())
                .fold(0.0, f32::min),
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn write_resliced_series(
    writer: &mut impl Write,
    fixed: &NiftiImage,
    moving: &NiftiSeries,
    chain: &[Transform],
    expected: Option<&Grid>,
    interpolation: Interpolation,
    outside: f32,
) -> greedy_rs_core::Result<()> {
    let metadata = NiftiSeries {
        grid: fixed.grid.clone(),
        data: Vec::new(),
        scalar_type: moving.scalar_type,
        timepoints: moving.timepoints,
        time_spacing: moving.time_spacing,
        time_units: moving.time_units,
    };
    writer
        .write_all(&encode_series_header(&metadata)?)
        .map_err(|error| Error(format!("NIfTI write: {error}")))?;
    let source_count = moving.grid.dims.iter().product::<usize>();
    for timepoint in 0..moving.timepoints {
        let start = timepoint * source_count;
        let image = NiftiImage {
            grid: moving.grid.clone(),
            data: moving.data[start..start + source_count].to_vec(),
            scalar_type: moving.scalar_type,
        };
        let volume =
            reslice_with_background(&fixed.grid, &image, chain, expected, interpolation, outside)?;
        write_scalars(writer, &volume.data, moving.scalar_type)?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn write_reslice_output(
    output_path: &str,
    fixed: &NiftiImage,
    moving: &NiftiSeries,
    chain: &[Transform],
    expected: Option<&Grid>,
    interpolation: Interpolation,
    outside: f32,
) {
    let temporary = format!("{output_path}.greedy-rs-{}.tmp", std::process::id());
    let result = (|| -> greedy_rs_core::Result<()> {
        let file =
            fs::File::create(&temporary).map_err(|error| Error(format!("{temporary}: {error}")))?;
        if output_path.ends_with(".gz") {
            let encoder = GzEncoder::new(BufWriter::new(file), Compression::default());
            let mut writer = BufWriter::new(encoder);
            write_resliced_series(
                &mut writer,
                fixed,
                moving,
                chain,
                expected,
                interpolation,
                outside,
            )?;
            writer
                .flush()
                .map_err(|error| Error(format!("{temporary}: {error}")))?;
            let writer = writer
                .into_inner()
                .map_err(|error| Error(format!("{temporary}: {}", error.into_error())))?;
            let mut writer = writer
                .finish()
                .map_err(|error| Error(format!("{temporary}: {error}")))?;
            writer
                .flush()
                .map_err(|error| Error(format!("{temporary}: {error}")))?;
        } else {
            let mut writer = BufWriter::new(file);
            write_resliced_series(
                &mut writer,
                fixed,
                moving,
                chain,
                expected,
                interpolation,
                outside,
            )?;
            writer
                .flush()
                .map_err(|error| Error(format!("{temporary}: {error}")))?;
        }
        fs::rename(&temporary, output_path)
            .map_err(|error| Error(format!("{output_path}: {error}")))?;
        Ok(())
    })();
    if let Err(error) = result {
        let _ = fs::remove_file(&temporary);
        fail(error);
    }
}

fn fail(message: impl std::fmt::Display) -> ! {
    eprintln!("greedy-rs: {message}");
    std::process::exit(2)
}

fn print_help() {
    println!(
        "greedy-rs {}\n\
         \n\
         Deterministic 3-D affine and deformable image registration, with 4-D reslicing.\n\
         This minimal Rust tool implements a subset of the C++/ITK Greedy tool\n\
         developed by Paul Yushkevich.\n\
         Original Greedy: https://sites.google.com/view/greedyreg/about\n\
         Source: https://github.com/pyushkevich/greedy\n\
         \n\
         Usage:\n\
           greedy-rs -d 3 -a -m SSD|NMI|NCC RxRxR [-w W] -i FIXED MOVING ... -o AFFINE.mat [OPTIONS]\n\
           greedy-rs -d 3 [-sv] -m NMI|NCC RxRxR [-w W] -i FIXED MOVING ... [-it AFFINE.mat] -o WARP.nii.gz [-oinv|-iw INV.nii.gz] [OPTIONS]\n\
           greedy-rs -d 3 -iw INWARP.nii.gz OUTWARP.nii.gz [-wp VALUE]\n\
           greedy-rs -d 3 -rf FIXED -rm MOVING OUTPUT -r TRANSFORM...\n\
         \n\
         Common options:\n\
           -w WEIGHT       Weight of the next -i pair (default: 1)\n\
           -n LEVELS       Iterations at each pyramid level (default: 100x50x10)\n\
           -dof 6|12       Rigid or affine registration (default: 12)\n\
           -ia-image-centers  Start from aligned image centres (default: the identity)\n\
           -ia FILE        Start from an affine matrix, such as an unmasked -o result\n\
           -jitter SIGMA   Affine sample jitter in moving voxels (default: 0.5)\n\
           -gm MASK        Fixed-image mask: the metric is scored only inside it (fixed grid)\n\
           -mm MASK        Moving-image mask: moving samples outside it are excluded\n\
           -oinv, -iw FILE Write inverse warp in deformable mode (or -iw IN OUT standalone)\n\
           -wp VALUE       Saved warp precision in voxels (default: 0.1; 0 for no quantization)\n\
           -restrict-deformation WxWxW  Deformable mode: scale each update along the fixed grid's\n\
                           i, j, k axes, as ANTs' --restrict-deformation (default: 1x1x1)\n\
           -threads N      Limit the Rayon worker pool\n\
           -ri MODE        Reslice interpolation: LINEAR, NN, BSPLINE [ORDER], GAUSSIAN SIGMA [ALPHA]\n\
           -rb VALUE|AUTO  Reslice outside value (default: 0)\n\
           -V 0|1         Disable or enable optimizer output\n\
           -h, --help      Print this help\n\
           --version       Print the version",
        env!("CARGO_PKG_VERSION")
    );
}

fn take(args: &[String], at: &mut usize, flag: &str) -> String {
    *at += 1;
    args.get(*at)
        .cloned()
        .unwrap_or_else(|| fail(format!("{flag} requires an argument")))
}

fn read(path: &str) -> Vec<u8> {
    fs::read(path).unwrap_or_else(|e| fail(format!("{path}: {e}")))
}

fn transform(spec: &str) -> Transform {
    let (path, invert) = if let Some(prefix) = spec.strip_suffix(",-1") {
        (prefix, true)
    } else if let Some(prefix) = spec.strip_suffix(",1") {
        (prefix, false)
    } else if !Path::new(spec).exists()
        && let Some((_, suffix)) = spec.rsplit_once(',')
        && suffix.parse::<f64>().is_ok()
    {
        fail(format!(
            "unsupported transform exponent ,{suffix} in {spec}; only ,1 and ,-1 are supported"
        ));
    } else {
        (spec, false)
    };
    if Path::new(path)
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("mat"))
    {
        let matrix =
            read_matrix(&fs::read_to_string(path).unwrap_or_else(|e| fail(format!("{path}: {e}"))))
                .unwrap_or_else(|e| fail(e));
        let matrix = if invert {
            matrix.inverse().unwrap_or_else(|e| fail(e))
        } else {
            matrix
        };
        Transform::Affine(matrix)
    } else {
        let field = decode_vector_field(&read(path)).unwrap_or_else(|e| fail(e));
        let field = if invert {
            invert_warp(&field, 40).unwrap_or_else(|e| fail(e))
        } else {
            field
        };
        Transform::Warp(field)
    }
}

fn parse_weight(value: &str) -> f64 {
    value
        .parse::<f64>()
        .ok()
        .filter(|value| value.is_finite() && *value > 0.0)
        .unwrap_or_else(|| fail("-w requires a positive finite number"))
}

fn parse_warp_precision(value: &str) -> f64 {
    value
        .parse::<f64>()
        .ok()
        .filter(|value| value.is_finite() && *value >= 0.0)
        .unwrap_or_else(|| fail("-wp requires a non-negative finite number"))
}

fn parse_interpolation(args: &[String], at: &mut usize) -> Interpolation {
    match take(args, at, "-ri").to_ascii_uppercase().as_str() {
        "LINEAR" => Interpolation::Linear,
        "NN" | "NEAREST" => Interpolation::Nearest,
        "BSPLINE" => {
            let order = if let Some(next) = args.get(*at + 1).filter(|s| !s.starts_with('-')) {
                *at += 1;
                next.parse::<u8>()
                    .ok()
                    .filter(|&order| order <= 5)
                    .unwrap_or_else(|| fail("-ri BSPLINE order must be an integer between 0 and 5"))
            } else {
                3
            };
            Interpolation::BSpline { order }
        }
        "GAUSSIAN" => {
            let sigma = take(args, at, "-ri GAUSSIAN")
                .parse::<f64>()
                .ok()
                .filter(|value| value.is_finite() && *value > 0.0)
                .unwrap_or_else(|| fail("-ri GAUSSIAN requires a positive finite sigma"));
            let alpha = if let Some(next) = args.get(*at + 1).filter(|s| !s.starts_with('-')) {
                *at += 1;
                next.parse::<f64>()
                    .ok()
                    .filter(|value| value.is_finite() && *value > 0.0)
                    .unwrap_or_else(|| fail("-ri GAUSSIAN alpha must be a positive finite number"))
            } else {
                1.0
            };
            Interpolation::Gaussian { sigma, alpha }
        }
        value => fail(format!(
            "unsupported interpolation {value}; expected LINEAR, NN, BSPLINE [ORDER], or GAUSSIAN SIGMA [ALPHA]"
        )),
    }
}

fn iterations(value: &str) -> [usize; 3] {
    let values = value
        .split('x')
        .map(str::parse::<usize>)
        .collect::<Result<Vec<_>, _>>()
        .unwrap_or_else(|_| fail("-n must be three x-separated integers"));
    values
        .try_into()
        .unwrap_or_else(|_| fail("-n must contain exactly three levels"))
}

/// ANTs' `--restrict-deformation` weights: three x-separated non-negative numbers, not all zero.
fn restrict_weights(value: &str) -> [f64; 3] {
    let usage = "-restrict-deformation takes three x-separated weights such as 0.1x1x0.1";
    let values = value
        .split('x')
        .map(str::parse::<f64>)
        .collect::<Result<Vec<_>, _>>()
        .unwrap_or_else(|_| fail(usage));
    let weights: [f64; 3] = values.try_into().unwrap_or_else(|_| fail(usage));
    let weights_f32 = weights.map(|w| w as f32);
    if weights.iter().any(|w| !w.is_finite() || *w < 0.0)
        || weights_f32.iter().any(|w| !w.is_finite())
        || weights_f32.iter().all(|w| *w == 0.0)
    {
        fail("-restrict-deformation weights must be finite, non-negative and not all zero");
    }
    weights
}

/// Greedy's NCC radius: `2x2x2`, or one value for every axis.
fn radius(value: &str) -> [usize; 3] {
    let values = value
        .split('x')
        .map(str::parse::<usize>)
        .collect::<Result<Vec<_>, _>>()
        .unwrap_or_else(|_| fail("-m NCC takes a radius such as 2x2x2"));
    let parsed = match values[..] {
        [r] => [r; 3],
        [x, y, z] => [x, y, z],
        _ => fail("-m NCC takes a radius such as 2x2x2"),
    };
    if parsed == [0, 0, 0] {
        fail("-m NCC radius must have at least one non-zero component");
    }
    parsed
}

fn run_affine(args: &[String], jitter: f64) {
    let mut pairs: Vec<(f64, String, String)> = Vec::new();
    let mut pending_weight: Option<f64> = None;
    let mut output = None;
    let mut metric = AffineMetric::Ssd;
    let mut levels = [100, 50, 10];
    let mut dump_pyramid = false;
    let mut dump_prefix = String::new();
    let mut verbose = true;
    let mut dof = 12;
    let mut mask = None;
    let mut moving_mask = None;
    let mut start = AffineStart::Identity;
    let mut at = 0;
    while at < args.len() {
        match args[at].as_str() {
            "-a" | "-float" => {}
            "-ia-image-centers" => start = AffineStart::ImageCenters,
            "-ia-identity" => start = AffineStart::Identity,
            "-ia" => {
                let path = take(args, &mut at, "-ia");
                start = AffineStart::Matrix(
                    read_matrix(
                        &fs::read_to_string(&path).unwrap_or_else(|e| fail(format!("{path}: {e}"))),
                    )
                    .unwrap_or_else(|e| fail(e)),
                );
            }
            "-dump-pyramid" => dump_pyramid = true,
            "-dump-prefix" => dump_prefix = take(args, &mut at, "-dump-prefix"),
            "-d" => {
                if take(args, &mut at, "-d") != "3" {
                    fail("only -d 3 is supported");
                }
            }
            "-V" => verbose = take(args, &mut at, "-V") != "0",
            "-dof" => {
                dof = take(args, &mut at, "-dof")
                    .parse::<u8>()
                    .ok()
                    .filter(|value| matches!(value, 6 | 12))
                    .unwrap_or_else(|| fail("-dof must be 6 or 12"));
            }
            "-m" => {
                metric = match take(args, &mut at, "-m").to_ascii_uppercase().as_str() {
                    "SSD" => AffineMetric::Ssd,
                    "NMI" => AffineMetric::Nmi,
                    "NCC" => AffineMetric::Ncc(radius(&take(args, &mut at, "-m NCC"))),
                    value => fail(format!(
                        "unsupported affine metric {value}; expected SSD, NMI, or NCC"
                    )),
                }
            }
            "-w" => pending_weight = Some(parse_weight(&take(args, &mut at, "-w"))),
            "-i" => {
                let fixed = take(args, &mut at, "-i");
                let moving = take(args, &mut at, "-i");
                pairs.push((pending_weight.take().unwrap_or(1.0), fixed, moving));
            }
            "-o" => output = Some(take(args, &mut at, "-o")),
            "-n" => levels = iterations(&take(args, &mut at, "-n")),
            "-gm" => mask = Some(take(args, &mut at, "-gm")),
            "-mm" => moving_mask = Some(take(args, &mut at, "-mm")),
            flag => fail(format!("unsupported affine option {flag}")),
        }
        at += 1;
    }
    if pending_weight.is_some() {
        fail("-w must be followed by an -i FIXED MOVING pair");
    }
    if pairs.is_empty() {
        fail("affine registration requires -i FIXED MOVING");
    }
    let channels: Vec<Channel> = pairs
        .into_iter()
        .map(|(weight, fixed_path, moving_path)| Channel {
            fixed: decode_image(&read(&fixed_path)).unwrap_or_else(|e| fail(e)),
            moving: decode_image(&read(&moving_path)).unwrap_or_else(|e| fail(e)),
            weight,
        })
        .collect();
    if dump_pyramid {
        for (group, channel) in channels.iter().enumerate() {
            for (name, image) in [("fixed", &channel.fixed), ("moving", &channel.moving)] {
                for (level, mut output) in build_pyramid(image.clone())
                    .unwrap_or_else(|e| fail(e))
                    .into_iter()
                    .enumerate()
                {
                    output.scalar_type = ScalarType::F32;
                    let path = format!(
                        "{dump_prefix}dump_pyramid_group_{group:02}_{name}_{level:02}.nii.gz"
                    );
                    fs::write(
                        &path,
                        encode_image(&output, true).unwrap_or_else(|e| fail(e)),
                    )
                    .unwrap_or_else(|e| fail(format!("{path}: {e}")));
                }
            }
        }
    }
    let mask = mask.map(|path| decode_image(&read(&path)).unwrap_or_else(|e| fail(e)));
    let moving_mask =
        moving_mask.map(|path| decode_image(&read(&path)).unwrap_or_else(|e| fail(e)));
    let matrix = match dof {
        6 => register_rigid_multichannel(
            channels,
            mask,
            moving_mask,
            start,
            metric,
            levels,
            verbose,
            jitter,
        ),
        _ => register_affine_multichannel(
            channels,
            mask,
            moving_mask,
            start,
            metric,
            levels,
            verbose,
            jitter,
        ),
    }
    .unwrap_or_else(|e| fail(e));
    let mut text = String::new();
    for row in matrix.0 {
        text.push_str(&format!("{} {} {} {}\n", row[0], row[1], row[2], row[3]));
    }
    let output = output.unwrap_or_else(|| fail("affine registration requires -o OUTPUT.mat"));
    neurodesk_native_publish::publish(&[(Path::new(&output), text.into_bytes())], true)
        .unwrap_or_else(|e| fail(e));
}

fn run_deform(args: &[String]) {
    let mut pairs: Vec<(f64, String, String)> = Vec::new();
    let mut pending_weight: Option<f64> = None;
    let mut initial: Vec<String> = Vec::new();
    let mut output = None;
    let mut inverse_output = None;
    let mut warp_precision = DEFAULT_WARP_PRECISION;
    let mut levels = [100, 50, 10];
    let mut verbose = true;
    let mut mask = None;
    let mut moving_mask = None;
    let mut dump_moving = false;
    let mut dump_prefix = String::new();
    let mut metric = SvfMetric::Nmi;
    let mut restrict = UNRESTRICTED;
    let mut at = 0;
    while at < args.len() {
        match args[at].as_str() {
            "-sv" | "-float" => {}
            "-dump-moving" => dump_moving = true,
            "-dump-freq" | "-dump-frequency" => {
                take(args, &mut at, "-dump-freq");
            }
            "-dump-prefix" => dump_prefix = take(args, &mut at, "-dump-prefix"),
            "-d" => {
                if take(args, &mut at, "-d") != "3" {
                    fail("only -d 3 is supported");
                }
            }
            "-V" => verbose = take(args, &mut at, "-V") != "0",
            "-m" => {
                metric = match take(args, &mut at, "-m").to_ascii_uppercase().as_str() {
                    "NMI" => SvfMetric::Nmi,
                    "NCC" => SvfMetric::Ncc(radius(&take(args, &mut at, "-m NCC"))),
                    value => fail(format!(
                        "unsupported SV registration metric {value}; expected NMI or NCC"
                    )),
                }
            }
            "-w" => pending_weight = Some(parse_weight(&take(args, &mut at, "-w"))),
            "-i" => {
                let fixed = take(args, &mut at, "-i");
                let moving = take(args, &mut at, "-i");
                pairs.push((pending_weight.take().unwrap_or(1.0), fixed, moving));
            }
            "-it" => {
                initial.push(take(args, &mut at, "-it"));
                while let Some(next) = args.get(at + 1).filter(|s| !s.starts_with('-')) {
                    initial.push(next.clone());
                    at += 1;
                }
            }
            "-o" => output = Some(take(args, &mut at, "-o")),
            "-oinv" => inverse_output = Some(take(args, &mut at, "-oinv")),
            "-iw" => inverse_output = Some(take(args, &mut at, "-iw")),
            "-wp" => warp_precision = parse_warp_precision(&take(args, &mut at, "-wp")),
            "-n" => levels = iterations(&take(args, &mut at, "-n")),
            "-gm" => mask = Some(take(args, &mut at, "-gm")),
            "-mm" => moving_mask = Some(take(args, &mut at, "-mm")),
            "-restrict-deformation" => {
                restrict = restrict_weights(&take(args, &mut at, "-restrict-deformation"))
            }
            flag => fail(format!("unsupported SV registration option {flag}")),
        }
        at += 1;
    }
    if pending_weight.is_some() {
        fail("-w must be followed by an -i FIXED MOVING pair");
    }
    if pairs.is_empty() {
        fail("SV registration requires -i FIXED MOVING");
    }
    if output.is_none() && inverse_output.is_none() {
        fail("SV registration requires -o OUTPUT.nii.gz or -iw/-oinv INVERSE.nii.gz");
    }
    let initial_chain: Vec<Transform> = initial.iter().map(|spec| transform(spec)).collect();
    let mut channels = Vec::with_capacity(pairs.len());
    let mut reference_grid: Option<Grid> = None;
    for (weight, fixed_path, moving_path) in pairs {
        let fixed = decode_image(&read(&fixed_path)).unwrap_or_else(|e| fail(e));
        let fixed_grid = reference_grid.get_or_insert_with(|| fixed.grid.clone());
        let moving = decode_image(&read(&moving_path)).unwrap_or_else(|e| fail(e));
        let moving = if !initial_chain.is_empty() {
            reslice(fixed_grid, &moving, &initial_chain, None).unwrap_or_else(|e| fail(e))
        } else {
            moving
        };
        channels.push(Channel {
            fixed,
            moving,
            weight,
        });
    }
    let fixed_grid = &channels[0].fixed.grid;
    // C++ Greedy resamples the moving mask with nearest neighbour; with NCC its
    // 8-corner mask rule depends on that, so NCC follows it and NMI stays linear.
    let mask_interpolation = match metric {
        SvfMetric::Ncc(_) => Interpolation::Nearest,
        SvfMetric::Nmi => Interpolation::Linear,
    };
    let moving_mask = moving_mask.map(|path| {
        let image = decode_image(&read(&path)).unwrap_or_else(|e| fail(e));
        if !initial_chain.is_empty() {
            reslice_with_interpolation(fixed_grid, &image, &initial_chain, None, mask_interpolation)
                .unwrap_or_else(|e| fail(e))
        } else if !grids_match(fixed_grid, &image.grid, 1e-4) {
            reslice_with_interpolation(
                fixed_grid,
                &image,
                &[Transform::Affine(Mat4::IDENTITY)],
                None,
                mask_interpolation,
            )
            .unwrap_or_else(|e| fail(e))
        } else {
            image
        }
    });
    // Dumps mirror greedy -dump-moving: raw voxel-unit fields, one scalar
    // NIfTI per component, for stage-by-stage comparison.
    let dump = |name: &str, field: &greedy_rs_core::VectorField| {
        if !dump_moving {
            return;
        }
        for (axis, suffix) in ["x", "y", "z"].into_iter().enumerate() {
            let image = greedy_rs_core::NiftiImage {
                grid: field.grid.clone(),
                data: field.data.iter().map(|v| v[axis]).collect(),
                scalar_type: ScalarType::F32,
            };
            let path = format!("{dump_prefix}dump_{name}_{suffix}.nii.gz");
            fs::write(
                &path,
                encode_image(&image, true).unwrap_or_else(|e| fail(e)),
            )
            .unwrap_or_else(|e| fail(format!("{path}: {e}")));
        }
    };
    let mask = mask.map(|path| decode_image(&read(&path)).unwrap_or_else(|e| fail(e)));
    let (forward, inverse) = register_svf_multichannel_restricted(
        channels,
        mask,
        moving_mask,
        metric,
        levels,
        restrict,
        verbose,
        inverse_output.is_some(),
        dump,
    )
    .unwrap_or_else(|e| fail(e));
    let mut files: Vec<(PathBuf, Vec<u8>)> = Vec::new();
    if let Some(output) = output {
        let bytes =
            encode_vector_field_with_precision(&forward, output.ends_with(".gz"), warp_precision)
                .unwrap_or_else(|e| fail(e));
        files.push((PathBuf::from(output), bytes));
    }
    if let (Some(inverse_output), Some(inverse)) = (inverse_output, inverse) {
        let bytes = encode_vector_field_with_precision(
            &inverse,
            inverse_output.ends_with(".gz"),
            warp_precision,
        )
        .unwrap_or_else(|e| fail(e));
        files.push((PathBuf::from(inverse_output), bytes));
    }
    if !files.is_empty() {
        let paths: Vec<PathBuf> = files.iter().map(|(p, _)| p.clone()).collect();
        let refs: Vec<(&Path, Vec<u8>)> = paths
            .iter()
            .zip(files.into_iter().map(|(_, b)| b))
            .map(|(p, b)| (p.as_path(), b))
            .collect();
        neurodesk_native_publish::publish(&refs, true).unwrap_or_else(|e| fail(e));
    }
}

fn run_invert_warp(args: &[String]) {
    let mut input = None;
    let mut output = None;
    let mut warp_precision = DEFAULT_WARP_PRECISION;
    let mut at = 0;
    while at < args.len() {
        match args[at].as_str() {
            "-float" => {}
            "-d" => {
                if take(args, &mut at, "-d") != "3" {
                    fail("only -d 3 is supported");
                }
            }
            "-V" => {
                take(args, &mut at, "-V");
            }
            "-iw" => {
                input = Some(take(args, &mut at, "-iw"));
                output = Some(take(args, &mut at, "-iw"));
            }
            "-wp" => warp_precision = parse_warp_precision(&take(args, &mut at, "-wp")),
            flag => fail(format!("unsupported warp inversion option {flag}")),
        }
        at += 1;
    }
    let input = input.unwrap_or_else(|| fail("-iw requires INWARP OUTWARP"));
    let output = output.unwrap_or_else(|| fail("-iw requires INWARP OUTWARP"));
    let field = decode_vector_field(&read(&input)).unwrap_or_else(|e| fail(e));
    let inverted = invert_warp(&field, 40).unwrap_or_else(|e| fail(e));
    let bytes =
        encode_vector_field_with_precision(&inverted, output.ends_with(".gz"), warp_precision)
            .unwrap_or_else(|e| fail(e));
    neurodesk_native_publish::publish(&[(Path::new(&output), bytes)], true)
        .unwrap_or_else(|e| fail(e));
}

/// A small compatibility diagnostic for comparing a single affine objective
/// value against `greedy -metric`; it deliberately accepts only one `.mat`.
fn run_metric(args: &[String]) {
    let mut fixed = None;
    let mut moving = None;
    let mut initial = None;
    let mut pyramid_level = None;
    let mut print_gradient = false;
    let mut image_centres = false;
    let mut metric = AffineMetric::Ssd;
    let mut at = 0;
    while at < args.len() {
        match args[at].as_str() {
            "-metric" => {}
            "--gradient" => print_gradient = true,
            "-ia-image-centers" => image_centres = true,
            "-V" => {
                take(args, &mut at, "-V");
            }
            "-d" => {
                if take(args, &mut at, "-d") != "3" {
                    fail("only -d 3 is supported");
                }
            }
            "-m" => {
                metric = match take(args, &mut at, "-m").to_ascii_uppercase().as_str() {
                    "SSD" => AffineMetric::Ssd,
                    "NMI" => AffineMetric::Nmi,
                    "NCC" => AffineMetric::Ncc(radius(&take(args, &mut at, "-m NCC"))),
                    value => fail(format!(
                        "unsupported metric {value}; expected SSD, NMI, or NCC"
                    )),
                }
            }
            "-i" => {
                fixed = Some(take(args, &mut at, "-i"));
                moving = Some(take(args, &mut at, "-i"));
            }
            "-it" => initial = Some(take(args, &mut at, "-it")),
            "--pyramid-level" => {
                pyramid_level = Some(
                    take(args, &mut at, "--pyramid-level")
                        .parse::<usize>()
                        .ok()
                        .filter(|&level| level < 3)
                        .unwrap_or_else(|| fail("--pyramid-level must be 0, 1, or 2")),
                );
            }
            flag => fail(format!("unsupported metric option {flag}")),
        }
        at += 1;
    }
    let fixed = decode_image(&read(
        &fixed.unwrap_or_else(|| fail("metric requires -i FIXED MOVING")),
    ))
    .unwrap_or_else(|e| fail(e));
    let moving = decode_image(&read(
        &moving.unwrap_or_else(|| fail("metric requires -i FIXED MOVING")),
    ))
    .unwrap_or_else(|e| fail(e));
    let (fixed, moving) = if let Some(level) = pyramid_level {
        (
            build_pyramid(fixed.clone()).unwrap_or_else(|e| fail(e))[level].clone(),
            build_pyramid(moving.clone()).unwrap_or_else(|e| fail(e))[level].clone(),
        )
    } else {
        (fixed, moving)
    };
    let matrix = initial
        .map(|path| {
            read_matrix(&fs::read_to_string(&path).unwrap_or_else(|e| fail(format!("{path}: {e}"))))
                .unwrap_or_else(|e| fail(e))
        })
        .unwrap_or_else(|| {
            if image_centres {
                image_centers(&fixed.grid, &moving.grid)
            } else {
                Mat4::IDENTITY
            }
        });
    let value = score_affine(&fixed, &moving, matrix, metric).unwrap_or_else(|e| fail(e));
    println!(
        "Matrix: {:?}\nMetric Report:\n  Component 0: {value:.12}  Total = {value:.12}",
        matrix.0
    );
    if print_gradient {
        let (value, gradient) = match metric {
            AffineMetric::Ssd => ssd_score_gradient(&fixed, &moving, matrix),
            AffineMetric::Nmi => nmi_score_gradient_affine(&fixed, &moving, matrix),
            AffineMetric::Ncc(radius) => ncc_score_gradient_affine(&fixed, &moving, radius, matrix),
        }
        .unwrap_or_else(|e| fail(e));
        let scale = [
            1.0,
            fixed.grid.dims[0] as f64,
            fixed.grid.dims[1] as f64,
            fixed.grid.dims[2] as f64,
        ];
        let maximize = matches!(metric, AffineMetric::Nmi | AffineMetric::Ncc(_));
        let gradient: [f64; 12] = std::array::from_fn(|index| {
            let value = if maximize {
                -10_000.0 * gradient[index]
            } else {
                gradient[index]
            };
            value / scale[index % 4]
        });
        let cost = if maximize { -10_000.0 * value } else { value };
        let norm = gradient
            .iter()
            .map(|value| value * value)
            .sum::<f64>()
            .sqrt();
        println!(
            "Optimizer cost: {cost:.6}\nScaled gradient: {gradient:?}\nGradient norm: {norm:.6}"
        );
    }
}

fn main() {
    let mut args = env::args().skip(1).collect::<Vec<_>>();
    if args.is_empty() || args.iter().any(|arg| arg == "-h" || arg == "--help") {
        print_help();
        return;
    }
    // Affine sample jitter in moving voxels, Greedy's default 0.5. greedy-rs
    // draws it from a fixed seed, so -seed is not needed; -double would
    // double image memory for no measured benefit.
    let mut jitter = DEFAULT_AFFINE_JITTER;
    if let Some(at) = args.iter().position(|arg| arg == "-jitter") {
        jitter = args
            .get(at + 1)
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|value| value.is_finite() && *value >= 0.0)
            .unwrap_or_else(|| fail("-jitter requires a non-negative number"));
        args.drain(at..at + 2);
    }
    if let Some(at) = args.iter().position(|arg| arg == "-threads") {
        let threads = args.get(at + 1).and_then(|value| value.parse().ok());
        greedy_rs_core::set_threads(
            threads.unwrap_or_else(|| fail("-threads requires an integer")),
        )
        .unwrap_or_else(|e| fail(e));
        args.drain(at..at + 2);
    }
    if args.iter().any(|arg| arg == "-seed") {
        fail("-seed is not supported; greedy-rs is deterministic");
    }
    if args.iter().any(|arg| arg == "-double") {
        fail("-double is not supported; images are always f32 with f64 reductions");
    }
    if args
        .iter()
        .any(|arg| arg == "--version" || arg == "-version")
    {
        println!("greedy-rs {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    if args.first().map(String::as_str) == Some("self-check") {
        run_self_check();
        return;
    }
    if args.first().map(String::as_str) == Some("register") {
        run_register(&args[1..], jitter);
        return;
    }
    if args.iter().any(|arg| arg == "-metric") {
        run_metric(&args);
        return;
    }
    if args.iter().any(|arg| arg == "-a") {
        run_affine(&args, jitter);
        return;
    }
    let is_reslice = args
        .iter()
        .any(|arg| arg == "-rf" || arg == "-rm" || arg == "-r");
    if !is_reslice && args.iter().any(|arg| arg == "-sv" || arg == "-i") {
        run_deform(&args);
        return;
    }
    if !is_reslice && args.iter().any(|arg| arg == "-iw") {
        run_invert_warp(&args);
        return;
    }
    let (mut fixed, mut reslices, mut verify, mut chain) = (None, Vec::new(), None, Vec::new());
    let mut interpolation = Interpolation::Linear;
    let mut background = ResliceBackground::Value(0.0);
    let mut at = 0;
    while at < args.len() {
        match args[at].as_str() {
            "-d" => {
                if take(&args, &mut at, "-d") != "3" {
                    fail("only -d 3 is supported");
                }
            }
            "-V" => {
                take(&args, &mut at, "-V");
            }
            "-float" => {}
            "-rf" => fixed = Some(take(&args, &mut at, "-rf")),
            "-rm" => {
                let moving = take(&args, &mut at, "-rm");
                let output = take(&args, &mut at, "-rm");
                reslices.push((moving, output));
            }
            "--verify-aligned" => verify = Some(take(&args, &mut at, "--verify-aligned")),
            "-ri" => interpolation = parse_interpolation(&args, &mut at),
            "-rb" => {
                let value = take(&args, &mut at, "-rb");
                background = if value.eq_ignore_ascii_case("auto") {
                    ResliceBackground::Auto
                } else {
                    let value = value
                        .parse::<f32>()
                        .unwrap_or_else(|_| fail("-rb must be a finite number or AUTO"));
                    if !value.is_finite() {
                        fail("-rb must be a finite number or AUTO");
                    }
                    ResliceBackground::Value(value)
                };
            }
            "-r" => {
                while let Some(next) = args.get(at + 1).filter(|s| !s.starts_with('-')) {
                    chain.push(transform(next));
                    at += 1;
                }
            }
            flag => fail(format!("unsupported reslice option {flag}")),
        }
        at += 1;
    }
    let fixed = fixed.unwrap_or_else(|| fail("reslice requires -rf FIXED"));
    if reslices.is_empty() {
        fail("reslice requires one or more -rm MOVING OUTPUT pairs");
    }
    if chain.is_empty() {
        fail("reslice requires -r followed by a transform chain");
    }
    let fixed = decode_image(&read(&fixed)).unwrap_or_else(|e| fail(e));
    let expected = verify
        .as_deref()
        .map(|path| decode_image(&read(path)).unwrap_or_else(|e| fail(e)));
    for (moving_path, output_path) in reslices {
        let moving = decode_series(&read(&moving_path)).unwrap_or_else(|e| fail(e));
        let outside = background.resolve(&moving.data);
        write_reslice_output(
            &output_path,
            &fixed,
            &moving,
            &chain,
            expected.as_ref().map(|image| &image.grid),
            interpolation,
            outside,
        );
    }
}

fn json_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn run_self_check() {
    let exe = env::current_exe()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| "greedy-rs".to_string());
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    println!(
        "{{\n  \"greedy\": \"{}\",\n  \"executable\": \"{}\",\n  \"threads\": {}\n}}",
        json_escape(env!("CARGO_PKG_VERSION")),
        json_escape(&exe),
        threads
    );
}

fn run_register(args: &[String], jitter: f64) {
    let mut positional: Vec<String> = Vec::new();
    let mut method = String::from("deformable");
    let mut report_path: Option<String> = None;
    let mut at = 0;
    while at < args.len() {
        match args[at].as_str() {
            "--method" => method = take(args, &mut at, "--method"),
            "--threads" => {
                let value = take(args, &mut at, "--threads");
                let threads: usize = value
                    .parse()
                    .unwrap_or_else(|_| fail("--threads requires a positive integer"));
                if threads == 0 {
                    fail("--threads requires a positive integer");
                }
                greedy_rs_core::set_threads(threads).unwrap_or_else(|e| fail(e));
            }
            "--report" => report_path = Some(take(args, &mut at, "--report")),
            flag if flag.starts_with('-') => fail(format!("unsupported register option {flag}")),
            value => positional.push(value.to_string()),
        }
        at += 1;
    }
    if positional.len() != 3 {
        fail(
            "usage: greedy-rs register FIXED MOVING OUTPUT_DIR [--method affine|deformable] [--threads N] [--report FILE]",
        );
    }
    if method != "affine" && method != "deformable" {
        fail(format!(
            "--method must be affine or deformable, not {method}"
        ));
    }
    let fixed_path = &positional[0];
    let moving_path = &positional[1];
    let out_dir = Path::new(&positional[2]);
    if out_dir.exists() {
        let is_empty = fs::read_dir(out_dir)
            .map(|mut entries| entries.next().is_none())
            .unwrap_or(false);
        if !is_empty {
            fail(format!(
                "output directory {} already exists and is not empty",
                out_dir.display()
            ));
        }
    } else {
        fs::create_dir_all(out_dir).unwrap_or_else(|e| fail(format!("{}: {e}", out_dir.display())));
    }

    let fixed = decode_image(&read(fixed_path)).unwrap_or_else(|e| fail(e));
    let moving = decode_image(&read(moving_path)).unwrap_or_else(|e| fail(e));

    let affine = register_affine_multichannel(
        vec![Channel {
            fixed: fixed.clone(),
            moving: moving.clone(),
            weight: 1.0,
        }],
        None,
        None,
        AffineStart::ImageCenters,
        AffineMetric::Nmi,
        [100, 50, 10],
        false,
        jitter,
    )
    .unwrap_or_else(|e| fail(e));

    let affine_path = out_dir.join("affine.mat");
    let mut mat_text = String::new();
    for row in affine.0 {
        mat_text.push_str(&format!("{} {} {} {}\n", row[0], row[1], row[2], row[3]));
    }
    let mut staged: Vec<(std::path::PathBuf, Vec<u8>)> =
        vec![(affine_path.clone(), mat_text.into_bytes())];

    let mut chain = Vec::new();
    let mut warp_path_opt: Option<String> = None;
    if method == "deformable" {
        let moving_aff = reslice(&fixed.grid, &moving, &[Transform::Affine(affine)], None)
            .unwrap_or_else(|e| fail(e));
        let (forward, _) = register_svf_multichannel_restricted(
            vec![Channel {
                fixed: fixed.clone(),
                moving: moving_aff,
                weight: 1.0,
            }],
            None,
            None,
            SvfMetric::Ncc([2, 2, 2]),
            [100, 50, 10],
            UNRESTRICTED,
            false,
            false,
            |_, _| {},
        )
        .unwrap_or_else(|e| fail(e));
        let warp_path = out_dir.join("warp.nii.gz");
        staged.push((
            warp_path.clone(),
            encode_vector_field_with_precision(&forward, true, DEFAULT_WARP_PRECISION)
                .unwrap_or_else(|e| fail(e)),
        ));
        warp_path_opt = Some(
            std::path::absolute(&warp_path)
                .unwrap_or(warp_path)
                .to_string_lossy()
                .replace('\\', "/"),
        );
        chain.push(Transform::Warp(forward));
    }
    chain.push(Transform::Affine(affine));

    let registered = reslice(&fixed.grid, &moving, &chain, None).unwrap_or_else(|e| fail(e));
    let reg_path = out_dir.join("registered.nii.gz");
    staged.push((
        reg_path.clone(),
        encode_image(&registered, true).unwrap_or_else(|e| fail(e)),
    ));

    let reg_abs = std::path::absolute(&reg_path)
        .unwrap_or(reg_path)
        .to_string_lossy()
        .replace('\\', "/");
    let aff_abs = std::path::absolute(&affine_path)
        .unwrap_or(affine_path)
        .to_string_lossy()
        .replace('\\', "/");

    if let Some(report_dest) = report_path {
        let mut artifacts = vec![
            format!(
                "    {{\n      \"role\": \"registered\",\n      \"path\": \"{}\",\n      \"mediaType\": \"application/gzip\"\n    }}",
                json_escape(&reg_abs)
            ),
            format!(
                "    {{\n      \"role\": \"affine\",\n      \"path\": \"{}\",\n      \"mediaType\": \"text/plain\"\n    }}",
                json_escape(&aff_abs)
            ),
        ];
        if let Some(warp_abs) = warp_path_opt {
            artifacts.push(format!(
                "    {{\n      \"role\": \"warp\",\n      \"path\": \"{}\",\n      \"mediaType\": \"application/gzip\"\n    }}",
                json_escape(&warp_abs)
            ));
        }
        let report_body = format!(
            "{{\n  \"schemaVersion\": 1,\n  \"app\": \"greedy\",\n  \"operation\": \"register\",\n  \"parameters\": {{\n    \"method\": \"{}\"\n  }},\n  \"artifacts\": [\n{}\n  ]\n}}\n",
            json_escape(&method),
            artifacts.join(",\n")
        );
        staged.push((
            std::path::PathBuf::from(report_dest),
            report_body.into_bytes(),
        ));
    }
    let paths: Vec<PathBuf> = staged.iter().map(|(p, _)| p.clone()).collect();
    let publish_refs: Vec<(&Path, Vec<u8>)> = paths
        .iter()
        .zip(staged.into_iter().map(|(_, b)| b))
        .map(|(p, b)| (p.as_path(), b))
        .collect();
    neurodesk_native_publish::publish(&publish_refs, true).unwrap_or_else(|e| fail(e));
    println!("{reg_abs}");
}
