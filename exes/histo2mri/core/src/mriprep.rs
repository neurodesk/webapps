//! histo2mri v0.2.0 `mriprep`: the optional preparation of a raw T1w MRI, without N4 and
//! SynthSeg themselves (the host runs ANTs N4 and SynthSeg 2.0 between these steps).
//!
//! 1. [`prepare_n4_inputs`]: the raw T1w as float32, shifted to be non-negative when it has
//!    negative values, and its Otsu foreground mask (`sitk.OtsuThreshold(shifted, 0, 1, 200)`),
//!    both as NIfTI for `N4BiasFieldCorrection -x`.
//! 2. [`apply_bias`]: the N4-corrected T1w, `shifted / bias` in float32 over the whole image, as
//!    `mriprep.n4_correct` divides by `exp(log bias)`.
//! 3. [`finish_mri_preprocess`]: SynthSeg's 1 mm labels to the T1w grid by nearest neighbour,
//!    the brain mask (every label but [`EXCLUDE_LABELS`], 3D binary closing with the 6-connected
//!    structuring element), masking, the crop around the mask plus a margin and, for anisotropic
//!    voxels only, isotropic resampling to the smallest spacing.
//!
//! Every geometry operation follows the SimpleITK call it reproduces (`sitk.Resample`,
//! `sitk.RegionOfInterest`), and the closing follows `scipy.ndimage.binary_closing`, whose
//! erosion treats voxels beyond the field of view as background.

use serde::Serialize;

use crate::geometry::Geometry;
use crate::nifti::{Volume, maybe_gunzip, read_nifti};
use crate::{Result, bail};

/// The histo2mri release whose `mriprep` this module reproduces.
pub const MRIPREP_REFERENCE_VERSION: &str = "0.2.0";

/// SynthSeg labels left out of the brain mask: background, the lateral ventricles (4, 43), the
/// inferior lateral ventricles (5, 44), the third ventricle (14), CSF (24) and the choroid plexus
/// (31, 63). The fourth ventricle (15) is kept.
pub const EXCLUDE_LABELS: [i32; 9] = [0, 4, 5, 14, 24, 31, 43, 44, 63];
pub const CROP_MARGIN_MM: f64 = 5.0;
pub const ANISO_RATIO_THRESHOLD: f64 = 1.05;
pub const OTSU_BINS: usize = 200;
pub const N4_SHRINK: u32 = 4;
pub const N4_ITERATIONS: [u32; 4] = [50, 50, 50, 50];
pub const N4_CONVERGENCE: f64 = 1e-6;
/// Error when nothing of the brain is left (the reference's message).
pub const EMPTY_MASK: &str = "the brain mask is empty after SynthSeg and closing";

// ---------------------------------------------------------------- NIfTI header checks

/// The NIfTI-1 fields that place the volume, read without the voxel data.
#[derive(Debug, Clone, Serialize)]
pub struct HeaderInfo {
    pub size: [usize; 3],
    pub pixdim: [f64; 3],
    pub datatype: i16,
    pub qform_code: i16,
    pub sform_code: i16,
    /// Largest difference between the qform and sform affines (mm), when both are set.
    pub xform_difference_mm: Option<f64>,
}

struct RawHeader {
    dims: [i16; 8],
    datatype: i16,
    pixdim: [f64; 8],
    qform_code: i16,
    sform_code: i16,
    quatern: [f64; 3],
    qoffset: [f64; 3],
    srow: [f64; 12],
}

fn raw_header(b: &[u8]) -> Result<RawHeader> {
    if b.len() < 348 {
        bail!("Not a NIfTI file");
    }
    let sizeof_hdr = i32::from_le_bytes([b[0], b[1], b[2], b[3]]);
    let swap = if sizeof_hdr == 348 {
        false
    } else if sizeof_hdr.swap_bytes() == 348 {
        true
    } else {
        bail!("Not a NIfTI-1 file (NIfTI-2 is not supported)");
    };
    let i16_at = |at: usize| {
        let v = [b[at], b[at + 1]];
        if swap {
            i16::from_be_bytes(v)
        } else {
            i16::from_le_bytes(v)
        }
    };
    let f32_at = |at: usize| {
        let v = [b[at], b[at + 1], b[at + 2], b[at + 3]];
        (if swap {
            f32::from_be_bytes(v)
        } else {
            f32::from_le_bytes(v)
        }) as f64
    };
    let mut dims = [0i16; 8];
    for (k, d) in dims.iter_mut().enumerate() {
        *d = i16_at(40 + 2 * k);
    }
    let mut pixdim = [0.0; 8];
    for (k, p) in pixdim.iter_mut().enumerate() {
        *p = f32_at(76 + 4 * k);
    }
    let mut srow = [0.0; 12];
    for (k, s) in srow.iter_mut().enumerate() {
        *s = f32_at(280 + 4 * k);
    }
    Ok(RawHeader {
        dims,
        datatype: i16_at(70),
        pixdim,
        qform_code: i16_at(252),
        sform_code: i16_at(254),
        quatern: [f32_at(256), f32_at(260), f32_at(264)],
        qoffset: [f32_at(268), f32_at(272), f32_at(276)],
        srow,
    })
}

/// The qform affine (RAS, 3x4 row-major), as `nifti_quatern_to_mat44`.
fn qform_affine(h: &RawHeader) -> [f64; 12] {
    let [b, c, d] = h.quatern;
    let mut a = 1.0 - (b * b + c * c + d * d);
    let (b, c, d) = if a < 1e-7 {
        let n = (b * b + c * c + d * d).sqrt();
        a = 0.0;
        (b / n, c / n, d / n)
    } else {
        a = a.sqrt();
        (b, c, d)
    };
    let qfac = if h.pixdim[0] < 0.0 { -1.0 } else { 1.0 };
    let (xd, yd, zd) = (
        if h.pixdim[1] > 0.0 { h.pixdim[1] } else { 1.0 },
        if h.pixdim[2] > 0.0 { h.pixdim[2] } else { 1.0 },
        if h.pixdim[3] > 0.0 {
            h.pixdim[3] * qfac
        } else {
            qfac
        },
    );
    let r = [
        [
            a * a + b * b - c * c - d * d,
            2.0 * (b * c - a * d),
            2.0 * (b * d + a * c),
        ],
        [
            2.0 * (b * c + a * d),
            a * a + c * c - b * b - d * d,
            2.0 * (c * d - a * b),
        ],
        [
            2.0 * (b * d - a * c),
            2.0 * (c * d + a * b),
            a * a + d * d - c * c - b * b,
        ],
    ];
    let mut m = [0.0; 12];
    for i in 0..3 {
        m[4 * i] = r[i][0] * xd;
        m[4 * i + 1] = r[i][1] * yd;
        m[4 * i + 2] = r[i][2] * zd;
        m[4 * i + 3] = h.qoffset[i];
    }
    m
}

