//! The simulated `histo2mri` result: a synthetic version-5 transform grid that
//! matches the uploaded MRI, written as a real `.npz` (a stored ZIP of `.npy`
//! members). The layout is specified in "The simulated `histo2mri` tool" of
//! the protocol document; `test-utils/histo2mri-simulator.mjs` writes the same.

use std::io;
use std::path::Path;

use crate::tools::nifti;

/// Canvas width of the synthetic grid.
pub const CANVAS_WIDTH: usize = 48;

/// Output axis i of the permuted volume is canonical (LPS) axis `PERMUTE[o][i]`.
fn permute(orientation: &str) -> Option<[usize; 3]> {
    Some(match orientation {
        "axial" => [0, 1, 2],
        "coronal" => [0, 2, 1],
        "sagittal" => [1, 2, 0],
        _ => return None,
    })
}

/// Where +x and +y point after `histo2mri.io.load_mri`.
fn view_axes(orientation: &str) -> Option<[u8; 2]> {
    Some(match orientation {
        "axial" => *b"LP",
        "coronal" => *b"LI",
        "sagittal" => *b"AI",
        _ => return None,
    })
}

const POSITIVE: [u8; 3] = *b"LPS";
const NEGATIVE: [u8; 3] = *b"RAI";

fn opposite(letter: u8) -> u8 {
    match letter {
        b'L' => b'R',
        b'R' => b'L',
        b'A' => b'P',
        b'P' => b'A',
        b'S' => b'I',
        _ => b'S',
    }
}

