//! Native parity command line for the histo2mri Rust engine: runs Steps 1A-1D on files, writes the
//! v5 `*_transform_grid.npz` and, with `--fixtures`, compares every stage with a histo2mri
//! v0.2.0 container fixture.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Instant;

use histo2mri_core::cleanslide::{CleanParams, CleanedSlide, RawCleaner, WORKING_CAP_UM};
use histo2mri_core::export::{self, ExportMeta};
use histo2mri_core::parity::{self, Report};
use histo2mri_core::parity4;
use histo2mri_core::pipeline::{self, HistologyStream, Mounting, Profile};
use histo2mri_core::shortlist;
use histo2mri_core::tiff::Tiff;
use histo2mri_core::{Result, npz};

const USAGE: &str = "usage: histo2mri-parity run (--histo CLEAN.tif --histo-mask MASK.tif | --raw RAW.tif \
[--background-threshold 0-255|auto (default 240)] [--working-cap-um UM (default 20)] [--dump-clean DIR]) \
--mri T1w.nii[.gz] --mri-mask MASK.nii[.gz] --pixel-size-um X[,Y] --orientation ORIENT --rotation DEG --flip LETTERS \
[--workers N] [--ransac-sample-size N (default 5)] [--profile default|he-cblock] [--out GRID.npz] \
[--subject sub-X] [--sample sample-Y] [--stain S] [--section-id ID] [--crop-origin-xy X,Y] [--source-shape-hw H,W] \
[--fixtures DIR] [--fd N (finite-difference checks per control grid, default 8)] [--fixture-schedule 0|1] \
[--stop-after 1C|1D] [--report OUT.json] [--dump DIR]";

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() || args[0] == "-h" || args[0] == "--help" {
        println!("{USAGE}");
        return;
    }
    match run(&args) {
        Ok(ok) => std::process::exit(if ok { 0 } else { 1 }),
        Err(e) => {
            eprintln!("error: {e}");
            std::process::exit(2);
        }
    }
}

fn parse_flags(args: &[String]) -> Result<HashMap<String, String>> {
    let mut m = HashMap::new();
    let mut i = 0;
    while i < args.len() {
        let k = args[i]
            .strip_prefix("--")
            .ok_or_else(|| histo2mri_core::Error(format!("unexpected argument {}", args[i])))?;
        let v = args
            .get(i + 1)
            .cloned()
            .ok_or_else(|| histo2mri_core::Error(format!("--{k} needs a value")))?;
        m.insert(k.to_string(), v);
        i += 2;
    }
    Ok(m)
}

fn need<'a>(m: &'a HashMap<String, String>, k: &str) -> Result<&'a String> {
    m.get(k)
        .ok_or_else(|| histo2mri_core::Error(format!("--{k} is required (no default: {USAGE})")))
}

fn read(p: &str) -> Result<Vec<u8>> {
    std::fs::read(p).map_err(|e| histo2mri_core::Error(format!("{p}: {e}")))
}

fn peak_rss_mib() -> f64 {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| {
            s.lines().find(|l| l.starts_with("VmHWM:")).map(|l| {
                l.split_whitespace()
                    .nth(1)
                    .unwrap_or("0")
                    .parse::<f64>()
                    .unwrap_or(0.0)
                    / 1024.0
            })
        })
        .unwrap_or(0.0)
}

fn load_fixture(dir: &Path, stage: &str) -> Result<(parity::Npz, serde_json::Value)> {
    let npz = npz::parse_npz(&read(dir.join(format!("{stage}.npz")).to_str().unwrap())?)?;
    let json: serde_json::Value =
        serde_json::from_slice(&read(dir.join(format!("{stage}.json")).to_str().unwrap())?)
            .map_err(|e| histo2mri_core::Error(format!("{stage}.json: {e}")))?;
    Ok((npz, json))
}