/// Validate a raw T1w header: one 3D volume, and qform and sform that agree when both are set
/// (a browser has no basis to choose between two different placements of the head).
pub fn inspect_header(bytes: &[u8]) -> Result<HeaderInfo> {
    let b = maybe_gunzip(bytes)?;
    let h = raw_header(&b)?;
    let ndim = h.dims[0];
    if !(3..=4).contains(&ndim) || (ndim == 4 && h.dims[4] > 1) {
        bail!("Expected a 3D T1w volume, got {ndim} dimensions");
    }
    let size = [h.dims[1], h.dims[2], h.dims[3]];
    if size.iter().any(|&n| n < 1) {
        bail!("The NIfTI header has an empty dimension: {size:?}");
    }
    let pixdim = [h.pixdim[1].abs(), h.pixdim[2].abs(), h.pixdim[3].abs()];
    if pixdim.iter().any(|p| !(p.is_finite() && *p > 0.0)) {
        bail!("The NIfTI header has no valid voxel size: {pixdim:?}");
    }
    let xform_difference_mm = if h.qform_code > 0 && h.sform_code > 0 {
        let q = qform_affine(&h);
        // Compare where each affine puts the volume's corners, in mm.
        let mut worst = 0.0f64;
        for corner in 0..8 {
            let idx = [
                if corner & 1 != 0 {
                    size[0] as f64 - 1.0
                } else {
                    0.0
                },
                if corner & 2 != 0 {
                    size[1] as f64 - 1.0
                } else {
                    0.0
                },
                if corner & 4 != 0 {
                    size[2] as f64 - 1.0
                } else {
                    0.0
                },
            ];
            for i in 0..3 {
                let pq = q[4 * i] * idx[0]
                    + q[4 * i + 1] * idx[1]
                    + q[4 * i + 2] * idx[2]
                    + q[4 * i + 3];
                let ps = h.srow[4 * i] * idx[0]
                    + h.srow[4 * i + 1] * idx[1]
                    + h.srow[4 * i + 2] * idx[2]
                    + h.srow[4 * i + 3];
                worst = worst.max((pq - ps).abs());
            }
        }
        Some(worst)
    } else {
        None
    };
    if let Some(diff) = xform_difference_mm {
        // A tenth of the smallest voxel: float32 quaternion round-off stays far below it.
        let tolerance = 0.1 * pixdim.iter().cloned().fold(f64::INFINITY, f64::min);
        if diff.is_nan() || diff > tolerance {
            bail!(
                "The NIfTI qform and sform place the volume differently (up to {diff:.3} mm apart); \
                 fix the header (e.g. make them equal) before preprocessing"
            );
        }
    }
    Ok(HeaderInfo {
        size: [size[0] as usize, size[1] as usize, size[2] as usize],
        pixdim,
        datatype: h.datatype,
        qform_code: h.qform_code,
        sform_code: h.sform_code,
        xform_difference_mm,
    })
}

// ---------------------------------------------------------------- NIfTI writing

