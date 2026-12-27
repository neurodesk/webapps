//! Multi-voxel NIfTI-MRS (.nii / .nii.gz) reader for MRSI / CSI.
//! Supports NIfTI-1 and NIfTI-2, little- and big-endian, complex64 (32) and
//! complex128 (1792), optional `DIM_COIL` (first-point phase/SNR-weighted
//! combination) and `DIM_DYN` (averaging), and full sform/qform + VOI geometry.

use super::{GridGeometry, MrGrid, MAX_MRSI_BYTES};
use crate::io::common::{maybe_gunzip_bounded, maybe_gunzip_prefix, Bytes, Res};
use crate::io::geometry::Voxel;
use num_complex::Complex64;
use serde_json::Value;

/// Maximum header + extension prefix read when sniffing `.nii.gz` for MRSI.
const SNIFF_PREFIX_BYTES: usize = 2 * 1024 * 1024;

struct NiftiMrsHeader {
    version: u8,
    dim: [i64; 8],
    pixdim: [f64; 8],
    xyzt_units: i32,
    datatype: i16,
    vox_offset: usize,
    big_endian: bool,
    sform_code: i16,
    qform_code: i16,
    sform: Option<[[f64; 4]; 4]>,
    qform: Option<[[f64; 4]; 4]>,
    extensions: Vec<(i32, Vec<u8>)>,
}

fn xyzt_scales(xyzt_units: i32) -> Res<(f64, f64)> {
    let xyz_code = xyzt_units & 0x07;
    let xyz_scale = match xyz_code {
        0 | 2 => 1.0,     // unknown or millimetres -> mm
        1 => 1000.0,      // metres -> mm
        3 => 1e-3,        // micrometres -> mm
        c => return Err(format!("Unsupported NIfTI spatial unit code {c}.")),
    };
    let t_code = xyzt_units & 0x38;
    let t_scale = match t_code {
        0 | 8 => 1.0,     // unknown or seconds -> s
        16 => 1e-3,       // milliseconds -> s
        24 => 1e-6,       // microseconds -> s
        c => return Err(format!("Unsupported NIfTI temporal unit code {c} (expected seconds, ms, or us).")),
    };
    Ok((xyz_scale, t_scale))
}

fn scale_affine_xyz(a: &mut [[f64; 4]; 4], scale: f64) {
    if (scale - 1.0).abs() <= 1e-15 {
        return;
    }
    for row in a.iter_mut().take(3) {
        for v in row.iter_mut() {
            *v *= scale;
        }
    }
}

