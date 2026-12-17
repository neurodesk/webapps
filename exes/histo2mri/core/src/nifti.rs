//! NIfTI-1 reading as SimpleITK does it (geometry in LPS), and `io.load_mri`: reorient to LPS
//! (`sitk.DICOMOrient`), permute for the cutting plane (`ORIENTATION_PERMUTE`) and flip the
//! in-plane axes to the viewer frame (`VIEW_AXES`).

use crate::geometry::Geometry;
use crate::{Result, bail};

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
    if bytes.len() < 18 || bytes[0] != 0x1f || bytes[1] != 0x8b {
        return Ok(bytes.to_vec());
    }
    // Concatenated gzip members are allowed.
    let mut out = Vec::new();
    let mut at = 0usize;
    while at + 18 <= bytes.len() && bytes[at] == 0x1f && bytes[at + 1] == 0x8b {
        let flags = bytes[at + 3];
        let mut p = at + 10;
        if flags & 4 != 0 {
            let xlen = u16::from_le_bytes([bytes[p], bytes[p + 1]]) as usize;
            p += 2 + xlen;
        }
        if flags & 8 != 0 {
            while bytes[p] != 0 {
                p += 1;
            }
            p += 1;
        }
        if flags & 16 != 0 {
            while bytes[p] != 0 {
                p += 1;
            }
            p += 1;
        }
        if flags & 2 != 0 {
            p += 2;
        }
        let mut state =
            miniz_oxide::inflate::stream::InflateState::new(miniz_oxide::DataFormat::Raw);
        let start = out.len();
        let mut chunk = vec![0u8; 1 << 20];
        let mut input = &bytes[p..];
        loop {
            let res = miniz_oxide::inflate::stream::inflate(
                &mut state,
                input,
                &mut chunk,
                miniz_oxide::MZFlush::None,
            );
            input = &input[res.bytes_consumed..];
            out.extend_from_slice(&chunk[..res.bytes_written]);
            match res.status {
                Ok(miniz_oxide::MZStatus::StreamEnd) => break,
                Ok(_) => {
                    if res.bytes_consumed == 0 && res.bytes_written == 0 {
                        bail!("Truncated gzip stream");
                    }
                }
                Err(e) => bail!("gzip error: {e:?}"),
            }
        }
        let _ = start;
        let consumed = bytes.len() - p - input.len();
        at = p + consumed + 8; // CRC32 + ISIZE
    }
    Ok(out)
}

fn f32le(b: &[u8], at: usize) -> f32 {
    f32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}
fn i16le(b: &[u8], at: usize) -> i16 {
    i16::from_le_bytes([b[at], b[at + 1]])
}