/// Voxel data of a NIfTI file written by [`write_nifti`].
pub enum NiftiData<'a> {
    F32(&'a [f32]),
    U8(&'a [u8]),
}

/// The quaternion of a rotation matrix (`nifti_mat44_to_quatern`), and qfac.
fn quaternion(r: [[f64; 3]; 3]) -> ([f64; 3], f64) {
    let mut r = r;
    let det = r[0][0] * (r[1][1] * r[2][2] - r[1][2] * r[2][1])
        - r[0][1] * (r[1][0] * r[2][2] - r[1][2] * r[2][0])
        + r[0][2] * (r[1][0] * r[2][1] - r[1][1] * r[2][0]);
    let qfac = if det > 0.0 { 1.0 } else { -1.0 };
    if qfac < 0.0 {
        for row in r.iter_mut() {
            row[2] = -row[2];
        }
    }
    let (r11, r12, r13) = (r[0][0], r[0][1], r[0][2]);
    let (r21, r22, r23) = (r[1][0], r[1][1], r[1][2]);
    let (r31, r32, r33) = (r[2][0], r[2][1], r[2][2]);
    let trace = r11 + r22 + r33 + 1.0;
    let a: f64;
    let (mut b, mut c, mut d): (f64, f64, f64);
    if trace > 0.5 {
        a = 0.5 * trace.sqrt();
        b = 0.25 * (r32 - r23) / a;
        c = 0.25 * (r13 - r31) / a;
        d = 0.25 * (r21 - r12) / a;
    } else {
        let xd = 1.0 + r11 - (r22 + r33);
        let yd = 1.0 + r22 - (r11 + r33);
        let zd = 1.0 + r33 - (r11 + r22);
        if xd > 1.0 {
            b = 0.5 * xd.sqrt();
            c = 0.25 * (r12 + r21) / b;
            d = 0.25 * (r13 + r31) / b;
            a = 0.25 * (r32 - r23) / b;
        } else if yd > 1.0 {
            c = 0.5 * yd.sqrt();
            b = 0.25 * (r12 + r21) / c;
            d = 0.25 * (r23 + r32) / c;
            a = 0.25 * (r13 - r31) / c;
        } else {
            d = 0.5 * zd.sqrt();
            b = 0.25 * (r13 + r31) / d;
            c = 0.25 * (r23 + r32) / d;
            a = 0.25 * (r21 - r12) / d;
        }
        if a < 0.0 {
            b = -b;
            c = -c;
            d = -d;
        }
    }
    ([b, c, d], qfac)
}

/// An uncompressed NIfTI-1 file of a 3D volume whose qform and sform (both code 1, scanner)
/// hold `geometry`, as `sitk.WriteImage` writes it: RAS = diag(-1, -1, 1) * LPS.
pub fn write_nifti(geometry: &Geometry, data: NiftiData<'_>) -> Vec<u8> {
    let [nx, ny, nz] = geometry.size;
    let (datatype, bitpix, payload): (i16, i16, usize) = match data {
        NiftiData::F32(v) => (16, 32, v.len() * 4),
        NiftiData::U8(v) => (2, 8, v.len()),
    };
    let mut h = vec![0u8; 352];
    let put_i16 = |h: &mut [u8], at: usize, v: i16| h[at..at + 2].copy_from_slice(&v.to_le_bytes());
    let put_f32 =
        |h: &mut [u8], at: usize, v: f64| h[at..at + 4].copy_from_slice(&(v as f32).to_le_bytes());
    h[0..4].copy_from_slice(&348i32.to_le_bytes());
    for (k, v) in [3, nx as i16, ny as i16, nz as i16, 1, 1, 1, 1]
        .iter()
        .enumerate()
    {
        put_i16(&mut h, 40 + 2 * k, *v);
    }
    put_i16(&mut h, 70, datatype);
    put_i16(&mut h, 72, bitpix);
    let lps = [-1.0, -1.0, 1.0];
    let mut rot = [[0.0; 3]; 3];
    for i in 0..3 {
        for j in 0..3 {
            rot[i][j] = lps[i] * geometry.direction[3 * i + j];
        }
    }
    let (quat, qfac) = quaternion(rot);
    put_f32(&mut h, 76, qfac);
    for (k, &sp) in geometry.spacing.iter().enumerate() {
        put_f32(&mut h, 80 + 4 * k, sp);
    }
    for k in 4..8 {
        put_f32(&mut h, 76 + 4 * k, 1.0);
    }
    put_f32(&mut h, 108, 352.0);
    put_f32(&mut h, 112, 1.0);
    put_f32(&mut h, 116, 0.0);
    h[123] = 2 | 8; // mm, s
    let descrip = b"histo2mri mriprep";
    h[148..148 + descrip.len()].copy_from_slice(descrip);
    put_i16(&mut h, 252, 1);
    put_i16(&mut h, 254, 1);
    for (k, &q) in quat.iter().enumerate() {
        put_f32(&mut h, 256 + 4 * k, q);
    }
    let offset = [
        lps[0] * geometry.origin[0],
        lps[1] * geometry.origin[1],
        geometry.origin[2],
    ];
    for (k, &o) in offset.iter().enumerate() {
        put_f32(&mut h, 268 + 4 * k, o);
    }
    for i in 0..3 {
        for j in 0..3 {
            put_f32(
                &mut h,
                280 + 16 * i + 4 * j,
                rot[i][j] * geometry.spacing[j],
            );
        }
        put_f32(&mut h, 280 + 16 * i + 12, offset[i]);
    }
    h[344..348].copy_from_slice(b"n+1\0");
    h.reserve(payload);
    match data {
        NiftiData::F32(v) => {
            for x in v {
                h.extend_from_slice(&x.to_le_bytes());
            }
        }
        NiftiData::U8(v) => h.extend_from_slice(v),
    }
    h
}

// ---------------------------------------------------------------- Otsu (ITK)

/// `itk::OtsuThresholdCalculator` (one threshold, bin maximum returned) on the histogram that
/// `itk::HistogramThresholdImageFilter` builds: `bins` equal bins from the image minimum to its
/// maximum widened by (max - min) / bins / 100 (`ImageToHistogramFilter`'s marginal scale).
pub fn otsu_threshold(data: &[f32], bins: usize) -> f64 {
    let (mut lo, mut hi) = (f32::INFINITY, f32::NEG_INFINITY);
    for &v in data {
        if v < lo {
            lo = v;
        }
        if v > hi {
            hi = v;
        }
    }
    if !(lo.is_finite() && hi.is_finite()) || bins < 2 {
        return lo as f64;
    }
    // The histogram of a float image measures in float: ApplyMarginalScale computes the margin in
    // float, and Histogram::Initialize the interval and every bin edge.
    let nb = bins as f32;
    let margin = ((hi - lo) / nb / 100.0) as f64;
    let upper = (hi as f64 + margin) as f32;
    let interval = (upper - lo) / nb;
    let mins: Vec<f32> = (0..bins).map(|j| lo + j as f32 * interval).collect();
    let mut maxs: Vec<f32> = (0..bins)
        .map(|j| lo + (j as f32 + 1.0) * interval)
        .collect();
    maxs[bins - 1] = upper;
    let mut freq = vec![0f64; bins];
    for &v in data {
        if v < mins[0] || v >= maxs[bins - 1] {
            continue;
        }
        // Histogram::GetIndex: the bin with min <= v < max (binary search on the edges).
        let mut b = (((v - lo) / interval) as usize).min(bins - 1);
        while b > 0 && v < mins[b] {
            b -= 1;
        }
        while b + 1 < bins && v >= maxs[b] {
            b += 1;
        }
        freq[b] += 1.0;
    }
    let meas: Vec<f64> = (0..bins)
        .map(|j| ((mins[j] + maxs[j]) / 2.0) as f64)
        .collect();
    let total: f64 = freq.iter().sum();
    let mut global_mean = 0.0;
    for j in 0..bins {
        global_mean += meas[j] * freq[j];
    }
    global_mean /= total;
    // OtsuMultipleThresholdsCalculator with one threshold.
    let mut idx = 0usize;
    let mut f0 = freq[0];
    let mut m0 = if f0 > 0.0 { meas[0] } else { 0.0 };
    let class_last = |f0: f64, m0: f64| {
        let f1 = total - f0;
        let m1 = if f1 > 0.0 {
            (global_mean * total - m0 * f0) / f1
        } else {
            0.0
        };
        (f1, m1)
    };
    let var = |f0: f64, m0: f64, f1: f64, m1: f64| {
        (f0 * (m0 - global_mean) * (m0 - global_mean)
            + f1 * (m1 - global_mean) * (m1 - global_mean))
            / total
    };
    let (f1, m1) = class_last(f0, m0);
    let mut best = var(f0, m0, f1, m1);
    let mut best_idx = 0usize;
    while idx < bins - 2 {
        idx += 1;
        let fnew = f0 + freq[idx];
        m0 = if fnew > 0.0 {
            (m0 * f0 + meas[idx] * freq[idx]) / fnew
        } else {
            0.0
        };
        f0 = fnew;
        let (f1, m1) = class_last(f0, m0);
        let v = var(f0, m0, f1, m1);
        if v > best {
            best = v;
            best_idx = idx;
        }
    }
    maxs[best_idx] as f64
}

/// `sitk.OtsuThreshold(img, 0, 1, bins)`: 0 at or below the threshold (cast to float), else 1.
pub fn otsu_mask(data: &[f32], threshold: f64) -> Vec<u8> {
    let t = threshold as f32;
    data.iter().map(|&v| u8::from(v > t)).collect()
}

// ---------------------------------------------------------------- Step 1: N4 inputs

#[derive(Debug, Clone, Serialize)]
pub struct N4Inputs {
    /// Uncompressed float32 NIfTI of the (shifted) raw T1w: N4's `-i`.
    #[serde(skip)]
    pub image: Vec<u8>,
    /// Uncompressed uint8 NIfTI of the Otsu foreground mask: N4's `-x`.
    #[serde(skip)]
    pub mask: Vec<u8>,
    pub header: HeaderInfo,
    pub raw_size: [usize; 3],
    pub raw_spacing_mm: [f64; 3],
    pub raw_min: f64,
    pub raw_max: f64,
    /// Added to every voxel (`-min` when the raw volume has negative values, else 0).
    pub shift: f64,
    pub otsu_threshold: f64,
    pub otsu_foreground_voxels: usize,
}

/// Step 1 of `mriprep.n4_correct`: read the raw T1w as float32, shift it to non-negative values
/// when needed (`sitk.ShiftScale`) and make its Otsu foreground mask.
pub fn prepare_n4_inputs(raw: &[u8]) -> Result<N4Inputs> {
    let header = inspect_header(raw)?;
    let mut vol = read_nifti(raw)?;
    let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
    for &v in &vol.data {
        if !v.is_finite() {
            bail!("The raw T1w holds NaN or infinite voxels; N4 cannot correct it");
        }
        lo = lo.min(v as f64);
        hi = hi.max(v as f64);
    }
    let shift = if lo < 0.0 { -lo } else { 0.0 };
    if shift > 0.0 {
        for v in vol.data.iter_mut() {
            *v = ((*v as f64 + shift) * 1.0) as f32;
        }
    }
    let threshold = otsu_threshold(&vol.data, OTSU_BINS);
    let mask = otsu_mask(&vol.data, threshold);
    let fg = mask.iter().filter(|&&m| m != 0).count();
    if fg == 0 {
        bail!("The Otsu foreground mask of the raw T1w is empty");
    }
    Ok(N4Inputs {
        image: write_nifti(&vol.geometry, NiftiData::F32(&vol.data)),
        mask: write_nifti(&vol.geometry, NiftiData::U8(&mask)),
        header,
        raw_size: vol.geometry.size,
        raw_spacing_mm: vol.geometry.spacing,
        raw_min: lo,
        raw_max: hi,
        shift,
        otsu_threshold: threshold,
        otsu_foreground_voxels: fg,
    })
}

// ---------------------------------------------------------------- Step 2: bias division

fn same_grid(a: &Geometry, b: &Geometry) -> bool {
    let close = |x: &[f64], y: &[f64], tol: f64| x.iter().zip(y).all(|(p, q)| (p - q).abs() <= tol);
    a.size == b.size
        && close(&a.spacing, &b.spacing, 1e-4)
        && close(&a.origin, &b.origin, 1e-3)
        && close(&a.direction, &b.direction, 1e-4)
}

/// The N4-corrected T1w: `image / bias` in float32 over every voxel (SimpleITK's
/// `shifted / sitk.Exp(log_bias)`), as an uncompressed float32 NIfTI on the image's grid.
pub fn apply_bias(image: &[u8], bias: &[u8]) -> Result<Vec<u8>> {
    let img = read_nifti(image)?;
    let field = read_nifti(bias)?;
    if !same_grid(&img.geometry, &field.geometry) {
        bail!("The N4 bias field is not on the grid of the T1w");
    }
    let mut out = img.data;
    for (v, &b) in out.iter_mut().zip(&field.data) {
        *v = if b != 0.0 { *v / b } else { f32::MAX };
    }
    Ok(write_nifti(&img.geometry, NiftiData::F32(&out)))
}

// ---------------------------------------------------------------- Step 3: geometry and mask

/// `Math::RoundHalfIntegerUp`.
fn round_half_up(x: f64) -> i64 {
    (x + 0.5).floor() as i64
}

/// Python's `round` (half to even) for sizes.
fn round_half_even(x: f64) -> f64 {
    let r = x.round();
    if (x - x.trunc()).abs() == 0.5 {
        2.0 * (x / 2.0).round()
    } else {
        r
    }
}

/// The 3x3 inverse of direction * diag(spacing) (ITK's PhysicalPointToIndex matrix).
fn physical_to_index(g: &Geometry) -> Result<[f64; 9]> {
    let mut m = [0.0; 9];
    for i in 0..3 {
        for j in 0..3 {
            m[3 * i + j] = g.direction[3 * i + j] * g.spacing[j];
        }
    }
    let det = m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6])
        + m[2] * (m[3] * m[7] - m[4] * m[6]);
    if det.is_nan() || det.abs() <= 1e-12 {
        bail!("The image direction matrix is singular");
    }
    let inv = [
        (m[4] * m[8] - m[5] * m[7]) / det,
        (m[2] * m[7] - m[1] * m[8]) / det,
        (m[1] * m[5] - m[2] * m[4]) / det,
        (m[5] * m[6] - m[3] * m[8]) / det,
        (m[0] * m[8] - m[2] * m[6]) / det,
        (m[2] * m[3] - m[0] * m[5]) / det,
        (m[3] * m[7] - m[4] * m[6]) / det,
        (m[1] * m[6] - m[0] * m[7]) / det,
        (m[0] * m[4] - m[1] * m[3]) / det,
    ];
    Ok(inv)
}

