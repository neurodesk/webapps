//! The browser workflow over the FID-A port: load the dropped files, run
//! FID-A's automatic pipeline for the sequence, and hand LCModel its .RAW and
//! .H2O text. Kept free of the C ABI so it is tested natively.

use fida::io::detect::{self, Format, LoadOptions, NamedFile};
use fida::io::lcm;
use fida::ops::align::{op_align_averages, AlignTo};
use fida::ops::averaging::op_averaging;
use fida::ops::basic::op_complex_conj;
use fida::ops::editing::{classify_mega, drop_empty_transients, drop_empty_transients_with_indices, split_alternate, to_fida_layout, EditCheck};
use fida::ops::fmrs::{run_fmrs_preprocess, FmrsBinSpec, FmrsOptions};
use fida::ops::mr_spectros::{export_mrspectros_raw, run_mrspectros_auto, MrSpectrosOptions};
use fida::ops::pipeline::{run_megapressproc_auto, run_pressproc_auto, run_specialproc_auto, MegaOptions, PressOptions, SpecialOptions};
use fida::ops::quality::{op_get_lw, op_get_snr};
use fida::Spectra;
use serde_json::{json, Value};

/// One metabolite acquisition with its water reference, as loaded.
pub struct Dataset {
    pub name: String,
    pub format: Format,
    pub water_name: Option<String>,
    pub metab: Spectra,
    pub water: Option<Spectra>,
    /// GE and Philips: whether alternate transients look like edit-ON/OFF pairs.
    pub edit: Option<EditCheck>,
    /// Acquired on a GE scanner (a P-file, or NIfTI-MRS whose header says so):
    /// phased on the residual water, as run_pressproc_GEauto.
    pub ge: bool,
    /// True when NIfTI-MRS explicitly tags `DIM_METCYCLE`.
    pub metcycle: bool,
    /// Original 0-based acquisition indices for each transient in `metab`
    /// when empty rows were compacted during import (e.g. Philips SDAT padding).
    pub transient_indices: Vec<usize>,
    /// Original acquisition row count prior to any empty-row compaction.
    pub raw_transient_count: usize,
}

/// A NIfTI-MRS file converted from GE data (spec2nii writes `Manufacturer`).
fn nifti_from_ge(bytes: &[u8]) -> bool {
    fida::io::niimrs::header_json(bytes)
        .ok()
        .and_then(|h| h.get("Manufacturer").and_then(Value::as_str).map(|m| m.trim().to_ascii_uppercase()))
        .is_some_and(|m| m == "GE" || m.starts_with("GE "))
}

/// True when a NIfTI-MRS header extension declares `DIM_METCYCLE`.
fn nifti_has_metcycle(bytes: &[u8]) -> bool {
    fida::io::niimrs::header_json(bytes).ok().is_some_and(|h| {
        ["dim_5", "dim_6", "dim_7"]
            .iter()
            .any(|k| h.get(*k).and_then(Value::as_str) == Some("DIM_METCYCLE"))
    })
}

/// Readers that store edit-ON and edit-OFF as alternate transients without
/// saying so; the app splits them (FID-A's `subspecs = 2`) when the data, or
/// the user, say the data are edited.
fn splits_editing(format: Format) -> bool {
    matches!(format, Format::GePfile | Format::PhilipsSdat)
}

/// Edit-ON/OFF classification of alternate transients, when there are pairs.
fn detect_editing(metab: &Spectra, water: Option<&Spectra>) -> Option<EditCheck> {
    if metab.dims.sub_specs != 0 || size_of(metab, metab.dims.averages) < 4 {
        return None;
    }
    classify_mega(&split_alternate(metab).ok()?, water).ok()
}

/// Sequence families that decide the pipeline and the basis set.
pub fn family(seq: &str) -> &'static str {
    let s = seq.to_ascii_lowercase();
    if s.contains("special") {
        "SPECIAL"
    } else if s.contains("slaser") || s.contains("slsr") || (s.contains("semi") && s.contains("laser")) {
        "sLASER"
    } else if s.contains("laser") {
        "LASER"
    } else if s.contains("steam") || s.contains("svs_st") {
        "STEAM"
    } else if s.contains("mega") || s.contains("edit") {
        "MEGA-PRESS"
    } else if s.contains("press") || s.contains("svs_se") || s.contains("probe") {
        "PRESS"
    } else {
        ""
    }
}

fn size_of(s: &Spectra, dim: usize) -> usize {
    if dim == 0 {
        1
    } else {
        s.size(dim)
    }
}

/// What the interface shows about a dataset and uses to pick a basis set.
pub fn header(s: &Spectra) -> Value {
    let mut h = json!({
        "points": s.n(),
        "spectralWidthHz": s.spectralwidth,
        "dwellTime": s.dwelltime,
        "hzpppm": s.txfrq / 1e6,
        "fieldT": s.bo,
        "teMs": s.te,
        "trMs": s.tr,
        "sequence": s.seq,
        "family": family(&s.seq),
        "coils": size_of(s, s.dims.coils),
        "averages": size_of(s, s.dims.averages),
        "subspectra": size_of(s, s.dims.sub_specs),
    });
    if let Some(tm) = s.tm {
        h["tmMs"] = json!(tm);
    }
    h
}

// FID-A preserves NIfTI-MRS seconds; the application and LCModel use milliseconds.
fn normalize_timing(s: &mut Spectra, format: Format) {
    if format == Format::NiftiMrs {
        s.te *= 1000.0;
        if let Some(tm) = s.tm.as_mut() {
            *tm *= 1000.0;
        }
        s.tr *= 1000.0;
    }
}

/// Detect and load every dataset among `files`. Returns the datasets and a
/// JSON summary (including per-file problems) for the interface.
pub fn load(files: &[(String, &[u8])]) -> (Vec<Dataset>, Value) {
    load_with_options(files, &json!({}))
}

fn selected_detection(named: &[NamedFile], indices: &[usize]) -> detect::Detection {
    let selected: Vec<_> = indices.iter().map(|&i| named[i]).collect();
    let mut det = detect::detect(&selected);
    let remap = |ds: &mut detect::Dataset| {
        ds.files.iter_mut().for_each(|i| *i = indices[*i]);
    };
    for pair in &mut det.pairs {
        remap(&mut pair.metabolite);
        if let Some(water) = &mut pair.water { remap(water); }
    }
    det.unpaired_water.iter_mut().for_each(remap);
    for image in &mut det.images {
        image.files.iter_mut().for_each(|i| *i = indices[*i]);
    }
    det
}

type ConfiguredDetection = (
    detect::Detection,
    Vec<String>,
    Vec<String>,
    std::collections::HashMap<String, (detect::Dataset, bool)>,
);

fn configured_detection(named: &[NamedFile], options: &Value) -> Result<ConfiguredDetection, String> {
    let Some(requests) = options.get("water") else {
        return Ok((detect::detect(named), Vec::new(), Vec::new(), std::collections::HashMap::new()));
    };
    let requests = requests.as_array().ok_or("Water assignments must be an array.")?;
    let mut assignments = Vec::new();
    let mut targets = Vec::new();
    let mut sources = std::collections::HashSet::new();
    for request in requests {
        let target = request["targetPath"].as_str().filter(|s| !s.is_empty()).ok_or("A water assignment needs a targetPath.")?;
        if targets.iter().any(|t| t == target) {
            return Err(format!("More than one water reference was assigned to {target}."));
        }
        let paths = request["files"].as_array().filter(|p| !p.is_empty()).ok_or("Select the water reference files.")?;
        let mut indices = Vec::new();
        for path in paths {
            let path = path.as_str().ok_or("Water file names must be strings.")?;
            let matches: Vec<_> = named.iter().enumerate().filter(|(_, f)| f.name == path).map(|(i, _)| i).collect();
            let [index] = matches.as_slice() else { return Err(format!("Water file {path} is missing or has a duplicate path.")); };
            if !sources.insert(*index) {
                return Err(format!("Water file {path} is assigned more than once."));
            }
            indices.push(*index);
        }
        let detection = selected_detection(named, &indices);
        let mut candidates = detection.unpaired_water;
        for pair in detection.pairs {
            candidates.push(pair.metabolite);
            candidates.extend(pair.water);
        }
        if candidates.len() != 1 || !detection.images.is_empty() || !detection.ignored.is_empty() {
            return Err(format!("Select exactly one complete water reference dataset; found {} spectroscopy datasets.", candidates.len()));
        }
        assignments.push((target.to_string(), candidates.remove(0)));
        targets.push(target.to_string());
    }
    let indices: Vec<_> = (0..named.len()).filter(|i| !sources.contains(i)).collect();
    let mut detection = selected_detection(named, &indices);
    let mut resolved_targets = Vec::new();
    let mut wildcard_targets = Vec::new();
    let mut auto_water_fallbacks: std::collections::HashMap<String, (detect::Dataset, bool)> = std::collections::HashMap::new();
    // Apply wildcard ("*") fallback assignments only to datasets without an
    // explicit per-dataset override, so overrides win regardless of order and
    // wildcard DICOM identity checks do not fail overridden datasets.
    let (wildcards, specifics): (Vec<_>, Vec<_>) = assignments.into_iter().partition(|(t, _)| t == "*");
    let specific_targets: std::collections::HashSet<&str> = specifics.iter().map(|(t, _)| t.as_str()).collect();
    for (_, water) in wildcards {
        if detection.pairs.is_empty() {
            return Err("Load a spectrum before adding a shared water reference.".into());
        }
        let mut applied_here = 0usize;
        for pair in &mut detection.pairs {
            let name = named[pair.metabolite.files[0]].name.to_string();
            if specific_targets.contains(name.as_str()) {
                continue;
            }
            if let Some(existing) = pair.water.clone() {
                auto_water_fallbacks.entry(name.clone()).or_insert((existing, pair.water_shared));
            }
            pair.water = Some(water.clone());
            resolved_targets.push(name.clone());
            wildcard_targets.push(name);
            applied_here += 1;
        }
        if applied_here == 0 {
            return Err("Every loaded dataset already has its own explicit water reference; replace individual references instead.".into());
        }
    }
    for (target, water) in specifics {
        let candidates: Vec<_> = detection.pairs.iter_mut().filter(|p| named[p.metabolite.files[0]].name == target).collect();
        if candidates.len() != 1 {
            return Err(format!("Load the spectrum {target} before adding its water reference."));
        }
        let pair = candidates.into_iter().next().unwrap();
        if detect::conflicting_dicom_identity(
            detect::dicom_identity(&pair.metabolite, named).as_ref(),
            detect::dicom_identity(&water, named).as_ref(),
        ) {
            return Err("The water reference belongs to a different DICOM study or patient.".into());
        }
        pair.water = Some(water);
        auto_water_fallbacks.remove(&target);
        wildcard_targets.retain(|n| n != &target);
        if !resolved_targets.contains(&target) {
            resolved_targets.push(target);
        }
    }
    Ok((detection, resolved_targets, wildcard_targets, auto_water_fallbacks))
}

/// Load with explicit water assignments keyed by original primary file paths.
/// Returns only single-voxel datasets; use [`load_with_mrsi`] for both SVS and MRSI.
pub fn load_with_options(files: &[(String, &[u8])], options: &Value) -> (Vec<Dataset>, Value) {
    let (datasets, _mrsi, payload) = load_with_mrsi(files, options);
    (datasets, payload)
}

