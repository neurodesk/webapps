//! Multi-voxel Siemens `.rda` CSI reader.
//! Reads grids with `CSIMatrixSize[0..2]` where `c0 * c1 * c2 > 1`, preserving
//! Siemens RDA conjugation, timing, and spec2nii-compatible LPS->RAS grid + VOI
//! geometry.

use super::{GridGeometry, MrGrid, MAX_MRSI_BYTES};
use crate::io::common::{parse_number, str2num, Bytes, Res};
use crate::io::geometry;
use num_complex::Complex64;

const BEGIN: &str = ">>> Begin of header <<<";
const END: &str = ">>> End of header <<<";

struct RdaCsiHeader {
    study_date: String,
    sequence: String,
    te: f64,
    tm: Option<f64>,
    tr: f64,
    dwell_us: f64,
    averages: usize,
    mr_freq_mhz: f64,
    bo: f64,
    vector_size: usize,
    csi_matrix: [usize; 3],
    position_vector: Option<[f64; 3]>,
    row_vector: Option<[f64; 3]>,
    col_vector: Option<[f64; 3]>,
    pixel_spacing: [Option<f64>; 3],
    slice_thickness: Option<f64>,
    fov: [Option<f64>; 3],
    data_offset: usize,
}

fn first_num(v: &str) -> Option<f64> {
    str2num(v).and_then(|x| x.first().copied()).or_else(|| parse_number(v.trim()))
}

fn parse_rda_header(data: &[u8]) -> Res<RdaCsiHeader> {
    let mut pos = 0usize;
    let next_line = |pos: &mut usize| -> Option<String> {
        if *pos >= data.len() {
            return None;
        }
        let rest = &data[*pos..];
        let len = rest.iter().position(|&c| c == b'\n').map(|k| k + 1).unwrap_or(rest.len());
        let line: String = rest[..len].iter().map(|&c| c as char).collect();
        *pos += len;
        Some(line)
    };
    let first = next_line(&mut pos).ok_or("This .rda file is empty.")?;
    if !first.contains(BEGIN) && !first.contains(END) && !data.windows(END.len()).any(|w| w == END.as_bytes()) {
        return Err("This is not a Siemens .rda file.".into());
    }

    let mut study_date = String::new();
    let mut sequence = String::new();
    let mut te = None;
    let mut tm = None;
    let mut tr = None;
    let mut dwell_us = None;
    let mut averages = None;
    let mut mr_freq_mhz = None;
    let mut bo = None;
    let mut vector_size = None;
    let mut csi = [None; 3];
    let mut pos_vec = [None; 3];
    let mut row_vec = [None; 3];
    let mut col_vec = [None; 3];
    let mut spacing = [None; 3];
    let mut slice_thickness = None;
    let mut fov = [None; 3];

    let mut line = first;
    while !line.contains(END) {
        let Some(l) = next_line(&mut pos) else {
            return Err("This .rda file has no '>>> End of header <<<' marker.".into());
        };
        line = l;
        if line.contains(BEGIN) || line.contains(END) {
            continue;
        }
        let Some((k, v)) = line.split_once(':') else { continue };
        match k.trim() {
            "StudyDate" => study_date = v.trim().to_string(),
            "SequenceDescription" => sequence = v.trim().to_string(),
            "TE" => te = first_num(v),
            "TM" => tm = first_num(v),
            "TR" => tr = first_num(v),
            "DwellTime" => dwell_us = first_num(v),
            "NumberOfAverages" => averages = first_num(v),
            "MRFrequency" => mr_freq_mhz = first_num(v),
            "MagneticFieldStrength" => bo = first_num(v),
            "VectorSize" => vector_size = first_num(v),
            "CSIMatrixSize[0]" => csi[0] = first_num(v),
            "CSIMatrixSize[1]" => csi[1] = first_num(v),
            "CSIMatrixSize[2]" => csi[2] = first_num(v),
            "PositionVector[0]" => pos_vec[0] = first_num(v),
            "PositionVector[1]" => pos_vec[1] = first_num(v),
            "PositionVector[2]" => pos_vec[2] = first_num(v),
            "RowVector[0]" => row_vec[0] = first_num(v),
            "RowVector[1]" => row_vec[1] = first_num(v),
            "RowVector[2]" => row_vec[2] = first_num(v),
            "ColumnVector[0]" => col_vec[0] = first_num(v),
            "ColumnVector[1]" => col_vec[1] = first_num(v),
            "ColumnVector[2]" => col_vec[2] = first_num(v),
            "PixelSpacingRow" => spacing[0] = first_num(v),
            "PixelSpacingCol" => spacing[1] = first_num(v),
            "PixelSpacing3D" => spacing[2] = first_num(v),
            "SliceThickness" => slice_thickness = first_num(v),
            "FoVWidth" => fov[0] = first_num(v),
            "FoVHeight" => fov[1] = first_num(v),
            "FoV3D" => fov[2] = first_num(v),
            _ => {}
        }
    }

    let need = |v: Option<f64>, name: &str| v.ok_or_else(|| format!("The .rda header is missing {name}."));
    let vs = need(vector_size, "VectorSize")?;
    let c0 = need(csi[0], "CSIMatrixSize[0]")?;
    let c1 = need(csi[1], "CSIMatrixSize[1]")?;
    let c2 = need(csi[2], "CSIMatrixSize[2]")?;
    let to_dim = |v: f64, label: &str| -> Res<usize> {
        if !(v.is_finite() && v >= 1.0 && v.fract() == 0.0 && v <= (usize::MAX as f64)) {
            return Err(format!("Invalid .rda CSI dimension {label}: {v}."));
        }
        Ok(v as usize)
    };
    let vs_u = to_dim(vs, "VectorSize")?;
    let c0_u = to_dim(c0, "CSIMatrixSize[0]")?;
    let c1_u = to_dim(c1, "CSIMatrixSize[1]")?;
    let c2_u = to_dim(c2, "CSIMatrixSize[2]")?;
    let opt3 = |a: [Option<f64>; 3]| Some([a[0]?, a[1]?, a[2]?]);
    Ok(RdaCsiHeader {
        study_date,
        sequence,
        te: need(te, "TE")?,
        tm: tm.filter(|v| v.is_finite() && *v > 0.0),
        tr: need(tr, "TR")?,
        dwell_us: need(dwell_us, "DwellTime")?,
        averages: averages.unwrap_or(1.0).max(1.0) as usize,
        mr_freq_mhz: need(mr_freq_mhz, "MRFrequency")?,
        bo: need(bo, "MagneticFieldStrength")?,
        vector_size: vs_u,
        csi_matrix: [c0_u, c1_u, c2_u],
        position_vector: opt3(pos_vec),
        row_vector: opt3(row_vec),
        col_vector: opt3(col_vec),
        pixel_spacing: spacing,
        slice_thickness,
        fov,
        data_offset: pos,
    })
}

fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

fn det3(cols: [[f64; 3]; 3]) -> f64 {
    let [a, b, c] = cols;
    a[0] * (b[1] * c[2] - b[2] * c[1])
        - b[0] * (a[1] * c[2] - a[2] * c[1])
        + c[0] * (a[1] * b[2] - a[2] * b[1])
}

fn unit(a: [f64; 3]) -> [f64; 3] {
    let n = (a[0] * a[0] + a[1] * a[1] + a[2] * a[2]).sqrt();
    if n > 0.0 { [a[0] / n, a[1] / n, a[2] / n] } else { a }
}

/// Fast header check: true if `data` is a multi-voxel Siemens RDA CSI file.
pub fn is_mrsi(data: &[u8]) -> bool {
    let Ok(h) = parse_rda_header(data) else { return false };
    h.csi_matrix[0]
        .checked_mul(h.csi_matrix[1])
        .and_then(|v| v.checked_mul(h.csi_matrix[2]))
        .is_some_and(|n| n > 1)
}

/// Load a multi-voxel Siemens `.rda` CSI grid into an [`MrGrid`].
pub fn load_mrsi(data: &[u8]) -> Res<MrGrid> {
    let h = parse_rda_header(data)?;
    let [nx, ny, nz] = h.csi_matrix;
    let n_vox = nx
        .checked_mul(ny)
        .and_then(|v| v.checked_mul(nz))
        .ok_or("RDA CSI matrix dimensions overflowed.")?;
    if n_vox <= 1 {
        return Err("This .rda file is single-voxel; use the single-voxel pipeline.".into());
    }
    let nt = h.vector_size;
    let expected_bytes = n_vox
        .checked_mul(nt)
        .and_then(|v| v.checked_mul(16))
        .ok_or("RDA CSI payload size overflowed.")?;
    if expected_bytes > MAX_MRSI_BYTES {
        return Err(format!(
            "RDA CSI payload is {:.1} MB, exceeding the {} MB limit.",
            expected_bytes as f64 / (1024.0 * 1024.0),
            MAX_MRSI_BYTES / (1024 * 1024)
        ));
    }
    let body = Bytes::new(&data[h.data_offset..], ".rda");
    let raw = body.slice(0, expected_bytes).map_err(|_| {
        format!(
            "This .rda CSI file is truncated: expected {nx}x{ny}x{nz}x{nt} complex128 points ({expected_bytes} bytes)."
        )
    })?;

    // Siemens RDA CSI stores time fastest for each voxel (c0, c1, c2 -> x, y, z).
    // Conjugation matches FID-A `io_loadspec_rda`.
    let mut fids = Vec::with_capacity(n_vox * nt);
    for k in 0..(n_vox * nt) {
        let o = k * 16;
        let re = f64::from_le_bytes(raw[o..o + 8].try_into().unwrap());
        let im = f64::from_le_bytes(raw[o + 8..o + 16].try_into().unwrap());
        fids.push(Complex64::new(re, im).conj());
    }

    let mut warnings = Vec::new();
    // Match spec2nii (`spec2nii/Siemens/rda.py` + `dcm_to_nifti_orientation`):
    // xyzMM = [PixelSpacingRow, PixelSpacingCol, SliceThickness], then dcm2niix swaps
    // in-plane spacings so x uses PixelSpacingCol and y uses PixelSpacingRow.
    let row_sp = h.pixel_spacing[0].filter(|&v| v > 0.0).or_else(|| h.fov[1].map(|f| f / ny as f64)).unwrap_or(10.0);
    let col_sp = h.pixel_spacing[1].filter(|&v| v > 0.0).or_else(|| h.fov[0].map(|f| f / nx as f64)).unwrap_or(10.0);
    let dx = col_sp;
    let dy = row_sp;
    let dz = h
        .slice_thickness
        .filter(|&v| v > 0.0)
        .or_else(|| h.pixel_spacing[2].filter(|&v| v > 0.0))
        .or_else(|| h.fov[2].map(|f| f / nz as f64))
        .unwrap_or(10.0);

    let (affine, source) = match (h.row_vector, h.col_vector, h.position_vector) {
        (Some(rv), Some(cv), Some(pv)) => {
            let r = unit(rv);
            let c = unit(cv);
            let mut n = unit(cross(r, c));
            if det3([r, c, n]) < 0.0 {
                n = [-n[0], -n[1], -n[2]];
            }
            // Build LPS Q44 with columns [r * dx, c * dy, n * dz] and origin pv.
            let mut q44 = [
                [r[0] * dx, c[0] * dy, n[0] * dz, pv[0]],
                [r[1] * dx, c[1] * dy, n[1] * dz, pv[1]],
                [r[2] * dx, c[2] * dy, n[2] * dz, pv[2]],
                [0.0, 0.0, 0.0, 1.0],
            ];
            // spec2nii `verify_slice_dir`: ensure increasing slice index moves in +dominant LPS axis.
            if nz >= 2 {
                let mut i_sl = 0usize;
                if q44[1][2].abs() >= q44[0][2].abs() && q44[1][2].abs() >= q44[2][2].abs() {
                    i_sl = 1;
                }
                if q44[2][2].abs() >= q44[0][2].abs() && q44[2][2].abs() >= q44[1][2].abs() {
                    i_sl = 2;
                }
                let pos1 = q44[i_sl][2] * ((nz - 1) as f64) + q44[i_sl][3];
                if pos1 < q44[i_sl][3] {
                    for row in 0..3 {
                        q44[row][2] = -q44[row][2];
                    }
                }
            }
            // Convert LPS -> RAS (negate rows 0 and 1).
            for col in 0..4 {
                q44[0][col] = -q44[0][col];
                q44[1][col] = -q44[1][col];
            }
            // spec2nii `apply_half_voxel_shift`: shift origin by +0.5 along x and y ONLY (not slice z).
            for row in 0..3 {
                q44[row][3] += 0.5 * q44[row][0] + 0.5 * q44[row][1];
            }
            (q44, "Siemens RDA CSI PositionVector, RowVector, ColumnVector")
        }
        _ => {
            warnings.push("Siemens RDA header lacked full orientation vectors; using diagonal pixel spacing affine.".into());
            (
                [
                    [dx, 0.0, 0.0, 0.0],
                    [0.0, dy, 0.0, 0.0],
                    [0.0, 0.0, dz, 0.0],
                    [0.0, 0.0, 0.0, 1.0],
                ],
                "Siemens RDA pixel spacing fallback",
            )
        }
    };

    let dwelltime = h.dwell_us / 1_000_000.0;
    let spectralwidth = 1.0 / dwelltime;
    let txfrq = h.mr_freq_mhz * 1_000_000.0;
    let voi = geometry::rda(data);

    Ok(MrGrid {
        dims: [nx, ny, nz],
        n_pts: nt,
        fids,
        geometry: GridGeometry {
            affine,
            sform: Some(affine),
            qform: None,
            sform_code: 1,
            qform_code: 0,
            voxel_size_mm: [dx, dy, dz],
            source_nifti_version: None,
            source,
            voi,
        },
        dwelltime,
        spectralwidth,
        txfrq,
        bo: h.bo,
        te: h.te,
        tr: h.tr,
        tm: h.tm,
        seq: h.sequence,
        date: h.study_date,
        manufacturer: Some("Siemens".into()),
        nucleus: "1H".into(),
        raw_averages: h.averages,
        center_ppm: 4.6082,
        format_label: "Siemens RDA (CSI)",
        hamming_applied: false,
        warnings,
    })
}
