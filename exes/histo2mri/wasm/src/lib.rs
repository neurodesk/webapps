//! WebAssembly C ABI of the histo2mri engine (Steps 1A-1D and the v5 export).
//!
//! No wasm-bindgen: the module exports plain functions over its linear memory, and
//! `@neurodesk/histo2mri` drives them. Every call returns 0 on success or a negative code;
//! its output (JSON text or bytes) or the error message is then read with `hmm_out_ptr` /
//! `hmm_out_len`. Engines are opaque handles (`hmm_new` / `hmm_free_engine`).
//!
//! Step 1B is split so that the host can run the shortlist scans on several workers, each with
//! its own instance of this module: the main instance prepares a job (`hmm_stage2_*_job`), each
//! worker scans a z shard of the slab (`hmm_scan`), and the main instance merges the parts in any
//! order (`hmm_stage2_add_part`). The merge is exact, so the result does not depend on the
//! number of workers.
//!
//! Step 1D (curved-sheet refinement) runs on the main instance in bounded steps
//! (`hmm_stage4_step`), so that the host can report progress and cancel between steps.
//!
//! A raw slide is cleaned first (cleanslide v0.2.0 at a working resolution of at most 20 µm):
//! the host streams RGB rows with `hmm_raw_rows`, `hmm_raw_clean` cleans the box-averaged
//! slide, and `hmm_histo_from_clean` streams the cleaned section into Step 1A in place of
//! `hmm_histo_begin` / `hmm_histo_rows` / `hmm_mask_rows`. The export then maps back to the
//! raw slide's pixels.

// Exports take pointers into this module's own linear memory from the JS host, as any C ABI does.
#![allow(clippy::not_unsafe_ptr_arg_deref)]

use std::cell::RefCell;

use histo2mri_core::cleanslide::{CleanParams, CleanedSlide, RawCleaner, WORKING_CAP_UM};
use histo2mri_core::export::{self, ExportMeta};
use histo2mri_core::matching::{ConfigSearch, MatcherSettings, ScaleOutcome, ScaleSearch};
use histo2mri_core::parity::{self, Npz, Report};
use histo2mri_core::parity4;
use histo2mri_core::pipeline::{
    self, HistologyStream, LoadedMri, Mounting, Profile, RawExportFields, Stage1, Stage2, Stage3,
    Stage3Settings, Stage4, Stage4Run,
};
use histo2mri_core::shortlist::{self, ShortlistJob, ShortlistResult, SlabShard};
use histo2mri_core::{Error, Result, mriprep, npz, tiff};
use serde::Deserialize;
use serde_json::json;

thread_local! {
    static OUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

fn set_out(b: Vec<u8>) {
    OUT.with(|o| *o.borrow_mut() = b);
}

fn finish(r: Result<Vec<u8>>) -> i32 {
    match r {
        Ok(b) => {
            set_out(b);
            0
        }
        Err(e) => {
            set_out(e.0.into_bytes());
            -1
        }
    }
}

fn json_out(v: serde_json::Value) -> Result<Vec<u8>> {
    serde_json::to_vec(&v).map_err(|e| Error(e.to_string()))
}

/// # Safety
/// `ptr..ptr+len` must be memory of this module (allocated with `hmm_alloc`).
unsafe fn slice<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(ptr, len) }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn hmm_alloc(len: usize) -> *mut u8 {
    let mut v = vec![0u8; len.max(1)];
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

/// # Safety
/// `ptr`/`len` must come from `hmm_alloc` and not be freed twice.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn hmm_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        drop(unsafe { Vec::from_raw_parts(ptr, len.max(1), len.max(1)) });
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn hmm_out_ptr() -> *const u8 {
    OUT.with(|o| o.borrow().as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn hmm_out_len() -> usize {
    OUT.with(|o| o.borrow().len())
}

/// Version of the reference implementation reproduced (histo2mri), as JSON.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_version() -> i32 {
    finish(json_out(
        json!({"reference": histo2mri_core::REFERENCE_VERSION, "engine": env!("CARGO_PKG_VERSION")}),
    ))
}

// ---------------------------------------------------------------- engine

/// Inputs that cannot be recovered from the images: no defaults.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    pixel_size_um: [f64; 2],
    mounting: Mounting,
    #[serde(default)]
    ransac_sample_size: Option<usize>,
    /// Parameter profile of the reference ("default" or "he-cblock"); "default" if absent, as
    /// in the reference's command line.
    #[serde(default)]
    profile: Option<String>,
}

impl Config {
    fn profile(&self) -> Result<Profile> {
        Profile::parse(self.profile.as_deref().unwrap_or("default"))
    }
}

/// Opaque engine state behind a handle.
#[derive(Default)]
pub struct Engine {
    config: Option<Config>,
    mri: Option<LoadedMri>,
    stream: Option<HistologyStream>,
    s1: Option<Stage1>,
    settings: MatcherSettings,
    ss: Option<ScaleSearch>,
    scale: Option<(ScaleOutcome, Vec<u64>)>,
    cs: Option<ConfigSearch>,
    parts: Vec<ShortlistResult>,
    s2: Option<Stage2>,
    s3: Option<Stage3>,
    run4: Option<Stage4Run>,
    s4: Option<Stage4>,
    npz2: Option<Npz>,
    raw: Option<RawCleaner>,
    cleaned: Option<CleanedSlide>,
    /// Raw-slide export fields of a cleaned slide: crop origin, raw shape, box factor.
    raw_export: Option<RawExportFields>,
    /// The same at the working resolution (crop origin and shape of the box-averaged slide), as
    /// a cleanslide run on that slide would record them.
    working_export: Option<WorkingExportFields>,
}

/// Crop origin (x, y) and shape (h, w) at the working resolution.
type WorkingExportFields = (Option<[i64; 2]>, Option<[i64; 2]>);

fn engine<'a>(h: *mut Engine) -> Result<&'a mut Engine> {
    if h.is_null() {
        return Err(Error("null engine handle".into()));
    }
    Ok(unsafe { &mut *h })
}

#[unsafe(no_mangle)]
pub extern "C" fn hmm_new() -> *mut Engine {
    Box::into_raw(Box::default())
}

/// # Safety
/// `h` must come from `hmm_new` and not be used afterwards.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn hmm_free_engine(h: *mut Engine) {
    if !h.is_null() {
        drop(unsafe { Box::from_raw(h) });
    }
}

