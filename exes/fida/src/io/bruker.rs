//! Bruker (ParaVision 5, 6, 7 and 360) scan directories: FID-A
//! `io_loadspec_bruk(inDir, rawData, leftshift)`.
//!
//! The directory is given as (relative name, bytes) pairs: `acqp`, `method`
//! and the data file (`fid.raw` for PV 5, `rawdata.job0` for PV 6/7/360 when
//! reading uncombined averages, `pdata/<n>/fid_proc.64` as a PV-360 processed
//! fallback, or `fid` for combined data), plus the optional reference scan
//! (`PVM_RefScan` in `method` for multi-coil PV 6/7/360, `fid.ref`,
//! `fid.refscan`, or `pdata/<n>/fid_refscan.64`).
//!
//! FID-A's quirks are kept: samples are read as (imag, real) pairs and
//! combined as real - i*imag; the first `leftshift` points (68 on PV 5, or
//! the recorded digital filter group delay) are dropped and zeros appended;
//! the ppm axis is `length(specs)` points wide (the largest dimension); the
//! reference scan of PV 5 files is read as int16 and reshaped by the
//! metabolite average count. FID-A cannot read the combined data
//! (`rawData='n'`: it tests an undefined variable); here that path reads
//! `fid` as its code intends.

use super::common::{fresh_flags, octave_range, str2double, str2num, time_axis, NdArray, Res};
use crate::ops::basic::op_freqshift;
use crate::spectra::{Dims, Spectra};
use num_complex::Complex64;

/// Result of reading a Bruker scan.
#[derive(Clone, Debug)]
pub struct BrukerResult {
    pub out: Spectra,
    /// FID-A's second output (`ref`): the reference scans, when present.
    pub ref_scan: Option<Spectra>,
    /// ParaVision version string from acqp (e.g. "PV 5.1").
    pub version: String,
}