fn validate_water_mrsi_compat(grid: &fida::mrsi::MrGrid, wg: &fida::mrsi::MrGrid) -> Option<String> {
    if wg.dims != grid.dims {
        return Some(format!(
            "Water MRSI dimensions {:?} do not match metabolite grid {:?}.",
            wg.dims, grid.dims
        ));
    }
    if wg.n_pts != grid.n_pts {
        return Some(format!(
            "Water MRSI FID length ({}) does not match metabolite grid ({}).",
            wg.n_pts, grid.n_pts
        ));
    }
    if (wg.dwelltime - grid.dwelltime).abs() > 1e-3 * grid.dwelltime.max(1e-9) {
        return Some(format!(
            "Water MRSI dwell time ({:.6} s) does not match metabolite grid ({:.6} s).",
            wg.dwelltime, grid.dwelltime
        ));
    }
    if (wg.txfrq - grid.txfrq).abs() > 1e-2 * grid.txfrq.max(1.0) {
        return Some(format!(
            "Water MRSI spectrometer frequency ({:.2} MHz) does not match metabolite grid ({:.2} MHz).",
            wg.txfrq / 1e6,
            grid.txfrq / 1e6
        ));
    }
    for r in 0..3 {
        for c in 0..3 {
            if (wg.geometry.affine[r][c] - grid.geometry.affine[r][c]).abs() > 0.1 {
                return Some(
                    "Water MRSI orientation/voxel spacing affine does not match the metabolite grid; voxel-to-voxel pairing would be misaligned.".into(),
                );
            }
        }
        if (wg.geometry.affine[r][3] - grid.geometry.affine[r][3]).abs() > 0.5 {
            return Some(
                "Water MRSI spatial origin is shifted relative to the metabolite grid; voxel-to-voxel pairing would be misaligned.".into(),
            );
        }
    }
    None
}

/// Load both single-voxel datasets and multi-voxel MRSI grids from `files`.
pub fn load_with_mrsi(files: &[(String, &[u8])], options: &Value) -> (Vec<Dataset>, Vec<crate::mrsi::MrsGridEntry>, Value) {
    let named: Vec<NamedFile> = files.iter().map(|(n, b)| NamedFile { name: n.as_str(), bytes: b }).collect();
    let (det, explicit, wildcard, auto_water_fallbacks) = match configured_detection(&named, options) {
        Ok(detection) => detection,
        Err(error) => return (Vec::new(), Vec::new(), json!({"error": error})),
    };
    let load_options = LoadOptions::default();
    let mut datasets = Vec::new();
    let mut mrsi_grids = Vec::new();
    let mut summary = Vec::new();
    let mut mrsi_summary = Vec::new();
    let mut errors = Vec::new();
    let mut wildcard_attached = 0usize;
    let mut first_wildcard_error: Option<String> = None;
    let path_of = |d: &detect::Dataset| d.files.first().map(|&i| files[i].0.clone());
    for pair in &det.pairs {
        let primary_idx = pair.metabolite.files[0];
        let primary_name = named[primary_idx].name;
        let primary_bytes = named[primary_idx].bytes;
        let assigned = explicit.iter().any(|target| target == primary_name);
        let is_wildcard = wildcard.iter().any(|target| target == primary_name);

        // Route multi-voxel NIfTI-MRS and Siemens RDA CSI to the MRSI loader.
        if fida::mrsi::is_mrsi(pair.metabolite.format, primary_bytes) {
            let grid = match fida::mrsi::load_mrsi(pair.metabolite.format, primary_bytes) {
                Ok(g) => g,
                Err(e) => {
                    if assigned && !is_wildcard {
                        return (Vec::new(), Vec::new(), json!({"error": e}));
                    }
                    errors.push(json!({ "file": pair.metabolite.name, "error": e }));
                    continue;
                }
            };
            let mut water_name = pair.water.as_ref().map(|w| w.name.clone());
            let mut water_path = pair.water.as_ref().and_then(path_of);
            let mut water_grid = None;
            let water_svs = None;
            if let Some(w_ds) = &pair.water {
                let w_bytes = named[w_ds.files[0]].bytes;
                if fida::mrsi::is_mrsi(w_ds.format, w_bytes) {
                    match fida::mrsi::load_mrsi(w_ds.format, w_bytes) {
                        Ok(wg) => {
                            let compat_err = validate_water_mrsi_compat(&grid, &wg);
                            if let Some(msg) = compat_err {
                                if assigned && !is_wildcard {
                                    return (Vec::new(), Vec::new(), json!({ "error": msg }));
                                }
                                errors.push(json!({ "file": w_ds.name, "error": msg }));
                                water_name = None;
                                water_path = None;
                            } else {
                                water_grid = Some(wg);
                            }
                        }
                        Err(e) => {
                            if assigned && !is_wildcard {
                                return (Vec::new(), Vec::new(), json!({ "error": e }));
                            }
                            errors.push(json!({ "file": w_ds.name, "error": e }));
                            water_name = None;
                            water_path = None;
                        }
                    }
                } else {
                    let msg = "Single-voxel water cannot scale an MRSI grid (voxel volume and coil sensitivity differ); supply a matched MRSI water grid.".to_string();
                    if assigned && !is_wildcard {
                        return (Vec::new(), Vec::new(), json!({ "error": msg }));
                    }
                    errors.push(json!({ "file": w_ds.name, "error": msg }));
                    water_name = None;
                    water_path = None;
                }
            }
            let idx = mrsi_grids.len();
            let entry = crate::mrsi::MrsGridEntry::new(
                pair.metabolite.name.clone(),
                path_of(&pair.metabolite),
                pair.metabolite.format,
                water_name,
                water_path,
                grid,
                water_grid,
                water_svs,
            );
            mrsi_summary.push(entry.summary_json(idx));
            mrsi_grids.push(entry);
            continue;
        }

        let metab = detect::load_dataset(&pair.metabolite, &named, &load_options);
        let water = pair.water.as_ref().map(|w| detect::load_dataset(w, &named, &load_options));
        let mut metab = match metab {
            Ok(m) => m,
            Err(e) => {
                if assigned && !is_wildcard { return (Vec::new(), Vec::new(), json!({"error": e})); }
                errors.push(json!({ "file": pair.metabolite.name, "error": e }));
                continue;
            }
        };
        normalize_timing(&mut metab.out, pair.metabolite.format);
        let mut water_name = pair.water.as_ref().map(|w| w.name.clone());
        let mut water_voxel = None;
        let mut water = match water {
            Some(Ok(mut w)) => {
                water_voxel = w.voxel;
                if let Some(source) = &pair.water {
                    normalize_timing(&mut w.out, source.format);
                    if assigned && (source.format == Format::GePfile) != (pair.metabolite.format == Format::GePfile) {
                        // The GE pipeline conjugates both inputs; other readers already use its output convention.
                        w.out = op_complex_conj(&w.out);
                    }
                }
                Some(w.out)
            }
            Some(Err(e)) => {
                if assigned { return (Vec::new(), Vec::new(), json!({"error": e})); }
                errors.push(json!({ "file": water_name.clone().unwrap_or_default(), "error": e }));
                water_name = None;
                None
            }
            None => None,
        };
        let mut water_source = pair.water.as_ref();
        let mut water_shared = pair.water_shared;
        let mut effective_assigned = assigned;
        let mut wildcard_accepted = false;
        if let Some(w) = &mut water {
            let dwell_tolerance = metab.out.dwelltime.abs() * 1e-6;
            let mismatch = if is_wildcard && water_source.is_some_and(|ws| detect::conflicting_dicom_identity(
                detect::dicom_identity(&pair.metabolite, &named).as_ref(),
                detect::dicom_identity(ws, &named).as_ref(),
            )) {
                Some("The water reference belongs to a different DICOM study or patient.")
            } else if w.n() != metab.out.n() || !w.dwelltime.is_finite() || w.dwelltime <= 0.0
                || (w.dwelltime - metab.out.dwelltime).abs() > dwell_tolerance {
                Some("The water reference must have the same number of points and dwell time as the spectrum.")
            } else if !w.txfrq.is_finite() || !metab.out.txfrq.is_finite()
                || (w.txfrq - metab.out.txfrq).abs() > metab.out.txfrq.abs() * 0.001 {
                Some("The water reference has a different spectrometer frequency.")
            } else if size_of(w, w.dims.coils) != size_of(&metab.out, metab.out.dims.coils) {
                Some("The water reference must have the same receive coils as the spectrum.")
            } else if is_wildcard && metab.voxel.is_some() && water_voxel.is_some() && metab.voxel != water_voxel {
                Some("The shared water reference has a different voxel position or size.")
            } else {
                None
            };
            if let Some(reason) = mismatch {
                if assigned && !is_wildcard {
                    return (Vec::new(), Vec::new(), json!({"error": reason}));
                }
                if is_wildcard && first_wildcard_error.is_none() {
                    first_wildcard_error = Some(reason.to_string());
                }
                errors.push(json!({ "file": water_name.clone().unwrap_or_else(|| pair.metabolite.name.clone()), "error": reason }));
                water = None;
                water_name = None;
                water_source = None;
                effective_assigned = false;
                // When a shared wildcard water reference is incompatible with this dataset,
                // preserve its original automatically paired water reference if one existed.
                if is_wildcard {
                    if let Some((fb_ds, fb_shared)) = auto_water_fallbacks.get(primary_name) {
                        if let Ok(mut fb) = detect::load_dataset(fb_ds, &named, &load_options) {
                            normalize_timing(&mut fb.out, fb_ds.format);
                            let fb_ok = fb.out.n() == metab.out.n()
                                && fb.out.dwelltime.is_finite()
                                && fb.out.dwelltime > 0.0
                                && (fb.out.dwelltime - metab.out.dwelltime).abs() <= dwell_tolerance
                                && fb.out.txfrq.is_finite()
                                && metab.out.txfrq.is_finite()
                                && (fb.out.txfrq - metab.out.txfrq).abs() <= metab.out.txfrq.abs() * 0.001
                                && size_of(&fb.out, fb.out.dims.coils) == size_of(&metab.out, metab.out.dims.coils);
                            if fb_ok {
                                water = Some(fb.out);
                                water_name = Some(fb_ds.name.clone());
                                water_source = Some(fb_ds);
                                water_shared = *fb_shared;
                            }
                        }
                    }
                }
            } else if assigned {
                // NIfTI-1 stores dwell time as f32, unlike the vendor headers.
                w.dwelltime = metab.out.dwelltime;
                w.spectralwidth = metab.out.spectralwidth;
                for (i, t) in w.t.iter_mut().enumerate() { *t = i as f64 * w.dwelltime; }
                if is_wildcard {
                    wildcard_accepted = true;
                }
            }
        }
        // A water reference stored in the metabolite file (twix, GE frames, Bruker).
        // Explicit user overrides take precedence; an automatically paired TWIX or
        // cross-run shared reference never overrides a scan's own embedded water.
        let (water, water_name, used_external_water) = match (water, metab.embedded_water) {
            (Some(_), Some(ew)) if !effective_assigned && (water_shared || pair.metabolite.format == Format::Twix) && ew.n() > 0 => {
                (Some(ew), Some(format!("{} (water frames)", pair.metabolite.name)), false)
            }
            (Some(w), _) => (Some(w), water_name, true),
            (None, Some(w)) if w.n() > 0 => {
                (Some(w), Some(format!("{} (water frames)", pair.metabolite.name)), false)
            }
            _ => (None, None, false),
        };
        if wildcard_accepted && used_external_water {
            wildcard_attached += 1;
        }
        let format = pair.metabolite.format;
        let voxel = metab.voxel;
        let voxel_note = metab.voxel_note;
        let (metab, raw_transient_count, transient_indices, water) = if splits_editing(format) {
            let (m, orig_count, kept_idx) = drop_empty_transients_with_indices(&metab.out);
            (m, orig_count, kept_idx, water.as_ref().map(drop_empty_transients))
        } else {
            let count = size_of(&metab.out, metab.out.dims.averages);
            (metab.out, count, (0..count).collect(), water)
        };
        let edit = if splits_editing(format) { detect_editing(&metab, water.as_ref()) } else { None };
        let mut h = header(&metab);
        if raw_transient_count != transient_indices.len() {
            h["rawTransientCount"] = json!(raw_transient_count);
            h["transientIndices"] = json!(transient_indices);
        }
        // The water scan's timing, for relaxation-corrected water scaling.
        if let Some(w) = &water {
            h["waterTeMs"] = json!(w.te);
            h["waterTrMs"] = json!(w.tr);
        }
        // Where the voxel sits (RAS mm affine), when the format records it.
        if let Some(v) = &voxel {
            h["voxel"] = v.to_json();
        } else if let Some(note) = &voxel_note {
            h["voxelNote"] = json!(note);
        }
        // GE and Philips do not record editing; the interface shows what the
        // data say and lets the user override it (Options::edited).
        if let Some(e) = &edit {
            h["editing"] = json!({ "detected": e.edited(), "contrast": e.contrast, "offFirst": e.off_first });
        }
        // The primary files as named on input (with their folder, for a
        // directory drop), so the interface can tell subjects apart.
        let path_of = |d: &detect::Dataset| d.files.first().map(|&i| files[i].0.clone());
        summary.push(json!({
            "index": datasets.len(),
            "name": pair.metabolite.name,
            "path": path_of(&pair.metabolite),
            "waterPath": if used_external_water { water_name.as_ref().and(water_source).and_then(path_of) } else { None },
            "format": format.label(),
            "water": water_name,
            "header": h,
        }));
        let ge = format == Format::GePfile || (format == Format::NiftiMrs && pair.metabolite.files.first().is_some_and(|&i| nifti_from_ge(files[i].1)));
        let metcycle = format == Format::NiftiMrs && pair.metabolite.files.first().is_some_and(|&i| nifti_has_metcycle(files[i].1));
        datasets.push(Dataset {
            name: pair.metabolite.name.clone(),
            format,
            water_name,
            metab,
            water,
            edit,
            ge,
            metcycle,
            transient_indices,
            raw_transient_count,
        });
    }
    if !wildcard.is_empty() && wildcard_attached == 0 {
        let reason = first_wildcard_error
            .unwrap_or_else(|| "The shared water reference is not compatible with any loaded dataset.".to_string());
        return (Vec::new(), Vec::new(), json!({ "error": reason }));
    }
    let ignored: Vec<Value> = det.ignored.iter().map(|(n, why)| json!({ "file": n, "reason": why })).collect();
    let unpaired: Vec<Value> = det.unpaired_water.iter().map(|d| json!(d.name)).collect();
    let images: Vec<_> = det.images.iter().map(|image| json!({
        "name": image.name,
        "files": image.files.iter().map(|&i| files[i].0.as_str()).collect::<Vec<_>>(),
    })).collect();
    let mut payload = json!({
        "images": images,
        "datasets": summary,
        "mrsi": mrsi_summary,
        "errors": errors,
        "ignored": ignored,
        "unpairedWater": unpaired,
    });
    if !wildcard.is_empty() {
        payload["wildcardWater"] = json!({ "attached": wildcard_attached, "total": datasets.len() });
    }
    (datasets, mrsi_grids, payload)
}