/// For each voxel of `out` (x fastest), the continuous index of its centre in `input`.
fn for_each_continuous_index(
    out: &Geometry,
    input: &Geometry,
    mut f: impl FnMut(usize, [f64; 3]),
) -> Result<()> {
    let inv = physical_to_index(input)?;
    let to_index = |p: [f64; 3]| {
        let d = [
            p[0] - input.origin[0],
            p[1] - input.origin[1],
            p[2] - input.origin[2],
        ];
        [
            inv[0] * d[0] + inv[1] * d[1] + inv[2] * d[2],
            inv[3] * d[0] + inv[4] * d[1] + inv[5] * d[2],
            inv[6] * d[0] + inv[7] * d[1] + inv[8] * d[2],
        ]
    };
    let [nx, ny, nz] = out.size;
    let mut at = 0usize;
    for k in 0..nz {
        for j in 0..ny {
            for i in 0..nx {
                let c = to_index(out.index_to_physical([i as f64, j as f64, k as f64]));
                f(at, c);
                at += 1;
            }
        }
    }
    Ok(())
}

/// `sitk.Resample(img, reference, Transform(), sitkNearestNeighbor, 0)` of a uint8 volume:
/// the nearest voxel (`RoundHalfIntegerUp`) inside the buffer [-0.5, N - 0.5), else 0.
pub fn resample_nearest(input: &Geometry, data: &[u8], out: &Geometry) -> Result<Vec<u8>> {
    let [nx, ny, nz] = input.size;
    let mut res = vec![0u8; out.size.iter().product()];
    for_each_continuous_index(out, input, |at, c| {
        let inside = (0..3).all(|a| c[a] >= -0.5 && c[a] < input.size[a] as f64 - 0.5);
        if inside {
            let (i, j, k) = (
                round_half_up(c[0]),
                round_half_up(c[1]),
                round_half_up(c[2]),
            );
            let clamp = |v: i64, n: usize| v.clamp(0, n as i64 - 1) as usize;
            res[at] = data[clamp(i, nx) + nx * (clamp(j, ny) + ny * clamp(k, nz))];
        }
    })?;
    Ok(res)
}