/// Set the run configuration (JSON: pixel_size_um [x, y], mounting {orientation,
/// rotation_deg, flip}, optional ransac_sample_size).
#[unsafe(no_mangle)]
pub extern "C" fn hmm_configure(h: *mut Engine, ptr: *const u8, len: usize) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let c: Config = serde_json::from_slice(unsafe { slice(ptr, len) })
            .map_err(|err| Error(format!("configuration: {err}")))?;
        if !(c.pixel_size_um[0] > 0.0
            && c.pixel_size_um[1] > 0.0
            && c.pixel_size_um.iter().all(|v| v.is_finite()))
        {
            return Err(Error(
                "pixel_size_um must be two positive numbers (micrometres per pixel, x and y)"
                    .into(),
            ));
        }
        c.mounting.flip_axes()?;
        c.profile()?;
        if !c.mounting.rotation_deg.is_finite() {
            return Err(Error(
                "rotation_deg must be a finite number of degrees".into(),
            ));
        }
        e.config = Some(c);
        json_out(json!({"ok": true}))
    })())
}

/// Load the MRI and its brain mask (NIfTI, optionally gzipped).
#[unsafe(no_mangle)]
pub extern "C" fn hmm_load_mri(
    h: *mut Engine,
    mri: *const u8,
    mri_len: usize,
    mask: *const u8,
    mask_len: usize,
) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let c = e
            .config
            .as_ref()
            .ok_or_else(|| Error("configure first".into()))?;
        let m = pipeline::load_mri_pair(
            unsafe { slice(mri, mri_len) },
            unsafe { slice(mask, mask_len) },
            &c.mounting.orientation,
        )?;
        let g = m.image.geometry.clone();
        e.mri = Some(m);
        json_out(json!({"size": g.size, "spacing": g.spacing}))
    })())
}

/// Start streaming a histology of `width` x `height` pixels.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_histo_begin(h: *mut Engine, width: usize, height: usize) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let c = e
            .config
            .as_ref()
            .ok_or_else(|| Error("configure first".into()))?;
        let mri = e
            .mri
            .as_ref()
            .ok_or_else(|| Error("load the MRI first".into()))?;
        e.stream = Some(HistologyStream::new(
            width,
            height,
            c.pixel_size_um,
            &c.mounting,
            mri.image.geometry.spacing,
        )?);
        json_out(json!({"ok": true}))
    })())
}

/// Push `n` rows of grey histology starting at file row `y0` (n * width bytes).
#[unsafe(no_mangle)]
pub extern "C" fn hmm_histo_rows(
    h: *mut Engine,
    y0: usize,
    n: usize,
    ptr: *const u8,
    len: usize,
) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let s = e
            .stream
            .as_mut()
            .ok_or_else(|| Error("hmm_histo_begin first".into()))?;
        let b = unsafe { slice(ptr, len) };
        if n == 0 || len % n != 0 {
            return Err(Error("row buffer size".into()));
        }
        let w = len / n;
        for r in 0..n {
            s.push_image_row(y0 + r, &b[r * w..(r + 1) * w])?;
        }
        Ok(vec![])
    })())
}

/// 1 if any mask row in [y0, y0+n) is needed (otherwise the host may skip decoding them).
#[unsafe(no_mangle)]
pub extern "C" fn hmm_mask_rows_needed(h: *mut Engine, y0: usize, n: usize) -> i32 {
    match engine(h).ok().and_then(|e| e.stream.as_ref()) {
        Some(s) => (y0..y0 + n).any(|y| s.mask_row_needed(y)) as i32,
        None => -1,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn hmm_mask_rows(
    h: *mut Engine,
    y0: usize,
    n: usize,
    ptr: *const u8,
    len: usize,
) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let s = e
            .stream
            .as_mut()
            .ok_or_else(|| Error("hmm_histo_begin first".into()))?;
        let b = unsafe { slice(ptr, len) };
        if n == 0 || len % n != 0 {
            return Err(Error("row buffer size".into()));
        }
        let w = len / n;
        for r in 0..n {
            s.push_mask_row(y0 + r, &b[r * w..(r + 1) * w])?;
        }
        Ok(vec![])
    })())
}

// ---------------------------------------------------------------- raw slide (cleanslide)

/// Options of the in-browser cleanslide: the background threshold (0-255, or "auto") and the
/// working-resolution cap.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawOptions {
    background_threshold: serde_json::Value,
    #[serde(default)]
    max_working_um: Option<f64>,
}