/// Preprocessing choices from the interface (FID-A defaults when absent).
#[derive(Clone, Debug)]
pub struct Options {
    pub remove_bad_averages: bool,
    pub bad_average_sd: Option<f64>,
    pub drift_correction: bool,
    pub phase_and_reference: bool,
    /// GE and Philips: treat alternate transients as edit-OFF/ON pairs
    /// (`Some(true)`), as unedited (`Some(false)`), or as detected (`None`).
    pub edited: Option<bool>,
    /// Preprocessing pipeline: `"fida"` (default), `"mr-spectros"`, or
    /// `"mr-spectros-mc"` (Metabolite-Cycled 12-step AG Henning pipeline).
    pub preprocessing_pipeline: String,
    /// Metabolite cycling: undo alternating detector phase cycling (`(-1)^k`).
    pub mc_undo_phase_cycling: bool,
    /// Enable per-coil eddy-current correction in `MR_spectroS` pipelines.
    pub eddy_current_correction: bool,
}

impl Options {
    pub fn from_json(v: &Value) -> Options {
        Options {
            remove_bad_averages: v["removeBadAverages"].as_bool().unwrap_or(true),
            bad_average_sd: v["badAverageSd"].as_f64(),
            drift_correction: v["driftCorrection"].as_bool().unwrap_or(true),
            phase_and_reference: v["phaseAndReference"].as_bool().unwrap_or(true),
            edited: v["edited"].as_bool(),
            preprocessing_pipeline: v["preprocessingPipeline"].as_str().unwrap_or("fida").to_string(),
            mc_undo_phase_cycling: v["mcUndoPhaseCycling"].as_bool().unwrap_or(false),
            eddy_current_correction: v["eddyCurrentCorrection"].as_bool().unwrap_or(true),
        }
    }
}

pub struct Processed {
    /// The spectrum LCModel fits: the difference spectrum for MEGA-PRESS.
    pub metab: Spectra,
    pub water: Option<Spectra>,
    pub unprocessed: Spectra,
    pub report: Value,
    /// MEGA-PRESS only: FID-A's edit-OFF subspectrum.
    pub edit_off: Option<Spectra>,
}

/// Run FID-A's pipeline for the dataset's sequence.
pub fn process(ds: &Dataset, opts: &Options, progress: &mut dyn FnMut(&str, f32), cancelled: &dyn Fn() -> bool) -> Result<Processed, String> {
    // run_pressproc_GEauto conjugates GE data after reading (GE files are
    // small; other data are used in place, since twix data can be ~300 MB).
    let conj = ds.format == Format::GePfile;
    let conj_metab;
    let conj_water;
    let (metab, water): (&Spectra, Option<&Spectra>) = if conj {
        conj_metab = op_complex_conj(&ds.metab);
        conj_water = ds.water.as_ref().map(op_complex_conj);
        (&conj_metab, conj_water.as_ref())
    } else {
        (&ds.metab, ds.water.as_ref())
    };
    let fam = family(&ds.metab.seq);
    // Dispatch AG Henning MR_spectroS (non-MC or Metabolite-Cycled) BEFORE the
    // edited / coil-combined branches so DIM_METCYCLE or explicit MC never
    // falls into MEGA-PRESS.
    let use_mr_spectros = matches!(opts.preprocessing_pipeline.as_str(), "mr-spectros" | "mr-spectros-mc")
        || (ds.metcycle && opts.preprocessing_pipeline == "fida");
    if use_mr_spectros {
        if fam == "SPECIAL" {
            return Err("MR_spectroS supports single-shot sequences (PRESS, STEAM, semi-LASER) and metabolite-cycled scans; SPECIAL requires ISIS subspectrum combination — use FID-A.".into());
        }
        let is_edited = !ds.metcycle
            && (fam == "MEGA-PRESS"
                || (splits_editing(ds.format)
                    && opts.edited.unwrap_or(ds.edit.as_ref().is_some_and(EditCheck::edited))));
        if is_edited {
            return Err("MR_spectroS supports unedited single-shot and metabolite-cycled scans; MEGA-PRESS difference editing requires FID-A.".into());
        }
        let is_mc = opts.preprocessing_pipeline == "mr-spectros-mc" || (ds.metcycle && opts.preprocessing_pipeline != "mr-spectros");
        let mr_opts = MrSpectrosOptions {
            is_mc,
            undo_phase_cycling: opts.mc_undo_phase_cycling,
            freq_align_fid: opts.drift_correction,
            ecc: opts.eddy_current_correction,
            freq_align_spectra: opts.phase_and_reference,
            ..Default::default()
        };
        let out = run_mrspectros_auto(metab, if is_mc { None } else { water }, &mr_opts, false, progress, cancelled)?;
        let mut report = out.report.to_json();
        report["conjugated"] = json!(conj);
        return Ok(Processed {
            metab: out.out,
            water: out.outw,
            unprocessed: out.out_noproc,
            report,
            edit_off: None,
        });
    }
    let split;
    let mut edit_warnings = Vec::new();
    let mut edit_check = Value::Null;
    let metab = if splits_editing(ds.format) && opts.edited.unwrap_or(ds.edit.as_ref().is_some_and(EditCheck::edited)) {
        let pairs = split_alternate(metab)?;
        let check = classify_mega(&pairs, water)?;
        if !check.edited() {
            edit_warnings.push(format!(
                "Edit-ON and edit-OFF look alike (NAA/Cr differs by {:.0} %): editing may have been averaged on the scanner, or the data are not edited.",
                (check.contrast - 1.0) * 100.0
            ));
        }
        edit_check = json!({ "contrast": check.contrast, "offFirst": check.off_first, "inverted": check.inverted });
        split = to_fida_layout(&pairs, &check);
        &split
    } else {
        metab
    };
    let has_coils = metab.dims.coils > 0 && metab.size(metab.dims.coils) > 1;
    let edited = fam == "MEGA-PRESS" || (metab.dims.sub_specs > 0 && fam != "SPECIAL");
    if !has_coils && !edited {
        return process_combined(metab, water, opts, progress);
    }
    if edited {
        if metab.dims.sub_specs == 0 || metab.size(metab.dims.sub_specs) != 2 {
            return Err("Edited MEGA-PRESS data need two subspectra (edit-ON and edit-OFF); these have none.".into());
        }
        let mut o = MegaOptions::default();
        o.rm_bad_averages.enabled = opts.remove_bad_averages;
        if let Some(sd) = opts.bad_average_sd {
            o.rm_bad_averages.nsd = sd;
        }
        o.drift.enabled = opts.drift_correction;
        o.autophase = opts.phase_and_reference;
        o.ppmref = opts.phase_and_reference;
        let out = run_megapressproc_auto(metab, water, &o, progress, cancelled)?;
        let mut report = out.report.to_json();
        report["conjugated"] = json!(conj);
        report["edited"] = json!(true);
        if !edit_check.is_null() {
            report["editClassification"] = edit_check;
            if let Some(w) = report["warnings"].as_array_mut() {
                w.extend(edit_warnings.into_iter().map(Value::from));
            }
        }
        return Ok(Processed { metab: out.diff, water: out.outw, unprocessed: out.diff_noproc, report, edit_off: Some(out.sub1) });
    }
    let out = if fam == "SPECIAL" {
        let mut o = SpecialOptions::default();
        o.rm_bad_averages.enabled = opts.remove_bad_averages;
        if let Some(sd) = opts.bad_average_sd {
            o.rm_bad_averages.nsd = sd;
        }
        o.drift.enabled = opts.drift_correction;
        apply_phase_ref_special(&mut o, opts.phase_and_reference);
        run_specialproc_auto(metab, water, &o, progress, cancelled)?
    } else {
        let mut o = PressOptions::default();
        o.rm_bad_averages.enabled = opts.remove_bad_averages;
        if let Some(sd) = opts.bad_average_sd {
            o.rm_bad_averages.nsd = sd;
        }
        o.drift.enabled = opts.drift_correction;
        o.autophase = opts.phase_and_reference;
        o.ppmref = opts.phase_and_reference;
        // FID-A's GE script phases on the residual water (run_pressproc_GEauto);
        // so does GE data converted to NIfTI-MRS, which spec2nii has conjugated.
        o.ge_phasing = ds.ge;
        run_pressproc_auto(metab, water, &o, progress, cancelled)?
    };
    let mut report = out.report.to_json();
    report["conjugated"] = json!(conj);
    Ok(Processed { metab: out.out, water: out.outw, unprocessed: out.out_noproc, report, edit_off: None })
}

fn apply_phase_ref_special(o: &mut SpecialOptions, on: bool) {
    o.autophase = on;
    o.ppmref = on;
}

