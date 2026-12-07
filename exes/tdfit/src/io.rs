//! Parsers for LCModel `.RAW` / `.H2O` and `.BASIS` text files, plus band-limited
//! resampling of basis FIDs onto the acquisition time grid and per-proton basis
//! calibration from the creatine 3.027 ppm singlet.

use num_complex::Complex64 as C;
use std::f64::consts::PI;

use crate::linalg::{bin_freq_hz, bin_ppm, fft_forward, fft_inverse, fft_unitary};

/// Parsed LCModel `.RAW` or `.H2O` file.
#[derive(Clone, Debug)]
pub struct RawFid {
    pub fid: Vec<C>,
    pub hzpppm: Option<f64>,
    pub deltat: Option<f64>,
    pub echot: Option<f64>,
    pub seq: Option<String>,
    pub tramp: f64,
    pub volume: f64,
}

/// One metabolite entry from an LCModel `.BASIS` file.
#[derive(Clone, Debug)]
pub struct BasisMetabolite {
    pub name: String,
    /// Spectrum in natural FFT order (already shifted by `ishift` and scaled by `tramp / (volume * conc)`).
    pub spec: Vec<C>,
    /// Time-domain FID in LCModel `.RAW` convention (`sqrt(N) * IFFT(spec)`).
    pub fid: Vec<C>,
    pub ishift: i32,
    pub conc: f64,
    pub tramp: f64,
    pub volume: f64,
}

/// Parsed LCModel `.BASIS` file.
#[derive(Clone, Debug)]
pub struct BasisSet {
    pub id: String,
    pub hzpppm: f64,
    pub badelt: f64,
    pub ndatab: usize,
    pub fwhmba: Option<f64>,
    pub echot: Option<f64>,
    pub seq: Option<String>,
    pub metabolites: Vec<BasisMetabolite>,
}

fn parse_fortran_float(tok: &str) -> Option<f64> {
    let clean = tok.trim().trim_end_matches(',');
    if clean.is_empty() {
        return None;
    }
    let normalized = clean.replace(['D', 'd'], "e");
    normalized.parse::<f64>().ok().filter(|v| v.is_finite())
}

fn find_namelist_val<'a>(block: &'a str, key: &str) -> Option<&'a str> {
    let upper = block.to_ascii_uppercase();
    let needle = key.to_ascii_uppercase();
    let bytes = upper.as_bytes();
    let mut pos = 0;
    while let Some(rel) = upper[pos..].find(&needle) {
        let idx = pos + rel;
        let before_ok = idx == 0 || !bytes[idx - 1].is_ascii_alphanumeric() && bytes[idx - 1] != b'_';
        let after = idx + needle.len();
        let after_ok = after >= bytes.len() || !bytes[after].is_ascii_alphanumeric() && bytes[after] != b'_';
        if before_ok && after_ok {
            let rest = &block[after..];
            let trimmed = rest.trim_start();
            if let Some(after_eq) = trimmed.strip_prefix('=') {
                return Some(after_eq.trim_start());
            }
        }
        pos = idx + needle.len();
    }
    None
}

fn namelist_f64(block: &str, key: &str) -> Option<f64> {
    let val = find_namelist_val(block, key)?;
    let tok = val.split(|c: char| c.is_whitespace() || c == ',' || c == '$' || c == '&').next()?;
    parse_fortran_float(tok)
}

fn namelist_i32(block: &str, key: &str) -> Option<i32> {
    namelist_f64(block, key).map(|v| v.round() as i32)
}

fn namelist_str(block: &str, key: &str) -> Option<String> {
    let val = find_namelist_val(block, key)?;
    let quote = val.chars().next()?;
    if quote == '\'' || quote == '"' {
        let rest = &val[1..];
        let end = rest.find(quote)?;
        return Some(rest[..end].trim().to_string());
    }
    let tok = val.split(|c: char| c.is_whitespace() || c == ',').next()?;
    Some(tok.trim().to_string())
}

