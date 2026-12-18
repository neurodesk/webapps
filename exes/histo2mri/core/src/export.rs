//! Step 1D export: the version-5 `*_transform_grid.npz` of `pipeline._register`
//! (`np.savez_compressed`), and the affines it records.
//!
//! The archive is a plain ZIP of `.npy` members (deflate), readable by `numpy.load` and by the
//! webapp's `npz.js`. Keys, dtypes and shapes follow the reference exactly.

use crate::geometry::{Geometry, Mat4, mat4_identity, mat4_mul};
use crate::pipeline::{Stage1, Stage2, Stage3, Stage4};

/// The transform-grid format version this export writes.
pub const TRANSFORM_VERSION: i32 = 5;

// ---------------------------------------------------------------- affines

/// `index_affine(flipped HR, rotated HR)` for SectionRotation 0 (`io.load_files`; any other
/// angle is `rotate::HistologyFrame`):
/// `A_hr_to_tif`, mapping a loaded (flipped) HR pixel index to the TIFF's pixel index. Computed
/// with ITK's index <-> physical arithmetic, so the float64 values match the reference bitwise.
pub fn a_hr_to_tif(hr_tif: &Geometry, flip: [bool; 3]) -> Mat4 {
    let from = if flip.iter().any(|&f| f) {
        hr_tif.flipped(flip)
    } else {
        hr_tif.clone()
    };
    // `TransformPhysicalPointToContinuousIndex` of the unflipped image (axis-aligned:
    // the inverse of direction * diag(spacing) is diag(1 / spacing) times the direction sign).
    let inv: Vec<f64> = (0..3)
        .map(|a| hr_tif.direction[4 * a] / hr_tif.spacing[a])
        .collect();
    let to_index = |p: [f64; 3]| -> [f64; 3] {
        [
            inv[0] * (p[0] - hr_tif.origin[0]),
            inv[1] * (p[1] - hr_tif.origin[1]),
            inv[2] * (p[2] - hr_tif.origin[2]),
        ]
    };
    let corner = |i: [f64; 3]| to_index(from.index_to_physical(i));
    let c0 = corner([0.0, 0.0, 0.0]);
    let cols = [
        corner([1.0, 0.0, 0.0]),
        corner([0.0, 1.0, 0.0]),
        corner([0.0, 0.0, 1.0]),
    ];
    let mut a = mat4_identity();
    for r in 0..3 {
        a[r][3] = c0[r];
        for (c, col) in cols.iter().enumerate() {
            a[r][c] = col[r] - c0[r];
        }
    }
    // A_rotated_to_tif (rotation 0: the identity up to ITK's round trip) @ A_flipped_to_rotated.
    let mut rot = mat4_identity();
    let id_corner = |i: [f64; 3]| to_index(hr_tif.index_to_physical(i));
    let r0 = id_corner([0.0, 0.0, 0.0]);
    let rcols = [
        id_corner([1.0, 0.0, 0.0]),
        id_corner([0.0, 1.0, 0.0]),
        id_corner([0.0, 0.0, 1.0]),
    ];
    for r in 0..3 {
        rot[r][3] = r0[r];
        for (c, col) in rcols.iter().enumerate() {
            rot[r][c] = col[r] - r0[r];
        }
    }
    mat4_mul(&rot, &a)
}

/// `build_hr_common_affines`: (A_hr_to_common, A_common_to_hr). Every factor is diagonal plus
/// translation; the inverse is the one LAPACK's LU solve produces for such a matrix (no
/// pivoting, back substitution with the reciprocal of the diagonal).
pub fn hr_common_affines(
    a_hr_to_proc: &Mat4,
    proc_wh: (usize, usize),
    scaled_wh: (usize, usize),
    oy_h: usize,
    ox_h: usize,
) -> (Mat4, Mat4) {
    let sx = scaled_wh.0 as f64 / proc_wh.0 as f64;
    let sy = scaled_wh.1 as f64 / proc_wh.1 as f64;
    let mut p2s = mat4_identity();
    p2s[0][0] = sx;
    p2s[1][1] = sy;
    p2s[0][3] = 0.5 * (sx - 1.0);
    p2s[1][3] = 0.5 * (sy - 1.0);
    let mut s2c = mat4_identity();
    s2c[0][3] = ox_h as f64;
    s2c[1][3] = oy_h as f64;
    let fwd = mat4_mul(&mat4_mul(&s2c, &p2s), a_hr_to_proc);
    (fwd, invert_upper_affine(&fwd))
}

