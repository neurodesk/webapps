// SPDX-License-Identifier: Apache-2.0
//! Known fields and head movements on an analytic head, through the files the command line
//! reads and writes.

use dwi_pe_field::{INTENT_TOPUP_CUBIC_SPLINE, TopupCoefficients, fsl_flips_x};
use dwi_pepolar::series::{self, Axes, Files};
use dwi_pepolar::{Encoding, Options, Rigid, Sampling, Step, nifti, rigid};

/// A scan of the phantom: its grid, and how each volume was acquired.
struct Scan {
    dims: [usize; 3],
    size: [f64; 3],
    /// Whether the affine's determinant is positive (x to the right).
    positive: bool,
    encodings: Vec<Encoding>,
    motion: Vec<Rigid>,
}

fn encoding(direction: &str, readout_time: f64) -> Encoding {
    Encoding {
        direction: series::direction(direction).unwrap(),
        readout_time,
    }
}

fn pose(translation: [f64; 3], degrees: [f64; 3]) -> Rigid {
    Rigid {
        translation,
        rotation: degrees.map(f64::to_radians),
    }
}

/// A smooth step from 1 inside to 0 outside, over about two voxels.
fn inside(distance: f64) -> f64 {
    1.0 / (1.0 + (distance / 1.2).exp())
}

impl Scan {
    fn centred(&self, voxel: [f64; 3]) -> [f64; 3] {
        std::array::from_fn(|a| self.size[a] * (voxel[a] - (self.dims[a] as f64 - 1.0) / 2.0))
    }

    /// Half the extent of the grid, mm.
    fn half(&self) -> [f64; 3] {
        std::array::from_fn(|a| self.size[a] * self.dims[a] as f64 / 2.0)
    }

    /// The undistorted head at `p` mm from the centre: a skull, a brain with a folded inner
    /// surface, and two ventricles.
    fn head(&self, p: [f64; 3]) -> f64 {
        let half = self.half();
        let q: [f64; 3] = std::array::from_fn(|a| p[a] / (0.72 * half[a]));
        let r = q.iter().map(|v| v * v).sum::<f64>().sqrt();
        let mm = 0.72 * half[2];
        let folds = 0.06 * ((0.35 * p[0]).sin() + (0.31 * p[1]).sin() * (0.27 * p[2]).cos());
        let ventricle = |x: f64| {
            let d = ((q[0] - x) / 0.13).hypot(q[1] / 0.35).hypot(q[2] / 0.4);
            inside((d - 1.0) * 6.0)
        };
        600.0 * inside((r - 1.0) * mm) + 350.0 * inside((r - 0.75 - folds) * mm)
            - 250.0 * (ventricle(0.2) + ventricle(-0.25))
            + 5.0
    }

    /// The field in Hz and its slope per voxel. Without the constant, its mean over the head
    /// is not 0.
    fn raw_field(&self, voxel: [f64; 3]) -> (f64, [f64; 3]) {
        let p = self.centred(voxel);
        let half = self.half();
        let mut value = 0.0;
        let mut slope = [0.0; 3];
        for (height, centre, width) in [
            (62.0, [0.05, 0.55, -0.45], 0.40),
            (-40.0, [-0.5, -0.1, -0.2], 0.38),
            (25.0, [0.45, -0.35, 0.3], 0.45),
        ] {
            let d: [f64; 3] = std::array::from_fn(|a| (p[a] / half[a] - centre[a]) / width);
            let g = height * (-0.5 * d.iter().map(|v| v * v).sum::<f64>()).exp();
            value += g;
            for a in 0..3 {
                slope[a] -= g * d[a] / width / half[a] * self.size[a];
            }
        }
        (value, slope)
    }

    fn voxels(&self) -> impl Iterator<Item = [f64; 3]> {
        let [nx, ny, nz] = self.dims;
        (0..nx * ny * nz).map(move |i| [i % nx, i / nx % ny, i / nx / ny].map(|v| v as f64))
    }

    /// The constant that gives the field a mean of 0 over the head, by squared intensity.
    fn offset(&self) -> f64 {
        let (sum, total) = self.voxels().fold((0.0, 0.0), |(s, t), x| {
            let w = self.head(self.centred(x)).powi(2);
            (s + w * self.raw_field(x).0, t + w)
        });
        -sum / total
    }

