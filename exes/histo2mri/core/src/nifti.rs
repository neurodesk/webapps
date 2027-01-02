//! NIfTI-1 reading as SimpleITK does it (geometry in LPS), and `io.load_mri`: reorient to LPS
//! (`sitk.DICOMOrient`), permute for the cutting plane (`ORIENTATION_PERMUTE`) and flip the
//! in-plane axes to the viewer frame (`VIEW_AXES`).

use crate::geometry::Geometry;
use crate::{Result, bail};
use neurodesk_nifti::Nifti1Header;
use neurodesk_nifti::affine::{qform_rotation_clamped, sform_affine};
use neurodesk_nifti::gzip::decompress;

/// A 3D float32 volume, x fastest (numpy (z, y, x) C order).
#[derive(Debug, Clone)]
pub struct Volume {
    pub geometry: Geometry,
    pub data: Vec<f32>,
}

impl Volume {
    pub fn dims(&self) -> (usize, usize, usize) {
        let [x, y, z] = self.geometry.size;
        (x, y, z)
    }
}

/// gunzip if the bytes are gzip, else return them unchanged.
pub fn maybe_gunzip(bytes: &[u8]) -> Result<Vec<u8>> {
    decompress(bytes, None, "")
        .map(|cow| cow.into_owned())
        .map_err(crate::Error)
}

/// Read a NIfTI-1 file (.nii or .nii.gz bytes) as float32 with SimpleITK's geometry.
pub fn read_nifti(bytes: &[u8]) -> Result<Volume> {
    let b = maybe_gunzip(bytes)?;
    if b.len() < 348 {
        bail!("Not a NIfTI file");
    }
    let hdr = Nifti1Header::decode_checked(&b)
        .map_err(|_| crate::Error("Not a NIfTI-1 file (NIfTI-2 is not supported)".into()))?;
    let ndim = hdr.dim[0];
    if !(2..=4).contains(&ndim) {
        bail!("Expected a 3D NIfTI volume, got {ndim} dimensions");
    }
    let nx = hdr.dim[1].max(1) as usize;
    let ny = hdr.dim[2].max(1) as usize;
    let nz = if ndim >= 3 {
        hdr.dim[3].max(1) as usize
    } else {
        1
    };
    if ndim == 4 && hdr.dim[4] > 1 {
        bail!("Expected a 3D NIfTI volume, got a 4D one");
    }
    let vox_offset_raw = hdr.vox_offset;
    if !vox_offset_raw.is_finite() || vox_offset_raw < 0.0 || vox_offset_raw > b.len() as f32 {
        bail!("Invalid NIfTI vox_offset");
    }
    let min_offset = if neurodesk_nifti::has_nifti1_magic(&b) {
        352
    } else {
        348
    };
    let vox_offset = (vox_offset_raw as usize).max(min_offset);
    if vox_offset > b.len() {
        bail!("Truncated NIfTI data");
    }
    let n = nx
        .checked_mul(ny)
        .and_then(|v| v.checked_mul(nz))
        .ok_or_else(|| crate::Error("NIfTI dimensions overflow".into()))?;
    let data_bytes = &b[vox_offset..];
    let (width, decode) = hdr.scalar_decoder().map_err(|_| {
        crate::Error(format!(
            "NIfTI datatype {} is not supported",
            hdr.datatype()
        ))
    })?;
    let needed = n
        .checked_mul(width)
        .ok_or_else(|| crate::Error("NIfTI data size overflow".into()))?;
    if data_bytes.len() < needed {
        bail!("Truncated NIfTI data");
    }
    // A zero or non-finite scl_slope means no scaling (NIfTI-1; nibabel and ITK read it so).
    let (slope, inter) = hdr.effective_scaling();
    let scale = slope != 1.0 || inter != 0.0;
    let mut data = Vec::with_capacity(n);
    for chunk in data_bytes[..needed].chunks_exact(width) {
        let v = decode(chunk);
        data.push(if scale {
            (v * slope + inter) as f32
        } else {
            v as f32
        });
    }
    let spacing = [
        (hdr.pixdim[1] as f64).abs(),
        (hdr.pixdim[2] as f64).abs(),
        if nz > 1 || ndim >= 3 {
            (hdr.pixdim[3] as f64).abs()
        } else {
            1.0
        },
    ];
    let lps = [-1.0, -1.0, 1.0];
    let (origin, direction) = if hdr.sform_code > 0 {
        let s = sform_affine(&hdr.srow);
        let mut d = [0.0; 9];
        for i in 0..3 {
            for j in 0..3 {
                d[3 * i + j] = lps[i] * s[i][j] / spacing[j];
            }
        }
        ([-s[0][3], -s[1][3], s[2][3]], d)
    } else if hdr.qform_code > 0 {
        let r = qform_rotation_clamped(&hdr);
        let mut d = [0.0; 9];
        for i in 0..3 {
            for j in 0..3 {
                d[3 * i + j] = lps[i] * r[i][j];
            }
        }
        (
            [
                -(hdr.qoffset[0] as f64),
                -(hdr.qoffset[1] as f64),
                hdr.qoffset[2] as f64,
            ],
            d,
        )
    } else {
        ([0.0; 3], [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0])
    };
    Ok(Volume {
        geometry: Geometry {
            size: [nx, ny, nz],
            spacing,
            origin,
            direction,
        },
        data,
    })
}