fn parse_header_full(b: &Bytes) -> Res<NiftiMrsHeader> {
    let le = b.i32le(0)?;
    let be = i32::from_be_bytes(le.to_le_bytes());
    let (v2, big) = match (le, be) {
        (348, _) => (false, false),
        (540, _) => (true, false),
        (_, 348) => (false, true),
        (_, 540) => (true, true),
        _ => return Err("This is not a NIfTI file (header size is neither 348 nor 540).".into()),
    };
    let rd = |off: usize, n: usize| -> Res<Vec<u8>> {
        let mut v = b.slice(off, n)?.to_vec();
        if big {
            v.reverse();
        }
        Ok(v)
    };
    let i16_ = |off| -> Res<i16> { let v = rd(off, 2)?; Ok(i16::from_le_bytes([v[0], v[1]])) };
    let i32_ = |off| -> Res<i32> { let v = rd(off, 4)?; Ok(i32::from_le_bytes([v[0], v[1], v[2], v[3]])) };
    let i64_ = |off| -> Res<i64> { let v = rd(off, 8)?; Ok(i64::from_le_bytes(v.try_into().unwrap())) };
    let f32_ = |off| -> Res<f32> { let v = rd(off, 4)?; Ok(f32::from_le_bytes([v[0], v[1], v[2], v[3]])) };
    let f64_ = |off| -> Res<f64> { let v = rd(off, 8)?; Ok(f64::from_le_bytes(v.try_into().unwrap())) };

    let mut dim = [0i64; 8];
    let mut pixdim = [0f64; 8];
    let (datatype, vox, ext_at, qform_code, sform_code, q_off, srow_off, pix0, width, xyzt_units);
    if v2 {
        datatype = i16_(12)?;
        for k in 0..8 {
            dim[k] = i64_(16 + 8 * k)?;
            pixdim[k] = f64_(104 + 8 * k)?;
        }
        vox = i64_(168)?;
        ext_at = 540;
        qform_code = i32_(344)?.clamp(-1, 255) as i16;
        sform_code = i32_(348)?.clamp(-1, 255) as i16;
        q_off = [352, 360, 368, 376, 384, 392];
        srow_off = 400;
        pix0 = 104;
        width = 8usize;
        xyzt_units = i32_(500)?;
    } else {
        datatype = i16_(70)?;
        for k in 0..8 {
            dim[k] = i16_(40 + 2 * k)? as i64;
            pixdim[k] = f32_(76 + 4 * k)? as f64;
        }
        let vox_f = f32_(108)?;
        if !vox_f.is_finite() || vox_f < 0.0 || vox_f > (i64::MAX as f32) {
            return Err("This NIfTI file has an invalid data offset.".into());
        }
        vox = vox_f as i64;
        ext_at = 348;
        qform_code = i16_(252)?;
        sform_code = i16_(254)?;
        q_off = [256, 260, 264, 268, 272, 276];
        srow_off = 280;
        pix0 = 76;
        width = 4usize;
        xyzt_units = b.u8(123)? as i32;
    }
    let (xyz_scale, _t_scale) = xyzt_scales(xyzt_units)?;
    if vox < ext_at as i64 {
        return Err(format!(
            "This NIfTI file has an invalid vox_offset ({vox}); must be at least header size ({ext_at})."
        ));
    }
    let vox = usize::try_from(vox).map_err(|_| "NIfTI vox_offset overflows platform pointer size.")?;
    let real = |off: usize| -> Res<f64> { if v2 { f64_(off) } else { Ok(f32_(off)? as f64) } };

    let sform = if sform_code > 0 {
        let mut a = [[0.0; 4]; 4];
        a[3][3] = 1.0;
        for (r, row) in a.iter_mut().take(3).enumerate() {
            for (c, v) in row.iter_mut().enumerate() {
                *v = real(srow_off + width * (4 * r + c))?;
            }
        }
        scale_affine_xyz(&mut a, xyz_scale);
        Some(a)
    } else {
        None
    };

    let qform = if qform_code > 0 {
        let (mut qb, mut qc, mut qd) = (real(q_off[0])?, real(q_off[1])?, real(q_off[2])?);
        let q_sq = qb * qb + qc * qc + qd * qd;
        let qa = if q_sq >= 1.0 {
            if q_sq > 1.0 + 1e-6 {
                let qn = q_sq.sqrt();
                qb /= qn;
                qc /= qn;
                qd /= qn;
            }
            0.0
        } else {
            (1.0 - q_sq).sqrt()
        };
        let qfac = if real(pix0)? < 0.0 { -1.0 } else { 1.0 };
        let pix = [real(pix0 + width)?, real(pix0 + 2 * width)?, real(pix0 + 3 * width)? * qfac];
        let r = [
            [qa * qa + qb * qb - qc * qc - qd * qd, 2.0 * (qb * qc - qa * qd), 2.0 * (qb * qd + qa * qc)],
            [2.0 * (qb * qc + qa * qd), qa * qa + qc * qc - qb * qb - qd * qd, 2.0 * (qc * qd - qa * qb)],
            [2.0 * (qb * qd - qa * qc), 2.0 * (qc * qd + qa * qb), qa * qa + qd * qd - qc * qc - qb * qb],
        ];
        let mut a = [[0.0; 4]; 4];
        a[3][3] = 1.0;
        for i in 0..3 {
            for j in 0..3 {
                a[i][j] = r[i][j] * pix[j];
            }
            a[i][3] = real(q_off[3 + i])?;
        }
        scale_affine_xyz(&mut a, xyz_scale);
        Some(a)
    } else {
        None
    };

    let mut extensions = Vec::new();
    if b.len() >= ext_at + 4 && b.u8(ext_at)? != 0 {
        if vox < ext_at + 4 {
            return Err("This NIfTI file sets the extension flag but vox_offset overlaps the extender.".into());
        }
        let mut p = ext_at + 4;
        while p + 8 <= vox && p + 8 <= b.len() {
            let esize = i32_(p)?;
            let ecode = i32_(p + 4)?;
            let esize_u = usize::try_from(esize).map_err(|_| "This NIfTI file has a negative extension size.")?;
            let end = p
                .checked_add(esize_u)
                .ok_or("This NIfTI file has an overflowing extension size.")?;
            if esize_u < 8 || end > vox || end > b.len() {
                return Err("This NIfTI file has a truncated or out-of-bounds header extension.".into());
            }
            extensions.push((ecode, b.b[p + 8..end].to_vec()));
            p = end;
        }
    }
    if !(1..=7).contains(&dim[0]) {
        return Err(format!("This NIfTI file declares {} dimensions.", dim[0]));
    }
    Ok(NiftiMrsHeader {
        version: if v2 { 2 } else { 1 },
        dim,
        pixdim,
        xyzt_units,
        datatype,
        vox_offset: vox,
        big_endian: big,
        sform_code,
        qform_code,
        sform,
        qform,
        extensions,
    })
}