/// The linear part (rows of the voxel-to-RAS matrix) of a NIfTI-1 header: the
/// sform when `sform_code` > 0, else the qform when `qform_code` > 0, else
/// `diag(pixdim)`.
pub fn linear_affine(header: &[u8]) -> Option<[[f64; 3]; 3]> {
    let parsed = nifti::Header::parse(header).ok()?;
    let little = parsed.little_endian;
    let i16_at = |offset: usize| {
        let bytes = [header[offset], header[offset + 1]];
        if little {
            i16::from_le_bytes(bytes)
        } else {
            i16::from_be_bytes(bytes)
        }
    };
    let f32_at = |offset: usize| {
        let bytes = [
            header[offset],
            header[offset + 1],
            header[offset + 2],
            header[offset + 3],
        ];
        f64::from(if little {
            f32::from_le_bytes(bytes)
        } else {
            f32::from_be_bytes(bytes)
        })
    };
    let pixdim = [f32_at(80), f32_at(84), f32_at(88)];
    if i16_at(254) > 0 {
        let mut rows = [[0.0; 3]; 3];
        for (row, values) in rows.iter_mut().enumerate() {
            for (column, value) in values.iter_mut().enumerate() {
                *value = f32_at(280 + row * 16 + column * 4);
            }
        }
        return Some(rows);
    }
    if i16_at(252) > 0 {
        let (b, c, d) = (f32_at(256), f32_at(260), f32_at(264));
        let a = (1.0 - (b * b + c * c + d * d)).max(0.0).sqrt();
        let qfac = if f32_at(76) < 0.0 { -1.0 } else { 1.0 };
        let rotation = [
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
        let scale = [pixdim[0], pixdim[1], pixdim[2] * qfac];
        let mut rows = [[0.0; 3]; 3];
        for row in 0..3 {
            for column in 0..3 {
                rows[row][column] = rotation[row][column] * scale[column];
            }
        }
        return Some(rows);
    }
    Some([
        [pixdim[0], 0.0, 0.0],
        [0.0, pixdim[1], 0.0],
        [0.0, 0.0, pixdim[2]],
    ])
}

/// `mriViewGeometry` of `apps/histo2mri/src/section-geometry.js`:
/// how `histo2mri.io.load_mri` lays the volume out.
#[derive(Debug, Clone, PartialEq)]
pub struct ViewGeometry {
    pub size: [i64; 3],
    pub spacing: [f64; 3],
    pub permute: [i64; 3],
    pub view_flip: [bool; 3],
}

/// The layout of a volume with the given linear affine and voxel counts.
pub fn view_geometry(
    affine: &[[f64; 3]; 3],
    dims: [i64; 3],
    orientation: &str,
) -> Result<ViewGeometry, String> {
    let order = permute(orientation).ok_or("unknown orientation")?;
    let view = view_axes(orientation).ok_or("unknown orientation")?;
    let codes: Vec<u8> = (0..3)
        .map(|axis| {
            let world = [-affine[0][axis], -affine[1][axis], affine[2][axis]];
            let mut dominant = 0;
            for k in 1..3 {
                if world[k].abs() > world[dominant].abs() {
                    dominant = k;
                }
            }
            if world[dominant] > 0.0 {
                POSITIVE[dominant]
            } else {
                NEGATIVE[dominant]
            }
        })
        .collect();
    let mut source = [0usize; 3];
    for k in 0..3 {
        let matches: Vec<usize> = (0..3)
            .filter(|&axis| codes[axis] == POSITIVE[k] || codes[axis] == NEGATIVE[k])
            .collect();
        if matches.len() != 1 {
            return Err(
                "the MRI axes do not cover the L-R, A-P and S-I directions once each".into(),
            );
        }
        source[k] = matches[0];
    }
    let wanted = [view[0], view[1], POSITIVE[order[2]]];
    let mut geometry = ViewGeometry {
        size: [0; 3],
        spacing: [0.0; 3],
        permute: [order[0] as i64, order[1] as i64, order[2] as i64],
        view_flip: [false; 3],
    };
    for i in 0..3 {
        let canonical = order[i];
        let axis = source[canonical];
        let flip = POSITIVE[canonical] != wanted[i];
        if flip && opposite(POSITIVE[canonical]) != wanted[i] {
            return Err(format!("axis {i} cannot be turned"));
        }
        geometry.view_flip[i] = flip;
        geometry.size[i] = dims[axis];
        geometry.spacing[i] =
            (affine[0][axis].powi(2) + affine[1][axis].powi(2) + affine[2][axis].powi(2)).sqrt();
    }
    Ok(geometry)
}

/// One `.npy` array.
enum Array {
    F32(Vec<f32>, Vec<usize>),
    F64(Vec<f64>, Vec<usize>),
    I64(Vec<i64>),
    I32(Vec<i32>),
    U8(Vec<u8>, Vec<usize>),
    Bool(Vec<bool>),
    Text(String),
}

fn npy(array: &Array) -> Vec<u8> {
    let (descr, shape, body): (String, Vec<usize>, Vec<u8>) = match array {
        Array::F32(data, shape) => (
            "<f4".into(),
            shape.clone(),
            data.iter().flat_map(|v| v.to_le_bytes()).collect(),
        ),
        Array::F64(data, shape) => (
            "<f8".into(),
            shape.clone(),
            data.iter().flat_map(|v| v.to_le_bytes()).collect(),
        ),
        Array::I64(data) => (
            "<i8".into(),
            vec![data.len()],
            data.iter().flat_map(|v| v.to_le_bytes()).collect(),
        ),
        Array::I32(data) => (
            "<i4".into(),
            vec![data.len()],
            data.iter().flat_map(|v| v.to_le_bytes()).collect(),
        ),
        Array::U8(data, shape) => ("|u1".into(), shape.clone(), data.clone()),
        Array::Bool(data) => (
            "|b1".into(),
            vec![data.len()],
            data.iter().map(|&v| u8::from(v)).collect(),
        ),
        Array::Text(text) => {
            let chars: Vec<char> = text.chars().collect();
            let width = chars.len().max(1);
            let mut body = vec![0u8; width * 4];
            for (i, ch) in chars.iter().enumerate() {
                body[i * 4..i * 4 + 4].copy_from_slice(&(*ch as u32).to_le_bytes());
            }
            (format!("<U{width}"), vec![], body)
        }
    };
    let shape_text = match shape.as_slice() {
        [] => "()".to_string(),
        [one] => format!("({one},)"),
        many => format!(
            "({})",
            many.iter()
                .map(usize::to_string)
                .collect::<Vec<_>>()
                .join(", ")
        ),
    };
    let mut dict =
        format!("{{'descr': '{descr}', 'fortran_order': False, 'shape': {shape_text}, }}");
    let total = 10 + dict.len() + 1;
    dict.push_str(&" ".repeat((64 - total % 64) % 64));
    dict.push('\n');
    let mut bytes = vec![0x93];
    bytes.extend_from_slice(b"NUMPY");
    bytes.extend_from_slice(&[1, 0]);
    bytes.extend_from_slice(&(dict.len() as u16).to_le_bytes());
    bytes.extend_from_slice(dict.as_bytes());
    bytes.extend_from_slice(&body);
    bytes
}

/// A ZIP archive of stored (uncompressed) members with CRC-32.
fn zip(members: &[(String, Vec<u8>)]) -> Vec<u8> {
    let mut archive = Vec::new();
    let mut directory = Vec::new();
    for (name, content) in members {
        let mut crc = flate2::Crc::new();
        crc.update(content);
        let crc = crc.sum();
        let offset = archive.len() as u32;
        let size = content.len() as u32;
        let name_len = name.len() as u16;
        let common = |out: &mut Vec<u8>| {
            out.extend_from_slice(&20u16.to_le_bytes()); // version needed
            out.extend_from_slice(&0u16.to_le_bytes()); // flags
            out.extend_from_slice(&0u16.to_le_bytes()); // method: stored
            out.extend_from_slice(&0u16.to_le_bytes()); // time
            out.extend_from_slice(&0x21u16.to_le_bytes()); // date 1980-01-01
            out.extend_from_slice(&crc.to_le_bytes());
            out.extend_from_slice(&size.to_le_bytes());
            out.extend_from_slice(&size.to_le_bytes());
            out.extend_from_slice(&name_len.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes()); // extra
        };
        archive.extend_from_slice(&0x04034b50u32.to_le_bytes());
        common(&mut archive);
        archive.extend_from_slice(name.as_bytes());
        archive.extend_from_slice(content);
        directory.extend_from_slice(&0x02014b50u32.to_le_bytes());
        directory.extend_from_slice(&20u16.to_le_bytes()); // version made by
        common(&mut directory);
        directory.extend_from_slice(&[0; 6]); // comment length, disk, internal attributes
        directory.extend_from_slice(&0u32.to_le_bytes()); // external attributes
        directory.extend_from_slice(&offset.to_le_bytes());
        directory.extend_from_slice(name.as_bytes());
    }
    let directory_offset = archive.len() as u32;
    let count = members.len() as u16;
    archive.extend_from_slice(&directory);
    archive.extend_from_slice(&0x06054b50u32.to_le_bytes());
    archive.extend_from_slice(&[0; 4]); // disk numbers
    archive.extend_from_slice(&count.to_le_bytes());
    archive.extend_from_slice(&count.to_le_bytes());
    archive.extend_from_slice(&(directory.len() as u32).to_le_bytes());
    archive.extend_from_slice(&directory_offset.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive
}

/// What the synthetic grid is built from.
pub struct GridRequest<'a> {
    /// Decompressed NIfTI-1 header of the uploaded MRI.
    pub mri_header: &'a [u8],
    /// The registration MRI as the container sees it (`/job/in/mri.nii.gz`, or
    /// `/job/out/section_T1w.nii.gz` after `--preprocess-mri`), recorded as `mri_source`.
    pub mri_source: &'a str,
    /// `(width, height)` of the histology TIFF, when readable.
    pub histo_size: Option<(u64, u64)>,
    /// The cutting plane.
    pub orientation: &'a str,
    /// The profile recorded in the grid.
    pub profile: &'a str,
    /// Whether cleanslide ran (crop fields are set).
    pub cleanslide: bool,
}

/// The `.npz` bytes of the synthetic grid.
pub fn synthetic_npz(request: &GridRequest<'_>) -> Result<Vec<u8>, String> {
    let header = nifti::Header::parse(request.mri_header)?;
    let affine = linear_affine(request.mri_header).ok_or("unreadable MRI header")?;
    let dims = [
        i64::from(header.dim[1].max(1)),
        i64::from(header.dim[2].max(1)),
        i64::from(header.dim[3].max(1)),
    ];
    let geometry = view_geometry(&affine, dims, request.orientation)?;
    let (width, height) = request.histo_size.unwrap_or((48, 48));
    let wc = CANVAS_WIDTH;
    let hc = ((CANVAS_WIDTH as f64 * height as f64 / width as f64).round() as usize).clamp(8, 96);
    let [sx, sy, sz] = geometry.size.map(|v| v as f64);
    let count = hc * wc;
    let mut xyz = Vec::with_capacity(count * 3);
    let mut xy_hist = Vec::with_capacity(count * 2);
    let mut valid = Vec::with_capacity(count);
    let mut histo = Vec::with_capacity(count);
    let mut mri = Vec::with_capacity(count);
    let norm = |value: f64, size: f64| (value / (size - 1.0).max(1.0)) as f32;
    for r in 0..hc {
        for c in 0..wc {
            let u = c as f64 / (wc - 1) as f64;
            let v = r as f64 / (hc - 1) as f64;
            let x = 2.0 + u * (sx - 5.0);
            let y = 2.0 + v * (sy - 5.0);
            let z = (sz - 1.0) / 2.0 + 0.25 * (sz - 1.0) * (u - 0.5) - 0.1 * (sz - 1.0) * (v - 0.5)
                + 0.6 * (3.0 * u).sin();
            xyz.extend([norm(x, sx), norm(y, sy), norm(z, sz)]);
            xy_hist.extend([c as f32, r as f32]);
            let inside = ((u - 0.5) / 0.48).powi(2) + ((v - 0.5) / 0.48).powi(2) <= 1.0;
            valid.push(u8::from(inside));
            histo.push(20.0 + 200.0 * (((r >> 2) + (c >> 2)) % 2) as f32);
            mri.push((0.2 + 0.6 * u) as f32);
        }
    }
    let scale_x = width as f64 / wc as f64;
    let scale_y = height as f64 / hc as f64;
    let mut common_to_hr = vec![0.0; 16];
    common_to_hr[0] = scale_x;
    common_to_hr[5] = scale_y;
    common_to_hr[10] = 1.0;
    common_to_hr[15] = 1.0;
    let identity: Vec<f64> = (0..16)
        .map(|i| if i % 5 == 0 { 1.0 } else { 0.0 })
        .collect();
    let (crop, source) = if request.cleanslide {
        (vec![0, 0], vec![height as i64, width as i64])
    } else {
        (vec![-1, -1], vec![-1, -1])
    };
    let arrays: Vec<(&str, Array)> = vec![
        ("A_common_to_hr", Array::F64(common_to_hr, vec![4, 4])),
        ("xyz_norm_final", Array::F32(xyz, vec![hc, wc, 3])),
        ("xy_hist_map", Array::F32(xy_hist, vec![hc, wc, 2])),
        ("valid_surf", Array::U8(valid, vec![hc, wc])),
        (
            "mri_spacing",
            Array::F64(geometry.spacing.to_vec(), vec![3]),
        ),
        ("mri_size", Array::I64(geometry.size.to_vec())),
        ("mri_permute", Array::I64(geometry.permute.to_vec())),
        ("mri_view_flip", Array::Bool(geometry.view_flip.to_vec())),
        ("mri_orientation", Array::Text(request.orientation.into())),
        ("mri_canonical", Array::Text("LPS".into())),
        ("mri_source", Array::Text(request.mri_source.into())),
        ("histo_on_surface", Array::F32(histo, vec![hc, wc])),
        ("mri_on_surface", Array::F32(mri, vec![hc, wc])),
        ("A_hr_to_tif", Array::F64(identity, vec![4, 4])),
        ("crop_origin_xy", Array::I64(crop)),
        ("source_shape_hw", Array::I64(source)),
        ("histo_source", Array::Text("/job/in/histo.tif".into())),
        ("section_id", Array::Text(super::PREFIX.into())),
        ("profile", Array::Text(request.profile.into())),
        ("version", Array::I32(vec![5])),
        ("simulated", Array::Bool(vec![true])),
    ];
    let members: Vec<(String, Vec<u8>)> = arrays
        .iter()
        .map(|(name, array)| (format!("{name}.npy"), npy(array)))
        .collect();
    Ok(zip(&members))
}

/// Writes the synthetic grid of a validated job to `out/section_transform_grid.npz`.
pub fn write_synthetic(job_dir: &Path, job: &crate::tools::ValidatedJob) -> io::Result<()> {
    let crate::tools::JobInputs::Histo2mri { histo2mri: inputs } = &job.inputs else {
        return Err(io::Error::other("not a histo2mri job"));
    };
    let in_dir = job_dir.join("in");
    // With --preprocess-mri histo2mri registers to the prepared T1w it wrote in out/.
    let (mri_path, mri_source, gzipped) = if super::preprocess_mri(job) {
        let name = format!("{}_T1w.nii.gz", super::PREFIX);
        (
            job_dir.join("out").join(&name),
            format!("/job/out/{name}"),
            true,
        )
    } else {
        (
            in_dir.join(&inputs.mri),
            format!("/job/in/{}", inputs.mri),
            inputs.mri.ends_with(".gz"),
        )
    };
    let mri_header = nifti::read_header(&mri_path, gzipped)?;
    let histo = inputs
        .histo
        .as_deref()
        .ok_or_else(|| io::Error::other("not a register job"))?;
    let histo_size = crate::tools::tiff::dimensions(&in_dir.join(histo));
    let text = |key: &str, fallback: &'static str| {
        job.options
            .get(key)
            .and_then(serde_json::Value::as_str)
            .unwrap_or(fallback)
            .to_string()
    };
    let orientation = text("orientation", "coronal");
    let profile = text("profile", "default");
    let bytes = synthetic_npz(&GridRequest {
        mri_header: &mri_header,
        mri_source: &mri_source,
        histo_size,
        orientation: &orientation,
        profile: &profile,
        cleanslide: super::cleanslide(job),
    })
    .map_err(io::Error::other)?;
    std::fs::write(
        job_dir
            .join("out")
            .join(format!("{}_transform_grid.npz", super::PREFIX)),
        bytes,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn header(sform: [[f32; 4]; 3], dims: [i16; 3]) -> Vec<u8> {
        let mut header = vec![0u8; nifti::HEADER_LEN];
        header[0..4].copy_from_slice(&348i32.to_le_bytes());
        header[40..42].copy_from_slice(&3i16.to_le_bytes());
        for (i, dim) in dims.iter().enumerate() {
            header[42 + i * 2..44 + i * 2].copy_from_slice(&dim.to_le_bytes());
        }
        header[254..256].copy_from_slice(&1i16.to_le_bytes());
        for (row, values) in sform.iter().enumerate() {
            for (column, value) in values.iter().enumerate() {
                let offset = 280 + row * 16 + column * 4;
                header[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
            }
        }
        header[344..348].copy_from_slice(b"n+1\0");
        header
    }

    #[test]
    fn view_geometry_matches_load_mri_for_a_ras_volume() {
        // RAS voxel axes, 1 x 2 x 3 mm: histo2mri reorients to LPS first.
        let affine = [[1.0, 0.0, 0.0], [0.0, 2.0, 0.0], [0.0, 0.0, 3.0]];
        let coronal = view_geometry(&affine, [10, 20, 30], "coronal").unwrap();
        assert_eq!(coronal.size, [10, 30, 20]);
        assert_eq!(coronal.spacing, [1.0, 3.0, 2.0]);
        assert_eq!(coronal.permute, [0, 2, 1]);
        assert_eq!(coronal.view_flip, [false, true, false]);
        let axial = view_geometry(&affine, [10, 20, 30], "axial").unwrap();
        assert_eq!(axial.view_flip, [false, false, false]);
        let sagittal = view_geometry(&affine, [10, 20, 30], "sagittal").unwrap();
        assert_eq!(sagittal.size, [20, 30, 10]);
        assert_eq!(sagittal.view_flip, [true, true, false]);
        let oblique = [[1.0, 1.0, 0.0], [1.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
        assert!(view_geometry(&oblique, [4, 4, 4], "axial").is_err());
    }

    #[test]
    fn qform_and_sform_give_the_same_linear_part_for_an_identity_rotation() {
        let sform = header(
            [
                [1.0, 0.0, 0.0, 0.0],
                [0.0, 1.0, 0.0, 0.0],
                [0.0, 0.0, 3.0, 0.0],
            ],
            [4, 4, 4],
        );
        let mut qform = sform.clone();
        qform[254..256].copy_from_slice(&0i16.to_le_bytes());
        qform[252..254].copy_from_slice(&1i16.to_le_bytes());
        qform[76..80].copy_from_slice(&1f32.to_le_bytes());
        for (i, value) in [1f32, 1.0, 3.0].iter().enumerate() {
            qform[80 + i * 4..84 + i * 4].copy_from_slice(&value.to_le_bytes());
        }
        assert_eq!(linear_affine(&sform), linear_affine(&qform));
    }

    #[test]
    fn the_npz_is_a_zip_of_npy_members_with_correct_crcs() {
        let mri = header(
            [
                [1.0, 0.0, 0.0, 0.0],
                [0.0, 1.0, 0.0, 0.0],
                [0.0, 0.0, 1.0, 0.0],
            ],
            [12, 10, 8],
        );
        let bytes = synthetic_npz(&GridRequest {
            mri_header: &mri,
            mri_source: "/job/in/mri.nii.gz",
            histo_size: Some((640, 480)),
            orientation: "coronal",
            profile: "default",
            cleanslide: false,
        })
        .unwrap();
        assert_eq!(&bytes[0..4], &0x04034b50u32.to_le_bytes());
        // First member: name, then a .npy body whose CRC matches the header.
        let name_len = u16::from_le_bytes([bytes[26], bytes[27]]) as usize;
        let size = u32::from_le_bytes([bytes[18], bytes[19], bytes[20], bytes[21]]) as usize;
        let crc = u32::from_le_bytes([bytes[14], bytes[15], bytes[16], bytes[17]]);
        assert_eq!(&bytes[30..30 + name_len], b"A_common_to_hr.npy");
        let body = &bytes[30 + name_len..30 + name_len + size];
        assert_eq!(&body[0..6], b"\x93NUMPY");
        let mut check = flate2::Crc::new();
        check.update(body);
        assert_eq!(check.sum(), crc);
        let end = bytes.len() - 22;
        assert_eq!(&bytes[end..end + 4], &0x06054b50u32.to_le_bytes());
        let u16_at =
            |offset: usize| u16::from_le_bytes([bytes[offset], bytes[offset + 1]]) as usize;
        let u32_at = |offset: usize| {
            u32::from_le_bytes([
                bytes[offset],
                bytes[offset + 1],
                bytes[offset + 2],
                bytes[offset + 3],
            ]) as usize
        };
        let count = u16_at(end + 10);
        assert_eq!(count, 21);
        // Every central-directory entry names a local header with the same name.
        let mut entry = u32_at(end + 16);
        let mut names = Vec::new();
        for _ in 0..count {
            assert_eq!(u32_at(entry), 0x02014b50);
            let name_len = u16_at(entry + 28);
            let extra_len = u16_at(entry + 30);
            let comment_len = u16_at(entry + 32);
            let local = u32_at(entry + 42);
            assert_eq!(u32_at(local), 0x04034b50);
            let name = &bytes[entry + 46..entry + 46 + name_len];
            assert_eq!(&bytes[local + 30..local + 30 + u16_at(local + 26)], name);
            names.push(String::from_utf8(name.to_vec()).unwrap());
            entry += 46 + name_len + extra_len + comment_len;
        }
        assert_eq!(entry, end);
        assert!(names.contains(&"version.npy".to_string()));
    }
}
