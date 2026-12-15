// topup-rs command line: a subset of FSL topup's interface.
// Rust port of FSL topup (FMRIB Software Library 6.0.7.20), by Jesper Andersson, FMRIB Image
// Analysis Group. Copyright (C) 2009-2012 University of Oxford.
// Distributed under the FSL licence, solely for non-commercial use; see LICENCE.FSL.

use std::path::Path;
use std::time::Instant;
use topup_rs_core::config::{Options, B02B0};
use topup_rs_core::nifti;

const USAGE: &str = "Usage: topup-rs --imain=<4D b0 image> --datain=<acqparams.txt> [--config=b02b0.cnf|<file>]
                [--out=<base>] [--fout=<field Hz>] [--iout=<corrected>] [--nthr=<n>] [-v|--verbose]
                [--warpres=...] [--subsamp=...] [--fwhm=...] [--miter=...] [--lambda=...] [--estmov=...]
                [--minmet=...] [--ssqlambda=0|1] [--scale=0|1] [--regrid=0|1]

A Rust port of FSL topup, distributed under the FSL licence for non-commercial use only.
Without --config the b02b0.cnf settings are used.";

fn with_nii(name: &str) -> String {
    if name.ends_with(".nii") || name.ends_with(".nii.gz") { name.to_string() } else { format!("{name}.nii.gz") }
}

fn write_nifti(path: &str, bytes: Vec<u8>) -> Result<(), String> {
    let out = if path.ends_with(".gz") { nifti::gzip(&bytes)? } else { bytes };
    std::fs::write(path, out).map_err(|e| format!("Cannot write {path}: {e}"))
}

fn main() {
    if let Err(e) = real_main() {
        eprintln!("topup-rs: {e}");
        std::process::exit(1);
    }
}

fn real_main() -> Result<(), String> {
    let mut imain = None;
    let mut datain = None;
    let mut config: Option<String> = None;
    let mut out = None;
    let mut fout = None;
    let mut iout = None;
    let mut nthr = 1usize;
    let mut verbose = false;
    let mut overrides = Vec::new();
    for a in std::env::args().skip(1) {
        if a == "-v" || a == "--verbose" {
            verbose = true;
            continue;
        }
        if a == "-h" || a == "--help" {
            println!("{USAGE}");
            return Ok(());
        }
        let (k, v) = a
            .strip_prefix("--")
            .and_then(|s| s.split_once('='))
            .ok_or_else(|| format!("Cannot read argument '{a}'.\n{USAGE}"))?;
        match k {
            "imain" => imain = Some(v.to_string()),
            "datain" | "acqp" => datain = Some(v.to_string()),
            "config" => config = Some(v.to_string()),
            "out" => out = Some(v.to_string()),
            "fout" => fout = Some(v.to_string()),
            "iout" => iout = Some(v.to_string()),
            "nthr" => nthr = v.parse().map_err(|_| "--nthr must be a positive integer")?,
            _ => overrides.push((k.to_string(), v.to_string())),
        }
    }
    let imain = imain.ok_or_else(|| format!("--imain is required.\n{USAGE}"))?;
    let datain = datain.ok_or_else(|| format!("--datain is required.\n{USAGE}"))?;
    let mut opts = Options::default();
    let text = match config.as_deref() {
        None | Some("b02b0.cnf") | Some("b02b0") => B02B0.to_string(),
        Some(p) => std::fs::read_to_string(p).map_err(|e| format!("Cannot read config {p}: {e}"))?,
    };
    opts.parse_config(&text)?;
    for (k, v) in &overrides {
        opts.set(k, v)?;
    }
    let cfg = opts.build()?;
    rayon::ThreadPoolBuilder::new().num_threads(nthr.max(1)).build_global().map_err(|e| e.to_string())?;
    let t0 = Instant::now();
    let bytes = std::fs::read(&imain).map_err(|e| format!("Cannot read {imain}: {e}"))?;
    let img = nifti::read(&bytes)?;
    let acq = topup_rs_core::parse_acqparams(&std::fs::read_to_string(&datain).map_err(|e| format!("Cannot read {datain}: {e}"))?)?;
    let log: Option<Box<dyn FnMut(&str) + Send>> = if verbose { Some(Box::new(|s: &str| println!("{s}"))) } else { None };
    let res = topup_rs_core::run(&img, &acq, &cfg, log)?;
    let base = out.unwrap_or_else(|| {
        let p = Path::new(&imain);
        let s = p.file_name().unwrap().to_string_lossy().to_string();
        s.trim_end_matches(".gz").trim_end_matches(".nii").to_string()
    });
    write_nifti(&with_nii(&format!("{base}_fieldcoef")), res.fieldcoef_nifti())?;
    std::fs::write(format!("{base}_movpar.txt"), res.movpar_text()).map_err(|e| e.to_string())?;
    if let Some(f) = fout {
        write_nifti(&with_nii(&f), res.field_nifti(&img.header))?;
    }
    if let Some(f) = iout {
        let path = with_nii(&f);
        write_nifti(&path, res.corrected_nifti(&img.header))?;
        let stem = path.trim_end_matches(".gz").trim_end_matches(".nii");
        let ext = &path[stem.len()..];
        write_nifti(&format!("{stem}_mean{ext}"), res.corrected_mean_nifti(&img.header))?;
    }
    if verbose {
        eprintln!("topup-rs: done in {:.1} s with {nthr} threads", t0.elapsed().as_secs_f64());
    }
    Ok(())
}