    /// What the scanner records at voxel `s` of volume `m`: the head at the point x that
    /// movement and distortion take to s, divided by the local stretch.
    fn acquired(&self, m: usize, offset: f64, s: [f64; 3]) -> f64 {
        let Encoding {
            direction: p,
            readout_time: t,
        } = self.encodings[m];
        let target = self.centred(s);
        let back = self.motion[m].inverse();
        let mut x = s;
        for _ in 0..40 {
            let shift = t * (self.raw_field(x).0 + offset);
            let unshifted = std::array::from_fn(|a| target[a] - shift * p[a] * self.size[a]);
            let mm = back.apply(unshifted);
            x = std::array::from_fn(|a| mm[a] / self.size[a] + (self.dims[a] as f64 - 1.0) / 2.0);
        }
        let slope = self.raw_field(x).1;
        let jacobian = 1.0 + t * (0..3).map(|a| p[a] * slope[a]).sum::<f64>();
        self.head(self.centred(x)) / jacobian
    }

    fn affine(&self) -> [[f64; 4]; 3] {
        let [sx, sy, sz] = self.size;
        let sx = if self.positive { sx } else { -sx };
        [
            [sx, 0.0, 0.0, -20.0],
            [0.0, sy, 0.0, 10.0],
            [0.0, 0.0, sz, 5.0],
        ]
    }

    /// The 4D NIfTI-1 file.
    fn file(&self) -> Vec<u8> {
        let mut h = vec![0u8; 352];
        h[0..4].copy_from_slice(&348i32.to_le_bytes());
        let [nx, ny, nz] = self.dims;
        for (i, d) in [4, nx, ny, nz, self.encodings.len(), 1, 1, 1]
            .into_iter()
            .enumerate()
        {
            h[40 + 2 * i..][..2].copy_from_slice(&(d as i16).to_le_bytes());
        }
        h[70..72].copy_from_slice(&16i16.to_le_bytes());
        h[72..74].copy_from_slice(&32i16.to_le_bytes());
        for (i, v) in self.size.into_iter().enumerate() {
            h[80 + 4 * i..][..4].copy_from_slice(&(v as f32).to_le_bytes());
        }
        h[108..112].copy_from_slice(&352f32.to_le_bytes());
        h[254..256].copy_from_slice(&1i16.to_le_bytes());
        for (i, v) in self.affine().iter().flatten().enumerate() {
            h[280 + 4 * i..][..4].copy_from_slice(&(*v as f32).to_le_bytes());
        }
        h[344..348].copy_from_slice(b"n+1\0");
        let offset = self.offset();
        for m in 0..self.encodings.len() {
            for s in self.voxels() {
                let v = self.acquired(m, offset, s) as f32;
                h.extend_from_slice(&v.to_le_bytes());
            }
        }
        h
    }

    fn run(&self, options: &Options) -> Files {
        series::run(
            vec![("phantom.nii".into(), self.file())],
            self.encodings.clone(),
            Axes::File,
            options,
            false,
            &mut |_| {},
        )
        .unwrap()
    }

    /// Runs the estimation and compares every output with the truth.
    fn check(&self) {
        self.check_with(&Options::default());
    }

    fn check_with(&self, options: &Options) {
        let files = self.run(options);
        self.check_coefficients(&files);
        let field = nifti::decode(files.field, "field").unwrap().data;
        let corrected = nifti::decode(files.corrected, "corrected").unwrap();
        assert_eq!(corrected.dims[3], self.encodings.len());
        let offset = self.offset();

        let mut pairs = Vec::new();
        let (mut image_error, mut signal) = (0.0, 0.0);
        let per_volume = field.len();
        for (i, x) in self.voxels().enumerate() {
            let truth = self.head(self.centred(x));
            if truth < 300.0 {
                continue;
            }
            pairs.push((field[i] as f64, self.raw_field(x).0 + offset));
            for m in 0..self.encodings.len() {
                image_error += (corrected.data[m * per_volume + i] as f64 - truth).abs();
                signal += truth;
            }
        }
        let n = pairs.len() as f64;
        let mae = pairs.iter().map(|(a, b)| (a - b).abs()).sum::<f64>() / n;
        let means = pairs
            .iter()
            .fold((0.0, 0.0), |s, p| (s.0 + p.0 / n, s.1 + p.1 / n));
        let moment = |f: &dyn Fn(f64, f64) -> f64| -> f64 {
            pairs.iter().map(|(a, b)| f(a - means.0, b - means.1)).sum()
        };
        let r = moment(&|a, b| a * b) / (moment(&|a, _| a * a) * moment(&|_, b| b * b)).sqrt();
        let peak = pairs.iter().map(|(_, b)| b.abs()).fold(0.0, f64::max);
        println!(
            "{:?}: r {r:.4}, MAE {mae:.3} Hz, largest true field {peak:.1} Hz, image error {:.2} %",
            self.dims,
            100.0 * image_error / signal
        );
        println!("{}", files.movpar);
        assert!(r > 0.97, "r {r}");
        assert!(mae < 2.0, "MAE {mae} Hz");
        assert!(image_error / signal < 0.03, "{}", image_error / signal);

        for (line, truth) in files.movpar.lines().zip(&self.motion) {
            let found: Vec<f64> = line
                .split_whitespace()
                .map(|v| v.parse().unwrap())
                .collect();
            for a in 0..3 {
                let mm = (found[a] - truth.translation[a]).abs();
                let degrees = (found[3 + a] - truth.rotation[a]).abs().to_degrees();
                assert!(mm < 0.2 && degrees < 0.2, "{line}\n{truth:?}");
            }
        }
    }