/// Start streaming a raw RGB slide of `width` x `height` pixels to be cleaned (needs
/// `hmm_configure`; square pixels). Input: JSON RawOptions. Output: JSON with the box factor,
/// the working pixel size and the working-resolution size.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_raw_begin(
    h: *mut Engine,
    width: usize,
    height: usize,
    ptr: *const u8,
    len: usize,
) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let c = e
            .config
            .as_ref()
            .ok_or_else(|| Error("configure first".into()))?;
        let o: RawOptions = serde_json::from_slice(unsafe { slice(ptr, len) })
            .map_err(|err| Error(format!("cleanslide options: {err}")))?;
        let [px, py] = c.pixel_size_um;
        if (px - py).abs() > 1e-9 * px.max(py) {
            return Err(Error(format!(
                "cleanslide needs square pixels; the slide's pixel size is {px} x {py} µm"
            )));
        }
        let background_threshold = match &o.background_threshold {
            serde_json::Value::String(t) if t.eq_ignore_ascii_case("auto") => None,
            serde_json::Value::Number(n) => match n.as_u64() {
                Some(v) if v <= 255 => Some(v as u8),
                _ => {
                    return Err(Error(format!(
                        "background_threshold must be 0-255 or \"auto\", got {n}"
                    )));
                }
            },
            v => {
                return Err(Error(format!(
                    "background_threshold must be 0-255 or \"auto\", got {v}"
                )));
            }
        };
        let params = CleanParams {
            background_threshold,
            ..CleanParams::default()
        };
        let cap = o.max_working_um.unwrap_or(WORKING_CAP_UM);
        let r = RawCleaner::new(width, height, px, cap, params)?;
        let v = json!({
            "factor": r.ds.factor,
            "working_pixel_size_um": r.working_pixel_size_um(),
            "working_size": [r.ds.width, r.ds.height],
        });
        e.raw = Some(r);
        e.cleaned = None;
        e.raw_export = None;
        e.working_export = None;
        json_out(v)
    })())
}

/// Push `n` RGB rows (n * width * 3 bytes) of the raw slide starting at row `y0`, in order.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_raw_rows(
    h: *mut Engine,
    y0: usize,
    n: usize,
    ptr: *const u8,
    len: usize,
) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let r = e
            .raw
            .as_mut()
            .ok_or_else(|| Error("hmm_raw_begin first".into()))?;
        let b = unsafe { slice(ptr, len) };
        if n == 0 || len % n != 0 {
            return Err(Error("row buffer size".into()));
        }
        let w = len / n;
        for k in 0..n {
            r.push_row(y0 + k, &b[k * w..(k + 1) * w])?;
        }
        Ok(vec![])
    })())
}

/// Clean the streamed raw slide. Output: JSON with cleanslide's measurements (`info`), the box
/// factor, the raw and working pixel sizes, the raw shape (h, w), the crop origin (x, y) in raw
/// pixels and the cleaned shape (h, w).
#[unsafe(no_mangle)]
pub extern "C" fn hmm_raw_clean(h: *mut Engine) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let r = e
            .raw
            .take()
            .ok_or_else(|| Error("hmm_raw_begin first".into()))?;
        let (c, _) = r.finish(false, &|| 0.0)?;
        let v = json!({
            "info": c.result.info,
            "factor": c.factor,
            "raw_pixel_size_um": c.raw_pixel_size_um,
            "working_pixel_size_um": c.working_pixel_size_um,
            "raw_shape_hw": c.raw_shape_hw,
            "raw_crop_origin_xy": c.raw_crop_origin_xy,
            "clean_shape_hw": [c.result.height, c.result.width],
        });
        e.cleaned = Some(c);
        json_out(v)
    })())
}

/// The cleaned section's pixels: `which` 0 = clean grey, 1 = tissue mask (0/255). Output:
/// height * width bytes (shape from `hmm_raw_clean`).
#[unsafe(no_mangle)]
pub extern "C" fn hmm_raw_output(h: *mut Engine, which: u32) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let c = e
            .cleaned
            .as_ref()
            .ok_or_else(|| Error("hmm_raw_clean first".into()))?;
        match which {
            0 => Ok(c.result.clean.clone()),
            1 => Ok(c.result.mask.clone()),
            _ => Err(Error(format!("unknown cleaned output {which}"))),
        }
    })())
}

/// Stream the cleaned section into Step 1A (after `hmm_load_mri`), in place of
/// `hmm_histo_begin` and the row calls. The cleaned pixels are released.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_histo_from_clean(h: *mut Engine) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let c = e
            .config
            .as_ref()
            .ok_or_else(|| Error("configure first".into()))?;
        let mri = e
            .mri
            .as_ref()
            .ok_or_else(|| Error("load the MRI first".into()))?;
        let cleaned = e
            .cleaned
            .take()
            .ok_or_else(|| Error("hmm_raw_clean first".into()))?;
        e.stream = Some(pipeline::stream_cleaned(
            &cleaned,
            &c.mounting,
            mri.image.geometry.spacing,
        )?);
        e.raw_export = Some(pipeline::cleaned_export_fields(&cleaned));
        let info = &cleaned.result.info;
        e.working_export = Some((
            info.crop_origin_xy.map(|[x, y]| [x as i64, y as i64]),
            Some([
                info.source_shape_hw[0] as i64,
                info.source_shape_hw[1] as i64,
            ]),
        ));
        json_out(json!({"ok": true}))
    })())
}

/// Bytes currently held by the histology stream (for the memory report).
#[unsafe(no_mangle)]
pub extern "C" fn hmm_histo_held_bytes(h: *mut Engine) -> f64 {
    engine(h)
        .ok()
        .and_then(|e| e.stream.as_ref())
        .map(|s| s.held_bytes() as f64)
        .unwrap_or(0.0)
}