fn load_stage5(dir: &Path) -> Result<parity::Npz> {
    let d = dir.join("stage5_export");
    let p = std::fs::read_dir(&d)
        .map_err(|e| histo2mri_core::Error(format!("{}: {e}", d.display())))?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .find(|p| p.to_string_lossy().ends_with("_transform_grid.npz"))
        .ok_or_else(|| histo2mri_core::Error("no *_transform_grid.npz in stage5_export".into()))?;
    npz::parse_npz(&read(p.to_str().unwrap())?)
}

fn dump_f32(dir: &Path, name: &str, v: Vec<f32>) -> Result<()> {
    std::fs::create_dir_all(dir).map_err(|e| histo2mri_core::Error(e.to_string()))?;
    let b: Vec<u8> = v.iter().flat_map(|x| x.to_le_bytes()).collect();
    std::fs::write(dir.join(name), b).map_err(|e| histo2mri_core::Error(e.to_string()))
}

fn run(args: &[String]) -> Result<bool> {
    if args[0] != "run" {
        return Err(histo2mri_core::Error(USAGE.to_string()));
    }
    let f = parse_flags(&args[1..])?;
    let px: Vec<f64> = need(&f, "pixel-size-um")?
        .split(',')
        .map(|s| s.trim().parse().unwrap_or(f64::NAN))
        .collect();
    let pixel = [px[0], *px.get(1).unwrap_or(&px[0])];
    let mounting = Mounting {
        orientation: need(&f, "orientation")?.clone(),
        rotation_deg: need(&f, "rotation")?
            .parse()
            .map_err(|_| histo2mri_core::Error("--rotation must be a number".into()))?,
        flip: {
            let s = need(&f, "flip")?.clone();
            if s == "none" { String::new() } else { s }
        },
    };
    let workers: usize = f
        .get("workers")
        .map(|w| w.parse().unwrap_or(1))
        .unwrap_or(1)
        .max(1);
    let fixtures = f.get("fixtures").map(PathBuf::from);
    let st3 = pipeline::Stage3Settings {
        ransac_sample_size: f
            .get("ransac-sample-size")
            .map(|v| v.parse().unwrap_or(5))
            .unwrap_or(5),
    };
    let profile = Profile::parse(f.get("profile").map(|s| s.as_str()).unwrap_or("default"))?;
    let pair = |k: &str| -> Result<Option<[i64; 2]>> {
        match f.get(k) {
            None => Ok(None),
            Some(v) => {
                let p: Vec<i64> = v.split(',').filter_map(|t| t.trim().parse().ok()).collect();
                if p.len() != 2 {
                    return Err(histo2mri_core::Error(format!("--{k} needs two integers")));
                }
                Ok(Some([p[0], p[1]]))
            }
        }
    };
    let meta = ExportMeta {
        subject_id: f.get("subject").cloned().unwrap_or_default(),
        sample: f.get("sample").cloned().unwrap_or_default(),
        stain: f.get("stain").cloned().unwrap_or_default(),
        section_id: f.get("section-id").cloned().unwrap_or_else(|| {
            Path::new(
                f.get("raw")
                    .or_else(|| f.get("histo"))
                    .map(|s| s.as_str())
                    .unwrap_or("section"),
            )
            .file_name()
            .map(|n| {
                let n = n.to_string_lossy();
                let n = n.split("_desc-").next().unwrap_or("section");
                n.strip_suffix(".tif")
                    .or_else(|| n.strip_suffix(".tiff"))
                    .map(|n| n.strip_suffix("_BF").unwrap_or(n))
                    .unwrap_or(n)
                    .to_string()
            })
            .unwrap_or_default()
        }),
        profile: profile.name().into(),
        histo_source: f
            .get("raw")
            .or_else(|| f.get("histo"))
            .cloned()
            .unwrap_or_default(),
        mri_source: f.get("mri").cloned().unwrap_or_default(),
        crop_origin_xy: pair("crop-origin-xy")?,
        source_shape_hw: pair("source-shape-hw")?,
        tif_factor: None,
    };
    let mut meta = meta;
    // The same labels with the working-resolution crop, for the parity check against a run
    // that registered the cleaned working-resolution TIFF itself.
    let mut parity_meta = meta.clone();
    let fd_per_grid: usize = f.get("fd").map(|v| v.parse().unwrap_or(8)).unwrap_or(8);
    let fixture_schedule = f.get("fixture-schedule").map(|v| v != "0").unwrap_or(true);
    let stop_after = f.get("stop-after").cloned().unwrap_or_default();
    let mut fixture2: Option<parity::Npz> = None;
    let mut timings: Vec<(String, f64)> = Vec::new();

    // ---- Step 1A
    let t0 = Instant::now();
    let mri = pipeline::load_mri_pair(
        &read(need(&f, "mri")?)?,
        &read(need(&f, "mri-mask")?)?,
        &mounting.orientation,
    )?;
    let stream = if let Some(raw) = f.get("raw") {
        let cleaned = clean_raw(raw, pixel, &f, &mut timings)?;
        let (crop, shape, factor) = pipeline::cleaned_export_fields(&cleaned);
        meta.crop_origin_xy = crop;
        meta.source_shape_hw = shape;
        meta.tif_factor = factor;
        let info = &cleaned.result.info;
        parity_meta.crop_origin_xy = info.crop_origin_xy.map(|[x, y]| [x as i64, y as i64]);
        parity_meta.source_shape_hw = Some([
            info.source_shape_hw[0] as i64,
            info.source_shape_hw[1] as i64,
        ]);
        let t = Instant::now();
        let s = pipeline::stream_cleaned(&cleaned, &mounting, mri.image.geometry.spacing)?;
        eprintln!(
            "[1A] cleaned section streamed in {:.2} s",
            t.elapsed().as_secs_f64()
        );
        s
    } else {
        stream_clean_tiffs(&f, pixel, &mounting, mri.image.geometry.spacing)?
    };
    let s1 = pipeline::stage1(stream, mri)?;
    let clean_s: f64 = timings
        .iter()
        .filter(|(k, _)| k == "cleanslide")
        .map(|(_, v)| v)
        .sum();
    let t1a = t0.elapsed().as_secs_f64() - clean_s;
    timings.push(("1A".into(), t1a));
    eprintln!(
        "[1A] {:.2} s, LR {}x{}, proc {}x{}",
        t1a, s1.lr.geometry.size[0], s1.lr.geometry.size[1], s1.proc.width, s1.proc.height
    );

    let mut rep = Report::default();
    if let Some(dir) = &fixtures {
        let (npz1, j1) = load_fixture(dir, "stage1_preprocess")?;
        parity::check_stage1(&mut rep, &s1, &npz1, &j1);
    }

    // ---- Step 1B
    let t1 = Instant::now();
    let mut pass_times: Vec<f64> = Vec::new();
    let s2 = pipeline::stage2(&s1, profile, |job| {
        let t = Instant::now();
        let r = shortlist::scan_threads(job, &s1.slab, workers);
        pass_times.push(t.elapsed().as_secs_f64());
        r
    })?;
    timings.push(("1B".into(), t1.elapsed().as_secs_f64()));
    eprintln!(
        "[1B] {:.2} s (shortlist scans {:?} s, {} workers), scale {} score {:.6}, chosen {:?}, z {} window {:?}, clean {}",
        t1.elapsed().as_secs_f64(),
        pass_times
            .iter()
            .map(|v| (v * 100.0).round() / 100.0)
            .collect::<Vec<_>>(),
        workers,
        s2.scale.best_scale,
        s2.scale.best_score,
        s2.best_patch(),
        s2.config.z_center,
        s2.config.fine_z,
        s2.fine_clean.len()
    );
    if let Some(dir) = &fixtures {
        let (npz2, j2) = load_fixture(dir, "stage2_matching")?;
        parity::check_stage2(&mut rep, &s1, &s2, &npz2, &j2);
        fixture2 = Some(npz2);
    }

    // ---- Step 1C
    let t2 = Instant::now();
    let s3 = pipeline::stage3(&s1, &s2, &st3)?;
    timings.push(("1C".into(), t2.elapsed().as_secs_f64()));
    eprintln!(
        "[1C] {:.2} s, canvas {}x{}, tilt {:.2} deg, adaptive thresh {:.2}, in-plane kept {}/{}, clamp_vox {:.2}, folds {:?}",
        t2.elapsed().as_secs_f64(),
        s3.canvas.hc,
        s3.canvas.wc,
        s3.tilt_deg,
        s3.adaptive_thresh,
        s3.inplane.0,
        s3.inplane.1,
        s3.clamp_vox,
        s3.folds
    );
    for w in &s3.warnings {
        eprintln!("warning: {w}");
    }
    if let (Some(dir), Some(npz2)) = (&fixtures, &fixture2) {
        let (npz3, j3) = load_fixture(dir, "stage3_geometry")?;
        parity::check_stage3(&mut rep, &s3, &npz3, &j3, npz2);
    }
    if let Some(dir) = f.get("dump") {
        let fixture_sheet = match &fixtures {
            Some(d) => load_fixture(d, "stage3_geometry")?
                .0
                .get("xyz_norm_init")
                .map(|a| a.to_f32()),
            None => None,
        };
        dump_stage3(Path::new(dir), &s1, &s3, fixture_sheet.as_deref())?;
    }

    // ---- Step 1D
    let mut s4 = None;
    if stop_after != "1C" {
        let mri = pipeline::mri_vol(&s1);
        let dims = pipeline::Stage3::dims_xyz(&s1);
        if let Some(dir) = &fixtures {
            // Fixture-fed: the container's base sheet, this run's slab.
            let (npz4, j4) = load_fixture(dir, "stage4_refine")?;
            let ctx = parity4::fixture_ctx(&npz4, dims, profile)?;
            parity4::check_stage4_inputs(&mut rep, &ctx, &mri, &npz4, &j4);
            let t = Instant::now();
            parity4::check_stage4_it0(
                &mut rep,
                &ctx,
                &mri,
                &npz4,
                &j4,
                parity4::It0Options { fd_per_grid },
            )?;
            eprintln!("[1D] it-0 checks {:.2} s", t.elapsed().as_secs_f64());
            if fixture_schedule && stop_after != "1D-it0" {
                let run = parity4::run_fixture_schedule(ctx, &mri);
                eprintln!("[1D] fixture-fed schedule {:.2} s", run.seconds);
                let (npz3, _) = load_fixture(dir, "stage3_geometry")?;
                let npz5 = load_stage5(dir)?;
                parity4::check_stage4_fixture_schedule(
                    &mut rep, &run, &npz3, &npz5, &j4, &s3.g, dims,
                )?;
                if let Some(d) = f.get("dump") {
                    dump_f32(
                        Path::new(d),
                        "xyz_norm_final_fixturefed.f32",
                        run.out.xyz_norm_final.iter().flatten().cloned().collect(),
                    )?;
                    dump_f32(
                        Path::new(d),
                        "mri_on_final_fixturefed.f32",
                        run.out.mri_on_final_sheet.clone(),
                    )?;
                }
            }
        }
        if stop_after == "1D-it0" {
            for g in &rep.gates {
                println!(
                    "[{}] stage {} | {} | {} | {}",
                    if g.pass { "PASS" } else { "FAIL" },
                    g.stage,
                    g.name,
                    g.measured,
                    g.limit
                );
            }
            return Ok(rep.all_pass());
        }
        let t3 = Instant::now();
        let mut run = pipeline::Stage4Run::new(&s3, profile);
        while !run.is_done() {
            run.step(&s1, &s3, 100);
        }
        let warm = run.seconds_warm_start;
        let st4 = run.finish()?;
        let total = t3.elapsed().as_secs_f64();
        timings.push(("1D warm start".into(), warm));
        eprintln!("[1D] warm start {:.1} ms", warm * 1e3);
        timings.push(("1D refinement".into(), total - warm));
        timings.push(("1D".into(), total));
        let r = st4.result();
        eprintln!(
            "[1D] {:.2} s (warm start {:.2} s), calls {}, folds {:?}, iterations {:?}",
            total,
            warm,
            st4.calls.len(),
            st4.folds,
            r.records.iter().map(|b| b.n_iter_run).collect::<Vec<_>>()
        );
        if let Some(dir) = &fixtures {
            let (npz4, j4) = load_fixture(dir, "stage4_refine")?;
            let npz5 = load_stage5(dir)?;
            parity4::check_stage4_e2e(&mut rep, &s1, &s3, &st4, &npz4, &npz5, &j4)?;
        }
        // ---- Export
        let t5 = Instant::now();
        let bytes = export::transform_grid_npz(&s1, &s2, &s3, &st4, &meta);
        let parity_bytes = if f.contains_key("raw") {
            export::transform_grid_npz(&s1, &s2, &s3, &st4, &parity_meta)
        } else {
            bytes.clone()
        };
        timings.push(("export".into(), t5.elapsed().as_secs_f64()));
        if let Some(out) = f.get("out") {
            std::fs::write(out, &bytes)
                .map_err(|e| histo2mri_core::Error(format!("{out}: {e}")))?;
            eprintln!("[export] {} bytes -> {out}", bytes.len());
        }
        if let Some(dir) = &fixtures {
            let got = npz::parse_npz(&parity_bytes)?;
            parity4::check_stage5(&mut rep, &got, &load_stage5(dir)?, dims);
        }
        if let Some(d) = f.get("dump") {
            let d = Path::new(d);
            dump_f32(
                d,
                "xyz_norm_final.f32",
                r.out.xyz_norm_final.iter().flatten().cloned().collect(),
            )?;
            dump_f32(d, "mri_on_final.f32", r.out.mri_on_final_sheet.clone())?;
            dump_f32(
                d,
                "valid_surf.f32",
                st4.valid_surf(&s3)
                    .iter()
                    .map(|&b| b as u8 as f32)
                    .collect(),
            )?;
        }
        s4 = Some(st4);
    }
    drop(s4);
    let total: f64 = timings
        .iter()
        .filter(|(k, _)| ["cleanslide", "1A", "1B", "1C", "1D", "export"].contains(&k.as_str()))
        .map(|(_, v)| v)
        .sum();
    timings.push(("total".into(), total));

    for g in &rep.gates {
        println!(
            "[{}] stage {} | {} | {} | {}",
            if g.pass { "PASS" } else { "FAIL" },
            g.stage,
            g.name,
            g.measured,
            g.limit
        );
    }
    for (k, v) in &timings {
        println!("time {k}: {v:.2} s");
    }
    println!("peak RSS: {:.0} MiB", peak_rss_mib());
    if let Some(out) = f.get("report") {
        let j = serde_json::json!({"gates": rep.gates, "timings_s": timings, "peak_rss_mib": peak_rss_mib(), "workers": workers});
        std::fs::write(out, serde_json::to_vec_pretty(&j).unwrap())
            .map_err(|e| histo2mri_core::Error(e.to_string()))?;
    }
    Ok(rep.all_pass())
}