/// `sitk.Resample(..., sitkLinear, 0)` of a float32 volume (`LinearInterpolateImageFunction` in
/// double, neighbours past the last voxel taken as the last voxel), 0 outside [-0.5, N - 0.5).
pub fn resample_linear(input: &Geometry, data: &[f32], out: &Geometry) -> Result<Vec<f32>> {
    let [nx, ny, nz] = input.size;
    let mut res = vec![0f32; out.size.iter().product()];
    let at = |i: usize, j: usize, k: usize| data[i + nx * (j + ny * k)] as f64;
    for_each_continuous_index(out, input, |o, c| {
        if !(0..3).all(|a| c[a] >= -0.5 && c[a] < input.size[a] as f64 - 0.5) {
            return;
        }
        let mut base = [0usize; 3];
        let mut next = [0usize; 3];
        let mut dist = [0f64; 3];
        for a in 0..3 {
            let n = input.size[a] as i64;
            let b = (c[a].floor() as i64).max(0);
            base[a] = b as usize;
            next[a] = (b + 1).min(n - 1) as usize;
            dist[a] = (c[a] - b as f64).max(0.0);
        }
        let lerp = |x: f64, y: f64, d: f64| x + (y - x) * d;
        let (b0, b1, b2) = (base[0], base[1], base[2]);
        let (n0, n1, n2) = (next[0], next[1], next[2]);
        let vx00 = lerp(at(b0, b1, b2), at(n0, b1, b2), dist[0]);
        let vx10 = lerp(at(b0, n1, b2), at(n0, n1, b2), dist[0]);
        let vx01 = lerp(at(b0, b1, n2), at(n0, b1, n2), dist[0]);
        let vx11 = lerp(at(b0, n1, n2), at(n0, n1, n2), dist[0]);
        let vxy0 = lerp(vx00, vx10, dist[1]);
        let vxy1 = lerp(vx01, vx11, dist[1]);
        res[o] = lerp(vxy0, vxy1, dist[2]) as f32;
    })?;
    let _ = nz;
    Ok(res)
}

/// 1 where the label is not one of [`EXCLUDE_LABELS`].
pub fn keep_labels(labels: &[f32]) -> Vec<u8> {
    labels
        .iter()
        .map(|&l| u8::from(!EXCLUDE_LABELS.contains(&(l.round() as i32))))
        .collect()
}

/// `scipy.ndimage.binary_closing(mask, structure=generate_binary_structure(3, 1))`: a dilation
/// and then an erosion with the 6-connected cross, both with `border_value=0`, so the erosion
/// removes every mask voxel on the faces of the field of view.
pub fn binary_closing_6(mask: &[u8], size: [usize; 3]) -> Vec<u8> {
    let [nx, ny, nz] = size;
    let sx = 1;
    let sy = nx;
    let sz = nx * ny;
    let mut dil = vec![0u8; mask.len()];
    for k in 0..nz {
        for j in 0..ny {
            for i in 0..nx {
                let v = i + nx * (j + ny * k);
                let on = mask[v] != 0
                    || (i > 0 && mask[v - sx] != 0)
                    || (i + 1 < nx && mask[v + sx] != 0)
                    || (j > 0 && mask[v - sy] != 0)
                    || (j + 1 < ny && mask[v + sy] != 0)
                    || (k > 0 && mask[v - sz] != 0)
                    || (k + 1 < nz && mask[v + sz] != 0);
                dil[v] = u8::from(on);
            }
        }
    }
    let mut out = vec![0u8; mask.len()];
    for k in 0..nz {
        for j in 0..ny {
            for i in 0..nx {
                let v = i + nx * (j + ny * k);
                let on = dil[v] != 0
                    && i > 0
                    && dil[v - sx] != 0
                    && i + 1 < nx
                    && dil[v + sx] != 0
                    && j > 0
                    && dil[v - sy] != 0
                    && j + 1 < ny
                    && dil[v + sy] != 0
                    && k > 0
                    && dil[v - sz] != 0
                    && k + 1 < nz
                    && dil[v + sz] != 0;
                out[v] = u8::from(on);
            }
        }
    }
    out
}