/// Finish Step 1A. Output: JSON summary, including where the slab lives in memory.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_stage1(h: *mut Engine) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let stream = e
            .stream
            .take()
            .ok_or_else(|| Error("no histology streamed".into()))?;
        let mri = e.mri.take().ok_or_else(|| Error("no MRI loaded".into()))?;
        let s1 = pipeline::stage1(stream, mri)?;
        let v = json!({
            "lr_size": [s1.lr.geometry.size[0], s1.lr.geometry.size[1]],
            "proc_size": [s1.proc.width, s1.proc.height],
            "slab": {"nz": s1.slab.nz, "ny": s1.slab.ny, "nx": s1.slab.nx, "norm_lo": s1.slab.norm_lo, "norm_hi": s1.slab.norm_hi,
                     "mask_voxels": s1.slab.mask_voxels,
                     "image_ptr": s1.slab.image.as_ptr() as usize, "mask_ptr": s1.slab.mask.as_ptr() as usize},
        });
        e.s1 = Some(s1);
        json_out(v)
    })())
}

fn s1_of(e: &Engine) -> Result<&Stage1> {
    e.s1.as_ref()
        .ok_or_else(|| Error("run Step 1A first".into()))
}

/// Step 1B pass 1: the scale-search job (bytes).
#[unsafe(no_mangle)]
pub extern "C" fn hmm_stage2_scale_job(h: *mut Engine) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let ss = pipeline::stage2_scale_prepare(s1_of(e)?, &e.settings)?;
        let b = ss.job.to_bytes();
        e.ss = Some(ss);
        e.parts.clear();
        Ok(b)
    })())
}

/// Add one worker result of the current pass.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_stage2_add_part(h: *mut Engine, ptr: *const u8, len: usize) -> i32 {
    finish((|| {
        let e = engine(h)?;
        e.parts
            .push(ShortlistResult::from_bytes(unsafe { slice(ptr, len) })?);
        Ok(vec![])
    })())
}

fn current_job(e: &Engine) -> Result<&ShortlistJob> {
    if let Some(cs) = &e.cs {
        return Ok(&cs.job);
    }
    e.ss.as_ref()
        .map(|s| &s.job)
        .ok_or_else(|| Error("no Step 1B job".into()))
}

/// Scan the whole slab in this instance (single-threaded host without workers).
#[unsafe(no_mangle)]
pub extern "C" fn hmm_stage2_scan_local(h: *mut Engine) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let s1 = s1_of(e)?;
        let job = current_job(e)?;
        let r = shortlist::scan(job, &shortlist::shard_of(&s1.slab, 0, s1.slab.nz))?;
        e.parts.push(r);
        Ok(vec![])
    })())
}

/// End of pass 1: merge the parts and rank the scales. Output: JSON summary.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_stage2_scale_finish(h: *mut Engine) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let ss = e.ss.take().ok_or_else(|| Error("no scale job".into()))?;
        let parts = std::mem::take(&mut e.parts);
        let res = shortlist::merge(&ss.job, parts);
        let out =
            histo2mri_core::matching::scale_search_finish(&ss, &res, &s1_of(e)?.slab, &e.settings);
        let v = json!({"best_scale": out.best_scale, "best_score": out.best_score, "records": out.records, "mri_patches_scanned": res.bank_counts});
        e.scale = Some((out, res.bank_counts.clone()));
        json_out(v)
    })())
}

/// Step 1B pass 2: the configuration-search job (bytes).
#[unsafe(no_mangle)]
pub extern "C" fn hmm_stage2_config_job(h: *mut Engine) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let (scale, _) = e
            .scale
            .as_ref()
            .ok_or_else(|| Error("finish the scale search first".into()))?;
        let cs = pipeline::stage2_config_prepare(s1_of(e)?, scale, &e.settings)?;
        let b = cs.job.to_bytes();
        e.cs = Some(cs);
        e.parts.clear();
        Ok(b)
    })())
}

/// End of Step 1B: merge, rank configurations, fine-match, filter outliers. Output: JSON.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_stage2_finish(h: *mut Engine) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let cs =
            e.cs.take()
                .ok_or_else(|| Error("no configuration job".into()))?;
        let (scale, counts) = e
            .scale
            .take()
            .ok_or_else(|| Error("no scale result".into()))?;
        let parts = std::mem::take(&mut e.parts);
        let res = shortlist::merge(&cs.job, parts);
        let profile = e
            .config
            .as_ref()
            .ok_or_else(|| Error("configure first".into()))?
            .profile()?;
        let s2 = pipeline::stage2_finish(
            s1_of(e)?,
            e.settings.clone(),
            scale,
            counts,
            cs,
            &res,
            profile,
        )?;
        let v = json!({
            "best_scale": s2.scale.best_scale,
            "best_score": s2.scale.best_score,
            "scale_scores": s2.scale.records.iter().map(|r| r.score).collect::<Vec<_>>(),
            "chosen": s2.best_patch(),
            "ranking": s2.config.rows.iter().map(|r| json!({"patch": r.patch, "robust_score": r.robust_score, "ransac_inliers": r.ransac.inlier_count})).collect::<Vec<_>>(),
            "z_center": s2.config.z_center,
            "fine_z": s2.config.fine_z,
            "n_fine": s2.fine_all.len(),
            "n_clean": s2.fine_clean.len(),
            "clean": s2.fine_clean,
            "mri_patches_scanned": s2.bank_counts,
        });
        e.s2 = Some(s2);
        json_out(v)
    })())
}