    /// The coefficient file gives the field file through the workspace's topup reader.
    fn check_coefficients(&self, files: &Files) {
        let field = nifti::decode(files.field.clone(), "field").unwrap();
        let c = nifti::decode(files.fieldcoef.clone(), "fieldcoef").unwrap();
        assert_eq!(c.intent_code as i32, INTENT_TOPUP_CUBIC_SPLINE);
        for a in 0..3 {
            let at = 56 + 4 * a;
            let stored = f32::from_le_bytes(files.fieldcoef[at..at + 4].try_into().unwrap());
            assert_eq!(stored, self.size[a] as f32);
        }
        assert_eq!(fsl_flips_x(&field.affine), self.positive);
        let read = TopupCoefficients::new(c.dims[..3].try_into().unwrap(), c.pixdim, &c.data)
            .unwrap()
            .evaluate(self.dims, self.positive)
            .unwrap();
        let worst = read
            .iter()
            .zip(&field.data)
            .map(|(a, b)| (a - *b as f64).abs())
            .fold(0.0, f64::max);
        assert!(field.data.iter().any(|v| v.abs() > 5.0));
        assert!(worst < 1e-4, "{:?}: {worst} Hz", self.dims);
    }
}

#[test]
fn recovers_the_field_and_movement_of_an_ap_pa_pair() {
    Scan {
        dims: [44, 48, 30],
        size: [2.5, 2.5, 2.5],
        positive: false,
        encodings: vec![encoding("j-", 0.05), encoding("j", 0.05)],
        motion: vec![Rigid::default(), pose([0.8, -1.1, 0.6], [1.5, -0.8, 1.0])],
    }
    .check();
}

#[test]
fn recovers_a_left_right_pair_with_either_handedness() {
    for positive in [false, true] {
        Scan {
            dims: [46, 40, 28],
            size: [2.5, 2.5, 3.0],
            positive,
            encodings: vec![encoding("i", 0.045), encoding("i-", 0.045)],
            motion: vec![Rigid::default(), pose([-0.7, 0.5, 0.4], [-0.6, 0.9, 1.2])],
        }
        .check();
    }
}

#[test]
fn recovers_five_volumes_with_unequal_readout_times() {
    Scan {
        dims: [40, 44, 26],
        size: [2.5, 2.5, 3.0],
        positive: true,
        encodings: vec![
            encoding("j", 0.06),
            encoding("j", 0.06),
            encoding("j", 0.06),
            encoding("j-", 0.03),
            encoding("j-", 0.03),
        ],
        motion: vec![
            Rigid::default(),
            pose([0.3, 0.2, -0.4], [0.5, 0.0, -0.6]),
            pose([-0.5, 0.7, 0.2], [-0.4, 0.8, 0.3]),
            pose([0.9, -0.6, 0.5], [1.1, -0.5, 0.7]),
            pose([0.4, 1.0, -0.6], [-0.8, 0.6, -0.9]),
        ],
    }
    .check();
}

#[test]
fn recovers_a_pair_with_odd_dimensions() {
    Scan {
        dims: [33, 35, 25],
        size: [3.0, 3.0, 3.0],
        positive: false,
        encodings: vec![encoding("j", 0.05), encoding("j-", 0.05)],
        motion: vec![Rigid::default(), pose([-0.6, 0.9, 0.5], [0.8, 0.5, -1.0])],
    }
    .check();
}

/// One quick resolution with knots `mm` apart.
fn quick(mm: f64) -> Options {
    Options {
        schedule: [16.0, mm]
            .map(|knots| Step {
                knots,
                fwhm: 4.0,
                sampling: Sampling::Mm(4.0),
                lambda: 1.0,
                motion: true,
            })
            .to_vec(),
        ..Options::default()
    }
}