/// Inverse of an upper-triangular affine (bottom row 0 0 0 1) by back substitution, as
/// `np.linalg.inv` (LAPACK getrf/getrs) computes it when no row swap is needed.
pub fn invert_upper_affine(m: &Mat4) -> Mat4 {
    let mut inv = [[0.0f64; 4]; 4];
    for j in 0..4 {
        // Solve m x = e_j from the bottom.
        let mut x = [0.0f64; 4];
        for i in (0..4).rev() {
            let mut b = if i == j { 1.0 } else { 0.0 };
            for k in i + 1..4 {
                b -= m[i][k] * x[k];
            }
            x[i] = b * (1.0 / m[i][i]);
        }
        for (row, xi) in inv.iter_mut().zip(x) {
            row[j] = xi;
        }
    }
    inv
}

// ---------------------------------------------------------------- .npy / .npz writer

/// One array of the archive.
pub enum NpyValue {
    F64(Vec<f64>),
    F32(Vec<f32>),
    U8(Vec<u8>),
    I64(Vec<i64>),
    I32(Vec<i32>),
    Bool(Vec<bool>),
    /// A 0-d unicode string (`np.array(str)`).
    Str(String),
}

fn shape_str(shape: &[usize]) -> String {
    match shape.len() {
        0 => "()".into(),
        1 => format!("({},)", shape[0]),
        _ => format!(
            "({})",
            shape
                .iter()
                .map(|s| s.to_string())
                .collect::<Vec<_>>()
                .join(", ")
        ),
    }
}

/// `np.save` (format 1.0, header padded to a multiple of 64 bytes).
pub fn npy_bytes(value: &NpyValue, shape: &[usize]) -> Vec<u8> {
    let (descr, body): (String, Vec<u8>) = match value {
        NpyValue::F64(v) => (
            "<f8".into(),
            v.iter().flat_map(|x| x.to_le_bytes()).collect(),
        ),
        NpyValue::F32(v) => (
            "<f4".into(),
            v.iter().flat_map(|x| x.to_le_bytes()).collect(),
        ),
        NpyValue::U8(v) => ("|u1".into(), v.clone()),
        NpyValue::I64(v) => (
            "<i8".into(),
            v.iter().flat_map(|x| x.to_le_bytes()).collect(),
        ),
        NpyValue::I32(v) => (
            "<i4".into(),
            v.iter().flat_map(|x| x.to_le_bytes()).collect(),
        ),
        NpyValue::Bool(v) => ("|b1".into(), v.iter().map(|&b| b as u8).collect()),
        NpyValue::Str(s) => {
            let chars: Vec<u32> = s.chars().map(|c| c as u32).collect();
            let width = chars.len().max(1);
            let mut b: Vec<u8> = chars.iter().flat_map(|c| c.to_le_bytes()).collect();
            b.resize(4 * width, 0);
            (format!("<U{width}"), b)
        }
    };
    let mut header = format!(
        "{{'descr': '{descr}', 'fortran_order': False, 'shape': {}, }}",
        shape_str(shape)
    );
    let total = 10 + header.len() + 1;
    let pad = (64 - total % 64) % 64;
    header.push_str(&" ".repeat(pad));
    header.push('\n');
    let mut out = Vec::with_capacity(10 + header.len() + body.len());
    out.extend_from_slice(b"\x93NUMPY\x01\x00");
    out.extend_from_slice(&(header.len() as u16).to_le_bytes());
    out.extend_from_slice(header.as_bytes());
    out.extend_from_slice(&body);
    out
}