/// Data that arrive coil-combined (RDA, DICOM, NIfTI-MRS, .RAW): align and
/// average transients if there are several; LCModel phases and references.
fn process_combined(metab: &Spectra, water: Option<&Spectra>, opts: &Options, progress: &mut dyn FnMut(&str, f32)) -> Result<Processed, String> {
    let mut warnings = Vec::new();
    let averages = size_of(&metab, metab.dims.averages);
    let unprocessed = op_averaging(metab);
    let mut drift = Value::Null;
    let aligned = if averages > 1 && opts.drift_correction {
        progress("Aligning averages", 0.3);
        let a = op_align_averages(metab, Some(0.25), AlignTo::Best)?;
        drift = json!({ "frequencyHz": a.fs, "phaseDeg": a.phs });
        a.out
    } else {
        metab.clone()
    };
    progress("Averaging", 0.8);
    let out = op_averaging(&aligned);
    let water = water.map(op_averaging);
    if averages <= 1 {
        warnings.push("The data are already coil-combined and averaged; they are fitted as they are.".to_string());
    } else {
        warnings.push("The data are already coil-combined; averages were aligned and averaged.".to_string());
    }
    let report = json!({
        "pipeline": "combined",
        "averagesRaw": averages,
        "drift": drift,
        "snr": op_get_snr(&out, 1.8, 2.2, -2.0, 0.0).ok().map(|s| s.snr),
        "linewidthHz": op_get_lw(&out, 1.8, 2.2, 8.0).ok(),
        "waterLinewidthHz": water.as_ref().and_then(|w| op_get_lw(w, 4.4, 5.0, 8.0).ok()),
        "warnings": warnings,
        "conjugated": false,
    });
    Ok(Processed { metab: out, water, unprocessed, report, edit_off: None })
}

/// The real part of a spectrum between `lo` and `hi` ppm, for plotting.
pub fn spectrum_trace(s: &Spectra, lo: f64, hi: f64) -> Value {
    let spec = fida::spectra::spec_of(s.fid(0));
    let mut ppm = Vec::new();
    let mut re = Vec::new();
    for (k, p) in s.ppm.iter().enumerate() {
        if *p >= lo && *p <= hi {
            ppm.push((*p * 1e4).round() / 1e4);
            re.push(spec[k].re);
        }
    }
    json!({ "ppm": ppm, "real": re })
}

fn lcm_seq(seq: &str, edited: bool) -> &'static str {
    if edited {
        return "MEGA-PRESS";
    }
    match family(seq) {
        "" => "PRESS",
        fam => fam,
    }
}

/// LCModel inputs for a processed dataset: .RAW text, .H2O text and the
/// acquisition numbers the control file needs.
pub fn lcmodel_inputs(p: &Processed) -> Result<Value, String> {
    let edited = p.edit_off.is_some();
    let seq = lcm_seq(&p.metab.seq, edited);
    let (raw, mut warnings) = lcm::lcm_text_with_seq(&p.metab, p.metab.te, seq)?;
    let h2o = match &p.water {
        Some(w) => {
            let wseq = lcm_seq(&w.seq, false);
            let (t, w2) = lcm::lcm_text_with_seq(w, w.te, wseq)?;
            warnings.extend(w2);
            if w.n() != p.metab.n() || (w.dwelltime - p.metab.dwelltime).abs() > 1e-12 {
                warnings.push("The water reference has a different length or dwell time; it is not used.".into());
                Value::Null
            } else {
                json!(t)
            }
        }
        None => Value::Null,
    };
    let mut obj = json!({
        "raw": raw,
        "h2o": h2o,
        "nunfil": p.metab.n(),
        "deltat": p.metab.dwelltime,
        "hzpppm": p.metab.txfrq / 1e6,
        "teMs": p.metab.te,
        "edited": edited,
        "editOff": match &p.edit_off {
            Some(off) => json!(lcm::lcm_text(off, off.te)?),
            None => Value::Null,
        },
        "warnings": warnings,
    });
    if p.report["pipeline"].as_str().is_some_and(|s| s.starts_with("mr_spectros")) {
        obj["eccApplied"] = json!(p.report["ecc_applied"].as_bool().unwrap_or(false));
        obj["hsvdApplied"] = json!(p.report["hsvd"]["passes"].as_u64().unwrap_or(0) > 0);
        obj["mrSpectrosRaw"] = json!(export_mrspectros_raw(&p.metab, p.metab.te, seq, false));
        if let Some(w) = &p.water {
            let wseq = lcm_seq(&w.seq, false);
            obj["mrSpectrosWaterRaw"] = json!(export_mrspectros_raw(w, w.te, wseq, false));
        }
    }
    Ok(obj)
}

fn lcmodel_inputs_without_h2o(metab: &Spectra) -> Result<Value, String> {
    let (raw, warnings) = lcm::lcm_text_with_warnings(metab, metab.te)?;
    Ok(json!({
        "raw": raw,
        "nunfil": metab.n(),
        "deltat": metab.dwelltime,
        "hzpppm": metab.txfrq / 1e6,
        "teMs": metab.te,
        "edited": false,
        "editOff": Value::Null,
        "warnings": warnings,
    }))
}

/// Functional MRS preprocessing: coil combine, bad-average removal preserving
/// original transient indices, drift correction, global grand-mean phasing and
/// referencing, temporal/condition binning, optional BOLD linewidth matching,
/// and optional complex per-transient export for 2D dynamic spectral projection.
pub fn process_fmrs(
    ds: &Dataset,
    options: &Value,
    progress: &mut dyn FnMut(&str, f32),
    cancelled: &dyn Fn() -> bool,
) -> Result<Value, String> {
    // Reject edited datasets (explicit MEGA-PRESS/subspectra OR alternating
    // GE/Philips edit-ON/OFF transients unless explicitly overridden false).
    let fam = family(&ds.metab.seq);
    let is_edited = fam == "MEGA-PRESS"
        || (ds.metab.dims.sub_specs > 0 && ds.metab.size(ds.metab.dims.sub_specs) > 1)
        || (splits_editing(ds.format)
            && options["edited"].as_bool().unwrap_or(ds.edit.as_ref().is_some_and(EditCheck::edited)));
    if is_edited {
        return Err("Functional MRS binning currently supports unedited spectra only (not MEGA-PRESS or edited subspectra).".into());
    }

    let conj = ds.format == Format::GePfile;
    let conj_metab;
    let conj_water;
    let (metab, water): (&Spectra, Option<&Spectra>) = if conj {
        conj_metab = op_complex_conj(&ds.metab);
        conj_water = ds.water.as_ref().map(op_complex_conj);
        (&conj_metab, conj_water.as_ref())
    } else {
        (&ds.metab, ds.water.as_ref())
    };
    let n_avg = ds.raw_transient_count.max(if metab.dims.averages > 0 { metab.size(metab.dims.averages) } else { 1 });
    let mut opts = FmrsOptions::default();
    opts.original_indices = Some(ds.transient_indices.clone());
    opts.original_count = Some(ds.raw_transient_count);
    opts.rm_bad_averages.enabled = options["removeBadAverages"].as_bool().unwrap_or(true);
    if let Some(sd) = options["badAverageSd"].as_f64() {
        if sd > 0.0 {
            opts.rm_bad_averages.nsd = sd;
        }
    }
    opts.drift.enabled = options["driftCorrection"].as_bool().unwrap_or(true);
    let phase_ref = options["phaseAndReference"].as_bool().unwrap_or(true);
    opts.autophase = phase_ref;
    opts.ppmref = phase_ref;
    opts.ge_phasing = ds.ge;
    opts.apply_ecc_to_dynamic = options["eddyCurrentCorrection"].as_bool().unwrap_or(true);
    opts.match_linewidth = options["matchLinewidth"].as_bool().unwrap_or(false);
    opts.target_linewidth_hz = options["targetLinewidthHz"].as_f64().filter(|v| v.is_finite() && *v > 0.0);
    opts.export_transients = options["exportTransients"].as_bool().unwrap_or(false);
    if let Some(v) = options["dynamicPpmStart"].as_f64().filter(|v| v.is_finite()) {
        opts.dynamic_ppm_start = v;
    }
    if let Some(v) = options["dynamicPpmEnd"].as_f64().filter(|v| v.is_finite()) {
        opts.dynamic_ppm_end = v;
    }
    let bins_arr = options["bins"].as_array().ok_or("fMRS processing requires a `bins` array.")?;
    if bins_arr.is_empty() {
        return Err("fMRS processing requires at least one bin.".into());
    }
    let mut bins = Vec::with_capacity(bins_arr.len());
    for (k, b) in bins_arr.iter().enumerate() {
        let raw_indices = b["indices"].as_array().ok_or("Each fMRS bin requires an `indices` array.")?;
        if raw_indices.is_empty() {
            return Err(format!("fMRS bin {} has an empty `indices` array.", k + 1));
        }
        let mut indices = Vec::with_capacity(raw_indices.len());
        let mut seen = std::collections::HashSet::with_capacity(raw_indices.len());
        for v in raw_indices {
            let idx_u64 = v.as_u64().ok_or_else(|| format!("fMRS bin {} contains a non-integer or negative transient index.", k + 1))?;
            let idx = usize::try_from(idx_u64).map_err(|_| format!("fMRS bin {} transient index out of range.", k + 1))?;
            if idx >= n_avg {
                return Err(format!("fMRS bin {} transient index {idx} is out of range (dataset has {n_avg} averages).", k + 1));
            }
            if !seen.insert(idx) {
                return Err(format!("fMRS bin {} contains duplicate transient index {idx}.", k + 1));
            }
            indices.push(idx);
        }
        let start_time_s = b["startTimeS"].as_f64().ok_or_else(|| format!("fMRS bin {} needs a finite startTimeS.", k + 1))?;
        let end_time_s = b["endTimeS"].as_f64().ok_or_else(|| format!("fMRS bin {} needs a finite endTimeS.", k + 1))?;
        if !start_time_s.is_finite() || !end_time_s.is_finite() || end_time_s < start_time_s {
            return Err(format!("fMRS bin {} has invalid time bounds ({start_time_s}..{end_time_s}).", k + 1));
        }
        bins.push(FmrsBinSpec {
            id: b["id"].as_str().map(String::from).unwrap_or_else(|| format!("win_{}", k + 1)),
            label: b["label"].as_str().map(String::from).unwrap_or_else(|| format!("Window {}", k + 1)),
            condition: b["condition"].as_str().filter(|s| !s.is_empty()).map(String::from),
            indices,
            start_time_s,
            end_time_s,
        });
    }
    opts.bins = bins;
    let out = run_fmrs_preprocess(metab, water, &opts, progress, cancelled)?;
    let (h2o_text, water_warnings) = match out.water.as_ref() {
        Some(w) => {
            if w.n() != out.grand_mean.n() || (w.dwelltime - out.grand_mean.dwelltime).abs() > 1e-12 {
                (None, vec!["The water reference has a different length or dwell time; it is not used.".to_string()])
            } else {
                let (t, warns) = lcm::lcm_text_with_warnings(w, w.te)?;
                (Some(t), warns)
            }
        }
        None => (None, Vec::new()),
    };
    let mut report = out.report_json();
    report["conjugated"] = json!(conj);
    if !water_warnings.is_empty() {
        if let Some(w) = report["warnings"].as_array_mut() {
            w.extend(water_warnings.into_iter().map(Value::from));
        }
    }
    let grand_lcm = lcmodel_inputs_without_h2o(&out.grand_mean)?;
    let mut bin_json = Vec::with_capacity(out.bins.len());
    for b in &out.bins {
        let (spectrum, lcm_in) = match b.spectrum.as_ref() {
            Some(s) => (spectrum_trace(s, -0.5, 8.5), lcmodel_inputs_without_h2o(s)?),
            None => (Value::Null, Value::Null),
        };
        bin_json.push(json!({
            "id": b.id,
            "label": b.label,
            "condition": b.condition,
            "startTimeS": b.start_time_s,
            "endTimeS": b.end_time_s,
            "midTimeS": b.mid_time_s,
            "averagesTotal": b.averages_total,
            "averagesKept": b.averages_kept,
            "averagesRemoved": b.averages_removed,
            "keptIndices": b.kept_indices,
            "snrBefore": b.snr_before,
            "snrAfter": b.snr_after,
            "linewidthBeforeHz": b.linewidth_before_hz,
            "linewidthAfterHz": b.linewidth_after_hz,
            "broadeningAppliedHz": b.broadening_applied_hz,
            "excludedFromLwTarget": b.excluded_from_lw_target,
            "linewidthMatchStatus": b.linewidth_match_status,
            "emptyReason": b.empty_reason,
            "spectrum": spectrum,
            "lcmodel": lcm_in,
        }));
    }
    let dynamic_json = out.dynamic.as_ref().map(|d| {
        json!({
            "ppm": d.ppm.iter().map(|p| (*p * 1e4).round() / 1e4).collect::<Vec<_>>(),
            "indices": d.indices,
            "timesS": d.times_s,
            "spectraRe": d.spectra_re,
            "spectraIm": d.spectra_im,
            "meanRe": d.mean_re,
            "meanIm": d.mean_im,
            "boldDerivRe": d.bold_deriv_re,
            "boldDerivIm": d.bold_deriv_im,
            "freqDerivRe": d.freq_deriv_re,
            "freqDerivIm": d.freq_deriv_im,
            "eccApplied": d.ecc_applied,
        })
    });
    Ok(json!({
        "report": report,
        "header": header(&out.grand_mean),
        "waterH2o": h2o_text,
        "grandMean": {
            "spectrum": spectrum_trace(&out.grand_mean, -0.5, 8.5),
            "unprocessed": spectrum_trace(&out.grand_mean_unprocessed, -0.5, 8.5),
            "lcmodel": grand_lcm,
        },
        "water": out.water.as_ref().map(|w| spectrum_trace(w, -0.5, 8.5)),
        "bins": bin_json,
        "dynamic": dynamic_json,
    }))
}