fn header_json_from(h: &NiftiMrsHeader) -> Res<Value> {
    let ext = h
        .extensions
        .iter()
        .find(|(c, _)| *c == 44)
        .or_else(|| h.extensions.first())
        .ok_or("This NIfTI file has no NIfTI-MRS JSON header extension.")?;
    let txt: Vec<u8> = ext.1.iter().copied().filter(|&c| c != 0).collect();
    serde_json::from_slice(&txt).map_err(|e| format!("Invalid NIfTI-MRS JSON header extension: {e}"))
}

fn json_f64(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::Array(a) => a.first().and_then(json_f64),
        _ => None,
    }
}

fn json_str(v: &Value) -> Option<&str> {
    match v {
        Value::String(s) => Some(s.as_str()),
        Value::Array(a) => a.first().and_then(json_str),
        _ => None,
    }
}

fn parse_voi_affine(js: &Value) -> Option<Voxel> {
    let v = js.get("VOI")?;
    let mut a = [[0.0; 4]; 4];
    if let Some(rows) = v.as_array() {
        if rows.len() == 4 && rows[0].is_array() {
            for r in 0..4 {
                let row = rows[r].as_array()?;
                if row.len() != 4 {
                    return None;
                }
                for c in 0..4 {
                    a[r][c] = row[c].as_f64()?;
                }
            }
        } else if rows.len() == 16 {
            for r in 0..4 {
                for c in 0..4 {
                    a[r][c] = rows[r * 4 + c].as_f64()?;
                }
            }
        } else {
            return None;
        }
    } else {
        return None;
    }
    let voxel = Voxel { affine: a, source: "NIfTI-MRS VOI extension" };
    let sz = voxel.size_mm();
    (a.iter().flatten().all(|x| x.is_finite()) && sz.iter().all(|&s| s > 0.0 && s < 1000.0)).then_some(voxel)
}

fn column_norms(a: &[[f64; 4]; 4]) -> [f64; 3] {
    let n = |c: usize| (a[0][c] * a[0][c] + a[1][c] * a[1][c] + a[2][c] * a[2][c]).sqrt();
    [n(0), n(1), n(2)]
}

fn dim_usize(d: i64, name: &str) -> Res<usize> {
    if d < 0 {
        return Err(format!("NIfTI-MRS dimension {name} is negative ({d})."));
    }
    usize::try_from(d).map_err(|_| format!("NIfTI-MRS dimension {name} ({d}) overflows platform size."))
}

/// Fast header check: true if `data` is a NIfTI-MRS file with `nx * ny * nz > 1`.
/// Decompresses only the header + extension prefix so large `.nii.gz` files are
/// never fully inflated just to classify them.
pub fn is_mrsi(data: &[u8]) -> bool {
    let Ok(raw) = maybe_gunzip_prefix(data, SNIFF_PREFIX_BYTES) else { return false };
    let Ok(h) = parse_header_full(&Bytes::new(&raw, "NIfTI-MRS")) else { return false };
    if h.dim[0] < 4 {
        return false;
    }
    let (Ok(nx), Ok(ny), Ok(nz), Ok(nt)) = (
        dim_usize(h.dim[1], "nx"),
        dim_usize(h.dim[2], "ny"),
        dim_usize(h.dim[3], "nz"),
        dim_usize(h.dim[4], "nt"),
    ) else {
        return false;
    };
    let Some(n_vox) = nx.checked_mul(ny).and_then(|v| v.checked_mul(nz)) else { return false };
    if n_vox <= 1 || nt < 16 {
        return false;
    }
    header_json_from(&h).is_ok()
}