fn small(dims: [usize; 3], positive: bool) -> Scan {
    Scan {
        dims,
        size: [3.0; 3],
        positive,
        encodings: vec![encoding("i", 0.05), encoding("i-", 0.05)],
        motion: vec![Rigid::default(); 2],
    }
}

#[test]
fn the_coefficients_round_trip_for_every_knot_layout() {
    for dims in [[24, 20, 16], [25, 23, 17]] {
        for positive in [false, true] {
            // 1, 2 and 3 voxels between knots.
            for mm in [3.0, 6.0, 9.0] {
                let scan = small(dims, positive);
                scan.check_coefficients(&scan.run(&quick(mm)));
            }
        }
    }
}

#[test]
fn the_result_does_not_depend_on_the_number_of_threads() {
    let scan = Scan {
        motion: vec![Rigid::default(), pose([0.5, 0.2, -0.3], [0.4, -0.6, 0.5])],
        ..small([25, 22, 17], true)
    };
    let bytes = scan.file();
    let run = |threads: usize| {
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .build()
            .unwrap();
        let files = pool
            .install(|| {
                series::run(
                    vec![("phantom.nii".into(), bytes.clone())],
                    scan.encodings.clone(),
                    Axes::File,
                    &Options::default(),
                    true,
                    &mut |_| {},
                )
            })
            .unwrap();
        [
            files.field,
            files.fieldcoef,
            files.corrected,
            files.corrected_mean,
            files.movpar.into_bytes(),
        ]
    };
    assert!(run(1) == run(4));
}

#[test]
fn fsl_vectors_count_x_from_the_other_end_of_a_positive_affine() {
    let scan = small([24, 20, 16], true);
    let run = |sign: f64, axes: Axes| {
        let mut encodings = scan.encodings.clone();
        for e in &mut encodings {
            e.direction[0] *= sign;
        }
        series::run(
            vec![("phantom.nii".into(), scan.file())],
            encodings,
            axes,
            &quick(9.0),
            false,
            &mut |_| {},
        )
        .unwrap()
        .field
    };
    let expected = run(1.0, Axes::File);
    assert!(run(-1.0, Axes::Fsl) == expected);
    assert!(run(1.0, Axes::Fsl) != expected);
}

#[test]
fn separate_files_are_joined_and_bad_input_is_refused() {
    let scan = small([24, 20, 16], false);
    let whole = scan.file();
    let volume = 4 * 24 * 20 * 16;
    let single = |m: usize| {
        let mut bytes = whole[..352].to_vec();
        bytes[40..42].copy_from_slice(&3i16.to_le_bytes());
        bytes[48..50].copy_from_slice(&1i16.to_le_bytes());
        bytes.extend_from_slice(&whole[352 + m * volume..][..volume]);
        bytes
    };
    let run = |files: Vec<Vec<u8>>, encodings: &[Encoding]| {
        let images = files.into_iter().map(|f| ("part.nii".into(), f)).collect();
        series::run(
            images,
            encodings.to_vec(),
            Axes::File,
            &quick(9.0),
            false,
            &mut |_| {},
        )
        .map(|files| files.field)
    };
    let joined = run(vec![single(0), single(1)], &scan.encodings).unwrap();
    assert!(joined == run(vec![whole.clone()], &scan.encodings).unwrap());

    let refuse = |files, encodings: &[Encoding], text: &str| {
        let error = run(files, encodings).unwrap_err();
        assert!(error.contains(text), "{error}");
    };
    refuse(vec![single(0)], &scan.encodings[..1], "two volumes");
    refuse(vec![whole.clone()], &scan.encodings[..1], "phase encodings");
    let same = [scan.encodings[0]; 2];
    refuse(vec![whole.clone()], &same, "same phase encoding");
    let other = small([25, 20, 16], false).file();
    refuse(vec![whole.clone(), other], &scan.encodings, "grid");
    let mut empty = whole;
    empty[352..].fill(0);
    refuse(vec![empty], &scan.encodings, "positive");
}

#[test]
fn the_rotation_is_about_the_centre_of_the_grid() {
    // `check` compares movpar with poses applied about the centre; this pins the order.
    let m = pose([1.0, 0.0, 0.0], [0.0, 0.0, 90.0]);
    let p = rigid::apply(&m.matrix(), [1.0, 0.0, 0.0]);
    assert!((p[1] - 1.0).abs() < 1e-12);
}