fn get<'a>(files: &'a [(String, &'a [u8])], name: &str) -> Option<&'a [u8]> {
    files.iter().find(|(n, _)| n == name || n.ends_with(&format!("/{name}"))).map(|(_, b)| *b)
}

/// Extract the numeric `<n>` from a `pdata/<n>/<file>` path, returning `(<n>, <file>)`.
fn pdata_parts(path: &str) -> Option<(usize, &str)> {
    let rest = if let Some(r) = path.strip_prefix("pdata/") {
        r
    } else {
        let k = path.find("/pdata/")?;
        &path[k + "/pdata/".len()..]
    };
    let (num, file) = rest.split_once('/')?;
    if file.contains('/') {
        return None;
    }
    Some((num.parse::<usize>().ok()?, file))
}

/// Select one `pdata/<n>` reconstruction directory consistently for both
/// `fid_proc.64` and `fid_refscan.64`: lowest `<n>` that has the needed file(s)
/// (preferring a directory holding both when `need_proc` is true).
fn select_pdata<'a>(files: &'a [(String, &'a [u8])], need_proc: bool) -> (Option<&'a [u8]>, Option<&'a [u8]>) {
    let mut dirs: std::collections::BTreeMap<usize, (Option<&'a [u8]>, Option<&'a [u8]>)> = std::collections::BTreeMap::new();
    for (name, bytes) in files {
        if let Some((n, file)) = pdata_parts(name) {
            let entry = dirs.entry(n).or_insert((None, None));
            if file == "fid_proc.64" && entry.0.is_none() {
                entry.0 = Some(*bytes);
            } else if file == "fid_refscan.64" && entry.1.is_none() {
                entry.1 = Some(*bytes);
            }
        }
    }
    if need_proc {
        if let Some((_, pair)) = dirs.iter().find(|(_, (p, r))| p.is_some() && r.is_some()) {
            return *pair;
        }
        if let Some((_, pair)) = dirs.iter().find(|(_, (p, _))| p.is_some()) {
            return *pair;
        }
    }
    if let Some((_, pair)) = dirs.iter().find(|(_, (_, r))| r.is_some()) {
        return *pair;
    }
    (None, None)
}

/// Digital filter group delay (points) from `acqus`/`acqu` (`$GRPDLY`),
/// `acqp` (`$GRPDLY`), `method` (`$PVM_DigShift`), or ParaVision 360's
/// `acqp` (`$ACQ_RxFilterInfo`), when recorded and positive.
pub fn group_delay(files: &[(String, &[u8])]) -> Option<f64> {
    for (file, key) in [("acqus", "$GRPDLY="), ("acqu", "$GRPDLY="), ("acqp", "$GRPDLY="), ("method", "$PVM_DigShift=")] {
        if let Some(bytes) = get(files, file) {
            let s = String::from_utf8_lossy(bytes);
            let t = Text::new(&s);
            if let Ok(k) = t.find(key, 0, file) {
                let v = str2double(t.after_eq(k));
                if v.is_finite() && v > 0.0 {
                    return Some(v);
                }
            }
        }
    }
    // ParaVision 360 stores job0's group delay as the first field of the first
    // tuple in `acqp`: `##$ACQ_RxFilterInfo=( 2 )\n(76.0833..., ...)`.
    if let Some(bytes) = get(files, "acqp") {
        let s = String::from_utf8_lossy(bytes);
        let t = Text::new(&s);
        if let Ok(k) = t.find("$ACQ_RxFilterInfo=", 0, "acqp") {
            for &line in t.lines.get(k + 1..).unwrap_or(&[]) {
                let trimmed = line.trim();
                if trimmed.starts_with("##") || trimmed.starts_with("$$") {
                    break;
                }
                if let Some(rest) = trimmed.strip_prefix('(') {
                    let first = rest.split([',', ')']).next().unwrap_or("").trim();
                    if let Ok(v) = first.parse::<f64>() {
                        if v.is_finite() && v > 0.0 {
                            return Some(v);
                        }
                    }
                    break;
                }
            }
        }
    }
    None
}

/// Default left-shift (points) for a Bruker scan: its recorded digital filter
/// group delay rounded to the nearest point, or FID-A's 68-point default.
pub fn default_leftshift(files: &[(String, &[u8])]) -> usize {
    group_delay(files).map(|d| d.round().max(0.0) as usize).unwrap_or(68)
}

/// Parse a JCAMP-DX numeric array (`##$<key>=( d0, d1, ... )\n<values>`) from `text`.
/// Supports Bruker's `@N*(V)` (and `@N(V)`) run-length encoded tokens, enforces
/// declared array bounds before expansion, and rejects malformed tokens.
fn jcamp_array(text: &Text, key: &str) -> Option<(Vec<usize>, Vec<f64>)> {
    let k = text.find(key, 0, "method").ok()?;
    let after = text.after_eq(k).trim();
    let dims: Vec<usize> = if let Some(inner) = after.strip_prefix('(').and_then(|s| s.split(')').next()) {
        let mut d = Vec::new();
        for part in inner.split(',') {
            d.push(part.trim().parse::<usize>().ok()?);
        }
        d
    } else {
        Vec::new()
    };
    let expected: Option<usize> = if dims.is_empty() {
        None
    } else {
        dims.iter().try_fold(1usize, |acc, &x| acc.checked_mul(x))
    };
    const MAX_UNBOUNDED_ELEMS: usize = 1_048_576;
    let limit = expected.unwrap_or(MAX_UNBOUNDED_ELEMS).min(MAX_UNBOUNDED_ELEMS);
    let mut values = Vec::with_capacity(expected.unwrap_or(0).min(65536));
    for &line in text.lines.get(k + 1..).unwrap_or(&[]) {
        let trimmed = line.trim();
        if trimmed.starts_with("##") || trimmed.starts_with("$$") {
            break;
        }
        for tok in trimmed.split_whitespace() {
            if let Some(rest) = tok.strip_prefix('@') {
                let (cnt_raw, val_part) = rest.split_once('(')?;
                let cnt_s = cnt_raw.strip_suffix('*').unwrap_or(cnt_raw);
                let cnt: usize = cnt_s.parse().ok()?;
                let val_s = val_part.strip_suffix(')')?;
                let v: f64 = val_s.parse().ok()?;
                if !v.is_finite() || values.len().checked_add(cnt).is_none_or(|n| n > limit) {
                    return None;
                }
                values.extend(std::iter::repeat(v).take(cnt));
            } else {
                let v: f64 = tok.parse().ok()?;
                if !v.is_finite() || values.len() >= limit {
                    return None;
                }
                values.push(v);
            }
        }
    }
    if let Some(exp) = expected {
        if values.len() != exp {
            return None;
        }
    }
    Some((dims, values))
}

fn jcamp_first(text: &Text, key: &str) -> Option<f64> {
    jcamp_array(text, key).and_then(|(_, v)| v.first().copied()).filter(|v| v.is_finite())
}

fn jcamp_scalar(text: &Text, key: &str) -> Option<f64> {
    let k = text.find(key, 0, "method").ok()?;
    let v = str2double(text.after_eq(k));
    v.is_finite().then_some(v)
}

fn jcamp_word<'a>(text: &Text<'a>, key: &str) -> Option<&'a str> {
    let k = text.find(key, 0, "method").ok()?;
    let s = text.after_eq(k).trim();
    (!s.is_empty()).then_some(s)
}

struct Text<'a> {
    lines: Vec<&'a str>,
}

impl<'a> Text<'a> {
    fn new(s: &'a str) -> Self {
        Text { lines: s.split_inclusive('\n').collect() }
    }
    /// Index of the first line (from `from`) containing `pat`, or an error as
    /// FID-A's fgets loop hits the end of the file.
    fn find(&self, pat: &str, from: usize, file: &str) -> Res<usize> {
        (from..self.lines.len())
            .find(|&k| self.lines[k].contains(pat))
            .ok_or_else(|| format!("The Bruker {file} file has no {pat} entry."))
    }
    fn after_eq(&self, k: usize) -> &'a str {
        let l = self.lines[k];
        match l.find('=') {
            Some(e) => &l[e + 1..],
            None => "",
        }
    }
}

fn contains(s: &str, p: &str) -> bool {
    s.contains(p)
}

fn ints(b: &[u8], width: usize) -> Vec<f64> {
    match width {
        2 => b.chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]]) as f64).collect(),
        4 => b.chunks_exact(4).map(|c| i32::from_le_bytes([c[0], c[1], c[2], c[3]]) as f64).collect(),
        _ => b.chunks_exact(8).map(|c| f64::from_le_bytes(c.try_into().unwrap())).collect(),
    }
}

/// real_fid = d(2:2:end), imag_fid = d(1:2:end), fids = real - 1i*imag.
fn to_complex(d: &[f64]) -> Vec<Complex64> {
    let n_re = d.len() / 2;
    let n_im = (d.len() + 1) / 2;
    let n = n_re.min(n_im);
    (0..n).map(|k| Complex64::new(d[2 * k + 1], 0.0) - Complex64::new(0.0, 1.0) * d[2 * k]).collect()
}