/// Extract a `$TAG ... $END` (or `&TAG ... /`) block from text starting at `from`.
fn extract_namelist(text: &str, tag: &str, from: usize) -> Option<(usize, usize, String)> {
    let upper = text.to_ascii_uppercase();
    let mut pos = from;
    let tag_upper = tag.to_ascii_uppercase();
    while pos < upper.len() {
        let found = upper[pos..].find(&tag_upper)?;
        let idx = pos + found;
        let marker_ok = idx > 0 && matches!(upper.as_bytes()[idx - 1], b'$' | b'&');
        let end_tag = idx + tag_upper.len();
        let after_ok = end_tag >= upper.len() || !upper.as_bytes()[end_tag].is_ascii_alphanumeric();
        if marker_ok && after_ok {
            let start = idx - 1;
            let body_start = end_tag;
            let close_end = upper[body_start..]
                .find("$END")
                .or_else(|| upper[body_start..].find("&END"));
            let Some(rel_end) = close_end else {
                return None;
            };
            let end_pos = body_start + rel_end + 4;
            let content = text[body_start..body_start + rel_end].to_string();
            return Some((start, end_pos, content));
        }
        pos = end_tag;
    }
    None
}

/// Parse floating-point values from a data section supporting both whitespace-delimited
/// and fixed-width Fortran `E13.5` / `E15.6` formats where negative signs touch the previous field.
fn parse_numeric_data(data: &str, width_hint: Option<usize>) -> Result<Vec<f64>, String> {
    let mut out = Vec::new();
    for line in data.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Stop at the start of any following Fortran namelist block (e.g. `$NMUSED`, `$BASIS`).
        if trimmed.starts_with('$') || trimmed.starts_with('&') {
            break;
        }
        // Check if whitespace splitting produces valid numbers cleanly; if any token
        // glues two numbers together (e.g. `1.23456E-01-2.34567E-01`), fall back to
        // fixed-width or exponent-aware splitting.
        let mut line_ok = true;
        let mut line_vals = Vec::new();
        for tok in trimmed.split_whitespace() {
            if let Some(v) = parse_fortran_float(tok) {
                line_vals.push(v);
            } else {
                line_ok = false;
                break;
            }
        }
        if line_ok {
            out.extend(line_vals);
            continue;
        }
        if let Some(w) = width_hint {
            let bytes = line.as_bytes();
            let mut i = 0;
            let mut fixed_ok = true;
            line_vals.clear();
            while i < bytes.len() {
                let end = (i + w).min(bytes.len());
                let slice = std::str::from_utf8(&bytes[i..end]).unwrap_or("").trim();
                if !slice.is_empty() {
                    if let Some(v) = parse_fortran_float(slice) {
                        line_vals.push(v);
                    } else {
                        fixed_ok = false;
                        break;
                    }
                }
                i = end;
            }
            if fixed_ok && !line_vals.is_empty() {
                out.extend(line_vals);
                continue;
            }
        }
        // Fallback: split concatenated signed floats (sign not preceded by E/e/D/d).
        line_vals.clear();
        let chars: Vec<char> = trimmed.chars().collect();
        let mut start = 0;
        let mut i = 0;
        while i < chars.len() {
            if i > start && (chars[i] == '+' || chars[i] == '-') {
                let prev = chars[i - 1];
                if !matches!(prev, 'e' | 'E' | 'd' | 'D') && !prev.is_whitespace() {
                    let s: String = chars[start..i].iter().collect();
                    if let Some(v) = parse_fortran_float(&s) {
                        line_vals.push(v);
                        start = i;
                    }
                }
            }
            i += 1;
        }
        if start < chars.len() {
            let s: String = chars[start..].iter().collect();
            for tok in s.split_whitespace() {
                let v = parse_fortran_float(tok)
                    .ok_or_else(|| format!("Invalid floating-point number '{tok}' in MRS data."))?;
                line_vals.push(v);
            }
        }
        out.extend(line_vals);
    }
    Ok(out)
}