#[test]
fn wrong_volume_length_is_refused() {
    let input = dwi_pepolar::Input {
        volumes: vec![vec![1.0; 10], vec![1.0; 64]],
        dims: [4, 4, 4],
        voxel_size: [2.0, 2.0, 2.0],
        flip_x: false,
        encodings: vec![
            Encoding {
                direction: [0.0, -1.0, 0.0],
                readout_time: 0.05,
            },
            Encoding {
                direction: [0.0, 1.0, 0.0],
                readout_time: 0.05,
            },
        ],
    };
    let err = dwi_pepolar::estimate(input, &quick(6.0), &mut |_| {})
        .err()
        .expect("wrong volume length must be refused");
    assert!(err.contains("Volume 1 has 10 voxels, expected 64"), "{err}");
}

#[test]
fn replicated_pair_matches_two_volume_pair() {
    let scan = small([24, 20, 16], false);
    let pair = nifti::decode(scan.run(&quick(8.0)).field, "field")
        .unwrap()
        .data;
    let replicated = Scan {
        encodings: vec![
            scan.encodings[0],
            scan.encodings[0],
            scan.encodings[1],
            scan.encodings[1],
        ],
        motion: vec![Rigid::default(); 4],
        ..scan
    };
    let quad = nifti::decode(replicated.run(&quick(8.0)).field, "field")
        .unwrap()
        .data;
    let max_diff = pair
        .iter()
        .zip(&quad)
        .map(|(a, b)| (a - b).abs())
        .fold(0.0f32, f32::max);
    assert!(
        max_diff < 0.1,
        "replicated pair diverged from two-volume pair by {max_diff} Hz"
    );
}

/// A distorted b0 and an undistorted one (readout time 0), as Synb0-DisCo's synthetic b0: the
/// field is all in the first, and the second only moved.
fn synthetic_target(direction: &str) -> Scan {
    Scan {
        dims: [44, 48, 30],
        size: [2.5, 2.5, 2.5],
        positive: false,
        encodings: vec![encoding(direction, 0.06), encoding(direction, 0.0)],
        motion: vec![Rigid::default(), pose([0.6, -0.8, 0.5], [1.2, -0.7, 0.9])],
    }
}

#[test]
fn recovers_the_field_against_an_undistorted_target() {
    for direction in ["j-", "j"] {
        synthetic_target(direction).check();
    }
}

#[test]
fn recovers_the_field_against_an_undistorted_target_with_the_synb0_schedule() {
    let options = Options {
        schedule: dwi_pepolar::synb0_schedule(),
        ..Options::default()
    };
    synthetic_target("j-").check_with(&options);
}

#[test]
fn schedules_are_parsed_and_bad_steps_refused() {
    use dwi_pepolar::{default_schedule, parse_schedule};
    assert_eq!(parse_schedule("default").unwrap(), default_schedule());
    let steps = parse_schedule("20:8:2v:4:1, 4:0:2:1:0").unwrap();
    assert_eq!(steps[0].sampling, Sampling::Voxels(2));
    assert!(steps[0].motion);
    assert_eq!(steps[1].sampling, Sampling::Mm(2.0));
    assert!(!steps[1].motion);
    assert!(parse_schedule("").unwrap_err().contains("empty"));
    assert!(parse_schedule("   ").unwrap_err().contains("empty"));
    for bad in [
        "20:8:2v:4",
        "20:8:0v:4:1",
        "20:8:2:-1:1",
        "20:-1:2v:4:1",
        "20:inf:2v:4:1",
        "20:8:inf:4:1",
        "50:8:2:1:1",
        "20:8:2:1:2",
    ] {
        assert!(parse_schedule(bad).is_err(), "{bad}");
    }
}

#[test]
fn invalid_readout_times_are_refused() {
    let scan = small([24, 20, 16], false);
    let file = scan.file();
    let run = |encodings: Vec<Encoding>| {
        series::run(
            vec![("phantom.nii".into(), file.clone())],
            encodings,
            Axes::File,
            &quick(9.0),
            false,
            &mut |_| {},
        )
        .err()
        .unwrap()
    };
    let error = run(vec![encoding("i", 0.05), encoding("i-", -0.05)]);
    assert!(error.contains("negative"), "{error}");
    let error = run(vec![encoding("i", 0.05), encoding("i-", f64::NAN)]);
    assert!(error.contains("not finite"), "{error}");
    let error = run(vec![encoding("i", 0.05), encoding("i-", f64::INFINITY)]);
    assert!(error.contains("not finite"), "{error}");
    let error = run(vec![encoding("i", 0.0), encoding("i-", 0.0)]);
    assert!(error.contains("same phase encoding"), "{error}");
}