/// Deterministic paired delete-group jackknife replicates (`full` vs `frozen`)
/// for quantifying preprocessing-induced uncertainty without double-counting
/// spectral thermal noise.
///
/// For each leave-one-group-out subset `g in 0..G`:
/// - `full`: re-runs the full preprocessing pipeline on the subset of transients.
/// - `frozen`: reuses the full-run coil weights, bad-average decisions, drift
///   shifts/phases, and global phase/frequency reference, averaging only the
///   kept transients outside group `g`.
pub fn jackknife_transients(
    ds: &Dataset,
    opts: &Options,
    requested_groups: usize,
    progress: &mut dyn FnMut(&str, f32),
    cancelled: &dyn Fn() -> bool,
) -> Result<Value, String> {
    let fam = family(&ds.metab.seq);
    let is_edited = fam == "MEGA-PRESS"
        || (ds.metab.dims.sub_specs > 0 && ds.metab.size(ds.metab.dims.sub_specs) > 1)
        || (splits_editing(ds.format)
            && opts.edited.unwrap_or(ds.edit.as_ref().is_some_and(EditCheck::edited)));
    if is_edited {
        return Ok(json!({
            "available": false,
            "reason": "Paired transient jackknife currently supports unedited spectra (PRESS, sLASER, STEAM).",
        }));
    }
    if fam == "SPECIAL" {
        return Ok(json!({
            "available": false,
            "reason": "Paired transient jackknife currently supports non-ISIS unedited sequences.",
        }));
    }
    let avg_dim = ds.metab.dims.averages;
    let n_avg = if avg_dim > 0 { ds.metab.size(avg_dim) } else { 1 };
    if n_avg < 8 {
        return Ok(json!({
            "available": false,
            "reason": if n_avg <= 1 {
                "Pre-averaged input: individual transients are not available.".to_string()
            } else {
                format!("Only {n_avg} transients available; paired jackknife requires at least 8.")
            },
        }));
    }
    let g_count = requested_groups.clamp(4, 16).min(n_avg / 2);
    let mut groups: Vec<Vec<usize>> = Vec::with_capacity(g_count);
    let mut group_sizes: Vec<usize> = Vec::with_capacity(g_count);
    for g in 0..g_count {
        let start = (g * n_avg) / g_count;
        let end = ((g + 1) * n_avg) / g_count;
        let keep: Vec<usize> = (0..n_avg).filter(|&i| i < start || i >= end).collect();
        group_sizes.push(end - start);
        groups.push(keep);
    }

    let conj = ds.format == Format::GePfile;
    let conj_metab;
    let conj_water;
    let (metab, water): (&Spectra, Option<&Spectra>) = if conj {
        conj_metab = op_complex_conj(&ds.metab);
        conj_water = ds.water.as_ref().map(op_complex_conj);
        (&conj_metab, conj_water.as_ref())
    } else {
        (&ds.metab, ds.water.as_ref())
    };
    let has_coils = metab.dims.coils > 0 && metab.size(metab.dims.coils) > 1;
    let seq_label = lcm_seq(&ds.metab.seq, false);

    // 1. Build frozen replicates using the EXACT SVS pipeline (run_pressproc_frozen_subsets
    //    when multi-coil, or op_align_averages when already coil-combined), avoiding fMRS-only
    //    TR requirements and guaranteeing full === frozen when preprocessing is disabled.
    progress("Jackknife: frozen pipeline", 0.1);
    let frozen_raws: Vec<Option<String>> = if has_coils {
        let mut o = PressOptions::default();
        o.rm_bad_averages.enabled = opts.remove_bad_averages;
        if let Some(sd) = opts.bad_average_sd {
            o.rm_bad_averages.nsd = sd;
        }
        o.drift.enabled = opts.drift_correction;
        o.autophase = opts.phase_and_reference;
        o.ppmref = opts.phase_and_reference;
        o.ge_phasing = ds.ge;
        let subsets = fida::ops::pipeline::run_pressproc_frozen_subsets(
            metab,
            water,
            &o,
            &groups,
            &mut |_, _| {},
            cancelled,
        )?;
        let mut out = Vec::with_capacity(g_count);
        for s in subsets {
            match s {
                Some(spec) => {
                    let (raw, _) = lcm::lcm_text_with_seq(&spec, spec.te, seq_label)?;
                    out.push(Some(raw));
                }
                None => out.push(None),
            }
        }
        out
    } else {
        // Coil-combined multi-average input: align once (if enabled), then average each leave-one-group-out subset.
        let aligned = if opts.drift_correction {
            op_align_averages(metab, Some(0.25), AlignTo::Best)?.out
        } else {
            metab.clone()
        };
        let mut out = Vec::with_capacity(g_count);
        for keep in &groups {
            let sub = fida::ops::averaging::op_takeaverages(&aligned, keep)?;
            let avg = op_averaging(&sub);
            let (raw, _) = lcm::lcm_text_with_seq(&avg, avg.te, seq_label)?;
            out.push(Some(raw));
        }
        out
    };

    // 2. Build full replicates by re-running the complete preprocessing pipeline on each delete-group.
    let mut replicates = Vec::with_capacity(g_count);
    let mut dropped_groups = 0usize;
    for (g, keep) in groups.iter().enumerate() {
        if cancelled() {
            return Err("Cancelled.".into());
        }
        progress(&format!("Jackknife: group {}/{g_count}", g + 1), 0.15 + 0.85 * (g as f32 / g_count as f32));
        let Some(frozen_raw) = frozen_raws[g].as_ref() else {
            dropped_groups += 1;
            continue;
        };
        let sub_metab = fida::ops::averaging::op_takeaverages(&ds.metab, keep)?;
        let sub_ds = Dataset {
            name: ds.name.clone(),
            format: ds.format,
            water_name: ds.water_name.clone(),
            metab: sub_metab,
            water: ds.water.clone(),
            edit: None,
            ge: ds.ge,
            metcycle: ds.metcycle,
            transient_indices: keep.clone(),
            raw_transient_count: keep.len(),
        };
        let processed = match process(&sub_ds, opts, &mut |_, _| {}, cancelled) {
            Ok(p) => p,
            Err(_) => {
                dropped_groups += 1;
                continue;
            }
        };
        let (full_raw, _) = lcm::lcm_text_with_seq(&processed.metab, processed.metab.te, seq_label)?;
        replicates.push(json!({
            "group": g,
            "averages": keep.len(),
            "dropped": group_sizes[g],
            "fullRaw": full_raw,
            "frozenRaw": frozen_raw,
        }));
    }

    Ok(json!({
        "available": true,
        "groups": replicates.len(),
        "requestedGroups": g_count,
        "droppedGroups": dropped_groups,
        "totalAverages": n_avg,
        "includesCoilWeightEstimation": has_coils && water.is_none(),
        "replicates": replicates,
    }))
}

#[cfg(test)]
mod test_data {
    //! Example data and basis sets for the tests below, fetched by
    //! exes/fida/validation/fetch_reference.py. Without them a test passes
    //! with a notice, unless FIDA_REQUIRE_REFERENCE is set (as in CI).

    pub fn skip(why: &str) {
        if std::env::var_os("FIDA_REQUIRE_REFERENCE").is_some() {
            panic!("{why}: FIDA_REQUIRE_REFERENCE is set (fetch the data with exes/fida/validation/fetch_reference.py)");
        }
        eprintln!("skipping: {why}");
    }

    fn read(path: String) -> Option<Vec<u8>> {
        let b = std::fs::read(&path).ok();
        if b.is_none() {
            skip(&format!("{path} not found"));
        }
        b
    }

    /// A file of FID-A's example data (`$FIDA_EXAMPLES`).
    pub fn example(rel: &str) -> Option<Vec<u8>> {
        let root = std::env::var("FIDA_EXAMPLES").unwrap_or_else(|_| "/home/ubuntu/src/mrs/FID-A/exampleData".into());
        read(format!("{root}/{rel}"))
    }

    /// An LCModel basis set (`$LCMODEL_BASIS_DIR`, default `$TMPDIR/basis-out`).
    pub fn basis(name: &str) -> Option<Vec<u8>> {
        let dir = std::env::var("LCMODEL_BASIS_DIR").unwrap_or_else(|_| format!("{}/basis-out", std::env::temp_dir().display()));
        read(format!("{dir}/{name}.basis"))
    }

    /// Osprey's Philips MEGA-PRESS example (`$PHILIPS_MEGA`).
    pub fn philips_mega(name: &str) -> Option<Vec<u8>> {
        let dir = std::env::var("PHILIPS_MEGA").unwrap_or_else(|_| format!("{}/mega-vendors/philips", std::env::temp_dir().display()));
        read(format!("{dir}/{name}"))
    }
}

#[cfg(test)]
mod tests {
    use super::test_data::*;
    use super::*;

    #[test]
    fn ge_press_example_runs_through_fida_and_lcmodel() {
        let Some(bytes) = example("GE/sample01_press/press/P17920.7") else { return };
        let files = vec![("P17920.7".to_string(), bytes.as_slice())];
        let (ds, summary) = load(&files);
        assert_eq!(ds.len(), 1, "{summary}");
        assert!(ds[0].water.is_some(), "GE water frames: {summary}");
        let p = process(&ds[0], &Options::from_json(&json!({"phaseAndReference": std::env::var("NOREF").is_err()})), &mut |_, _| {}, &|| false).unwrap();
        let inputs = lcmodel_inputs(&p).unwrap();
        assert!(inputs["h2o"].is_string());
        let Some(basis) = basis("press-3t-te35") else { return };
        let control = format!(
            " $LCMODL\n key=210387309\n lps=0\n nunfil={}\n deltat={:e}\n hzpppm={}\n filbas='b.basis'\n filraw='m.raw'\n filh2o='w.h2o'\n dows=T\n doecc=T\n lcoord=9\n filcoo='out.coord'\n ltable=7\n filtab='out.table'\n $END\n",
            inputs["nunfil"], inputs["deltat"].as_f64().unwrap(), inputs["hzpppm"]
        );
        let raw = inputs["raw"].as_str().unwrap().as_bytes().to_vec();
        let h2o = inputs["h2o"].as_str().unwrap().as_bytes().to_vec();
        let r = lcmodel::run_lcmodel(&control, &[("b.basis", &basis), ("m.raw", &raw), ("w.h2o", &h2o)], "");
        assert!(r.error.is_none(), "{:?}", r.error);
        let table = &r.outputs["out.table"];
        eprintln!("{table}");
        assert!(table.contains("NAA"));
    }