/// Step 1C. Output: JSON summary.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_stage3(h: *mut Engine) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let s1 = s1_of(e)?;
        let s2 =
            e.s2.as_ref()
                .ok_or_else(|| Error("run Step 1B first".into()))?;
        let st = Stage3Settings {
            ransac_sample_size: e
                .config
                .as_ref()
                .and_then(|c| c.ransac_sample_size)
                .unwrap_or(Stage3Settings::default().ransac_sample_size),
        };
        let s3 = pipeline::stage3(s1, s2, &st)?;
        let v = json!({
            "canvas": s3.canvas,
            "roi": {"x0": s3.plane.x0, "x1": s3.plane.x1, "y0": s3.plane.y0, "y1": s3.plane.y1},
            "G": s3.g,
            "tilt_deg": s3.tilt_deg,
            "adaptive_thresh": s3.adaptive_thresh,
            "inplane_kept": [s3.inplane.0, s3.inplane.1],
            "clamp_vox": s3.clamp_vox,
            "folds": s3.folds,
            "fold_fix_scale": s3.fold_fix_scale,
            "warnings": s3.warnings,
        });
        e.s3 = Some(s3);
        json_out(v)
    })())
}

/// Arrays for the initial-surface QC figure (JSON): canvas size, histology on the initial
/// surface, its validity and mask, the MRI on the initial sheet, and the sheet itself.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_stage3_qc(h: *mut Engine) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let s1 = s1_of(e)?;
        let s3 =
            e.s3.as_ref()
                .ok_or_else(|| Error("run Step 1C first".into()))?;
        let (nz, ny, nx) = (s1.slab.nz, s1.slab.ny, s1.slab.nx);
        let mri_on: Vec<f32> = s3
            .xyz_norm_init()
            .iter()
            .map(|p| {
                histo2mri_core::torchops::grid_sample_3d_trilinear(
                    &s1.slab.image,
                    nz,
                    ny,
                    nx,
                    2.0 * p[0] - 1.0,
                    2.0 * p[1] - 1.0,
                    2.0 * p[2] - 1.0,
                )
            })
            .collect();
        json_out(json!({
            "H": s3.canvas.hc, "W": s3.canvas.wc, "dims_xyz": [nx, ny, nz],
            "hist_on_init_tps": s3.hist_surface.hist,
            "valid_hist": s3.hist_surface.valid,
            "hist_mask": s3.hist_mask,
            "mri_on_init_sheet": mri_on,
            "xyz_norm_init": s3.xyz_norm_init(),
            "matches_hist_xy": s3.hist_xy_in2,
        }))
    })())
}

/// Parity gates of one stage (1, 2 or 3) against a container fixture (`stage<k>_*.npz` and
/// `.json`). Stage 3 needs the Stage 2 fixture checked first (it carries the RNG streams).
#[unsafe(no_mangle)]
pub extern "C" fn hmm_check(
    h: *mut Engine,
    stage: u32,
    npz_ptr: *const u8,
    npz_len: usize,
    json_ptr: *const u8,
    json_len: usize,
) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let z = npz::parse_npz(unsafe { slice(npz_ptr, npz_len) })?;
        let j: serde_json::Value = serde_json::from_slice(unsafe { slice(json_ptr, json_len) })
            .map_err(|err| Error(err.to_string()))?;
        let mut rep = Report::default();
        match stage {
            1 => parity::check_stage1(&mut rep, s1_of(e)?, &z, &j),
            2 => {
                let s2 =
                    e.s2.as_ref()
                        .ok_or_else(|| Error("run Step 1B first".into()))?;
                parity::check_stage2(&mut rep, s1_of(e)?, s2, &z, &j);
                e.npz2 = Some(z);
            }
            3 => {
                let s3 =
                    e.s3.as_ref()
                        .ok_or_else(|| Error("run Step 1C first".into()))?;
                let n2 = e
                    .npz2
                    .as_ref()
                    .ok_or_else(|| Error("check Stage 2 first".into()))?;
                parity::check_stage3(&mut rep, s3, &z, &j, n2);
            }
            _ => return Err(Error(format!("no parity gates for stage {stage}"))),
        }
        json_out(json!({"gates": rep.gates, "all_pass": rep.all_pass()}))
    })())
}

fn s3_of(e: &Engine) -> Result<&Stage3> {
    e.s3.as_ref()
        .ok_or_else(|| Error("run Step 1C first".into()))
}

fn s4_of(e: &Engine) -> Result<&Stage4> {
    e.s4.as_ref()
        .ok_or_else(|| Error("finish Step 1D first".into()))
}

fn progress_json(p: &pipeline::Stage4Progress) -> Result<Vec<u8>> {
    serde_json::to_vec(p).map_err(|err| Error(err.to_string()))
}

/// Start Step 1D. Output: progress JSON (`refinement` is null while a call's warm start is next).
#[unsafe(no_mangle)]
pub extern "C" fn hmm_stage4_begin(h: *mut Engine) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let profile = e
            .config
            .as_ref()
            .ok_or_else(|| Error("configure first".into()))?
            .profile()?;
        let run = Stage4Run::new(s3_of(e)?, profile);
        let p = run.progress();
        e.run4 = Some(run);
        e.s4 = None;
        progress_json(&p)
    })())
}

/// Run up to `max_iters` refinement iterations of Step 1D (a call's warm start counts as one;
/// with `max_iters` = 1 and `refinement` null in the last progress, only the warm start runs).
/// Output: progress JSON.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_stage4_step(h: *mut Engine, max_iters: u32) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let mut run = e
            .run4
            .take()
            .ok_or_else(|| Error("hmm_stage4_begin first".into()))?;
        let p = run.step(s1_of(e)?, s3_of(e)?, max_iters as usize);
        e.run4 = Some(run);
        progress_json(&p)
    })())
}

