// WebAssembly bindings for topup-rs, a Rust port of FSL topup (FSL 6.0.7.20) by Jesper Andersson,
// FMRIB Image Analysis Group. Copyright (C) 2009-2012 University of Oxford.
// Distributed under the FSL licence, solely for non-commercial use; see LICENCE.FSL.

use topup_rs_core::config::{Options, B02B0};
use topup_rs_core::{nifti, parse_acqparams, run};
use wasm_bindgen::prelude::*;

// Exposes async `initThreadPool` to the browser glue. Call it before `runTopup` so the core's
// Rayon loops use Web Workers. Without the `threads` feature the module runs single-threaded.
#[cfg(feature = "threads")]
pub use wasm_bindgen_rayon::init_thread_pool;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = console, js_name = error)]
    fn report_panic(message: &str);
}

#[wasm_bindgen(start)]
pub fn initialize_diagnostics() {
    std::panic::set_hook(Box::new(|info| report_panic(&info.to_string())));
}

/// The cost-function trace is reported through this JS callback. topup calls the logger only
/// from the thread that called `runTopup` (the Rayon workers never log), so sending the wrapper
/// to the core's `Send` logger slot is sound.
struct Logger(js_sys::Function);
unsafe impl Send for Logger {}

impl Logger {
    // A method, so closures capture the whole (Send) wrapper rather than the bare Function.
    fn line(&self, s: &str) {
        let _ = self.0.call1(&JsValue::NULL, &JsValue::from_str(s));
    }
}

/// Outputs of one run. Image getters return NIfTI-1 bytes (gzipped if `gzip` was set).
#[wasm_bindgen]
pub struct TopupResult {
    fieldcoef: Vec<u8>,
    field: Vec<u8>,
    corrected: Vec<u8>,
    corrected_mean: Vec<u8>,
    movpar: String,
}

#[wasm_bindgen]
impl TopupResult {
    /// `<out>_fieldcoef`: spline coefficients in Hz (FSL topup's format, usable by applytopup).
    #[wasm_bindgen(getter)]
    pub fn fieldcoef(&self) -> Vec<u8> {
        self.fieldcoef.clone()
    }
    /// `--fout`: the off-resonance field in Hz on the input grid.
    #[wasm_bindgen(getter)]
    pub fn field(&self) -> Vec<u8> {
        self.field.clone()
    }
    /// `--iout`: every input volume corrected and aligned to the first.
    #[wasm_bindgen(getter)]
    pub fn corrected(&self) -> Vec<u8> {
        self.corrected.clone()
    }
    /// `--iout` mean, as FSL writes `<iout>_mean`.
    #[wasm_bindgen(getter, js_name = correctedMean)]
    pub fn corrected_mean(&self) -> Vec<u8> {
        self.corrected_mean.clone()
    }
    /// `<out>_movpar.txt`.
    #[wasm_bindgen(getter)]
    pub fn movpar(&self) -> String {
        self.movpar.clone()
    }
}

/// Runs topup.
/// - `image`: 4D NIfTI-1 (optionally gzipped), the b0 volumes.
/// - `acqparams`: the `--datain` text, one row per volume.
/// - `config`: a topup config file's text; empty for the bundled b02b0.cnf.
/// - `overrides`: extra `name=value` options, one per line (as `--name=value` on the command line).
/// - `log`: optional callback receiving each `--verbose` line.
#[wasm_bindgen(js_name = runTopup)]
pub fn run_topup(
    image: &[u8],
    acqparams: &str,
    config: &str,
    overrides: &str,
    gzip: bool,
    log: Option<js_sys::Function>,
) -> Result<TopupResult, JsValue> {
    let err = |e: String| JsValue::from_str(&e);
    let mut opts = Options::default();
    opts.parse_config(if config.trim().is_empty() { B02B0 } else { config }).map_err(err)?;
    for line in overrides.lines().map(str::trim).filter(|l| !l.is_empty()) {
        let (k, v) = line
            .trim_start_matches("--")
            .split_once('=')
            .ok_or_else(|| err(format!("Option '{line}' must be name=value")))?;
        opts.set(k, v).map_err(err)?;
    }
    let cfg = opts.build().map_err(err)?;
    let img = nifti::read(image).map_err(err)?;
    let acq = parse_acqparams(acqparams).map_err(err)?;
    let logger: Option<Box<dyn FnMut(&str) + Send>> = log.map(|f| {
        let l = Logger(f);
        Box::new(move |s: &str| l.line(s)) as Box<dyn FnMut(&str) + Send>
    });
    let res = run(&img, &acq, &cfg, logger).map_err(err)?;
    let pack = |b: Vec<u8>| if gzip { nifti::gzip(&b) } else { Ok(b) };
    Ok(TopupResult {
        fieldcoef: pack(res.fieldcoef_nifti()).map_err(err)?,
        field: pack(res.field_nifti(&img.header)).map_err(err)?,
        corrected: pack(res.corrected_nifti(&img.header)).map_err(err)?,
        corrected_mean: pack(res.corrected_mean_nifti(&img.header)).map_err(err)?,
        movpar: res.movpar_text(),
    })
}

/// The bundled b02b0.cnf text, for display.
#[wasm_bindgen(js_name = defaultConfig)]
pub fn default_config() -> String {
    B02B0.to_string()
}