    /// A NIfTI-1 header whose NIfTI-MRS extension is `json`.
    fn nifti_with_header(json: &str) -> Vec<u8> {
        let mut ext = json.as_bytes().to_vec();
        ext.resize((ext.len() + 8).div_ceil(16) * 16 - 8, 0);
        let vox = 352 + 8 + ext.len();
        let mut b = vec![0u8; 348];
        b[..4].copy_from_slice(&348i32.to_le_bytes());
        b[40..42].copy_from_slice(&1i16.to_le_bytes());
        b[108..112].copy_from_slice(&(vox as f32).to_le_bytes());
        b[344..348].copy_from_slice(b"n+1\0");
        b.extend_from_slice(&[1, 0, 0, 0]);
        b.extend_from_slice(&((ext.len() + 8) as i32).to_le_bytes());
        b.extend_from_slice(&44i32.to_le_bytes());
        b.extend_from_slice(&ext);
        b
    }

    #[test]
    fn nifti_mrs_from_ge_is_recognised_by_its_header() {
        assert!(nifti_from_ge(&nifti_with_header(r#"{"Manufacturer": "GE"}"#)));
        assert!(nifti_from_ge(&nifti_with_header(r#"{"Manufacturer": "GE MEDICAL SYSTEMS"}"#)));
        assert!(!nifti_from_ge(&nifti_with_header(r#"{"Manufacturer": "Philips"}"#)));
        assert!(!nifti_from_ge(&nifti_with_header(r#"{"Manufacturer": "GENERIC"}"#)));
        assert!(!nifti_from_ge(&nifti_with_header("{}")));
    }
}

#[cfg(test)]
mod voxel_tests {
    use super::*;

    #[test]
    fn philips_header_carries_the_voxel() {
        // Osprey's MIT example (exampledata/sdat/UnEdited/sub-01), under $OSPREY_EXAMPLES.
        let Ok(root) = std::env::var("OSPREY_EXAMPLES") else {
            eprintln!("skipping: $OSPREY_EXAMPLES not set");
            return;
        };
        let dir = format!("{root}/sdat/UnEdited/sub-01/ses-01/mrs");
        let names = [
            "sub-01_ses-01_press/sub-01_PRESS_35_act.sdat",
            "sub-01_ses-01_press/sub-01_PRESS_35_act.spar",
            "sub-01_ses-01_press-ref/sub-01_PRESS_35_ref.sdat",
            "sub-01_ses-01_press-ref/sub-01_PRESS_35_ref.spar",
        ];
        let bytes: Vec<Vec<u8>> = names.iter().map(|n| std::fs::read(format!("{dir}/{n}")).unwrap()).collect();
        let files: Vec<(String, &[u8])> = names.iter().zip(&bytes).map(|(n, b)| (n.rsplit('/').next().unwrap().to_string(), b.as_slice())).collect();
        let (ds, summary) = load(&files);
        assert_eq!(ds.len(), 1, "{summary}");
        let v = &summary["datasets"][0]["header"]["voxel"];
        assert_eq!(v["sizeMm"], json!([30.0, 30.0, 30.0]), "{v}");
        assert!((v["centerMm"][1].as_f64().unwrap() + 45.03344727).abs() < 1e-6, "{v}");
        assert_eq!(v["space"], "RAS");
    }
}

#[cfg(test)]
mod mega_tests {
    use super::test_data::*;
    use super::*;

    /// FID-A's Siemens MEGA-PRESS sample, preprocessed, or None without it.
    fn siemens_mega() -> Option<Processed> {
        let bytes = example("Siemens/sample01_megapress/megapress/megapressDLPFC.dat")?;
        let (ds, summary) = load(&[("megapressDLPFC.dat".to_string(), bytes.as_slice())]);
        assert_eq!(ds.len(), 1, "{summary}");
        assert_eq!(family(&ds[0].metab.seq), "MEGA-PRESS");
        Some(process(&ds[0], &Options::from_json(&json!({})), &mut |_, _| {}, &|| false).unwrap())
    }

    #[test]
    fn siemens_mega_press_example_fits_gaba() {
        let Some(p) = siemens_mega() else { return };
        let inputs = lcmodel_inputs(&p).unwrap();
        assert_eq!(inputs["edited"], json!(true));
        assert!(inputs["editOff"].is_string());
        // The app's "none" macromolecule model: LCModel's mega-press-3 as is
        // (4.2-1.95 ppm), where GABA is GABA+: 0.153 (9 %) of NAA+NAAG.
        let Some(table) = fit_mega(&p, "") else { return };
        eprintln!("{table}");
        let (_, sd, ratio) = row(&table, "GABA");
        assert!(sd <= 10.0, "GABA %SD {sd}");
        assert!((ratio - 0.153).abs() < 0.002, "GABA+ {ratio}");
        assert!(!table.contains("MM3co"));
    }

    /// The co-edited macromolecule model the app adds to a MEGA-PRESS fit
    /// (packages/lcmodel/src/lcmodel-io.js, coEditedMacromolecules), with the
    /// app's fit range for edited data.
    fn co_edited_mm(hzpppm: f64) -> String {
        let ppm = |hz: f64| format!("{:.3}", hz / hzpppm);
        format!(
            " ppmend=0.5\n nsimul=2\n chsimu(1)='MM09 @ .915 +- .02 FWHM= .085 < .1 +- .35 AMP= 3.'\n chsimu(2)='MM3co @ 3.0 +- .02 FWHM= {} < {} +- .02 AMP= 2.'\n nratio=2\n chrato(2)='MM3co/MM09 = 1. +- .2'\n ncombi=18\n chcomb(18)='GABA+MM3co'\n ppmgap(1,1)=1.95\n ppmgap(2,1)=1.2\n",
            ppm(10.5),
            ppm(14.0)
        )
    }

    /// Fit a MEGA-PRESS difference spectrum with the library's difference
    /// basis; `extra` adds namelist lines to LCModel's mega-press-3 analysis.
    fn fit_mega(p: &Processed, extra: &str) -> Option<String> {
        let basis = basis("megapress-3t-te68-diff")?;
        let inputs = lcmodel_inputs(p).unwrap();
        let control = format!(
            " $LCMODL\n key=210387309\n lps=0\n sptype='mega-press-3'\n nunfil={}\n deltat={:e}\n hzpppm={}\n filbas='b.basis'\n filraw='d.raw'\n ltable=7\n filtab='out.table'\n{extra} $END\n",
            inputs["nunfil"], inputs["deltat"].as_f64().unwrap(), inputs["hzpppm"]
        );
        let raw = inputs["raw"].as_str().unwrap().as_bytes().to_vec();
        let r = lcmodel::run_lcmodel(&control, &[("b.basis", &basis), ("d.raw", &raw)], "");
        assert!(r.error.is_none(), "{:?}", r.error);
        Some(r.outputs["out.table"].clone())
    }

    /// GABA, MM3co and GABA+ = GABA + MM3co, each relative to NAA+NAAG with
    /// its %SD, under the co-edited MM model.
    fn gaba_mm3co(p: &Processed) -> Option<[(f64, f64); 3]> {
        let hzpppm = lcmodel_inputs(p).unwrap()["hzpppm"].as_f64().unwrap();
        let table = fit_mega(p, &co_edited_mm(hzpppm))?;
        eprintln!("{table}");
        let pick = |name| {
            let (_, sd, ratio) = row(&table, name);
            (ratio, sd)
        };
        Some([pick("GABA"), pick("MM3co"), pick("GABA+MM3co")])
    }

    #[test]
    fn co_edited_mm_separates_gaba_from_mm3co_on_siemens_data() {
        let Some(p) = siemens_mega() else { return };
        let Some([gaba, mm3co, plus]) = gaba_mm3co(&p) else { return };
        // GABA 0.075 (17 %), MM3co 0.216 (11 %), GABA+ 0.291 (7 %) of NAA+NAAG:
        // GABA is 26 % of GABA+, below the ~50 % usually assumed.
        assert!((plus.0 - 0.291).abs() < 0.01, "GABA+ {plus:?}");
        assert!((gaba.0 - 0.075).abs() < 0.01 && gaba.1 <= 20.0, "GABA {gaba:?}");
        assert!((mm3co.0 - 0.216).abs() < 0.01 && mm3co.1 <= 15.0, "MM3co {mm3co:?}");
        assert!(plus.1 < gaba.1, "GABA+ is better determined than its parts");
    }

    fn row(table: &str, name: &str) -> (f64, f64, f64) {
        let l = table.lines().find(|l| l.trim_end().ends_with(&format!(" {name}"))).unwrap_or_else(|| panic!("{name} row in\n{table}"));
        let f: Vec<&str> = l.split_whitespace().collect();
        (f[0].parse().unwrap(), f[1].trim_end_matches('%').parse().unwrap(), f[2].parse().unwrap())
    }

    #[test]
    fn philips_mega_press_is_detected_split_and_fits_gaba() {
        // Osprey's MIT example data (exampledata/sdat/MEGA/sub-01).
        let names = ["sub-01_megapress_act.sdat", "sub-01_megapress_act.spar", "sub-01_megapress_ref.sdat", "sub-01_megapress_ref.spar"];
        let Some(bytes) = names.iter().map(|n| philips_mega(n)).collect::<Option<Vec<_>>>() else { return };
        let files: Vec<(String, &[u8])> = names.iter().zip(&bytes).map(|(n, b)| (n.to_string(), b.as_slice())).collect();
        let (ds, summary) = load(&files);
        assert_eq!(ds.len(), 1, "{summary}");
        let h = &summary["datasets"][0]["header"];
        assert_eq!(h["editing"]["detected"], json!(true), "{h}");
        assert_eq!(h["editing"]["offFirst"], json!(true));
        assert!(h["editing"]["contrast"].as_f64().unwrap() > 2.0);
        // 8 water transients in a block of 320 rows; the empty rows are dropped.
        assert_eq!(size_of(ds[0].water.as_ref().unwrap(), ds[0].water.as_ref().unwrap().dims.averages), 8);
        let p = process(&ds[0], &Options::from_json(&json!({})), &mut |_, _| {}, &|| false).unwrap();
        assert_eq!(p.report["edited"], json!(true));
        assert_eq!(p.report["editClassification"]["inverted"], json!(true));
        let Some(table) = fit_mega(&p, "") else { return };
        eprintln!("{table}");
        // Without the co-edited MM model, GABA is GABA+: 0.241 (6 %), as before.
        let (_, sd, ratio) = row(&table, "GABA");
        assert!(sd <= 7.0, "GABA %SD {sd}");
        assert!((ratio - 0.241).abs() < 0.002, "GABA+ {ratio}");
        // With the co-edited MM model: GABA 0.102 (14 %), MM3co 0.191 (9 %),
        // GABA+ 0.293 (5 %) of NAA+NAAG; GABA is 35 % of GABA+.
        let Some([gaba, mm3co, plus]) = gaba_mm3co(&p) else { return };
        assert!((plus.0 - 0.293).abs() < 0.01 && plus.1 <= 8.0, "GABA+ {plus:?}");
        assert!((gaba.0 - 0.102).abs() < 0.01 && gaba.1 <= 15.0, "GABA {gaba:?}");
        assert!((mm3co.0 - 0.191).abs() < 0.01 && mm3co.1 <= 15.0, "MM3co {mm3co:?}");
        let fraction = gaba.0 / plus.0;
        assert!(fraction > 0.3 && fraction < 0.6, "GABA/GABA+ {fraction}");
        // Forcing "not edited" fits the alternate transients as one PRESS-like average.
        let p = process(&ds[0], &Options::from_json(&json!({"edited": false})), &mut |_, _| {}, &|| false).unwrap();
        assert!(p.edit_off.is_none());
    }

    #[test]
    fn ge_mega_sample_with_averaged_transients_is_not_called_edited() {
        // FID-A's GE MEGA-PRESS sample stores 8-transient sums whose edit
        // states cancel: alternate frames agree to 0.4 % (FID-A in Octave too).
        let Some(bytes) = example("GE/sample02_megapress/megapress/P21504.7") else { return };
        let (ds, summary) = load(&[("P21504.7".to_string(), bytes.as_slice())]);
        assert_eq!(ds.len(), 1, "{summary}");
        let e = ds[0].edit.as_ref().expect("GE frames are classified");
        assert!(!e.edited() && e.contrast < 1.2, "{e:?}");
        let p = process(&ds[0], &Options::from_json(&json!({"edited": true})), &mut |_, _| {}, &|| false).unwrap();
        assert!(p.report["warnings"].as_array().unwrap().iter().any(|w| w.as_str().unwrap().contains("look alike")));
    }
}

#[cfg(test)]
mod import_tests {
    use super::*;

    fn spar(te: u32) -> Vec<u8> {
        format!("samples : 128\nrows : 2\nsynthesizer_frequency : 123250000\nsample_frequency : 2000\necho_time : {te}\nrepetition_time : 2000\n").into_bytes()
    }

    #[test]
    fn neutral_sdat_reference_is_attached_only_to_the_selected_path() {
        let data = vec![0x80, 0x40, 0, 0].repeat(128 * 2 * 2);
        let metabolite_header = spar(30);
        let reference_header = spar(15);
        let files = vec![
            ("a/scan.sdat".into(), data.as_slice()),
            ("a/scan.spar".into(), metabolite_header.as_slice()),
            ("b/scan.sdat".into(), data.as_slice()),
            ("b/scan.spar".into(), metabolite_header.as_slice()),
            ("neutral.sdat".into(), data.as_slice()),
            ("neutral.spar".into(), reference_header.as_slice()),
        ];
        let options = json!({"water": [{"targetPath": "b/scan.sdat", "files": ["neutral.sdat", "neutral.spar"]}]});
        let (datasets, result) = load_with_options(&files, &options);
        assert_eq!(datasets.len(), 2, "{result}");
        assert!(datasets[0].water.is_none());
        assert!(datasets[1].water.is_some());
        assert_eq!(result["datasets"][1]["waterPath"], "neutral.sdat");
        assert_eq!(result["datasets"][1]["header"]["waterTeMs"], 15.0);
        assert_eq!(result["datasets"][1]["header"]["teMs"], 30.0);
    }

    #[test]
    fn invalid_explicit_references_fail_the_whole_request() {
        let data = vec![0x80, 0x40, 0, 0].repeat(128 * 2 * 2);
        let h = spar(30);
        let files = vec![
            ("scan.sdat".into(), data.as_slice()), ("scan.spar".into(), h.as_slice()),
            ("water.sdat".into(), data.as_slice()), ("water.spar".into(), h.as_slice()),
        ];
        let request = json!({"targetPath": "scan.sdat", "files": ["water.sdat", "water.spar"]});
        for options in [
            json!({"water": [request.clone(), request]}),
            json!({"water": [{"targetPath": "missing", "files": ["water.sdat", "water.spar"]}]}),
            json!({"water": [{"targetPath": "scan.sdat", "files": ["water.sdat"]}]}),
            json!({"water": [{"targetPath": "scan.sdat", "files": ["missing"]}]}),
        ] {
            let (datasets, result) = load_with_options(&files, &options);
            assert!(datasets.is_empty(), "{result}");
            assert!(result["error"].is_string(), "{result}");
        }
    }

    fn dicom(study: &str, patient: &str) -> Vec<u8> {
        let mut bytes = vec![0; 128];
        bytes.extend_from_slice(b"DICM");
        bytes.extend_from_slice(&[0, 0x56, 0x20, 0, b'O', b'F', 0, 0, 8, 0, 0, 0]);
        bytes.extend_from_slice(&[0; 8]);
        for (group, element, text) in [(0x0020u16, 0x000du16, study), (0x0010, 0x0020, patient)] {
            let mut text = text.as_bytes().to_vec();
            if text.len() % 2 != 0 { text.push(b' '); }
            bytes.extend_from_slice(&group.to_le_bytes());
            bytes.extend_from_slice(&element.to_le_bytes());
            bytes.extend_from_slice(b"LO");
            bytes.extend_from_slice(&(text.len() as u16).to_le_bytes());
            bytes.extend_from_slice(&text);
        }
        bytes
    }

    #[test]
    fn explicit_dicom_water_still_rejects_conflicting_identity() {
        let m = dicom("study", "subject");
        for w in [dicom("other", "subject"), dicom("study", "other")] {
            let files = vec![("metab/a.dcm".into(), m.as_slice()), ("water/b.dcm".into(), w.as_slice())];
            let (_, result) = load_with_options(&files, &json!({"water": [{"targetPath": "metab/a.dcm", "files": ["water/b.dcm"]}]}));
            assert!(result["error"].as_str().unwrap().contains("study or patient"), "{result}");
        }
    }

    #[test]
    fn wildcard_water_does_not_override_explicit_assignment_regardless_of_order() {
        let data = vec![0x80, 0x40, 0, 0].repeat(128 * 2 * 2);
        let metab_h = spar(30);
        let shared_w = spar(10);
        let specific_w = spar(20);
        let files = vec![
            ("a/scan.sdat".into(), data.as_slice()),
            ("a/scan.spar".into(), metab_h.as_slice()),
            ("b/scan.sdat".into(), data.as_slice()),
            ("b/scan.spar".into(), metab_h.as_slice()),
            ("shared_w.sdat".into(), data.as_slice()),
            ("shared_w.spar".into(), shared_w.as_slice()),
            ("specific_w.sdat".into(), data.as_slice()),
            ("specific_w.spar".into(), specific_w.as_slice()),
        ];
        // Explicit BEFORE wildcard: explicit must still win for b/scan.sdat.
        let options = json!({
            "water": [
                {"targetPath": "b/scan.sdat", "files": ["specific_w.sdat", "specific_w.spar"]},
                {"targetPath": "*", "files": ["shared_w.sdat", "shared_w.spar"]},
            ]
        });
        let (datasets, result) = load_with_options(&files, &options);
        assert_eq!(datasets.len(), 2, "{result}");
        assert_eq!(result["datasets"][0]["waterPath"], "shared_w.sdat");
        assert_eq!(result["datasets"][0]["header"]["waterTeMs"], 10.0);
        assert_eq!(result["datasets"][1]["waterPath"], "specific_w.sdat");
        assert_eq!(result["datasets"][1]["header"]["waterTeMs"], 20.0);
    }

    #[test]
    fn process_fmrs_rejects_edited_and_malformed_bins() {
        let data = vec![0x80, 0x40, 0, 0].repeat(128 * 4 * 2);
        let h = b"samples : 128\nrows : 4\nsynthesizer_frequency : 123250000\nsample_frequency : 2000\necho_time : 30\nrepetition_time : 2000\nscan_id : PRESS\n";
        let files = vec![("scan.sdat".into(), data.as_slice()), ("scan.spar".into(), h.as_slice())];
        let (mut datasets, result) = load_with_options(&files, &json!({}));
        assert_eq!(datasets.len(), 1, "{result}");

        // Rejects empty bins, duplicate indices, out-of-range indices, reversed times.
        for bad in [
            json!({"bins": []}),
            json!({"bins": [{"id": "b1", "indices": [], "startTimeS": 0.0, "endTimeS": 4.0}]}),
            json!({"bins": [{"id": "b1", "indices": [0, 0], "startTimeS": 0.0, "endTimeS": 4.0}]}),
            json!({"bins": [{"id": "b1", "indices": [0, 4], "startTimeS": 0.0, "endTimeS": 4.0}]}),
            json!({"bins": [{"id": "b1", "indices": [-1], "startTimeS": 0.0, "endTimeS": 4.0}]}),
            json!({"bins": [{"id": "b1", "indices": [0, 1], "startTimeS": 4.0, "endTimeS": 2.0}]}),
        ] {
            let err = process_fmrs(&datasets[0], &bad, &mut |_, _| {}, &|| false).unwrap_err();
            assert!(!err.is_empty());
        }

        // Rejects edited dataset (MEGA-PRESS sequence or edited override).
        let valid_bin = json!({"bins": [{"id": "b1", "indices": [0, 1], "startTimeS": 0.0, "endTimeS": 4.0}]});
        let err_override = process_fmrs(
            &datasets[0],
            &json!({"edited": true, "bins": [{"id": "b1", "indices": [0, 1], "startTimeS": 0.0, "endTimeS": 4.0}]}),
            &mut |_, _| {},
            &|| false,
        )
        .unwrap_err();
        assert!(err_override.contains("unedited"), "{err_override}");

        datasets[0].metab.seq = "MEGA-PRESS".into();
        let err_mega = process_fmrs(&datasets[0], &valid_bin, &mut |_, _| {}, &|| false).unwrap_err();
        assert!(err_mega.contains("unedited"), "{err_mega}");
    }

    #[test]
    fn philips_empty_row_preserves_acquisition_timestamps_in_fmrs() {
        let n = 128;
        let row_bytes = n * 8;
        let mut sdat = vec![0u8; 4 * row_bytes];
        // Fill rows 0, 2, 3 with non-zero VAX floats; leave row 1 all zeros (empty).
        for row in [0usize, 2, 3] {
            let start = row * row_bytes;
            for i in 0..(n * 2) {
                sdat[start + i * 4] = 0x80;
                sdat[start + i * 4 + 1] = 0x40;
            }
        }
        let h = b"samples : 128\nrows : 4\nsynthesizer_frequency : 123250000\nsample_frequency : 2000\necho_time : 30\nrepetition_time : 2000\nscan_id : PRESS\n";
        let files = vec![("scan.sdat".into(), sdat.as_slice()), ("scan.spar".into(), h.as_slice())];
        let (datasets, summary) = load_with_options(&files, &json!({}));
        assert_eq!(datasets.len(), 1, "{summary}");
        assert_eq!(summary["datasets"][0]["header"]["rawTransientCount"], 4);
        assert_eq!(summary["datasets"][0]["header"]["transientIndices"], json!([0, 2, 3]));
        let res = process_fmrs(
            &datasets[0],
            &json!({
                "removeBadAverages": false,
                "driftCorrection": false,
                "phaseAndReference": false,
                "exportTransients": true,
                "bins": [
                    {"id": "w1", "label": "W1", "indices": [0, 1], "startTimeS": 0.0, "endTimeS": 4.0},
                    {"id": "w2", "label": "W2", "indices": [2, 3], "startTimeS": 4.0, "endTimeS": 8.0},
                ]
            }),
            &mut |_, _| {},
            &|| false,
        )
        .unwrap();
        assert_eq!(res["dynamic"]["indices"], json!([0, 2, 3]));
        assert_eq!(res["dynamic"]["timesS"], json!([0.0, 4.0, 6.0]));
        assert_eq!(res["bins"][0]["keptIndices"], json!([0]));
        assert_eq!(res["bins"][1]["keptIndices"], json!([2, 3]));
    }

    #[test]
    fn wildcard_water_skips_dicom_identity_check_for_overridden_dataset() {
        let m_a = dicom("studyA", "patA");
        let m_b = dicom("studyB", "patB");
        let w_a = dicom("studyA", "patA");
        let w_b = dicom("studyB", "patB");
        let files: Vec<(String, &[u8])> = vec![
            ("a/metab.dcm".into(), m_a.as_slice()),
            ("b/metab.dcm".into(), m_b.as_slice()),
            ("wa/water.dcm".into(), w_a.as_slice()),
            ("wb/water.dcm".into(), w_b.as_slice()),
        ];
        // Both request orders must succeed: wildcard studyA does NOT reject b/metab.dcm because b has its own studyB override.
        let named: Vec<NamedFile> = files.iter().map(|(n, b)| NamedFile { name: n.as_str(), bytes: b }).collect();
        for order in [
            json!({"water": [
                {"targetPath": "*", "files": ["wa/water.dcm"]},
                {"targetPath": "b/metab.dcm", "files": ["wb/water.dcm"]},
            ]}),
            json!({"water": [
                {"targetPath": "b/metab.dcm", "files": ["wb/water.dcm"]},
                {"targetPath": "*", "files": ["wa/water.dcm"]},
            ]}),
        ] {
            let (det, _, _, _) = configured_detection(&named, &order).expect("wildcard + override must pass DICOM identity check");
            let pair_a = det.pairs.iter().find(|p| named[p.metabolite.files[0]].name == "a/metab.dcm").unwrap();
            let pair_b = det.pairs.iter().find(|p| named[p.metabolite.files[0]].name == "b/metab.dcm").unwrap();
            assert_eq!(named[pair_a.water.as_ref().unwrap().files[0]].name, "wa/water.dcm");
            assert_eq!(named[pair_b.water.as_ref().unwrap().files[0]].name, "wb/water.dcm");
        }
    }

    #[test]
    fn wildcard_water_rejects_zero_attach_and_reports_partial_attach() {
        let n = 64usize;
        let mut sdat = vec![0u8; n * 8];
        for i in 0..(n * 2) {
            sdat[i * 4] = 0x80;
            sdat[i * 4 + 1] = 0x40;
        }
        let h_3t = b"samples : 64\nrows : 1\nsynthesizer_frequency : 123250000\nsample_frequency : 2000\necho_time : 30\nrepetition_time : 2000\nscan_id : PRESS\n";
        let h_7t = b"samples : 64\nrows : 1\nsynthesizer_frequency : 298039000\nsample_frequency : 2000\necho_time : 30\nrepetition_time : 2000\nscan_id : PRESS\n";

        // 0 of 2 compatible: must return an error so existing water references are not wiped.
        let files_all_bad = vec![
            ("a/scan.sdat".into(), sdat.as_slice()),
            ("a/scan.spar".into(), h_3t.as_slice()),
            ("b/scan.sdat".into(), sdat.as_slice()),
            ("b/scan.spar".into(), h_3t.as_slice()),
            ("water/w7t.sdat".into(), sdat.as_slice()),
            ("water/w7t.spar".into(), h_7t.as_slice()),
        ];
        let (ds_bad, out_bad) = load_with_options(
            &files_all_bad,
            &json!({"water": [{"targetPath": "*", "files": ["water/w7t.sdat", "water/w7t.spar"]}]}),
        );
        assert!(ds_bad.is_empty());
        assert!(out_bad["error"].as_str().unwrap_or("").contains("spectrometer frequency"), "{out_bad}");

        // 1 of 2 compatible, where the incompatible 3 T dataset has an auto-paired 3 T ref:
        // must preserve the 3 T dataset's auto-paired ref while attaching w7t to the 7 T dataset.
        let files_partial = vec![
            ("a/scan_act.sdat".into(), sdat.as_slice()),
            ("a/scan_act.spar".into(), h_3t.as_slice()),
            ("a/scan_ref.sdat".into(), sdat.as_slice()),
            ("a/scan_ref.spar".into(), h_3t.as_slice()),
            ("b/scan.sdat".into(), sdat.as_slice()),
            ("b/scan.spar".into(), h_7t.as_slice()),
            ("water/w7t.sdat".into(), sdat.as_slice()),
            ("water/w7t.spar".into(), h_7t.as_slice()),
        ];
        let (ds_part, out_part) = load_with_options(
            &files_partial,
            &json!({"water": [{"targetPath": "*", "files": ["water/w7t.sdat", "water/w7t.spar"]}]}),
        );
        assert_eq!(ds_part.len(), 2, "{out_part}");
        assert_eq!(out_part["wildcardWater"], json!({"attached": 1, "total": 2}));
        let ds_3t = out_part["datasets"].as_array().unwrap().iter().find(|d| d["path"] == "a/scan_act.sdat").unwrap();
        assert_eq!(ds_3t["waterPath"], json!("a/scan_ref.sdat"), "skipped 3 T dataset must preserve auto-paired ref: {ds_3t}");

        // Every dataset already has an explicit per-dataset override: shared "*" attaches nowhere -> error.
        let files_all_overridden = vec![
            ("a/scan.sdat".into(), sdat.as_slice()),
            ("a/scan.spar".into(), h_3t.as_slice()),
            ("wa/ref_a.sdat".into(), sdat.as_slice()),
            ("wa/ref_a.spar".into(), h_3t.as_slice()),
            ("ws/shared.sdat".into(), sdat.as_slice()),
            ("ws/shared.spar".into(), h_3t.as_slice()),
        ];
        let (ds_ov, out_ov) = load_with_options(
            &files_all_overridden,
            &json!({"water": [
                {"targetPath": "a/scan.sdat", "files": ["wa/ref_a.sdat", "wa/ref_a.spar"]},
                {"targetPath": "*", "files": ["ws/shared.sdat", "ws/shared.spar"]},
            ]}),
        );
        assert!(ds_ov.is_empty());
        assert!(out_ov["error"].as_str().unwrap_or("").contains("explicit water reference"), "{out_ov}");
    }

    #[test]
    fn wildcard_water_succeeds_after_partial_spectrum_import() {
        let n = 64usize;
        let mut sdat = vec![0u8; n * 8];
        for i in 0..(n * 2) {
            sdat[i * 4] = 0x80;
            sdat[i * 4 + 1] = 0x40;
        }
        let truncated = vec![0x80u8; 16];
        let h = b"samples : 64\nrows : 1\nsynthesizer_frequency : 123250000\nsample_frequency : 2000\necho_time : 30\nrepetition_time : 2000\nscan_id : PRESS\n";
        let files = vec![
            ("a/scan.sdat".into(), sdat.as_slice()),
            ("a/scan.spar".into(), h.as_slice()),
            ("b/scan.sdat".into(), sdat.as_slice()),
            ("b/scan.spar".into(), h.as_slice()),
            ("broken/scan.sdat".into(), truncated.as_slice()),
            ("broken/scan.spar".into(), h.as_slice()),
            ("water/shared.sdat".into(), sdat.as_slice()),
            ("water/shared.spar".into(), h.as_slice()),
        ];
        let (datasets, out) = load_with_options(
            &files,
            &json!({"water": [{"targetPath": "*", "files": ["water/shared.sdat", "water/shared.spar"]}]}),
        );
        assert_eq!(datasets.len(), 2, "{out}");
        assert_eq!(out["wildcardWater"], json!({"attached": 2, "total": 2}), "{out}");
        assert_eq!(out["errors"].as_array().map(|e| e.len()), Some(1), "{out}");
        for ds in out["datasets"].as_array().unwrap() {
            assert_eq!(ds["waterPath"], json!("water/shared.sdat"), "{ds}");
        }
    }

    fn readable_dicom(study: &str, patient: &str, series: &str) -> Vec<u8> {
        let mut bytes = vec![0; 128];
        bytes.extend_from_slice(b"DICM");
        for (group, element, text) in [(0x0020u16, 0x000du16, study), (0x0010, 0x0020, patient), (0x0020, 0x000e, series)] {
            let mut text = text.as_bytes().to_vec();
            if text.len() % 2 != 0 { text.push(b' '); }
            bytes.extend_from_slice(&group.to_le_bytes());
            bytes.extend_from_slice(&element.to_le_bytes());
            bytes.extend_from_slice(b"LO");
            bytes.extend_from_slice(&(text.len() as u16).to_le_bytes());
            bytes.extend_from_slice(&text);
        }
        // Tag (5600,0020) OF: 64 complex f32 samples (512 bytes)
        let mut fid = Vec::with_capacity(64 * 8);
        for _ in 0..64 {
            fid.extend_from_slice(&1.0f32.to_le_bytes());
            fid.extend_from_slice(&0.0f32.to_le_bytes());
        }
        bytes.extend_from_slice(&0x5600u16.to_le_bytes());
        bytes.extend_from_slice(&0x0020u16.to_le_bytes());
        bytes.extend_from_slice(b"OF\0\0");
        bytes.extend_from_slice(&(fid.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&fid);
        // Embedded Siemens Phoenix ASCCONV protocol in private element (0029,1010)
        let mut proto = b"### ASCCONV BEGIN ###\nlVectorSize = 64\nalDwellTime[0] = 500000\nlFrequency = 123250000\nflNominalB0 = 2.89\nalTE[0] = 30000\nalTR[0] = 2000000\ntSequenceFileName = \"svs_se\"\n### ASCCONV END ###\n".to_vec();
        if proto.len() % 2 != 0 { proto.push(b' '); }
        bytes.extend_from_slice(&0x0029u16.to_le_bytes());
        bytes.extend_from_slice(&0x1010u16.to_le_bytes());
        bytes.extend_from_slice(b"UT\0\0");
        bytes.extend_from_slice(&(proto.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&proto);
        bytes
    }

    #[test]
    fn wildcard_water_skips_unreadable_dicom_from_another_study() {
        let m_a1 = readable_dicom("study-a", "pat-a", "ser-1");
        let m_a2 = readable_dicom("study-a", "pat-a", "ser-2");
        let m_b_valid = readable_dicom("study-b", "pat-b", "ser-3");
        let m_b_unreadable = dicom("study-b", "pat-b");
        let w_a = readable_dicom("study-a", "pat-a", "ser-w");

        // 1. Two valid Study A DICOMs + 1 unreadable Study B DICOM + Study A shared water:
        // must attach to both valid Study A datasets without failing on the unreadable Study B file.
        let files_unreadable = vec![
            ("a1/metab.dcm".into(), m_a1.as_slice()),
            ("a2/metab.dcm".into(), m_a2.as_slice()),
            ("bad/unreadable.dcm".into(), m_b_unreadable.as_slice()),
            ("water/ref.dcm".into(), w_a.as_slice()),
        ];
        let (ds1, out1) = load_with_options(
            &files_unreadable,
            &json!({"water": [{"targetPath": "*", "files": ["water/ref.dcm"]}]}),
        );
        assert_eq!(ds1.len(), 2, "{out1}");
        assert_eq!(out1["wildcardWater"], json!({"attached": 2, "total": 2}), "{out1}");
        assert_eq!(out1["errors"].as_array().map(|e| e.len()), Some(1), "{out1}");
        for ds in out1["datasets"].as_array().unwrap() {
            assert_eq!(ds["waterPath"], json!("water/ref.dcm"), "{ds}");
        }

        // 2. Two valid Study A DICOMs + 1 valid Study B DICOM + Study A shared water:
        // attaches to both Study A datasets and skips Study B with a study/patient error.
        let files_mixed = vec![
            ("a1/metab.dcm".into(), m_a1.as_slice()),
            ("a2/metab.dcm".into(), m_a2.as_slice()),
            ("b1/metab.dcm".into(), m_b_valid.as_slice()),
            ("water/ref.dcm".into(), w_a.as_slice()),
        ];
        let (ds2, out2) = load_with_options(
            &files_mixed,
            &json!({"water": [{"targetPath": "*", "files": ["water/ref.dcm"]}]}),
        );
        assert_eq!(ds2.len(), 3, "{out2}");
        assert_eq!(out2["wildcardWater"], json!({"attached": 2, "total": 3}), "{out2}");
        assert!(out2["errors"].as_array().unwrap().iter().any(|e| e["error"].as_str().unwrap_or("").contains("study or patient")), "{out2}");

        // 3. Only Study B DICOMs + Study A shared water (0 compatible): must return error.
        let files_none = vec![
            ("b1/metab.dcm".into(), m_b_valid.as_slice()),
            ("water/ref.dcm".into(), w_a.as_slice()),
        ];
        let (ds3, out3) = load_with_options(
            &files_none,
            &json!({"water": [{"targetPath": "*", "files": ["water/ref.dcm"]}]}),
        );
        assert!(ds3.is_empty(), "{out3}");
        assert!(out3["error"].as_str().unwrap_or("").contains("study or patient"), "{out3}");
    }
}