/// `fids_raw(leftshift+1:end,:,:)` then `padarray(..., [leftshift,0], 'post')`.
fn shift_pad(a: &NdArray, leftshift: usize) -> NdArray {
    let n = a.dim(0);
    let rest = a.data.len() / n.max(1);
    let mut v = Vec::with_capacity(a.data.len());
    let kept = n.saturating_sub(leftshift);
    let new_n = kept + leftshift;
    for c in 0..rest {
        v.extend_from_slice(&a.data[c * n + (n - kept)..(c + 1) * n]);
        v.extend(std::iter::repeat(Complex64::new(0.0, 0.0)).take(leftshift));
    }
    let mut shape = a.shape.clone();
    shape[0] = new_n;
    NdArray::new(v, shape)
}

fn reshape_cols(v: Vec<Complex64>, cols: f64, what: &str) -> Res<NdArray> {
    if !(cols >= 1.0 && cols.fract() == 0.0) {
        return Err(format!("The Bruker method gives {cols} {what}."));
    }
    let c = cols as usize;
    if v.len() % c != 0 || v.is_empty() {
        return Err(format!("The Bruker data ({} points) do not divide into {c} {what}.", v.len()));
    }
    let r = v.len() / c;
    Ok(NdArray::new(v, vec![r, c]))
}