/// Load a multi-voxel NIfTI-MRS (`.nii` / `.nii.gz`) dataset into an [`MrGrid`].
pub fn load_mrsi(data: &[u8]) -> Res<MrGrid> {
    let raw = maybe_gunzip_bounded(data, MAX_MRSI_BYTES)?;
    let b = Bytes::new(&raw, "NIfTI-MRS");
    let h = parse_header_full(&b)?;
    let js = header_json_from(&h)?;

    // Reject k-space data clearly (MRSI requires spatial image space).
    if let Some(ks) = js.get("kSpace") {
        let is_kspace = match ks {
            Value::Bool(flag) => *flag,
            Value::Array(arr) => arr.iter().any(|v| v.as_bool() == Some(true)),
            _ => false,
        };
        if is_kspace {
            return Err("This NIfTI-MRS file stores un-reconstructed k-space data (kSpace=true); reconstruct it to spatial image space before fitting.".into());
        }
    }

    let nd = dim_usize(h.dim[0], "ndim")?;
    if nd < 4 {
        return Err(format!("NIfTI-MRS requires at least 4 dimensions (got {nd})."));
    }
    let nx = dim_usize(h.dim[1], "dim[1]")?;
    let ny = dim_usize(h.dim[2], "dim[2]")?;
    let nz = dim_usize(h.dim[3], "dim[3]")?;
    let nt = dim_usize(h.dim[4], "dim[4]")?;
    if nx == 0 || ny == 0 || nz == 0 || nt == 0 {
        return Err("NIfTI-MRS has a zero-length spatial or spectral dimension.".into());
    }
    let n_vox = nx
        .checked_mul(ny)
        .and_then(|v| v.checked_mul(nz))
        .ok_or("NIfTI-MRS spatial dimensions overflowed.")?;
    if n_vox <= 1 {
        return Err("This NIfTI-MRS file is single-voxel (1x1x1); use the single-voxel pipeline.".into());
    }

    // Inspect higher dimensions (dim_5..dim_7) per NIfTI-MRS specification 2.3.2.
    // Only DIM_COIL and DIM_DYN are supported; untagged or unsupported non-singleton
    // higher dimensions (e.g. DIM_EDIT, DIM_ISIS, DIM_INDIRECT_*, DIM_PHASE_CYCLE)
    // are rejected cleanly rather than silently averaged into invalid spectra.
    let mut coil_axis: Option<usize> = None;
    let mut dyn_axis: Option<usize> = None;
    let mut extra_dims = [1usize; 3]; // dim 5, 6, 7 sizes (indices 0, 1, 2)
    let mut warnings = Vec::new();
    for k in 5..=nd.min(7) {
        let sz = dim_usize(h.dim[k], &format!("dim[{k}]"))?;
        if sz == 0 {
            return Err(format!("NIfTI-MRS has a zero-length dim[{k}]."));
        }
        extra_dims[k - 5] = sz;
        if sz <= 1 {
            continue;
        }
        let tag = js.get(format!("dim_{k}")).and_then(json_str).unwrap_or("");
        match tag {
            "DIM_COIL" => {
                if coil_axis.is_some() {
                    return Err("NIfTI-MRS declares duplicate DIM_COIL axes.".into());
                }
                coil_axis = Some(k - 5);
            }
            "DIM_DYN" => {
                if dyn_axis.is_some() {
                    return Err("NIfTI-MRS declares duplicate DIM_DYN axes.".into());
                }
                dyn_axis = Some(k - 5);
            }
            "" => {
                return Err(format!(
                    "NIfTI-MRS dim_{k} has length {sz} without a required NIfTI-MRS dimension tag (expected DIM_COIL or DIM_DYN)."
                ));
            }
            other => {
                return Err(format!(
                    "Unsupported NIfTI-MRS higher dimension dim_{k} = {other} (size {sz}); MRSI currently supports DIM_COIL and DIM_DYN only."
                ));
            }
        }
    }

    let (esz, cplx) = match h.datatype {
        32 => (8usize, true),
        1792 => (16usize, true),
        d => {
            return Err(format!(
                "Unsupported NIfTI-MRS datatype {d}; expected complex64 (32) or complex128 (1792)."
            ));
        }
    };
    let n_extra = extra_dims[0]
        .checked_mul(extra_dims[1])
        .and_then(|v| v.checked_mul(extra_dims[2]))
        .ok_or("NIfTI-MRS higher dimensions overflowed.")?;
    let total_elems = n_vox
        .checked_mul(nt)
        .and_then(|v| v.checked_mul(n_extra))
        .ok_or("NIfTI-MRS dimensions overflowed.")?;
    let payload_bytes = total_elems.checked_mul(esz).ok_or("NIfTI-MRS byte size overflowed.")?;
    if payload_bytes > MAX_MRSI_BYTES {
        return Err(format!(
            "MRSI payload is {:.1} MB, exceeding the {} MB browser safety limit.",
            payload_bytes as f64 / (1024.0 * 1024.0),
            MAX_MRSI_BYTES / (1024 * 1024)
        ));
    }
    let bytes = b.slice(h.vox_offset, payload_bytes)?;
    let rd_complex = |elem_idx: usize| -> Complex64 {
        let off = elem_idx * esz;
        let w = esz / 2;
        if !cplx {
            return Complex64::new(0.0, 0.0);
        }
        let read_val = |o: usize| -> f64 {
            if w == 4 {
                let arr = [bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]];
                (if h.big_endian { f32::from_be_bytes(arr) } else { f32::from_le_bytes(arr) }) as f64
            } else {
                let arr: [u8; 8] = bytes[o..o + 8].try_into().unwrap();
                if h.big_endian { f64::from_be_bytes(arr) } else { f64::from_le_bytes(arr) }
            }
        };
        // Match FID-A `io_loadspec_niimrs`: conjugate raw NIfTI-MRS complex samples.
        Complex64::new(read_val(off), read_val(off + w)).conj()
    };

    let (xyz_scale, t_scale) = xyzt_scales(h.xyzt_units)?;
    let dt = h.pixdim[4] * t_scale;
    if !(dt > 0.0 && dt.is_finite()) {
        return Err(format!("NIfTI-MRS has invalid dwell time pixdim[4] = {}.", h.pixdim[4]));
    }
    let early_len = nt.min(((0.100 / dt).round() as usize).max(1));

    // NIfTI stores Fortran order: x fastest, then y, z, t, dim5, dim6, dim7.
    // Reorder into voxel-major [vox * nt + t], combining DIM_COIL BEFORE
    // phase-aligned DIM_DYN averaging so phase-varying dynamics never cancel
    // coil weights or destructively interfere when averaged.
    let stride_t = n_vox;
    let stride_e = [
        n_vox * nt,
        n_vox * nt * extra_dims[0],
        n_vox * nt * extra_dims[0] * extra_dims[1],
    ];
    let mut fids = vec![Complex64::new(0.0, 0.0); n_vox * nt];

    if n_extra == 1 {
        for t in 0..nt {
            let t_off = t * stride_t;
            for v in 0..n_vox {
                fids[v * nt + t] = rd_complex(t_off + v);
            }
        }
    } else if let Some(c_ax) = coil_axis {
        let n_coils = extra_dims[c_ax];
        let n_dyn = dyn_axis.map(|a| extra_dims[a]).unwrap_or(1);
        warnings.push(if n_dyn > 1 {
            format!("Combined {n_coils} receiver channels per voxel before phase-aligned averaging of {n_dyn} dynamic transients.")
        } else {
            format!("Combined {n_coils} receiver channels per voxel using first-point phase/SNR weights.")
        });
        let dyn_stride = dyn_axis.map(|a| stride_e[a]).unwrap_or(0);
        let coil_stride = stride_e[c_ax];
        let scale_dyn = 1.0 / n_dyn as f64;
        for v in 0..n_vox {
            // Select the highest-point-0-power dynamic (earliest on ties; fallback to
            // early-FID energy if t=0 vanishes) so phase drift cannot suppress weights.
            let mut best_d = 0usize;
            let mut best_pow = -1.0_f64;
            for d in 0..n_dyn {
                let mut p = 0.0;
                for c in 0..n_coils {
                    p += rd_complex(v + c * coil_stride + d * dyn_stride).norm_sqr();
                }
                if p > best_pow {
                    best_pow = p;
                    best_d = d;
                }
            }
            if best_pow <= 1e-30 {
                let mut best_e = -1.0_f64;
                for d in 0..n_dyn {
                    let mut e = 0.0;
                    for c in 0..n_coils {
                        let base = v + c * coil_stride + d * dyn_stride;
                        for t in 0..early_len {
                            e += rd_complex(base + t * stride_t).norm_sqr();
                        }
                    }
                    if e > best_e {
                        best_e = e;
                        best_d = d;
                    }
                }
            }
            let mut weights = vec![Complex64::new(0.0, 0.0); n_coils];
            let mut w_norm = 0.0;
            for c in 0..n_coils {
                let w = rd_complex(v + c * coil_stride + best_d * dyn_stride).conj();
                w_norm += w.norm_sqr();
                weights[c] = w;
            }
            let denom = w_norm.sqrt();
            if denom > 1e-30 {
                for w in &mut weights {
                    *w /= denom;
                }
                if n_dyn == 1 {
                    for c in 0..n_coils {
                        let wc = weights[c];
                        let base = v + c * coil_stride;
                        for t in 0..nt {
                            fids[v * nt + t] += rd_complex(base + t * stride_t) * wc;
                        }
                    }
                } else {
                    // Build reference dynamic's early-FID combined trace.
                    let mut ref_early = vec![Complex64::new(0.0, 0.0); early_len];
                    for c in 0..n_coils {
                        let wc = weights[c];
                        let base = v + best_d * dyn_stride + c * coil_stride;
                        for t in 0..early_len {
                            ref_early[t] += rd_complex(base + t * stride_t) * wc;
                        }
                    }
                    // Phase-align each dynamic to ref_early over 0..early_len and accumulate.
                    let mut cur_early = vec![Complex64::new(0.0, 0.0); early_len];
                    for d in 0..n_dyn {
                        let u = if d == best_d {
                            Complex64::new(1.0, 0.0)
                        } else {
                            cur_early.fill(Complex64::new(0.0, 0.0));
                            for c in 0..n_coils {
                                let wc = weights[c];
                                let base = v + d * dyn_stride + c * coil_stride;
                                for t in 0..early_len {
                                    cur_early[t] += rd_complex(base + t * stride_t) * wc;
                                }
                            }
                            let mut q = Complex64::new(0.0, 0.0);
                            for t in 0..early_len {
                                q += ref_early[t] * cur_early[t].conj();
                            }
                            let qn = q.norm();
                            if qn > 1e-30 {
                                q / qn
                            } else {
                                Complex64::new(1.0, 0.0)
                            }
                        };
                        let d_base = v + d * dyn_stride;
                        for c in 0..n_coils {
                            let wc = weights[c] * u * scale_dyn;
                            let base = d_base + c * coil_stride;
                            for t in 0..nt {
                                fids[v * nt + t] += rd_complex(base + t * stride_t) * wc;
                            }
                        }
                    }
                }
            }
        }
    } else {
        // Only DIM_DYN present (n_extra == n_dyn).
        let d_ax = dyn_axis.unwrap_or(0);
        let n_dyn = extra_dims[d_ax];
        let dyn_stride = stride_e[d_ax];
        warnings.push(format!("Phase-aligned and averaged {n_dyn} dynamic transients per voxel."));
        let scale = 1.0 / n_dyn as f64;
        for v in 0..n_vox {
            let mut best_d = 0usize;
            let mut best_pow = -1.0_f64;
            for d in 0..n_dyn {
                let p = rd_complex(v + d * dyn_stride).norm_sqr();
                if p > best_pow {
                    best_pow = p;
                    best_d = d;
                }
            }
            if best_pow <= 1e-30 {
                let mut best_e = -1.0_f64;
                for d in 0..n_dyn {
                    let base = v + d * dyn_stride;
                    let mut e = 0.0;
                    for t in 0..early_len {
                        e += rd_complex(base + t * stride_t).norm_sqr();
                    }
                    if e > best_e {
                        best_e = e;
                        best_d = d;
                    }
                }
            }
            let ref_base = v + best_d * dyn_stride;
            let mut ref_early = Vec::with_capacity(early_len);
            for t in 0..early_len {
                ref_early.push(rd_complex(ref_base + t * stride_t));
            }
            for d in 0..n_dyn {
                let base = v + d * dyn_stride;
                let u = if d == best_d {
                    Complex64::new(1.0, 0.0)
                } else {
                    let mut q = Complex64::new(0.0, 0.0);
                    for t in 0..early_len {
                        q += ref_early[t] * rd_complex(base + t * stride_t).conj();
                    }
                    let qn = q.norm();
                    if qn > 1e-30 {
                        q / qn
                    } else {
                        Complex64::new(1.0, 0.0)
                    }
                };
                let fac = u * scale;
                for t in 0..nt {
                    fids[v * nt + t] += rd_complex(base + t * stride_t) * fac;
                }
            }
        }
    }

    let f0 = js
        .get("SpectrometerFrequency")
        .and_then(json_f64)
        .ok_or("The NIfTI-MRS header has no SpectrometerFrequency.")?;
    let sw = 1.0 / dt;
    let txfrq = f0 * 1e6;
    let nucleus = js
        .get("ResonantNucleus")
        .and_then(json_str)
        .unwrap_or("1H")
        .trim()
        .to_string();
    let gamma_mhz_per_t = match nucleus.to_ascii_uppercase().as_str() {
        "1H" | "H" | "H1" | "" => Some(42.577_478_518),
        "2H" | "H2" | "D" => Some(6.535_902),
        "31P" | "P31" => Some(17.235),
        "13C" | "C13" => Some(10.7084),
        "19F" | "F19" => Some(40.078),
        "23NA" | "NA23" => Some(11.262),
        _ => None,
    };
    let bo = gamma_mhz_per_t.map(|g| f0 / g).unwrap_or(0.0);
    let center_ppm = match nucleus.to_ascii_uppercase().as_str() {
        "31P" | "P31" => 0.0,
        "2H" | "H2" | "D" => 4.7,
        _ => 4.65,
    };
    // NIfTI-MRS stores EchoTime/RepetitionTime in seconds; convert to ms.
    let te = js.get("EchoTime").and_then(json_f64).unwrap_or(0.0) * 1000.0;
    let tr = js.get("RepetitionTime").and_then(json_f64).unwrap_or(0.0) * 1000.0;
    let tm = js
        .get("MixingTime")
        .and_then(json_f64)
        .filter(|v| v.is_finite() && *v > 0.0)
        .map(|v| v * 1000.0);
    let seq = js
        .get("SequenceName")
        .or_else(|| js.get("PulseSequenceType"))
        .and_then(json_str)
        .unwrap_or("")
        .to_string();
    let date = js
        .get("AcquisitionTime")
        .or_else(|| js.get("StudyDate"))
        .and_then(json_str)
        .unwrap_or("")
        .to_string();
    let manufacturer = js.get("Manufacturer").and_then(json_str).map(String::from);
    let raw_averages = dyn_axis.map(|a| extra_dims[a]).unwrap_or(1);

    let (affine, source) = if let Some(s) = h.sform {
        (s, "NIfTI-MRS sform")
    } else if let Some(q) = h.qform {
        (q, "NIfTI-MRS qform")
    } else {
        let mut a = [[0.0; 4]; 4];
        a[0][0] = if h.pixdim[1] > 0.0 { h.pixdim[1] * xyz_scale } else { 10.0 };
        a[1][1] = if h.pixdim[2] > 0.0 { h.pixdim[2] * xyz_scale } else { 10.0 };
        a[2][2] = if h.pixdim[3] > 0.0 { h.pixdim[3] * xyz_scale } else { 10.0 };
        a[3][3] = 1.0;
        warnings.push("NIfTI-MRS header had neither sform nor qform; using diagonal pixdim affine.".into());
        (a, "NIfTI-MRS pixdim fallback")
    };
    let voxel_size_mm = column_norms(&affine);
    let voi = parse_voi_affine(&js);

    Ok(MrGrid {
        dims: [nx, ny, nz],
        n_pts: nt,
        fids,
        geometry: GridGeometry {
            affine,
            sform: h.sform,
            qform: h.qform,
            sform_code: h.sform_code,
            qform_code: h.qform_code,
            voxel_size_mm,
            source_nifti_version: Some(h.version),
            source,
            voi,
        },
        dwelltime: dt,
        spectralwidth: sw,
        txfrq,
        bo,
        te,
        tr,
        tm,
        seq,
        date,
        manufacturer,
        nucleus,
        raw_averages,
        center_ppm,
        format_label: "NIfTI-MRS (MRSI)",
        hamming_applied: false,
        warnings,
    })
}