/// End of Step 1D. Output: JSON summary (calls, folds, chosen call, blocks of the chosen call).
#[unsafe(no_mangle)]
pub extern "C" fn hmm_stage4_finish(h: *mut Engine) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let run = e
            .run4
            .take()
            .ok_or_else(|| Error("hmm_stage4_begin first".into()))?;
        if !run.is_done() {
            let p = run.progress();
            e.run4 = Some(run);
            return Err(Error(format!(
                "Step 1D is not finished ({} of at most {} iterations)",
                p.iterations_done, p.iterations_max
            )));
        }
        let s4 = run.finish()?;
        let r = s4.result();
        let v = json!({
            "n_calls": s4.calls.len(),
            "folds": s4.folds,
            "chosen": s4.chosen,
            "fold_pct": r.fold,
            "blocks": r.records.iter().map(|b| json!({
                "level": b.level, "kind": b.kind.name(), "grid": b.gh,
                "n_iter_run": b.n_iter_run, "n_iter_max": b.n_iter_max,
                "last_loss": b.last_loss, "best_loss": b.best_loss,
            })).collect::<Vec<_>>(),
        });
        e.s4 = Some(s4);
        json_out(v)
    })())
}

/// Arrays of the final sheet for QC figures (JSON): canvas size, final sheet (normalised xyz),
/// MRI on the final sheet, valid_surf.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_stage4_qc(h: *mut Engine) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let s3 = s3_of(e)?;
        let s4 = s4_of(e)?;
        let r = s4.result();
        json_out(json!({
            "H": s3.canvas.hc, "W": s3.canvas.wc,
            "xyz_norm_final": r.out.xyz_norm_final,
            "mri_on_final_sheet": r.out.mri_on_final_sheet,
            "valid_surf": s4.valid_surf(s3),
        }))
    })())
}

/// The v5 transform grid (`*_transform_grid.npz` bytes). Input: JSON with the labels the images
/// do not carry (subject_id, sample, stain, section_id, histo_source, mri_source, and
/// crop_origin_xy / source_shape_hw from cleanslide's sidecar, or null); the profile is the
/// run's own. After a raw slide was cleaned here, the grid maps to the raw slide's pixels.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_export(h: *mut Engine, ptr: *const u8, len: usize) -> i32 {
    finish(export_with(h, ptr, len, true))
}

/// As `hmm_export`; with `raw_frame` 0 a raw-slide run is exported in the frame of its
/// box-averaged slide instead (crop and shape at the working resolution, no box factor), as a
/// cleanslide + histo2mri run on that slide records it: for parity checks.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_export_frame(
    h: *mut Engine,
    ptr: *const u8,
    len: usize,
    raw_frame: u32,
) -> i32 {
    finish(export_with(h, ptr, len, raw_frame != 0))
}

fn export_with(h: *mut Engine, ptr: *const u8, len: usize, raw_frame: bool) -> Result<Vec<u8>> {
    let e = engine(h)?;
    let mut meta: ExportMeta = serde_json::from_slice(unsafe { slice(ptr, len) })
        .map_err(|err| Error(format!("export metadata: {err}")))?;
    meta.profile = e
        .config
        .as_ref()
        .ok_or_else(|| Error("configure first".into()))?
        .profile()?
        .name()
        .into();
    match (raw_frame, e.raw_export, e.working_export) {
        // A raw slide cleaned here: the export maps to the raw slide, whatever the host sent.
        (true, Some((crop, shape, factor)), _) => {
            meta.crop_origin_xy = crop;
            meta.source_shape_hw = shape;
            meta.tif_factor = factor;
        }
        (false, _, Some((crop, shape))) => {
            meta.crop_origin_xy = crop;
            meta.source_shape_hw = shape;
            meta.tif_factor = None;
        }
        _ => {}
    }
    let s2 =
        e.s2.as_ref()
            .ok_or_else(|| Error("run Step 1B first".into()))?;
    Ok(export::transform_grid_npz(
        s1_of(e)?,
        s2,
        s3_of(e)?,
        s4_of(e)?,
        &meta,
    ))
}

fn parse_npz_arg(ptr: *const u8, len: usize) -> Result<Npz> {
    npz::parse_npz(unsafe { slice(ptr, len) })
}

fn parse_json_arg(ptr: *const u8, len: usize) -> Result<serde_json::Value> {
    serde_json::from_slice(unsafe { slice(ptr, len) }).map_err(|err| Error(err.to_string()))
}

fn report_out(rep: &Report) -> Result<Vec<u8>> {
    json_out(json!({"gates": rep.gates, "all_pass": rep.all_pass()}))
}