/// FID-A `io_loadspec_bruk(inDir, rawData, leftshift)`: `raw` selects the
/// uncombined averages ('y', FID-A's default) or the combined `fid` ('n');
/// `leftshift` is FID-A's default 68 unless the caller knows better.
pub fn load(files: &[(String, &[u8])], raw: bool, leftshift: usize) -> Res<BrukerResult> {
    let acqp_b = get(files, "acqp").ok_or("This Bruker scan has no acqp file.")?;
    let method_b = get(files, "method").ok_or("This Bruker scan has no method file.")?;
    let acqp_s = String::from_utf8_lossy(acqp_b);
    let method_s = String::from_utf8_lossy(method_b);
    let acqp = Text::new(&acqp_s);
    let method = Text::new(&method_s);

    let k = acqp.find("<PV", 0, "acqp")?;
    let version: String = acqp.lines[k].trim().trim_start_matches('<').trim_end_matches('>').to_string();
    let pv5 = contains(&version, "PV 5");
    let pv67 = contains(&version, "PV 6") || contains(&version, "PV 7");
    let pv360 = contains(&version, "PV-360");

    let raw_points = if pv360 {
        let k = method.find("$PVM_SpecMatrix=", 0, "method")?;
        str2double(method.lines.get(k + 1).copied().unwrap_or(""))
    } else {
        let k = method.find("$PVM_DigNp=", 0, "method")?;
        str2double(method.after_eq(k))
    };
    let k = method.find("$PVM_NAverages=", 0, "method")?;
    let raw_averages = str2double(method.after_eq(k));
    let k = method.find("$PVM_EncUseMultiRec=", 0, "method")?;
    let multi_rcvrs = method.after_eq(k).trim() == "Yes";
    let k2 = method.find("$PVM_EncNReceivers=", k, "method")?;
    let nrcvrs = str2num(method.after_eq(k2)).and_then(|v| v.first().copied()).unwrap_or(f64::NAN);

    let has_job0 = get(files, "rawdata.job0").is_some();
    let (pdata_proc, pdata_ref) = if pv360 { select_pdata(files, raw && !has_job0) } else { (None, None) };

    let (fids_raw, averages, used_proc) = if raw {
        if pv67 || pv360 {
            if let Some(data) = get(files, "rawdata.job0") {
                let v = to_complex(&ints(data, 4));
                let mut a = reshape_cols(v, raw_averages, "averages")?;
                if multi_rcvrs {
                    let (p, r) = (raw_points, nrcvrs);
                    if !(p >= 1.0 && r >= 1.0 && p.fract() == 0.0 && r.fract() == 0.0) || (p * r * raw_averages) as usize != a.data.len() {
                        return Err("The Bruker data size does not match PVM_DigNp x receivers x averages.".into());
                    }
                    a = if raw_averages == 1.0 {
                        NdArray::new(a.data, vec![p as usize, r as usize])
                    } else {
                        NdArray::new(a.data, vec![p as usize, r as usize, raw_averages as usize]).permute(&[1, 3, 2])?
                    };
                } else if !(raw_points >= 1.0 && raw_points.fract() == 0.0) || a.dim(0) != raw_points as usize {
                    return Err("The Bruker data size does not match PVM_DigNp x averages.".into());
                }
                (a, raw_averages, false)
            } else if pv360 {
                let data = pdata_proc
                    .ok_or("This ParaVision 6/7/360 scan has no rawdata.job0 file (needed for the uncombined averages).")?;
                let v = to_complex(&ints(data, 8));
                let n = v.len();
                (NdArray::new(v, vec![n, 1]), 1.0, true)
            } else {
                return Err("This ParaVision 6/7/360 scan has no rawdata.job0 file (needed for the uncombined averages).".into());
            }
        } else if pv5 {
            let data = get(files, "fid.raw").ok_or("This ParaVision 5 scan has no fid.raw file (needed for the uncombined averages).")?;
            let v = to_complex(&ints(data, 4));
            let a = reshape_cols(v, raw_averages, "averages")?;
            (a, raw_averages, false)
        } else {
            return Err(format!("FID-A's Bruker reader supports ParaVision 5, 6, 7 and 360; this scan is {version:?}."));
        }
    } else {
        let data = get(files, "fid").ok_or("This Bruker scan has no fid file.")?;
        let v = to_complex(&ints(data, 4));
        let n = v.len();
        (NdArray::new(v, vec![n, 1]), 1.0, false)
    };
    if fids_raw.dim(0) < leftshift {
        return Err(format!("The Bruker FIDs have fewer points ({}) than the leftshift ({leftshift}).", fids_raw.dim(0)));
    }
    let fids = shift_pad(&fids_raw, leftshift);
    let sz = fids.shape.clone();
    let mut dims = Dims { t: 1, ..Dims::default() };
    let uncombined_coils = raw && !used_proc && !pv5 && multi_rcvrs;
    let multi_avg = raw && !used_proc && !(uncombined_coils && raw_averages == 1.0);
    if uncombined_coils {
        dims.coils = if multi_avg { 3 } else { 2 };
    }
    dims.averages = if multi_avg { 2 } else { 0 };

    // (bytes, element_width_bytes, is_averaged_single_fid)
    let is_ref: Option<(&[u8], usize, bool)> = if pv5 {
        get(files, "fid.ref").map(|b| (b, 2usize, false))
    } else if pv67 {
        get(files, "fid.refscan").map(|b| (b, 4, false))
    } else if pv360 {
        pdata_ref
            .map(|b| (b, 8, true))
            .or_else(|| get(files, "fid.refscan").map(|b| (b, 4, false)))
    } else {
        None
    };

    let spectralwidth = if pv5 || pv67 {
        let k = method.find("$PVM_DigSw=", 0, "method")?;
        str2double(method.after_eq(k))
    } else if pv360 {
        let k = method.find("$PVM_SpecSWH=", 0, "method")?;
        str2double(method.lines.get(k + 1).copied().unwrap_or(""))
    } else {
        return Err(format!("FID-A's Bruker reader supports ParaVision 5, 6, 7 and 360; this scan is {version:?}."));
    };
    let k = acqp.find("$BF1=", 0, "acqp")?;
    let txfrq = str2double(acqp.after_eq(k)) * 1e6;
    let bo = txfrq / 42577000.0;
    let sw_ppm = spectralwidth / (txfrq / 1e6);
    // te: FID-A gives 0 when the entry is missing or on an unterminated last line
    let te = match (0..method.lines.len()).find(|&k| method.lines[k].contains("$PVM_EchoTime=")) {
        Some(k) if !(k + 1 == method.lines.len() && !method.lines[k].ends_with('\n')) => str2double(method.after_eq(k)),
        _ => 0.0,
    };
    let k = method.find("$PVM_RepetitionTime=", 0, "method")?;
    let tr = str2double(method.after_eq(k));
    let k = method.find("$Method=", 0, "method")?;
    let sequence = method.after_eq(k).trim().to_string();

    let len = *sz.iter().max().unwrap_or(&0);
    if len < 2 {
        return Err("The Bruker FID is too short.".into());
    }
    let ppm = octave_range(4.65 + (sw_ppm / 2.0), -sw_ppm / (len as f64 - 1.0), 4.65 - (sw_ppm / 2.0));
    let dwelltime = 1.0 / spectralwidth;
    let t = time_axis(dwelltime, sz[0]);
    let expected_ls = group_delay(files).map(|d| d.round().max(0.0)).unwrap_or(68.0);
    let base = |fids: NdArray, dims: Dims, averages: usize, raw_averages: usize| -> Spectra {
        let sz = fids.shape.clone();
        let mut flags = fresh_flags();
        flags.is_four_steps = false;
        Spectra {
            fids: fids.data,
            sz,
            dims,
            ppm: ppm.clone(),
            t: t.clone(),
            spectralwidth,
            dwelltime,
            txfrq,
            te,
            tm: None,
            tr,
            bo,
            seq: sequence.clone(),
            date: String::new(),
            averages,
            raw_averages,
            subspecs: 1,
            raw_subspecs: 1,
            points_to_leftshift: expected_ls - leftshift as f64,
            flags,
            nucleus: "1H".into(),
        }
    };
    let ra = if raw_averages >= 0.0 { raw_averages as usize } else { 0 };
    let mut out = base(fids, dims, averages as usize, ra);
    out.flags.averaged = !multi_avg;
    out.flags.addedrcvrs = !(uncombined_coils && dims.coils != 0);

    // Receiver gain ratio between metabolite and reference acquisitions (PV 6/7/360).
    let ref_rg_scale = if !pv5 {
        match (jcamp_scalar(&method, "$PVM_RgValue="), jcamp_scalar(&method, "$PVM_RefScanRG=")) {
            (Some(rg_m), Some(rg_r)) if rg_m > 0.0 && rg_r > 0.0 && (rg_m - rg_r).abs() > 1e-9 => rg_m / rg_r,
            _ => 1.0,
        }
    } else {
        1.0
    };

    // Multi-receiver ParaVision 6/7/360 scans store uncombined per-coil water
    // reference FIDs in `method`'s `PVM_RefScan=(nrcvrs, 2*points)`, whereas
    // `pdata/<n>/fid_refscan.64` is already coil-combined. Prefer `PVM_RefScan`
    // when the metabolite data are uncombined multi-coil so coil combination
    // uses the water reference and preserves relative water/metabolite scale.
    let multi_coil_ref = if uncombined_coils
        && nrcvrs >= 2.0
        && nrcvrs.fract() == 0.0
        && raw_points >= 1.0
        && raw_points.fract() == 0.0
        && jcamp_word(&method, "$PVM_RefScanYN=") != Some("No")
    {
        let nc = nrcvrs as usize;
        let np = raw_points as usize;
        jcamp_array(&method, "$PVM_RefScan=").and_then(|(rdims, vals)| {
            if rdims == [nc, 2 * np] && vals.len() == nc * 2 * np && np >= leftshift {
                let v = to_complex(&vals);
                let a = NdArray::new(v, vec![np, nc]);
                let mut rf = shift_pad(&a, leftshift);
                if (ref_rg_scale - 1.0).abs() > 1e-12 {
                    for z in rf.data.iter_mut() {
                        *z *= ref_rg_scale;
                    }
                }
                let rdims = Dims { t: 1, coils: 2, averages: 0, sub_specs: 0, extras: 0 };
                let na_ref = jcamp_scalar(&method, "$PVM_RefScanNA=").filter(|&x| x >= 1.0).map(|x| x as usize).unwrap_or(1);
                let mut r = base(rf, rdims, na_ref, na_ref);
                r.flags.averaged = true;
                r.flags.addedrcvrs = false;
                Some(r)
            } else {
                None
            }
        })
    } else {
        None
    };

    let mut ref_scan = if let Some(r) = multi_coil_ref {
        Some(r)
    } else {
        match is_ref {
            Some((b, w, averaged_single)) => {
                let v = to_complex(&ints(b, w));
                let ra_ref = if pv5 {
                    raw_averages
                } else {
                    jcamp_scalar(&method, "$PVM_RefScanNA=").filter(|&x| x >= 1.0).unwrap_or(1.0)
                };
                let (a, rdims, averaged) = if averaged_single {
                    if v.len() != fids_raw.dim(0) {
                        return Err(format!(
                            "The Bruker processed reference FID ({} points) does not match the spectrum ({} points).",
                            v.len(),
                            fids_raw.dim(0)
                        ));
                    }
                    let n = v.len();
                    (NdArray::new(v, vec![n, 1]), Dims { t: 1, coils: 0, averages: 0, sub_specs: 0, extras: 0 }, true)
                } else {
                    let a = reshape_cols(v, ra_ref, "reference averages")?;
                    // ParaVision 5's `fid.ref` is read as int16 (matching FID-A's
                    // `io_loadspec_bruk.m`), so its reshaped length can be twice
                    // the metabolite FID length; only enforce point parity on PV 6/7/360.
                    if !pv5 && a.dim(0) != fids_raw.dim(0) {
                        return Err(format!(
                            "The Bruker reference FID ({} points) does not match the spectrum ({} points).",
                            a.dim(0),
                            fids_raw.dim(0)
                        ));
                    }
                    let rdims = Dims { t: 1, coils: 0, averages: if ra_ref > 1.0 { 2 } else { 0 }, sub_specs: 0, extras: 0 };
                    (a, rdims, false)
                };
                if a.dim(0) < leftshift {
                    return Err("The Bruker reference FIDs are shorter than the leftshift.".into());
                }
                let mut rf = shift_pad(&a, leftshift);
                let mut scale = ref_rg_scale;
                // When falling back to an already-combined `fid_refscan.64` alongside
                // uncombined multi-coil metabolite data, convert ParaVision's L1-normalised
                // `PVM_RefScanPC` coil combination to unit-L2-norm to match `op_addrcvrs`.
                if averaged_single && uncombined_coils && jcamp_word(&method, "$PVM_RefScanPCYN=") == Some("Yes") {
                    if let Some((pcdims, pc)) = jcamp_array(&method, "$PVM_RefScanPC=") {
                        let nc = nrcvrs as usize;
                        if pcdims == [nc, 2] && pc.len() == nc * 2 {
                            let l2 = pc.iter().map(|x| x * x).sum::<f64>().sqrt();
                            if l2.is_finite() && l2 > 1e-9 && l2 < 1.0 {
                                scale /= l2;
                            }
                        }
                    }
                }
                if (scale - 1.0).abs() > 1e-12 {
                    for z in rf.data.iter_mut() {
                        *z *= scale;
                    }
                }
                let n = ra_ref as usize;
                let mut r = base(rf, rdims, n, n);
                r.flags.averaged = averaged;
                r.flags.addedrcvrs = true;
                Some(r)
            }
            None => None,
        }
    };

    // ParaVision 6/7/360 commonly offsets the metabolite carrier away from water
    // (`PVM_FrqWorkOffset`, e.g. -1.75 ppm / -525.6 Hz) to reduce chemical shift
    // displacement error, while FID-A and LCModel expect water at 0 Hz (4.65 ppm).
    // `op_freqshift(s, +df)` shifts peaks down in ppm by `df / hzpppm`, so
    // `-PVM_FrqWorkOffset` (equivalently `(PVM_FrqRefPpm - PVM_FrqWorkPpm) * BF1`)
    // places water at 0 Hz consistently across all header variants.
    let carrier_shift_hz = if let Some(off_hz) = jcamp_first(&method, "$PVM_FrqWorkOffset=") {
        (off_hz.abs() > 1e-6).then_some(-off_hz)
    } else if let Some(off_ppm) = jcamp_first(&method, "$PVM_FrqWorkOffsetPpm=") {
        (off_ppm.abs() > 1e-6).then(|| -off_ppm * (txfrq / 1e6))
    } else if let Some(work_ppm) = jcamp_first(&method, "$PVM_FrqWorkPpm=") {
        let ref_ppm = jcamp_first(&method, "$PVM_FrqRefPpm=").unwrap_or(4.65);
        ((ref_ppm - work_ppm).abs() > 1e-6).then(|| (ref_ppm - work_ppm) * (txfrq / 1e6))
    } else {
        None
    };
    if let Some(shift_hz) = carrier_shift_hz {
        out = op_freqshift(&out, shift_hz);
        if jcamp_word(&method, "$PVM_RefScanStickFreq=") == Some("No") {
            ref_scan = ref_scan.map(|r| op_freqshift(&r, shift_hz));
        }
    }

    Ok(BrukerResult { out, ref_scan, version })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::util::spec;
    use std::f64::consts::PI;

    #[test]
    fn missing_files() {
        assert!(load(&[], true, 68).is_err());
        let files = vec![("acqp".to_string(), &b"##$BF1=300\n<PV 5.1>\n"[..])];
        assert!(load(&files, true, 68).is_err());
    }

    #[test]
    fn pv360_group_delay_multicoil_refscan_carrier_offset_and_proc_fallback() {
        let np = 512usize;
        let nc = 2usize;
        let na = 4usize;
        let grpdly = 12usize;
        let sw = 3000.0f64;
        let bf1 = 300.0f64;
        let ref_ppm = 4.70f64;
        let off_ppm = -1.75f64;
        let work_ppm = ref_ppm + off_ppm; // 2.95 ppm
        let off_hz = off_ppm * bf1; // -525.0 Hz
        // Metabolite peak 2.64 ppm below water (so 2.01 ppm on 4.65-water axis, 2.06 ppm on 4.70-water axis):
        // relative to carrier at work_ppm = ref_ppm - 1.75, peak is at (work_ppm - (ref_ppm - 2.64)) = +0.89 ppm -> nu = +267 Hz.
        let nu_metab = (work_ppm - (ref_ppm - 2.64)) * bf1;
        let make_job0 = |n_avg: usize| -> Vec<u8> {
            let mut job0 = Vec::with_capacity(np * nc * n_avg * 8);
            let coil_amp = [1000.0f64, 500.0];
            let coil_ph = [0.4f64, -0.9];
            for _a in 0..n_avg {
                for c in 0..nc {
                    for p in 0..np {
                        let (d0, d1) = if p < grpdly {
                            (0i32, 0i32)
                        } else {
                            let t = (p - grpdly) as f64 / sw;
                            let z = Complex64::from_polar(coil_amp[c] * (-t * 10.0).exp(), coil_ph[c] - 2.0 * PI * nu_metab * t);
                            ((-z.im).round() as i32, z.re.round() as i32)
                        };
                        job0.extend_from_slice(&d0.to_le_bytes());
                        job0.extend_from_slice(&d1.to_le_bytes());
                    }
                }
            }
            job0
        };
        let job0 = make_job0(na);
        let coil_amp = [1000.0f64, 500.0];
        let coil_ph = [0.4f64, -0.9];

        // PVM_RefScan=( 2, 256 ) using Bruker's real `@N*(V)` RLE syntax for the group delay + on-resonance water at 0 Hz.
        let mut ref_lines = format!("##$PVM_RefScan=( {nc}, {} )\n", 2 * np);
        for c in 0..nc {
            ref_lines.push_str(&format!("@{}*(0) ", 2 * grpdly));
            for p in grpdly..np {
                let t = (p - grpdly) as f64 / sw;
                let z = Complex64::from_polar(coil_amp[c] * 100.0 * (-t * 10.0).exp(), coil_ph[c]);
                ref_lines.push_str(&format!("{} {} ", (-z.im).round() as i64, z.re.round() as i64));
            }
            ref_lines.push('\n');
        }

        let acqp = format!(
            "##$ACQ_sw_version=( 65 )\n<PV-360.3.7>\n\
             ##$GRPDLY=-1\n\
             ##$ACQ_RxFilterInfo=( 2 )\n({grpdly}.0833333333333, 0, 8, 20.0, 31) (0, 15.0, 33, 20.0, 31)\n\
             ##$BF1={bf1}\n"
        );
        let acqus = format!("##$GRPDLY= {grpdly}.0833333333333\n");
        let method = format!(
            "##$Method=<Bruker:PRESS>\n\
             ##$PVM_EchoTime=16.5\n\
             ##$PVM_RepetitionTime=2500\n\
             ##$PVM_NAverages={na}\n\
             ##$PVM_SpecMatrix=( 1 )\n{np}\n\
             ##$PVM_SpecSWH=( 1 )\n{sw}\n\
             ##$PVM_FrqRefPpm=( 8 )\n{ref_ppm} 0 0 0 0 0 0 0\n\
             ##$PVM_FrqWorkOffset=( 8 )\n{off_hz} 0 0 0 0 0 0 0\n\
             ##$PVM_FrqWorkOffsetPpm=( 8 )\n{off_ppm} 0 0 0 0 0 0 0\n\
             ##$PVM_FrqWorkPpm=( 8 )\n{work_ppm} 0 0 0 0 0 0 0\n\
             ##$PVM_RefScanYN=Yes\n\
             ##$PVM_RefScanNA=3\n\
             ##$PVM_RefScanRG=50\n\
             ##$PVM_RefScanPC=( 2, 2 )\n0.6 0 0.4 0\n\
             ##$PVM_RefScanPCYN=Yes\n\
             {ref_lines}\
             ##$PVM_RefScanStickFreq=Yes\n\
             ##$PVM_EncUseMultiRec=Yes\n\
             ##$PVM_EncNReceivers={nc}\n\
             ##$PVM_RgValue=100\n"
        );
        // Combined fid_proc.64 + fid_refscan.64 (float64 LE), placed under pdata/2/
        let mut proc64 = Vec::with_capacity(np * 16);
        let mut ref64 = Vec::with_capacity(np * 16);
        for p in 0..np {
            let (md0, md1, wd0, wd1) = if p < grpdly {
                (0.0, 0.0, 0.0, 0.0)
            } else {
                let t = (p - grpdly) as f64 / sw;
                let mz = Complex64::from_polar(1000.0 * (-t * 10.0).exp(), -2.0 * PI * nu_metab * t);
                let wz = Complex64::from_polar(50_000.0 * (-t * 10.0).exp(), 0.0);
                (-mz.im, mz.re, -wz.im, wz.re)
            };
            proc64.extend_from_slice(&md0.to_le_bytes());
            proc64.extend_from_slice(&md1.to_le_bytes());
            ref64.extend_from_slice(&wd0.to_le_bytes());
            ref64.extend_from_slice(&wd1.to_le_bytes());
        }

        let files = vec![
            ("acqp".to_string(), acqp.as_bytes()),
            ("method".to_string(), method.as_bytes()),
            ("acqus".to_string(), acqus.as_bytes()),
            ("rawdata.job0".to_string(), job0.as_slice()),
            ("pdata/2/fid_refscan.64".to_string(), ref64.as_slice()),
            ("pdata/2/fid_proc.64".to_string(), proc64.as_slice()),
        ];

        assert_eq!(default_leftshift(&files), grpdly);
        // Group delay still resolves from acqp's ACQ_RxFilterInfo when acqus/acqu are absent.
        let no_acqus: Vec<(String, &[u8])> = files.iter().filter(|(n, _)| n != "acqus").cloned().collect();
        assert_eq!(default_leftshift(&no_acqus), grpdly);

        let res = load(&files, true, default_leftshift(&files)).unwrap();
        assert_eq!(res.out.points_to_leftshift, 0.0);
        assert_eq!(res.out.sz, vec![np, na, nc]);
        assert_eq!(res.out.dims.coils, 3);
        assert!(!res.out.flags.addedrcvrs);

        // Multi-coil PVM_RefScan (with @N*(V) RLE) preferred over 1-coil fid_refscan.64 and scaled by RG ratio (100/50 = 2).
        let w = res.ref_scan.as_ref().expect("multi-coil PVM_RefScan");
        assert_eq!(w.sz, vec![np, nc]);
        assert_eq!(w.dims.coils, 2);
        assert!(!w.flags.addedrcvrs);
        assert!((w.fids[0].norm() - 200_000.0).abs() < 10.0, "RG-scaled coil 0 water: {}", w.fids[0].norm());

        // Carrier frequency offset moved the 2.01 ppm peak onto ~2.01 ppm on FID-A's 4.65-centered axis.
        let sp = spec(res.out.fid(0));
        let (peak_idx, _) = sp.iter().enumerate().max_by(|(_, a), (_, b)| a.norm().total_cmp(&b.norm())).unwrap();
        assert!((res.out.ppm[peak_idx] - 2.01).abs() < 0.05, "peak at {} ppm", res.out.ppm[peak_idx]);
        // Water reference stayed on 4.65 ppm (PVM_RefScanStickFreq=Yes).
        let wsp = spec(w.fid(0));
        let (w_idx, _) = wsp.iter().enumerate().max_by(|(_, a), (_, b)| a.norm().total_cmp(&b.norm())).unwrap();
        assert!((w.ppm[w_idx] - 4.65).abs() < 0.05, "water peak at {} ppm", w.ppm[w_idx]);

        // Fallback without rawdata.job0 uses pdata/2/fid_proc.64 and 1-coil pdata/2/fid_refscan.64
        // without splitting fid_refscan.64 by PVM_RefScanNA=3, and applies RG scaling (100/50 = 2).
        let proc_only: Vec<(String, &[u8])> = files.iter().filter(|(n, _)| n != "rawdata.job0").cloned().collect();
        let res_p = load(&proc_only, true, default_leftshift(&proc_only)).unwrap();
        assert_eq!(res_p.out.sz, vec![np, 1]);
        assert!(res_p.out.flags.averaged && res_p.out.flags.addedrcvrs);
        let wp = res_p.ref_scan.as_ref().expect("pdata/2/fid_refscan.64");
        assert_eq!(wp.sz, vec![np, 1]);
        assert_eq!(wp.averages, 3);
        assert!(wp.flags.averaged && wp.flags.addedrcvrs && wp.dims.coils == 0 && wp.dims.averages == 0);
        assert!((wp.fids[0].norm() - 100_000.0).abs() < 10.0, "RG-scaled fid_refscan.64: {}", wp.fids[0].norm());
        let psp = spec(res_p.out.fid(0));
        let (p_idx, _) = psp.iter().enumerate().max_by(|(_, a), (_, b)| a.norm().total_cmp(&b.norm())).unwrap();
        assert!((res_p.out.ppm[p_idx] - 2.01).abs() < 0.05, "fid_proc peak at {} ppm", res_p.out.ppm[p_idx]);

        // Fallback when PVM_RefScanYN=No uses fid_refscan.64 with PVM_RefScanPC L2-norm rescaling (l2 = sqrt(0.36+0.16)).
        let m_no_ref = method.replace("##$PVM_RefScanYN=Yes", "##$PVM_RefScanYN=No");
        let no_pvm_ref: Vec<(String, &[u8])> = files
            .iter()
            .map(|(n, b)| if n == "method" { (n.clone(), m_no_ref.as_bytes()) } else { (n.clone(), *b) })
            .collect();
        let res_pc = load(&no_pvm_ref, true, default_leftshift(&no_pvm_ref)).unwrap();
        let wpc = res_pc.ref_scan.as_ref().expect("fid_refscan.64 fallback");
        let expected_w = 50_000.0 * 2.0 / (0.6f64 * 0.6 + 0.4 * 0.4).sqrt();
        assert!((wpc.fids[0].norm() - expected_w).abs() < 10.0, "L2-rescaled fid_refscan.64: {} vs {expected_w}", wpc.fids[0].norm());

        // Single-average multi-receiver scan: shape [np, nc], coils = 2, averages = 0 (no axis aliasing).
        let job0_1 = make_job0(1);
        let m_1avg = method.replace(&format!("##$PVM_NAverages={na}"), "##$PVM_NAverages=1");
        let one_avg_files = vec![
            ("acqp".to_string(), acqp.as_bytes()),
            ("method".to_string(), m_1avg.as_bytes()),
            ("rawdata.job0".to_string(), job0_1.as_slice()),
        ];
        let res_1 = load(&one_avg_files, true, default_leftshift(&one_avg_files)).unwrap();
        assert_eq!(res_1.out.sz, vec![np, nc]);
        assert_eq!(res_1.out.dims.coils, 2);
        assert_eq!(res_1.out.dims.averages, 0);
        assert!(res_1.out.flags.averaged && !res_1.out.flags.addedrcvrs);

        // CRLF headers parse cleanly as multi-receiver.
        let acqp_crlf = acqp.replace('\n', "\r\n");
        let method_crlf = method.replace('\n', "\r\n");
        let crlf_files = vec![
            ("acqp".to_string(), acqp_crlf.as_bytes()),
            ("method".to_string(), method_crlf.as_bytes()),
            ("rawdata.job0".to_string(), job0.as_slice()),
        ];
        let res_crlf = load(&crlf_files, true, default_leftshift(&crlf_files)).unwrap();
        assert_eq!(res_crlf.out.sz, vec![np, na, nc]);
        assert_eq!(res_crlf.out.dims.coils, 3);

        // PVM_FrqWorkOffsetPpm-only and PVM_FrqWorkOffset-only agree identically, and StickFreq=No shifts ref_scan.
        let m_ppm_only = method
            .replace(&format!("##$PVM_FrqWorkOffset=( 8 )\n{off_hz} 0 0 0 0 0 0 0\n"), "")
            .replace("##$PVM_RefScanStickFreq=Yes", "##$PVM_RefScanStickFreq=No");
        let ppm_only_files = vec![
            ("acqp".to_string(), acqp.as_bytes()),
            ("method".to_string(), m_ppm_only.as_bytes()),
            ("rawdata.job0".to_string(), job0.as_slice()),
        ];
        let res_ppm = load(&ppm_only_files, true, default_leftshift(&ppm_only_files)).unwrap();
        let diff = res
            .out
            .fids
            .iter()
            .zip(&res_ppm.out.fids)
            .map(|(a, b)| (a - b).norm())
            .fold(0.0, f64::max);
        assert!(diff < 1e-9, "Hz and ppm carrier branches should agree: {diff}");
        let w_shifted = res_ppm.ref_scan.as_ref().unwrap();
        let wsp_s = spec(w_shifted.fid(0));
        let (ws_idx, _) = wsp_s.iter().enumerate().max_by(|(_, a), (_, b)| a.norm().total_cmp(&b.norm())).unwrap();
        assert!((w_shifted.ppm[ws_idx] - (4.65 + off_ppm)).abs() < 0.05, "StickFreq=No shifted water: {}", w_shifted.ppm[ws_idx]);

        // Malformed numeric token or count overflow in jcamp_array must return None rather than silently shifting pairs.
        let bad = Text::new("##$PVM_RefScan=( 2, 4 )\n1 2 bad 4 5 6 7 8\n");
        assert!(jcamp_array(&bad, "$PVM_RefScan=").is_none());
        let overflow = Text::new("##$PVM_RefScan=( 2, 2 )\n@999999*(0)\n");
        assert!(jcamp_array(&overflow, "$PVM_RefScan=").is_none());
    }

    #[test]
    fn pv5_fid_ref_int16_length_preserves_fida_parity() {
        let np = 128usize;
        let na = 2usize;
        let acqp = b"##$ACQ_sw_version=( 65 )\n<PV 5.1>\n##$GRPDLY=68\n##$BF1=300\n";
        let method = format!(
            "##$Method=PRESS\n##$PVM_EchoTime=11.12\n##$PVM_RepetitionTime=3000\n\
             ##$PVM_DigNp={np}\n##$PVM_DigSw=4006.41\n##$PVM_NAverages={na}\n\
             ##$PVM_EncUseMultiRec=No\n##$PVM_EncNReceivers=1\n"
        );
        // PV 5.1 fid.raw: int32 complex -> np * na * 8 bytes.
        // PV 5.1 fid.ref: same byte size read as int16 by FID-A -> 2*np complex points per average.
        let fid_raw = vec![0u8; np * na * 8];
        let fid_ref = vec![0u8; np * na * 8];
        let files = vec![
            ("acqp".to_string(), &acqp[..]),
            ("method".to_string(), method.as_bytes()),
            ("fid.raw".to_string(), fid_raw.as_slice()),
            ("fid.ref".to_string(), fid_ref.as_slice()),
        ];
        let res = load(&files, true, 68).expect("PV 5.1 fid.ref with 2*np int16 complex points");
        assert_eq!(res.out.sz, vec![np, na]);
        assert_eq!(res.ref_scan.as_ref().unwrap().sz, vec![2 * np, na]);
    }
}