/// Stream a cleaned TIFF and its tissue mask (`--histo`, `--histo-mask`) into Step 1A.
fn stream_clean_tiffs(
    f: &HashMap<String, String>,
    pixel: [f64; 2],
    mounting: &Mounting,
    mri_spacing: [f64; 3],
) -> Result<HistologyStream> {
    let histo_bytes = read(need(f, "histo")?)?;
    let mask_bytes = read(need(f, "histo-mask")?)?;
    let tif = Tiff::parse(&histo_bytes)?;
    let mtif = Tiff::parse(&mask_bytes)?;
    let (w, h) = (tif.info.width, tif.info.height);
    if (mtif.info.width, mtif.info.height) != (w, h) {
        return Err(histo2mri_core::Error(
            "histology and mask differ in size".into(),
        ));
    }
    let mut stream = HistologyStream::new(w, h, pixel, mounting, mri_spacing)?;
    let band = 64;
    let mut y0 = 0;
    while y0 < h {
        let n = band.min(h - y0);
        let rows = tif.read_rows(y0, n)?;
        for r in 0..n {
            stream.push_image_row(y0 + r, &rows[r * w..(r + 1) * w])?;
        }
        if (y0..y0 + n).any(|y| stream.mask_row_needed(y)) {
            let mrows = mtif.read_rows(y0, n)?;
            for r in 0..n {
                stream.push_mask_row(y0 + r, &mrows[r * w..(r + 1) * w])?;
            }
        }
        y0 += n;
    }
    Ok(stream)
}