/// Read a NIfTI-1 file (.nii or .nii.gz bytes) as float32 with SimpleITK's geometry.
pub fn read_nifti(bytes: &[u8]) -> Result<Volume> {
    let b = maybe_gunzip(bytes)?;
    if b.len() < 348 {
        bail!("Not a NIfTI file");
    }
    let mut h = b[..348].to_vec();
    let sizeof_hdr = i32::from_le_bytes([h[0], h[1], h[2], h[3]]);
    let swap = if sizeof_hdr == 348 {
        false
    } else if sizeof_hdr.swap_bytes() == 348 {
        true
    } else {
        bail!("Not a NIfTI-1 file (NIfTI-2 is not supported)");
    };
    if swap {
        // Swap the numeric header fields we read below.
        let swap_n = |h: &mut [u8], at: usize, n: usize, w: usize| {
            for k in 0..n {
                h[at + k * w..at + (k + 1) * w].reverse();
            }
        };
        swap_n(&mut h, 40, 8, 2); // dim
        swap_n(&mut h, 70, 2, 2); // datatype, bitpix
        swap_n(&mut h, 76, 8, 4); // pixdim
        swap_n(&mut h, 108, 3, 4); // vox_offset, scl_slope, scl_inter
        swap_n(&mut h, 252, 2, 2); // qform_code, sform_code
        swap_n(&mut h, 256, 18, 4); // quatern, qoffset, srow
    }
    let ndim = i16le(&h, 40);
    if !(2..=4).contains(&ndim) {
        bail!("Expected a 3D NIfTI volume, got {ndim} dimensions");
    }
    let nx = i16le(&h, 42).max(1) as usize;
    let ny = i16le(&h, 44).max(1) as usize;
    let nz = if ndim >= 3 {
        i16le(&h, 46).max(1) as usize
    } else {
        1
    };
    if ndim == 4 && i16le(&h, 48) > 1 {
        bail!("Expected a 3D NIfTI volume, got a 4D one");
    }
    let datatype = i16le(&h, 70);
    let pixdim: Vec<f64> = (0..8).map(|k| f32le(&h, 76 + 4 * k) as f64).collect();
    let vox_offset = f32le(&h, 108) as usize;
    let slope = f32le(&h, 112) as f64;
    let inter = f32le(&h, 116) as f64;
    let qform_code = i16le(&h, 252);
    let sform_code = i16le(&h, 254);
    let n = nx * ny * nz;
    let data_bytes = &b[vox_offset.max(348)..];
    let (width, rd): (usize, fn(&[u8]) -> f64) = match datatype {
        2 => (1, |s| s[0] as f64),
        256 => (1, |s| s[0] as i8 as f64),
        4 => (2, |s| i16::from_le_bytes([s[0], s[1]]) as f64),
        512 => (2, |s| u16::from_le_bytes([s[0], s[1]]) as f64),
        8 => (4, |s| i32::from_le_bytes([s[0], s[1], s[2], s[3]]) as f64),
        768 => (4, |s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]) as f64),
        16 => (4, |s| f32::from_le_bytes([s[0], s[1], s[2], s[3]]) as f64),
        64 => (8, |s| {
            f64::from_le_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]])
        }),
        _ => bail!("NIfTI datatype {datatype} is not supported"),
    };
    if data_bytes.len() < n * width {
        bail!("Truncated NIfTI data");
    }
    // A zero or non-finite scl_slope means no scaling (NIfTI-1; nibabel and ITK read it so).
    let scale = slope != 0.0 && slope.is_finite() && !(slope == 1.0 && inter == 0.0);
    let mut data = Vec::with_capacity(n);
    let mut tmp = [0u8; 8];
    for k in 0..n {
        let s = &data_bytes[k * width..(k + 1) * width];
        let v = if swap {
            tmp[..width].copy_from_slice(s);
            tmp[..width].reverse();
            rd(&tmp[..width])
        } else {
            rd(s)
        };
        data.push(if scale {
            (v * slope + inter) as f32
        } else {
            v as f32
        });
    }
    let spacing = [
        pixdim[1].abs(),
        pixdim[2].abs(),
        if nz > 1 || ndim >= 3 {
            pixdim[3].abs()
        } else {
            1.0
        },
    ];
    let (origin, direction) = if sform_code > 0 && (qform_code <= 0 || sform_code > 0) {
        let srow: Vec<f64> = (0..12).map(|k| f32le(&h, 280 + 4 * k) as f64).collect();
        let lps = [-1.0, -1.0, 1.0];
        let mut d = [0.0; 9];
        for i in 0..3 {
            for j in 0..3 {
                d[3 * i + j] = lps[i] * srow[4 * i + j] / spacing[j];
            }
        }
        ([-srow[3], -srow[7], srow[11]], d)
    } else if qform_code > 0 {
        let qb = f32le(&h, 256) as f64;
        let qc = f32le(&h, 260) as f64;
        let qd = f32le(&h, 264) as f64;
        let qx = f32le(&h, 268) as f64;
        let qy = f32le(&h, 272) as f64;
        let qz = f32le(&h, 276) as f64;
        let mut a = 1.0 - (qb * qb + qc * qc + qd * qd);
        let (b_, c_, d_) = if a < 1e-7 {
            let n = (qb * qb + qc * qc + qd * qd).sqrt();
            a = 0.0;
            (qb / n, qc / n, qd / n)
        } else {
            a = a.sqrt();
            (qb, qc, qd)
        };
        let qfac = if pixdim[0] < 0.0 { -1.0 } else { 1.0 };
        let r = [
            [
                a * a + b_ * b_ - c_ * c_ - d_ * d_,
                2.0 * (b_ * c_ - a * d_),
                2.0 * (b_ * d_ + a * c_) * qfac,
            ],
            [
                2.0 * (b_ * c_ + a * d_),
                a * a + c_ * c_ - b_ * b_ - d_ * d_,
                2.0 * (c_ * d_ - a * b_) * qfac,
            ],
            [
                2.0 * (b_ * d_ - a * c_),
                2.0 * (c_ * d_ + a * b_),
                (a * a + d_ * d_ - c_ * c_ - b_ * b_) * qfac,
            ],
        ];
        let lps = [-1.0, -1.0, 1.0];
        let mut d = [0.0; 9];
        for i in 0..3 {
            for j in 0..3 {
                d[3 * i + j] = lps[i] * r[i][j];
            }
        }
        ([-qx, -qy, qz], d)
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