/// `crop_around_mask`'s region: the mask's bounding box widened by ceil(margin / spacing) voxels
/// on each side, within the image. Returns (index, size) in (x, y, z).
pub fn crop_region(
    mask: &[u8],
    geometry: &Geometry,
    margin_mm: f64,
) -> Result<([usize; 3], [usize; 3])> {
    let [nx, ny, _] = geometry.size;
    let mut mins = [usize::MAX; 3];
    let mut maxs = [0usize; 3];
    let mut any = false;
    for (v, &m) in mask.iter().enumerate() {
        if m == 0 {
            continue;
        }
        any = true;
        let idx = [v % nx, (v / nx) % ny, v / (nx * ny)];
        for a in 0..3 {
            mins[a] = mins[a].min(idx[a]);
            maxs[a] = maxs[a].max(idx[a]);
        }
    }
    if !any {
        bail!("{EMPTY_MASK}");
    }
    let mut index = [0; 3];
    let mut size = [0; 3];
    for a in 0..3 {
        let pad = (margin_mm / geometry.spacing[a]).ceil() as usize;
        let lo = mins[a].saturating_sub(pad);
        let hi = (maxs[a] + pad).min(geometry.size[a] - 1);
        index[a] = lo;
        size[a] = hi - lo + 1;
    }
    Ok((index, size))
}

/// `sitk.RegionOfInterest`: the geometry of the region (origin at its first voxel).
pub fn region_geometry(geometry: &Geometry, index: [usize; 3], size: [usize; 3]) -> Geometry {
    Geometry {
        size,
        spacing: geometry.spacing,
        origin: geometry.index_to_physical([index[0] as f64, index[1] as f64, index[2] as f64]),
        direction: geometry.direction,
    }
}

fn extract<T: Copy>(data: &[T], size: [usize; 3], index: [usize; 3], region: [usize; 3]) -> Vec<T> {
    let [nx, ny, _] = size;
    let mut out = Vec::with_capacity(region.iter().product());
    for k in 0..region[2] {
        for j in 0..region[1] {
            let start = index[0] + nx * ((index[1] + j) + ny * (index[2] + k));
            out.extend_from_slice(&data[start..start + region[0]]);
        }
    }
    out
}

/// `resample_isotropic`'s output grid: `target_mm` voxels on the same origin and direction,
/// `max(1, round(size * spacing / target))` of them per axis (Python rounds half to even).
pub fn isotropic_geometry(geometry: &Geometry, target_mm: f64) -> Geometry {
    let mut size = [0; 3];
    for a in 0..3 {
        size[a] = (round_half_even(geometry.size[a] as f64 * geometry.spacing[a] / target_mm)
            as usize)
            .max(1);
    }
    Geometry {
        size,
        spacing: [target_mm; 3],
        origin: geometry.origin,
        direction: geometry.direction,
    }
}

/// Whether `resample_isotropic` runs: largest / smallest spacing > [`ANISO_RATIO_THRESHOLD`].
pub fn is_anisotropic(spacing: [f64; 3]) -> bool {
    let max = spacing.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
    let min = spacing.iter().cloned().fold(f64::INFINITY, f64::min);
    max / min > ANISO_RATIO_THRESHOLD
}

/// What `preprocess_file` records under `Measurements`, without the timings (the host adds them).
#[derive(Debug, Clone, Serialize)]
pub struct Measurements {
    pub raw_size: [usize; 3],
    pub raw_spacing_mm: [f64; 3],
    pub crop_index_xyz: [usize; 3],
    pub crop_size_xyz: [usize; 3],
    pub resampled_isotropic: bool,
    pub final_size: [usize; 3],
    pub final_spacing_mm: [f64; 3],
    pub brain_mask_cm3: f64,
}

/// The prepared T1w and brain mask (uncompressed NIfTI) and their measurements.
pub struct Finished {
    pub t1w: Vec<u8>,
    pub mask: Vec<u8>,
    pub measurements: Measurements,
    pub final_geometry: Geometry,
    /// Brain-mask voxels on the T1w grid after the closing.
    pub mask_voxels: usize,
}

/// Steps 3-6 of `preprocess_file` on the N4-corrected T1w and SynthSeg's labels.
pub fn finish_mri_preprocess(
    n4: &Volume,
    labels: &Volume,
    crop_margin_mm: f64,
) -> Result<Finished> {
    if !(crop_margin_mm >= 0.0 && crop_margin_mm.is_finite()) {
        bail!("crop margin must be >= 0 mm, got {crop_margin_mm}");
    }
    let g = &n4.geometry;
    let keep = keep_labels(&labels.data);
    let on_grid = resample_nearest(&labels.geometry, &keep, g)?;
    drop(keep);
    let mask = binary_closing_6(&on_grid, g.size);
    drop(on_grid);
    let mask_voxels = mask.iter().filter(|&&m| m != 0).count();
    let (index, size) = crop_region(&mask, g, crop_margin_mm)?;
    let crop_geom = region_geometry(g, index, size);
    let mask_crop = extract(&mask, g.size, index, size);
    let n4_crop = extract(&n4.data, g.size, index, size);
    drop(mask);
    let t1_crop: Vec<f32> = n4_crop
        .iter()
        .zip(&mask_crop)
        .map(|(&v, &m)| v * f32::from(m))
        .collect();
    drop(n4_crop);
    let resampled = is_anisotropic(crop_geom.spacing);
    let (final_geom, t1, mask_out) = if resampled {
        let target = crop_geom
            .spacing
            .iter()
            .cloned()
            .fold(f64::INFINITY, f64::min);
        let out = isotropic_geometry(&crop_geom, target);
        let t1 = resample_linear(&crop_geom, &t1_crop, &out)?;
        let m = resample_nearest(&crop_geom, &mask_crop, &out)?;
        (out, t1, m)
    } else {
        (crop_geom, t1_crop, mask_crop)
    };
    let native_mm3 = g.spacing[0] * g.spacing[1] * g.spacing[2];
    let cm3 = (mask_voxels as f64 * native_mm3 / 1000.0 * 1000.0).round() / 1000.0;
    let measurements = Measurements {
        raw_size: g.size,
        raw_spacing_mm: g.spacing,
        crop_index_xyz: index,
        crop_size_xyz: size,
        resampled_isotropic: resampled,
        final_size: final_geom.size,
        final_spacing_mm: final_geom.spacing,
        brain_mask_cm3: cm3,
    };
    Ok(Finished {
        t1w: write_nifti(&final_geom, NiftiData::F32(&t1)),
        mask: write_nifti(&final_geom, NiftiData::U8(&mask_out)),
        measurements,
        final_geometry: final_geom,
        mask_voxels,
    })
}