/// cleanslide v0.2.0 on a raw RGB TIFF at the working resolution (`--raw`): the slide is
/// box-averaged while it is read, never held whole.
fn clean_raw(
    raw: &str,
    pixel: [f64; 2],
    f: &HashMap<String, String>,
    timings: &mut Vec<(String, f64)>,
) -> Result<CleanedSlide> {
    if (pixel[0] - pixel[1]).abs() > 1e-9 {
        return Err(histo2mri_core::Error(format!(
            "cleanslide needs square pixels, got {pixel:?}"
        )));
    }
    let mut params = CleanParams::default();
    if let Some(t) = f.get("background-threshold") {
        params.background_threshold = if t.trim().eq_ignore_ascii_case("auto") {
            None
        } else {
            Some(t.trim().parse::<u8>().map_err(|_| {
                histo2mri_core::Error(format!(
                    "--background-threshold must be 0-255 or auto, got {t}"
                ))
            })?)
        };
    }
    let cap = f
        .get("working-cap-um")
        .map(|v| v.parse().unwrap_or(f64::NAN))
        .unwrap_or(WORKING_CAP_UM);
    let t = Instant::now();
    let bytes = read(raw)?;
    let tif = Tiff::parse(&bytes)?;
    let (w, h) = (tif.info.width, tif.info.height);
    let mut cleaner = RawCleaner::new(w, h, pixel[0], cap, params)?;
    let band = 64;
    let mut y0 = 0;
    while y0 < h {
        let n = band.min(h - y0);
        let rows = tif.read_rows_rgb(y0, n)?;
        for r in 0..n {
            cleaner.push_row(y0 + r, &rows[r * w * 3..(r + 1) * w * 3])?;
        }
        y0 += n;
    }
    drop(bytes);
    let read_s = t.elapsed().as_secs_f64();
    let clock = Instant::now();
    let now = move || clock.elapsed().as_secs_f64();
    let dump = f.get("dump-clean").map(PathBuf::from);
    let (cleaned, working) = cleaner.finish(dump.is_some(), &now)?;
    let total = t.elapsed().as_secs_f64();
    timings.push(("cleanslide".into(), total));
    let info = &cleaned.result.info;
    eprintln!(
        "[cleanslide] {:.2} s (read + box average {:.2} s, clean {:.2} s): {}x{} raw at {} um -> {}x{} at {} um (factor {}), threshold {}{}, crop {:?} -> {}x{}, raw crop origin {:?}, mask {:.1} mm2",
        total,
        read_s,
        cleaned.seconds_clean,
        w,
        h,
        pixel[0],
        info.source_shape_hw[1],
        info.source_shape_hw[0],
        cleaned.working_pixel_size_um,
        cleaned.factor,
        info.background_threshold,
        if info.background_threshold_estimated {
            " (auto)"
        } else {
            ""
        },
        info.crop_origin_xy,
        cleaned.result.width,
        cleaned.result.height,
        cleaned.raw_crop_origin_xy,
        info.mask_area_mm2
    );
    if let Some(d) = dump {
        std::fs::create_dir_all(&d).map_err(|e| histo2mri_core::Error(e.to_string()))?;
        let wr = |name: &str, b: &[u8]| {
            std::fs::write(d.join(name), b).map_err(|e| histo2mri_core::Error(e.to_string()))
        };
        wr("working_rgb.u8", &working)?;
        wr("clean.u8", &cleaned.result.clean)?;
        wr("mask.u8", &cleaned.result.mask)?;
        if let Some(rgb) = &cleaned.result.rgb {
            wr("cleanrgb.u8", rgb)?;
        }
        let j = serde_json::json!({
            "info": info, "factor": cleaned.factor, "working_pixel_size_um": cleaned.working_pixel_size_um,
            "raw_pixel_size_um": cleaned.raw_pixel_size_um, "raw_shape_hw": cleaned.raw_shape_hw,
            "raw_crop_origin_xy": cleaned.raw_crop_origin_xy, "clean_shape_hw": [cleaned.result.height, cleaned.result.width],
            "seconds": {"read_and_box": read_s, "clean": cleaned.seconds_clean, "total": total},
        });
        wr("clean.json", &serde_json::to_vec_pretty(&j).unwrap())?;
    }
    Ok(cleaned)
}