/// `io.ORIENTATION_PERMUTE`.
pub fn orientation_permute(orientation: &str) -> Result<[usize; 3]> {
    Ok(match orientation {
        "axial" => [0, 1, 2],
        "coronal" => [0, 2, 1],
        "sagittal" => [1, 2, 0],
        other => bail!("Unknown orientation {other:?}; expected axial, coronal or sagittal"),
    })
}

fn view_axes(orientation: &str) -> [char; 2] {
    match orientation {
        "axial" => ['L', 'P'],
        "coronal" => ['L', 'I'],
        _ => ['A', 'I'],
    }
}

fn opposite(c: char) -> char {
    match c {
        'L' => 'R',
        'R' => 'L',
        'A' => 'P',
        'P' => 'A',
        'S' => 'I',
        _ => 'S',
    }
}

/// How the loaded MRI relates to the stored file (for the v5 transform).
#[derive(Debug, Clone, serde::Serialize)]
pub struct MriFrame {
    pub permute: [usize; 3],
    pub view_flip: [bool; 3],
    pub view_axes: [char; 3],
}

/// `io.load_mri`: the volume in the pipeline frame (cutting plane x-y, slicing axis z).
pub fn load_mri(raw: &Volume, orientation: &str) -> Result<(Volume, MriFrame)> {
    let order_cut = orientation_permute(orientation)?;
    // Track, for each current axis, the raw axis and whether it is reversed.
    let mut map: [(usize, bool); 3] = [(0, false), (1, false), (2, false)];
    let mut g = raw.geometry.clone();

    // DICOMOrient(LPS): permute so axis i points along world axis i, then flip negative axes.
    let mut world_of = [0usize; 3];
    let mut sign_of = [1.0f64; 3];
    for axis in 0..3 {
        let col = [
            g.direction[axis],
            g.direction[3 + axis],
            g.direction[6 + axis],
        ];
        let mut dom = 0;
        for k in 1..3 {
            if col[k].abs() > col[dom].abs() {
                dom = k;
            }
        }
        world_of[axis] = dom;
        sign_of[axis] = col[dom].signum();
    }
    let mut order = [usize::MAX; 3];
    for axis in 0..3 {
        if order[world_of[axis]] != usize::MAX {
            bail!("The MRI is too oblique to reorient (two axes point along the same direction)");
        }
        order[world_of[axis]] = axis;
    }
    g = g.permuted(order);
    map = [map[order[0]], map[order[1]], map[order[2]]];
    let flips = [
        sign_of[order[0]] < 0.0,
        sign_of[order[1]] < 0.0,
        sign_of[order[2]] < 0.0,
    ];
    if flips.iter().any(|&f| f) {
        g = g.flipped(flips);
        for a in 0..3 {
            map[a].1 ^= flips[a];
        }
    }
    // Cutting-plane permutation.
    g = g.permuted(order_cut);
    map = [map[order_cut[0]], map[order_cut[1]], map[order_cut[2]]];
    // View flips.
    let codes = g.axis_codes();
    let wanted = view_axes(orientation);
    let mut vflip = [false; 3];
    for a in 0..2 {
        if codes[a] == wanted[a] {
            vflip[a] = false;
        } else if codes[a] == opposite(wanted[a]) {
            vflip[a] = true;
        } else {
            bail!(
                "{orientation}: in-plane axis {a} points {}, expected {} or {}",
                codes[a],
                wanted[a],
                opposite(wanted[a])
            );
        }
    }
    if vflip.iter().any(|&f| f) {
        g = g.flipped(vflip);
        for a in 0..3 {
            map[a].1 ^= vflip[a];
        }
    }
    let canonical = [
        ['L', 'P', 'S'][order_cut[0]],
        ['L', 'P', 'S'][order_cut[1]],
        ['L', 'P', 'S'][order_cut[2]],
    ];
    let view_axes = g.axis_codes();
    let view_flip = [
        canonical[0] != view_axes[0],
        canonical[1] != view_axes[1],
        canonical[2] != view_axes[2],
    ];

    // Gather the data.
    let rs = raw.geometry.size;
    let rstride = [1usize, rs[0], rs[0] * rs[1]];
    let fs = g.size;
    let mut data = vec![0f32; fs[0] * fs[1] * fs[2]];
    let mut off = [0isize; 3];
    let mut step = [0isize; 3];
    for a in 0..3 {
        let (src, flip) = map[a];
        if flip {
            off[a] = ((rs[src] - 1) * rstride[src]) as isize;
            step[a] = -(rstride[src] as isize);
        } else {
            off[a] = 0;
            step[a] = rstride[src] as isize;
        }
    }
    let mut p = 0;
    for k in 0..fs[2] {
        let bk = off[0] + off[1] + off[2] + step[2] * k as isize;
        for j in 0..fs[1] {
            let bj = bk + step[1] * j as isize;
            for i in 0..fs[0] {
                data[p] = raw.data[(bj + step[0] * i as isize) as usize];
                p += 1;
            }
        }
    }
    Ok((
        Volume { geometry: g, data },
        MriFrame {
            permute: order_cut,
            view_flip,
            view_axes,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncated_gzip_optional_fields_return_error() {
        let mut extra = vec![0u8; 20];
        extra[0] = 0x1f;
        extra[1] = 0x8b;
        extra[3] = 4; // FEXTRA
        extra[10] = 0xff;
        extra[11] = 0x00; // xlen = 255 > remaining
        assert!(maybe_gunzip(&extra).is_err());

        let mut fname = vec![0x41u8; 20];
        fname[0] = 0x1f;
        fname[1] = 0x8b;
        fname[3] = 8; // FNAME with no NUL terminator
        assert!(maybe_gunzip(&fname).is_err());
    }

    #[test]
    fn invalid_vox_offset_and_dimension_overflow_return_error() {
        let mut buf = vec![0u8; 360];
        buf[0..4].copy_from_slice(&348i32.to_le_bytes());
        buf[40..42].copy_from_slice(&3i16.to_le_bytes());
        buf[42..44].copy_from_slice(&2i16.to_le_bytes());
        buf[44..46].copy_from_slice(&2i16.to_le_bytes());
        buf[46..48].copy_from_slice(&2i16.to_le_bytes());
        buf[70..72].copy_from_slice(&2i16.to_le_bytes()); // uint8
        buf[108..112].copy_from_slice(&99999.0f32.to_le_bytes());
        assert!(read_nifti(&buf).is_err());

        buf[108..112].copy_from_slice(&352.0f32.to_le_bytes());
        buf[42..44].copy_from_slice(&30000i16.to_le_bytes());
        buf[44..46].copy_from_slice(&30000i16.to_le_bytes());
        buf[46..48].copy_from_slice(&30000i16.to_le_bytes());
        buf[70..72].copy_from_slice(&64i16.to_le_bytes()); // float64
        assert!(read_nifti(&buf).is_err());
    }
}