/// [`finish_mri_preprocess`] on NIfTI bytes (gzipped or not) of the N4 T1w and the labels.
pub fn finish_mri_preprocess_bytes(
    n4: &[u8],
    labels: &[u8],
    crop_margin_mm: f64,
) -> Result<Finished> {
    let n4 = read_nifti(n4)?;
    let labels = read_nifti(labels)?;
    finish_mri_preprocess(&n4, &labels, crop_margin_mm)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn geom(size: [usize; 3], spacing: [f64; 3]) -> Geometry {
        Geometry {
            size,
            spacing,
            origin: [0.0; 3],
            direction: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
        }
    }

    #[test]
    fn otsu_separates_two_classes_and_returns_a_bin_maximum() {
        let mut data = vec![10.0f32; 500];
        data.extend(vec![100.0f32; 500]);
        let t = otsu_threshold(&data, 200);
        assert!(t > 10.0 && t < 100.0, "{t}");
        // The first bin is the threshold bin: its maximum is min + (max' - min) / 200 in float.
        let upper = (100.0f64 + (90.0f32 / 200.0 / 100.0) as f64) as f32;
        assert_eq!(t, (10.0 + (upper - 10.0) / 200.0) as f64, "{t}");
        let mask = otsu_mask(&data, t);
        assert_eq!(mask.iter().filter(|&&m| m == 1).count(), 500);
        assert_eq!(mask[0], 0);
        assert_eq!(mask[999], 1);
    }

    #[test]
    fn otsu_threshold_on_three_levels_splits_at_the_widest_gap() {
        let mut data = vec![0.0f32; 300];
        data.extend(vec![20.0f32; 300]);
        data.extend(vec![200.0f32; 400]);
        let t = otsu_threshold(&data, 200);
        assert!(t > 20.0 && t < 200.0, "{t}");
    }

    #[test]
    fn label_exclusion_keeps_the_fourth_ventricle() {
        let labels: Vec<f32> = [0, 2, 4, 5, 14, 15, 24, 31, 41, 43, 44, 63, 17]
            .iter()
            .map(|&l| l as f32)
            .collect();
        assert_eq!(
            keep_labels(&labels),
            vec![0, 1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 1]
        );
    }

    #[test]
    fn closing_fills_a_hole_and_erodes_the_field_of_view_border() {
        let size = [7, 7, 7];
        let idx = |i: usize, j: usize, k: usize| i + 7 * (j + 7 * k);
        // A solid block from 1..=5 with a one-voxel hole in the centre.
        let mut mask = vec![0u8; 343];
        for k in 1..6 {
            for j in 1..6 {
                for i in 1..6 {
                    mask[idx(i, j, k)] = 1;
                }
            }
        }
        mask[idx(3, 3, 3)] = 0;
        let closed = binary_closing_6(&mask, size);
        assert_eq!(closed[idx(3, 3, 3)], 1, "hole filled");
        assert_eq!(closed, {
            let mut m = mask.clone();
            m[idx(3, 3, 3)] = 1;
            m
        });
        // A block touching the x = 0 face: scipy's border_value=0 erodes that face.
        let mut edge = vec![0u8; 343];
        for k in 1..6 {
            for j in 1..6 {
                for i in 0..4 {
                    edge[idx(i, j, k)] = 1;
                }
            }
        }
        let closed = binary_closing_6(&edge, size);
        assert_eq!(closed[idx(0, 3, 3)], 0, "FOV face eroded");
        assert_eq!(closed[idx(1, 3, 3)], 1);
        assert_eq!(closed[idx(3, 3, 3)], 1);
    }

    #[test]
    fn empty_mask_is_an_error_with_the_reference_message() {
        let g = geom([4, 4, 4], [1.0; 3]);
        let n4 = Volume {
            geometry: g.clone(),
            data: vec![1.0; 64],
        };
        let labels = Volume {
            geometry: g,
            data: vec![0.0; 64],
        };
        let err = finish_mri_preprocess(&n4, &labels, 5.0).err().unwrap();
        assert_eq!(err.0, EMPTY_MASK);
    }

    #[test]
    fn crop_pads_by_the_margin_in_voxels_and_moves_the_origin() {
        let g = Geometry {
            size: [20, 20, 20],
            spacing: [0.5, 1.0, 2.0],
            origin: [10.0, -5.0, 3.0],
            direction: [-1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0],
        };
        let mut mask = vec![0u8; 8000];
        mask[10 + 20 * (10 + 20 * 10)] = 1;
        mask[12 + 20 * (11 + 20 * 18)] = 1;
        let (index, size) = crop_region(&mask, &g, 5.0).unwrap();
        // pads: ceil(5 / 0.5) = 10, ceil(5 / 1) = 5, ceil(5 / 2) = 3; clamped to the image.
        assert_eq!(index, [0, 5, 7]);
        assert_eq!(size, [20, 12, 13]);
        let roi = region_geometry(&g, index, size);
        assert_eq!(roi.origin, [10.0, 0.0, 17.0]);
        assert_eq!(roi.spacing, g.spacing);
    }

    #[test]
    fn anisotropy_threshold_is_strictly_greater_than_1_05() {
        assert!(!is_anisotropic([1.0, 1.0, 1.05]));
        assert!(is_anisotropic([1.0, 1.0, 1.0501]));
        assert!(!is_anisotropic([0.4, 0.4, 0.4]));
        let g = geom([10, 10, 7], [1.0, 1.0, 1.5]);
        let out = isotropic_geometry(&g, 1.0);
        // 7 * 1.5 = 10.5 rounds half to even: 10.
        assert_eq!(out.size, [10, 10, 10]);
        assert_eq!(round_half_even(2.5), 2.0);
        assert_eq!(round_half_even(3.5), 4.0);
    }

    #[test]
    fn nearest_neighbour_on_an_oblique_grid_matches_physical_points() {
        // Input: 1 mm labels, rotated 90 degrees about z; output a 0.5 mm grid of the same box.
        let input = Geometry {
            size: [4, 4, 4],
            spacing: [1.0; 3],
            origin: [3.0, 0.0, 0.0],
            direction: [0.0, -1.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0],
        };
        let data: Vec<u8> = (0..64).map(|v| v as u8).collect();
        let out = geom([8, 8, 8], [0.5; 3]);
        let res = resample_nearest(&input, &data, &out).unwrap();
        // Output voxel (i, j, k) is at (0.5 i, 0.5 j, 0.5 k); input index of point p:
        // x_in = p_y, y_in = 3 - p_x, z_in = p_z, rounded half up.
        for k in 0..8 {
            for j in 0..8 {
                for i in 0..8 {
                    let p = [0.5 * i as f64, 0.5 * j as f64, 0.5 * k as f64];
                    let c = [p[1], 3.0 - p[0], p[2]];
                    let inside = c.iter().all(|&v| (-0.5..3.5).contains(&v));
                    let want = if inside {
                        let r = c.map(|v| (v + 0.5).floor() as usize);
                        data[r[0] + 4 * (r[1] + 4 * r[2])]
                    } else {
                        0
                    };
                    assert_eq!(res[i + 8 * (j + 8 * k)], want, "{i} {j} {k}");
                }
            }
        }
    }

    #[test]
    fn linear_resampling_interpolates_and_clamps_at_the_edges() {
        let input = geom([2, 1, 1], [2.0, 1.0, 1.0]);
        let data = [0.0f32, 10.0];
        let out = Geometry {
            size: [5, 1, 1],
            spacing: [1.0; 3],
            origin: [-0.5, 0.0, 0.0],
            direction: input.direction,
        };
        let res = resample_linear(&input, &data, &out).unwrap();
        // Points x = -0.5, 0.5, 1.5, 2.5, 3.5 -> indices -0.25, 0.25, 0.75, 1.25, 1.75.
        assert_eq!(res, vec![0.0, 2.5, 7.5, 10.0, 0.0]);
    }

    #[test]
    fn written_nifti_reads_back_with_the_same_geometry() {
        let g = Geometry {
            size: [3, 4, 5],
            spacing: [0.4, 0.5, 1.2],
            origin: [-100.5, 105.25, 62.5],
            direction: [1.0, 0.0, 0.0, 0.0, 0.0, -1.0, 0.0, -1.0, 0.0],
        };
        let data: Vec<f32> = (0..60).map(|v| v as f32 * 0.5).collect();
        let bytes = write_nifti(&g, NiftiData::F32(&data));
        let info = inspect_header(&bytes).unwrap();
        assert_eq!(info.qform_code, 1);
        assert!(info.xform_difference_mm.unwrap() < 1e-4);
        let back = read_nifti(&bytes).unwrap();
        assert_eq!(back.data, data);
        assert_eq!(back.geometry.size, g.size);
        for a in 0..3 {
            assert!((back.geometry.origin[a] - g.origin[a]).abs() < 1e-4);
            assert!((back.geometry.spacing[a] - g.spacing[a]).abs() < 1e-6);
        }
        for a in 0..9 {
            assert!((back.geometry.direction[a] - g.direction[a]).abs() < 1e-6);
        }
        let mask = write_nifti(&g, NiftiData::U8(&[1u8; 60]));
        assert_eq!(read_nifti(&mask).unwrap().data, vec![1.0; 60]);
    }

    #[test]
    fn conflicting_qform_and_sform_are_refused() {
        let g = geom([4, 4, 4], [1.0; 3]);
        let mut bytes = write_nifti(&g, NiftiData::U8(&[0u8; 64]));
        // Move the sform 5 mm along x.
        bytes[280 + 12..280 + 16].copy_from_slice(&5.0f32.to_le_bytes());
        let err = inspect_header(&bytes).err().unwrap();
        assert!(err.0.contains("qform and sform"), "{}", err.0);
    }

    #[test]
    fn whole_finish_masks_crops_and_resamples_anisotropic_voxels() {
        // T1w grid 12 x 12 x 6 at 1 x 1 x 2 mm; labels 1 mm, a 4 mm brain cube with label 4 inside.
        let g = geom([12, 12, 6], [1.0, 1.0, 2.0]);
        let n4 = Volume {
            geometry: g.clone(),
            data: (0..864).map(|v| 1.0 + v as f32).collect(),
        };
        let lg = geom([12, 12, 12], [1.0; 3]);
        let mut labels = vec![0.0f32; 1728];
        for k in 4..8 {
            for j in 4..8 {
                for i in 4..8 {
                    labels[i + 12 * (j + 12 * k)] = 3.0;
                }
            }
        }
        labels[5 + 12 * (5 + 12 * 5)] = 4.0;
        let lab = Volume {
            geometry: lg,
            data: labels,
        };
        let fin = finish_mri_preprocess(&n4, &lab, 1.0).unwrap();
        let m = &fin.measurements;
        assert!(m.resampled_isotropic);
        assert_eq!(m.final_spacing_mm, [1.0; 3]);
        // Mask on the T1w grid: x, y 4..=7, z (2 mm) voxels 2..=3 -> 4 * 4 * 2 voxels of 2 mm³.
        assert_eq!(fin.mask_voxels, 32);
        assert_eq!(m.brain_mask_cm3, 0.064);
        assert_eq!(m.crop_index_xyz, [3, 3, 1]);
        assert_eq!(m.crop_size_xyz, [6, 6, 4]);
        assert_eq!(m.final_size, [6, 6, 8]);
        let t1 = read_nifti(&fin.t1w).unwrap();
        let mk = read_nifti(&fin.mask).unwrap();
        assert_eq!(t1.geometry.size, [6, 6, 8]);
        assert!(
            (t1.geometry.origin[0] - 3.0).abs() < 1e-6
                && (t1.geometry.origin[2] - 2.0).abs() < 1e-6
        );
        // Mask voxels of the resampled grid, nearest neighbour of 2 mm slices 2 and 3 (crop 1 and 2).
        assert_eq!(mk.data.iter().filter(|&&v| v == 1.0).count(), 4 * 4 * 4);
        // The crop's first slice (z = 2 mm) is outside the mask: masked to 0.
        assert!(t1.data[..36].iter().all(|&v| v == 0.0));
        // Inside the mask the T1w keeps its N4 value: crop voxel (1, 1, 2) is T1w voxel (4, 4, 2).
        let at = 1 + 6 * (1 + 6 * 2);
        assert_eq!(t1.data[at], n4.data[4 + 12 * (4 + 12 * 2)]);
    }
}