fn crc32_table() -> [u32; 256] {
    let mut t = [0u32; 256];
    for (i, e) in t.iter_mut().enumerate() {
        let mut c = i as u32;
        for _ in 0..8 {
            c = if c & 1 != 0 {
                0xEDB8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
        }
        *e = c;
    }
    t
}

pub fn crc32(data: &[u8]) -> u32 {
    let t = crc32_table();
    let mut c = 0xFFFF_FFFFu32;
    for &b in data {
        c = t[((c ^ b as u32) & 0xFF) as usize] ^ (c >> 8);
    }
    c ^ 0xFFFF_FFFF
}

/// A ZIP archive of deflated members (`np.savez_compressed`).
pub fn zip_deflated(members: &[(String, Vec<u8>)]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    // 1980-01-01 00:00, as zipfile writes for in-memory members.
    let (time, date) = (0u16, (1 << 5) | 1);
    for (name, data) in members {
        let comp = miniz_oxide::deflate::compress_to_vec(data, 6);
        let crc = crc32(data);
        let offset = out.len() as u32;
        let nb = name.as_bytes();
        let le16 = |v: u16| v.to_le_bytes();
        let le32 = |v: u32| v.to_le_bytes();
        // Local file header.
        out.extend_from_slice(&le32(0x0403_4b50));
        out.extend_from_slice(&le16(20));
        out.extend_from_slice(&le16(0));
        out.extend_from_slice(&le16(8));
        out.extend_from_slice(&le16(time));
        out.extend_from_slice(&le16(date));
        out.extend_from_slice(&le32(crc));
        out.extend_from_slice(&le32(comp.len() as u32));
        out.extend_from_slice(&le32(data.len() as u32));
        out.extend_from_slice(&le16(nb.len() as u16));
        out.extend_from_slice(&le16(0));
        out.extend_from_slice(nb);
        out.extend_from_slice(&comp);
        // Central directory entry.
        central.extend_from_slice(&le32(0x0201_4b50));
        central.extend_from_slice(&le16(20));
        central.extend_from_slice(&le16(20));
        central.extend_from_slice(&le16(0));
        central.extend_from_slice(&le16(8));
        central.extend_from_slice(&le16(time));
        central.extend_from_slice(&le16(date));
        central.extend_from_slice(&le32(crc));
        central.extend_from_slice(&le32(comp.len() as u32));
        central.extend_from_slice(&le32(data.len() as u32));
        central.extend_from_slice(&le16(nb.len() as u16));
        central.extend_from_slice(&le16(0));
        central.extend_from_slice(&le16(0));
        central.extend_from_slice(&le16(0));
        central.extend_from_slice(&le16(0));
        central.extend_from_slice(&le32(0o600 << 16));
        central.extend_from_slice(&le32(offset));
        central.extend_from_slice(nb);
    }
    let cd_offset = out.len() as u32;
    out.extend_from_slice(&central);
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(members.len() as u16).to_le_bytes());
    out.extend_from_slice(&(members.len() as u16).to_le_bytes());
    out.extend_from_slice(&(central.len() as u32).to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

// ---------------------------------------------------------------- the v5 transform grid

/// What the export records that the images do not carry: labels and the way back to the files.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct ExportMeta {
    /// e.g. "sub-01"; empty for a section loaded from explicit files.
    pub subject_id: String,
    pub sample: String,
    pub stain: String,
    pub section_id: String,
    pub profile: String,
    pub histo_source: String,
    pub mri_source: String,
    /// cleanslide's crop of the raw slide (x, y) and the raw shape (h, w); None: not cropped.
    pub crop_origin_xy: Option<[i64; 2]>,
    pub source_shape_hw: Option<[i64; 2]>,
    /// Box factor of a slide cleaned at a reduced working resolution (raw pixels per cleaned
    /// pixel and side). With a factor above 1, `A_hr_to_tif` maps to raw-slide pixels (relative
    /// to `crop_origin_xy`, also in raw pixels): cleaned pixel u covers raw pixels f u ..
    /// f u + f - 1, centred at f u + (f - 1) / 2. None or 1: the TIFF is the registered image.
    #[serde(default)]
    pub tif_factor: Option<usize>,
}

/// `A_hr_to_tif` of the export: the loaded-to-TIFF affine, scaled to raw-slide pixels when the
/// slide was cleaned at a reduced working resolution (see `ExportMeta::tif_factor`).
pub fn export_hr_to_tif(a_hr_to_tif: &Mat4, tif_factor: Option<usize>) -> Mat4 {
    match tif_factor {
        Some(f) if f > 1 => {
            let f = f as f64;
            let mut s = mat4_identity();
            s[0][0] = f;
            s[1][1] = f;
            s[0][3] = (f - 1.0) / 2.0;
            s[1][3] = (f - 1.0) / 2.0;
            mat4_mul(&s, a_hr_to_tif)
        }
        _ => *a_hr_to_tif,
    }
}

/// The arrays of the v5 archive, in the reference's key order.
pub fn transform_grid_arrays(
    s1: &Stage1,
    s2: &Stage2,
    s3: &Stage3,
    s4: &Stage4,
    meta: &ExportMeta,
) -> Vec<(&'static str, NpyValue, Vec<usize>)> {
    let (h, w) = (s3.canvas.hc, s3.canvas.wc);
    let (_, _, sh, sw) = &s2.cs.scaled;
    let (_, a_c2h) = hr_common_affines(
        &s1.proc.a_hr_to_proc,
        (s1.proc.width, s1.proc.height),
        (*sw, *sh),
        s3.canvas.oy_h,
        s3.canvas.ox_h,
    );
    let r = s4.result();
    let valid = s4.valid_surf(s3);
    let g = &s1.slab.geometry;
    let flat4 = |m: &Mat4| m.iter().flatten().cloned().collect::<Vec<f64>>();
    let f32v3 = |v: [f32; 3]| v.iter().map(|&x| x as f64).collect::<Vec<f64>>();
    vec![
        ("A_common_to_hr", NpyValue::F64(flat4(&a_c2h)), vec![4, 4]),
        (
            "xyz_norm_final",
            NpyValue::F32(r.out.xyz_norm_final.iter().flatten().cloned().collect()),
            vec![h, w, 3],
        ),
        (
            "xy_hist_map",
            NpyValue::F32(s3.hist_surface.xy.iter().flatten().cloned().collect()),
            vec![h, w, 2],
        ),
        (
            "valid_surf",
            NpyValue::U8(valid.iter().map(|&b| b as u8).collect()),
            vec![h, w],
        ),
        ("ox_h", NpyValue::F64(vec![s3.canvas.ox_h as f64]), vec![]),
        ("oy_h", NpyValue::F64(vec![s3.canvas.oy_h as f64]), vec![]),
        ("G_e1", NpyValue::F64(f32v3(s3.g.e1)), vec![3]),
        ("G_e2", NpyValue::F64(f32v3(s3.g.e2)), vec![3]),
        ("mri_spacing", NpyValue::F64(g.spacing.to_vec()), vec![3]),
        (
            "mri_size",
            NpyValue::I64(g.size.iter().map(|&v| v as i64).collect()),
            vec![3],
        ),
        ("mri_origin", NpyValue::F64(g.origin.to_vec()), vec![3]),
        // `+ 0.0` turns the -0.0 of negated zero entries into the +0.0 ITK's direction products give.
        (
            "mri_direction",
            NpyValue::F64(g.direction.iter().map(|&v| v + 0.0).collect()),
            vec![9],
        ),
        (
            "mri_permute",
            NpyValue::I64(s1.mri_frame.permute.iter().map(|&v| v as i64).collect()),
            vec![3],
        ),
        (
            "mri_view_flip",
            NpyValue::Bool(s1.mri_frame.view_flip.to_vec()),
            vec![3],
        ),
        (
            "mri_orientation",
            NpyValue::Str(s1.orientation.clone()),
            vec![],
        ),
        ("mri_canonical", NpyValue::Str("LPS".into()), vec![]),
        ("mri_source", NpyValue::Str(meta.mri_source.clone()), vec![]),
        (
            "histo_on_surface",
            NpyValue::F32(s3.hist_surface.hist.clone()),
            vec![h, w],
        ),
        (
            "mri_on_surface",
            NpyValue::F32(r.out.mri_on_final_sheet.clone()),
            vec![h, w],
        ),
        (
            "A_hr_to_tif",
            NpyValue::F64(flat4(&export_hr_to_tif(&s1.a_hr_to_tif, meta.tif_factor))),
            vec![4, 4],
        ),
        (
            "crop_origin_xy",
            NpyValue::I64(meta.crop_origin_xy.unwrap_or([-1, -1]).to_vec()),
            vec![2],
        ),
        (
            "source_shape_hw",
            NpyValue::I64(meta.source_shape_hw.unwrap_or([-1, -1]).to_vec()),
            vec![2],
        ),
        (
            "histo_source",
            NpyValue::Str(meta.histo_source.clone()),
            vec![],
        ),
        ("subject_id", NpyValue::Str(meta.subject_id.clone()), vec![]),
        ("sample", NpyValue::Str(meta.sample.clone()), vec![]),
        ("stain", NpyValue::Str(meta.stain.clone()), vec![]),
        ("section_id", NpyValue::Str(meta.section_id.clone()), vec![]),
        ("profile", NpyValue::Str(meta.profile.clone()), vec![]),
        ("version", NpyValue::I32(vec![TRANSFORM_VERSION]), vec![1]),
    ]
}

/// The v5 `*_transform_grid.npz` bytes.
pub fn transform_grid_npz(
    s1: &Stage1,
    s2: &Stage2,
    s3: &Stage3,
    s4: &Stage4,
    meta: &ExportMeta,
) -> Vec<u8> {
    let members: Vec<(String, Vec<u8>)> = transform_grid_arrays(s1, s2, s3, s4, meta)
        .into_iter()
        .map(|(k, v, shape)| (format!("{k}.npy"), npy_bytes(&v, &shape)))
        .collect();
    zip_deflated(&members)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc32_matches_reference_value() {
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
    }

    #[test]
    fn npy_round_trips_through_the_reader() {
        let b = npy_bytes(&NpyValue::F32(vec![1.0, 2.5, -3.0, 4.0, 5.0, 6.0]), &[2, 3]);
        assert_eq!((b.len() - 6 * 4) % 64, 0);
        let a = crate::npz::parse_npy(&b).unwrap();
        assert_eq!(a.shape, vec![2, 3]);
        assert_eq!(a.to_f32(), vec![1.0, 2.5, -3.0, 4.0, 5.0, 6.0]);
        let s = crate::npz::parse_npy(&npy_bytes(&NpyValue::Str("coronal".into()), &[])).unwrap();
        assert_eq!(s.descr, "<U7");
        assert_eq!(s.to_strings(), vec!["coronal".to_string()]);
        let z = zip_deflated(&[
            ("a.npy".into(), b.clone()),
            (
                "s.npy".into(),
                npy_bytes(&NpyValue::Str(String::new()), &[]),
            ),
        ]);
        let m = crate::npz::parse_npz(&z).unwrap();
        assert_eq!(m["a"].to_f32()[1], 2.5);
        assert_eq!(m["s"].descr, "<U1");
    }

    #[test]
    fn upper_affine_inverse() {
        let mut m = mat4_identity();
        m[0][0] = 0.25;
        m[1][1] = 0.5;
        m[2][2] = 4.0;
        m[0][3] = 3.0;
        m[1][3] = -2.0;
        let i = invert_upper_affine(&m);
        let p = mat4_mul(&m, &i);
        for (r, row) in p.iter().enumerate() {
            for (c, v) in row.iter().enumerate() {
                assert!((v - if r == c { 1.0 } else { 0.0 }).abs() < 1e-12);
            }
        }
    }
}