/// Raw float32 dumps of the initial-surface QC inputs (for the Check #2 figures).
fn dump_stage3(
    dir: &Path,
    s1: &pipeline::Stage1,
    s3: &pipeline::Stage3,
    fixture_sheet: Option<&[f32]>,
) -> Result<()> {
    std::fs::create_dir_all(dir).map_err(|e| histo2mri_core::Error(e.to_string()))?;
    let wr = |name: &str, v: Vec<f32>| -> Result<()> {
        let b: Vec<u8> = v.iter().flat_map(|x| x.to_le_bytes()).collect();
        std::fs::write(dir.join(name), b).map_err(|e| histo2mri_core::Error(e.to_string()))
    };
    let (h, w) = (s3.canvas.hc, s3.canvas.wc);
    wr("hist_on_init_tps.f32", s3.hist_surface.hist.clone())?;
    wr(
        "valid_hist.f32",
        s3.hist_surface
            .valid
            .iter()
            .map(|&b| b as u8 as f32)
            .collect(),
    )?;
    wr(
        "hist_mask.f32",
        s3.hist_mask.iter().map(|&b| b as u8 as f32).collect(),
    )?;
    wr(
        "xyz_norm_init.f32",
        s3.xyz_norm_init().iter().flatten().cloned().collect(),
    )?;
    wr("mri_common.f32", s3.canvas.mri.clone())?;
    // MRI sampled on the initial sheet (trilinear, as for the QC overlay).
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
    wr("mri_on_init_sheet.f32", mri_on)?;
    if let Some(fs) = fixture_sheet {
        // The container's initial sheet, sampled from this run's slab (bitwise equal to the
        // container's slab, see the Stage 1 SHA-256 gate).
        let v: Vec<f32> = fs
            .chunks(3)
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
        wr("mri_on_fixture_sheet.f32", v)?;
    }
    let meta = serde_json::json!({"H": h, "W": w, "dims_xyz": [nx, ny, nz], "matches_hist_xy": s3.hist_xy_in2, "uv_in2": s3.uv_in2});
    std::fs::write(
        dir.join("meta.json"),
        serde_json::to_vec_pretty(&meta).unwrap(),
    )
    .map_err(|e| histo2mri_core::Error(e.to_string()))
}