fn parse_fortran_fmt_width(fmt: Option<&str>) -> Option<usize> {
    let s = fmt?.to_ascii_uppercase();
    // Patterns like `(6E13.5)` or `(2E15.6)` or `(8E13.5)`
    let e_pos = s.find(['E', 'F', 'G', 'D'])?;
    let rest = &s[e_pos + 1..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<usize>().ok().filter(|&w| w >= 6 && w <= 30)
}

/// Parse an LCModel `.RAW` or `.H2O` file.
pub fn parse_raw(text: &str) -> Result<RawFid, String> {
    let seqpar = extract_namelist(text, "SEQPAR", 0).map(|(_, _, b)| b);
    let Some((_, nmid_end, nmid)) = extract_namelist(text, "NMID", 0) else {
        return Err("Not an LCModel .RAW file (missing $NMID block).".into());
    };
    let after = &text[nmid_end..];
    // Skip remainder of the line holding `$END`.
    let body = match after.find('\n') {
        Some(nl) => &after[nl + 1..],
        None => "",
    };
    let fmtdat = namelist_str(&nmid, "FMTDAT");
    let width = parse_fortran_fmt_width(fmtdat.as_deref());
    let nums = parse_numeric_data(body, width)?;
    if nums.len() < 4 {
        return Err("The .RAW file contains too few data points.".into());
    }
    let n = nums.len() / 2;
    let mut fid = Vec::with_capacity(n);
    for k in 0..n {
        let re = nums[2 * k];
        let im = nums[2 * k + 1];
        if !re.is_finite() || !im.is_finite() {
            return Err("The .RAW file contains non-finite numbers.".into());
        }
        fid.push(C::new(re, im));
    }
    let tramp = namelist_f64(&nmid, "TRAMP").filter(|&v| v > 0.0).unwrap_or(1.0);
    let volume = namelist_f64(&nmid, "VOLUME").filter(|&v| v > 0.0).unwrap_or(1.0);
    let hzpppm = seqpar.as_deref().and_then(|s| namelist_f64(s, "HZPPPM"));
    let deltat = seqpar
        .as_deref()
        .and_then(|s| namelist_f64(s, "DWELLTIME").or_else(|| namelist_f64(s, "DELTAT")));
    let echot = seqpar.as_deref().and_then(|s| namelist_f64(s, "ECHOT"));
    let seq = seqpar.as_deref().and_then(|s| namelist_str(s, "SEQ"));
    Ok(RawFid {
        fid,
        hzpppm,
        deltat,
        echot,
        seq,
        tramp,
        volume,
    })
}

/// Parse an LCModel `.BASIS` file.
pub fn parse_basis(text: &str) -> Result<BasisSet, String> {
    let seqpar = extract_namelist(text, "SEQPAR", 0).map(|(_, _, b)| b);
    let Some((_, b1_end, b1)) = extract_namelist(text, "BASIS1", 0) else {
        return Err("Not a valid LCModel .BASIS file (missing $BASIS1 block).".into());
    };
    let id = namelist_str(&b1, "IDBASI").unwrap_or_default();
    let badelt = namelist_f64(&b1, "BADELT")
        .filter(|&v| v > 0.0)
        .ok_or("The .BASIS file does not specify a valid BADELT dwell time.")?;
    let ndatab = namelist_f64(&b1, "NDATAB")
        .map(|v| v.round() as usize)
        .filter(|&n| n >= 16)
        .ok_or("The .BASIS file does not specify a valid NDATAB point count.")?;
    let fmtbas = namelist_str(&b1, "FMTBAS");
    let width = parse_fortran_fmt_width(fmtbas.as_deref()).or(Some(13));
    let hzpppm = seqpar
        .as_deref()
        .and_then(|s| namelist_f64(s, "HZPPPM"))
        .or_else(|| namelist_f64(&b1, "HZPPPM"))
        .filter(|&v| v > 0.0)
        .ok_or("The .BASIS file does not specify HZPPPM.")?;
    let fwhmba = seqpar.as_deref().and_then(|s| namelist_f64(s, "FWHMBA"));
    let echot = seqpar.as_deref().and_then(|s| namelist_f64(s, "ECHOT"));
    let seq = seqpar.as_deref().and_then(|s| namelist_str(s, "SEQ"));

    let mut metabolites = Vec::new();
    let mut cursor = b1_end;
    while let Some((_, blk_end, blk)) = extract_namelist(text, "BASIS", cursor) {
        let name = namelist_str(&blk, "METABO")
            .or_else(|| namelist_str(&blk, "ID"))
            .unwrap_or_default();
        let ishift = namelist_i32(&blk, "ISHIFT").unwrap_or(0);
        let conc = namelist_f64(&blk, "CONC").filter(|&v| v > 0.0).unwrap_or(1.0);
        let tramp = namelist_f64(&blk, "TRAMP").filter(|&v| v > 0.0).unwrap_or(1.0);
        let volume = namelist_f64(&blk, "VOLUME").filter(|&v| v > 0.0).unwrap_or(1.0);
        // Find where the next `$BASIS` starts (or EOF).
        let next_start = extract_namelist(text, "BASIS", blk_end)
            .map(|(s, _, _)| s)
            .unwrap_or(text.len());
        let data_section = &text[blk_end..next_start];
        let data_body = match data_section.find('\n') {
            Some(nl) => &data_section[nl + 1..],
            None => "",
        };
        let nums = parse_numeric_data(data_body, width)?;
        if nums.len() < 2 * ndatab {
            return Err(format!(
                "Basis metabolite '{name}' has {} values; expected at least {}.",
                nums.len(),
                2 * ndatab
            ));
        }
        let scale = tramp / (volume * conc);
        let mut spec = Vec::with_capacity(ndatab);
        for k in 0..ndatab {
            spec.push(C::new(nums[2 * k] * scale, nums[2 * k + 1] * scale));
        }
        // Apply circular ISHIFT matching LCModel MYBASI (`basisf[j] = basist[j + ishift]`,
        // where positive ISHIFT shifts peaks toward larger ppm / lower frequency index).
        if ishift != 0 {
            let mut shifted = vec![C::new(0.0, 0.0); ndatab];
            let n_i = ndatab as isize;
            let sh = ishift as isize;
            for k in 0..ndatab {
                let src = ((k as isize + sh).rem_euclid(n_i)) as usize;
                shifted[k] = spec[src];
            }
            spec = shifted;
        }
        // Inverse unitary CFFT -> LCModel time-domain convention (`sqrt(N) * IFFT(spec)`).
        let mut fid = spec.clone();
        fft_inverse(&mut fid);
        let root_n = (ndatab as f64).sqrt();
        for v in fid.iter_mut() {
            *v *= root_n;
        }
        if !name.is_empty() {
            metabolites.push(BasisMetabolite {
                name,
                spec,
                fid,
                ishift,
                conc,
                tramp,
                volume,
            });
        }
        cursor = next_start;
    }

    if metabolites.is_empty() {
        return Err("The .BASIS file contains no metabolite spectra.".into());
    }
    Ok(BasisSet {
        id,
        hzpppm,
        badelt,
        ndatab,
        fwhmba,
        echot,
        seq,
        metabolites,
    })
}

/// Band-limited resampling of a basis FID `fid_b` (length `n_b`, dwell `dt_b`)
/// onto the target acquisition grid `(n_out, dt_out)` with anti-aliasing when downsampling.
///
/// Uses a C^1-continuous tapered mirror prefix before `t = 0` (`2*b[0] - b[k]`) so the
/// causal `t = 0` step discontinuity causes no Gibbs ringing under low-pass anti-aliasing,
/// followed by 4x Fourier oversampling and 8-tap Lanczos interpolation. For exact integer
/// dwell ratios, samples hit exact oversampled nodes to machine precision.
pub fn resample_basis_fid(fid_b: &[C], dt_b: f64, n_out: usize, dt_out: f64) -> Vec<C> {
    let n_b = fid_b.len();
    let ratio = dt_out / dt_b;
    let nyq_out = 0.5 / dt_out;

    // Build a 2*n_b periodic buffer with a smooth C^1 reflection before t = 0 so
    // frequency-domain anti-aliasing does not ring at t = 0.
    let n_ext = n_b * 2;
    let mut ext = vec![C::new(0.0, 0.0); n_ext];
    ext[..n_b].copy_from_slice(fid_b);
    let mirror_len = 64usize.min(n_b - 1);
    let b0 = fid_b[0];
    for k in 1..=mirror_len {
        let win = (0.5 * PI * (k as f64) / (mirror_len as f64)).cos().powi(2);
        ext[n_ext - k] = (b0 * 2.0 - fid_b[k]) * win;
    }

    // Forward FFT of extended signal.
    fft_forward(&mut ext);

    // Anti-alias and 4x zero-pad in frequency domain.
    let ovs = 4usize;
    let n_os = n_ext * ovs;
    let mut spec_os = vec![C::new(0.0, 0.0); n_os];
    let half_ext = n_ext / 2;

    for k in 0..half_ext {
        let f = bin_freq_hz(k, n_ext, dt_b);
        if f.abs() <= nyq_out {
            spec_os[k] = ext[k];
        }
    }
    let f_nyq = bin_freq_hz(half_ext, n_ext, dt_b);
    if f_nyq.abs() <= nyq_out {
        let val = ext[half_ext] * 0.5;
        spec_os[half_ext] = val;
        spec_os[n_os - half_ext] = val;
    }
    for k in (half_ext + 1)..n_ext {
        let f = bin_freq_hz(k, n_ext, dt_b);
        if f.abs() <= nyq_out {
            spec_os[n_os - (n_ext - k)] = ext[k];
        }
    }

    fft_inverse(&mut spec_os);
    let amp_corr = ovs as f64;
    for v in spec_os.iter_mut() {
        *v *= amp_corr;
    }

    let max_t = (n_b as f64 - 1.0) * dt_b;
    let mut out = vec![C::new(0.0, 0.0); n_out];
    let a: isize = 4; // 8-tap Lanczos kernel
    let n_os_i = n_os as isize;
    for n in 0..n_out {
        let t = n as f64 * dt_out;
        if t > max_t + 1e-12 {
            break;
        }
        let pos = (n as f64) * ratio * (ovs as f64);
        let nearest = pos.round();
        if (pos - nearest).abs() < 1e-9 {
            let idx = (nearest as isize).rem_euclid(n_os_i) as usize;
            out[n] = spec_os[idx];
            continue;
        }
        let center = pos.floor() as isize;
        let mut acc = C::new(0.0, 0.0);
        let mut wsum = 0.0;
        for d in (1 - a)..=a {
            let idx = (center + d).rem_euclid(n_os_i) as usize;
            let x = pos - (center + d) as f64;
            let w = lanczos(x, a as f64);
            acc += spec_os[idx] * w;
            wsum += w;
        }
        if wsum.abs() > 1e-12 {
            out[n] = acc / wsum;
        }
    }
    out
}

fn lanczos(x: f64, a: f64) -> f64 {
    if x.abs() < 1e-12 {
        return 1.0;
    }
    if x.abs() >= a {
        return 0.0;
    }
    let px = PI * x;
    let pxa = px / a;
    (px.sin() / px) * (pxa.sin() / pxa)
}

/// Calibrate the basis set's per-proton time-domain amplitude `p_ref` at `t = 0`
/// from the creatine 3.027 ppm CH3 singlet (3 protons, matching LCModel's WSMET='Cr', N1HMET=3).
///
/// Uses time-domain HSVD on the noiseless Cr basis FID to extract the exact `t = 0`
/// amplitude of the 3.027 ppm singlet (free of finite-duration and spectral-window truncation),
/// falling back to the half-first-point spectral integral if needed. For FID-A basis sets
/// this recovers `1.0000`.
pub fn calibrate_basis_per_proton(basis: &BasisSet) -> Option<f64> {
    let cr = basis
        .metabolites
        .iter()
        .find(|m| m.name.eq_ignore_ascii_case("Cr"))
        .or_else(|| basis.metabolites.iter().find(|m| m.name.eq_ignore_ascii_case("PCr")))
        .or_else(|| basis.metabolites.iter().find(|m| m.name.eq_ignore_ascii_case("Cre")));
    let met = cr?;
    if let Some(a_303) = crate::background::estimate_singlet_amp_t0(&met.fid, basis.badelt, basis.hzpppm, [2.75, 3.30]) {
        return Some(a_303 / 3.0);
    }
    let n = basis.ndatab;
    let dt = basis.badelt;
    let hz = basis.hzpppm;
    let mut fid_half = met.fid.clone();
    if !fid_half.is_empty() {
        fid_half[0] *= 0.5;
    }
    let spec_half = fft_unitary(&fid_half);
    let mut sum = C::new(0.0, 0.0);
    for k in 0..n {
        let ppm = bin_ppm(k, n, dt, hz, 4.65);
        if (2.70..=3.35).contains(&ppm) {
            sum += spec_half[k];
        }
    }
    let amp_303 = 2.0 * sum.norm() / (n as f64).sqrt();
    if amp_303.is_finite() && amp_303 > 1e-6 {
        let half_width_hz = 0.325 * hz;
        let tail_frac = if let Some(fwhm_ppm) = basis.fwhmba {
            let lw_hz = (fwhm_ppm * hz).max(0.1);
            (2.0 / PI) * (2.0 * half_width_hz / lw_hz).atan()
        } else {
            1.0
        };
        Some((amp_303 / tail_frac.max(0.5)) / 3.0)
    } else {
        None
    }
}