/// Stage 4 gates on the fixture's own refinement inputs (fixture-fed): `mode` bit 0 runs the
/// input checks and the iteration-0 gates 4(1)/4(2) (with `fd_per_grid` finite-difference
/// components per control grid), bit 1 runs the complete schedule and gate 4(3). Needs Step 1C
/// (this run's slab and G plane). Inputs: stage3_geometry.npz, stage4_refine.npz/.json, and the
/// fixture's stage-5 transform grid.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn hmm_check4_fixture(
    h: *mut Engine,
    mode: u32,
    fd_per_grid: u32,
    npz3_ptr: *const u8,
    npz3_len: usize,
    npz4_ptr: *const u8,
    npz4_len: usize,
    json4_ptr: *const u8,
    json4_len: usize,
    npz5_ptr: *const u8,
    npz5_len: usize,
) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let s1 = s1_of(e)?;
        let s3 = s3_of(e)?;
        let profile = e
            .config
            .as_ref()
            .ok_or_else(|| Error("configure first".into()))?
            .profile()?;
        let npz4 = parse_npz_arg(npz4_ptr, npz4_len)?;
        let j4 = parse_json_arg(json4_ptr, json4_len)?;
        let mri = pipeline::mri_vol(s1);
        let dims = Stage3::dims_xyz(s1);
        let ctx = parity4::fixture_ctx(&npz4, dims, profile)?;
        let mut rep = Report::default();
        if mode & 1 != 0 {
            parity4::check_stage4_inputs(&mut rep, &ctx, &mri, &npz4, &j4);
            parity4::check_stage4_it0(
                &mut rep,
                &ctx,
                &mri,
                &npz4,
                &j4,
                parity4::It0Options {
                    fd_per_grid: fd_per_grid as usize,
                },
            )?;
        }
        if mode & 2 != 0 {
            let npz3 = parse_npz_arg(npz3_ptr, npz3_len)?;
            let npz5 = parse_npz_arg(npz5_ptr, npz5_len)?;
            let run = parity4::run_fixture_schedule(ctx, &mri);
            parity4::check_stage4_fixture_schedule(&mut rep, &run, &npz3, &npz5, &j4, &s3.g, dims)?;
        }
        report_out(&rep)
    })())
}

/// Stage 4 gates of this run's own Step 1D (end-to-end): stage4_refine.npz/.json and the
/// fixture's stage-5 transform grid.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_check4(
    h: *mut Engine,
    npz4_ptr: *const u8,
    npz4_len: usize,
    json4_ptr: *const u8,
    json4_len: usize,
    npz5_ptr: *const u8,
    npz5_len: usize,
) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let npz4 = parse_npz_arg(npz4_ptr, npz4_len)?;
        let j4 = parse_json_arg(json4_ptr, json4_len)?;
        let npz5 = parse_npz_arg(npz5_ptr, npz5_len)?;
        let mut rep = Report::default();
        parity4::check_stage4_e2e(&mut rep, s1_of(e)?, s3_of(e)?, s4_of(e)?, &npz4, &npz5, &j4)?;
        report_out(&rep)
    })())
}

/// Stage 5 gates: an exported transform grid (`got`, e.g. the output of `hmm_export`) against
/// the fixture's.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_check5(
    h: *mut Engine,
    got_ptr: *const u8,
    got_len: usize,
    npz5_ptr: *const u8,
    npz5_len: usize,
) -> i32 {
    finish((|| {
        let e = engine(h)?;
        let got = parse_npz_arg(got_ptr, got_len)?;
        let want = parse_npz_arg(npz5_ptr, npz5_len)?;
        let mut rep = Report::default();
        parity4::check_stage5(&mut rep, &got, &want, Stage3::dims_xyz(s1_of(e)?));
        report_out(&rep)
    })())
}

// ---------------------------------------------------------------- workers

/// Worker side of Step 1B: scan slices [z0, z0+nz) given as float32 image and uint8 mask
/// (z, y, x). Output: the shortlist part (bytes).
#[unsafe(no_mangle)]
pub extern "C" fn hmm_scan(
    job_ptr: *const u8,
    job_len: usize,
    z0: usize,
    nz: usize,
    ny: usize,
    nx: usize,
    img_ptr: *const f32,
    mask_ptr: *const u8,
) -> i32 {
    finish((|| {
        let job = ShortlistJob::from_bytes(unsafe { slice(job_ptr, job_len) })?;
        let n = nz * ny * nx;
        let image = if n == 0 {
            &[][..]
        } else {
            unsafe { std::slice::from_raw_parts(img_ptr, n) }
        };
        let mask = unsafe { slice(mask_ptr, n) };
        let r = shortlist::scan(
            &job,
            &SlabShard {
                z0,
                nz,
                ny,
                nx,
                image,
                mask,
            },
        )?;
        Ok(r.to_bytes())
    })())
}

// ---------------------------------------------------------------- TIFF

/// Decode one TIFF strip or tile (none or Deflate, predictor 1 or 2). Output: decoded bytes.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn hmm_tiff_block(
    compression: u32,
    predictor: u32,
    samples: usize,
    block_w: usize,
    block_h: usize,
    tiled: u32,
    ptr: *const u8,
    len: usize,
) -> i32 {
    finish(tiff::decode_block_bytes(
        compression as u16,
        predictor as u16,
        samples,
        block_w,
        block_h,
        tiled != 0,
        unsafe { slice(ptr, len) },
    ))
}

/// Decode `n` consecutive one-row strips of an 8-bit TIFF and keep channel 0: `counts` holds
/// the n compressed sizes (u32), `data` the strips back to back. Output: n * width bytes.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn hmm_tiff_rows(
    compression: u32,
    predictor: u32,
    samples: usize,
    width: usize,
    rows_per_strip: usize,
    n: usize,
    counts: *const u32,
    data: *const u8,
    data_len: usize,
) -> i32 {
    finish((|| {
        let cnt = if n == 0 {
            &[][..]
        } else {
            unsafe { std::slice::from_raw_parts(counts, n) }
        };
        let d = unsafe { slice(data, data_len) };
        let mut out = Vec::with_capacity(n * rows_per_strip * width);
        let mut off = 0usize;
        for &c in cnt {
            let c = c as usize;
            let raw = d
                .get(off..off + c)
                .ok_or_else(|| Error("TIFF strip data is short".into()))?;
            off += c;
            let b = tiff::decode_block_bytes(
                compression as u16,
                predictor as u16,
                samples,
                width,
                rows_per_strip,
                false,
                raw,
            )?;
            if samples == 1 {
                out.extend_from_slice(&b);
            } else {
                out.extend(b.iter().step_by(samples));
            }
        }
        Ok(out)
    })())
}

/// As `hmm_tiff_rows`, keeping channels 0-2 (RGB; a grey TIFF is replicated). Output:
/// n * width * 3 bytes.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn hmm_tiff_rows_rgb(
    compression: u32,
    predictor: u32,
    samples: usize,
    width: usize,
    rows_per_strip: usize,
    n: usize,
    counts: *const u32,
    data: *const u8,
    data_len: usize,
) -> i32 {
    finish((|| {
        let cnt = if n == 0 {
            &[][..]
        } else {
            unsafe { std::slice::from_raw_parts(counts, n) }
        };
        let d = unsafe { slice(data, data_len) };
        let mut out = Vec::with_capacity(n * rows_per_strip * width * 3);
        let mut off = 0usize;
        for &c in cnt {
            let c = c as usize;
            let raw = d
                .get(off..off + c)
                .ok_or_else(|| Error("TIFF strip data is short".into()))?;
            off += c;
            let b = tiff::decode_block_bytes(
                compression as u16,
                predictor as u16,
                samples,
                width,
                rows_per_strip,
                false,
                raw,
            )?;
            tiff::keep_rgb(&b, samples, &mut out);
        }
        Ok(out)
    })())
}

// ---------------------------------------------------------------- MRI preparation (mriprep)
//
// histo2mri v0.2.0 `preprocess-mri` without N4 and SynthSeg, which the host runs between these
// calls (histo2mri_core::mriprep). Calls that make volumes leave them as numbered blobs, read with
// `hmm_blob_ptr` / `hmm_blob_len` and released with `hmm_blobs_clear`; the JSON goes to the
// output buffer.

thread_local! {
    static BLOBS: RefCell<Vec<Vec<u8>>> = const { RefCell::new(Vec::new()) };
}

fn set_blobs(blobs: Vec<Vec<u8>>) {
    BLOBS.with(|b| *b.borrow_mut() = blobs);
}

#[unsafe(no_mangle)]
pub extern "C" fn hmm_blob_ptr(index: usize) -> *const u8 {
    BLOBS.with(|b| {
        b.borrow()
            .get(index)
            .map_or(std::ptr::null(), |v| v.as_ptr())
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn hmm_blob_len(index: usize) -> usize {
    BLOBS.with(|b| b.borrow().get(index).map_or(0, |v| v.len()))
}

#[unsafe(no_mangle)]
pub extern "C" fn hmm_blobs_clear() {
    set_blobs(Vec::new());
}

/// The raw T1w's header (one 3D volume; qform and sform agree when both are set), as JSON.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_mri_inspect(ptr: *const u8, len: usize) -> i32 {
    let bytes = unsafe { slice(ptr, len) };
    finish((|| {
        let info = mriprep::inspect_header(bytes)?;
        json_out(json!({ "header": info, "reference": mriprep::MRIPREP_REFERENCE_VERSION }))
    })())
}

/// N4's inputs from the raw T1w: blob 0 the (shifted) float32 T1w, blob 1 its Otsu mask, both
/// uncompressed NIfTI; JSON with the shift, the Otsu threshold and the raw geometry.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_mri_n4_inputs(ptr: *const u8, len: usize) -> i32 {
    let bytes = unsafe { slice(ptr, len) };
    set_blobs(Vec::new());
    finish((|| {
        let mut inputs = mriprep::prepare_n4_inputs(bytes)?;
        let image = std::mem::take(&mut inputs.image);
        let mask = std::mem::take(&mut inputs.mask);
        let out = json_out(json!(inputs))?;
        set_blobs(vec![image, mask]);
        Ok(out)
    })())
}

/// The N4-corrected T1w (`image / bias`, float32) as blob 0; JSON `{}`.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_mri_apply_bias(
    image: *const u8,
    image_len: usize,
    bias: *const u8,
    bias_len: usize,
) -> i32 {
    let image = unsafe { slice(image, image_len) };
    let bias = unsafe { slice(bias, bias_len) };
    set_blobs(Vec::new());
    finish((|| {
        let corrected = mriprep::apply_bias(image, bias)?;
        set_blobs(vec![corrected]);
        json_out(json!({}))
    })())
}

/// The prepared T1w (blob 0, float32) and brain mask (blob 1, uint8), uncompressed NIfTI, from
/// the N4 T1w and SynthSeg's labels; JSON with the measurements.
#[unsafe(no_mangle)]
pub extern "C" fn hmm_mri_finish(
    n4: *const u8,
    n4_len: usize,
    labels: *const u8,
    labels_len: usize,
    crop_margin_mm: f64,
) -> i32 {
    let n4 = unsafe { slice(n4, n4_len) };
    let labels = unsafe { slice(labels, labels_len) };
    set_blobs(Vec::new());
    finish((|| {
        let done = mriprep::finish_mri_preprocess_bytes(n4, labels, crop_margin_mm)?;
        let out = json_out(json!({
            "measurements": done.measurements,
            "mask_voxels": done.mask_voxels,
            "geometry": done.final_geometry,
            "reference": mriprep::MRIPREP_REFERENCE_VERSION,
            "excluded_labels": mriprep::EXCLUDE_LABELS,
        }))?;
        set_blobs(vec![done.t1w, done.mask]);
        Ok(out)
    })())
}
