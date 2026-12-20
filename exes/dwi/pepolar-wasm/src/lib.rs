// SPDX-License-Identifier: Apache-2.0
//! `pepolar` for the browser: the same estimation as the command line, on files held in
//! memory.
//!
//! The threaded module (feature `threads`) exports `initThreadPool`, which the page awaits
//! before `runPepolar`; without it, the module runs on the calling thread.

use dwi_pepolar::series::{self, Axes, Files, parse_acqparams};
use dwi_pepolar::{Options, parse_schedule};
use serde::Deserialize;
use wasm_bindgen::prelude::*;

#[cfg(all(target_arch = "wasm32", feature = "threads"))]
pub use wasm_bindgen_rayon::init_thread_pool;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = console, js_name = error)]
    fn report_panic(message: &str);
}

#[wasm_bindgen(start)]
pub fn start() {
    std::panic::set_hook(Box::new(|info| report_panic(&info.to_string())));
}

/// The options of `runPepolar`, all optional.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
struct RunOptions {
    /// The resolutions, as the command line's `--schedule`: "default", "synb0" or steps.
    schedule: Option<String>,
    /// Knot spacing of the field's B-spline, mm.
    knot_spacing: Option<f64>,
    /// Weight of the field's bending energy.
    lambda: Option<f64>,
    /// Estimate the head's movement between the volumes (default true).
    motion: Option<bool>,
    /// The acquisition parameters' vectors are along FSL's axes, not the file's.
    fsl_acqparams: bool,
}

impl RunOptions {
    /// From JSON; an empty string is every default.
    fn parse(json: &str) -> Result<(Options, Axes), String> {
        let parsed: RunOptions = match json.trim() {
            "" => RunOptions::default(),
            text => serde_json::from_str(text).map_err(|e| format!("The options: {e}"))?,
        };
        let mut options = Options::default();
        if let Some(schedule) = &parsed.schedule {
            options.schedule = parse_schedule(schedule)?;
        }
        if let Some(mm) = parsed.knot_spacing {
            options.set_knot_spacing(mm)?;
        }
        if let Some(lambda) = parsed.lambda {
            options.set_lambda(lambda)?;
        }
        if let Some(motion) = parsed.motion {
            options.motion = motion;
        }
        let axes = if parsed.fsl_acqparams {
            Axes::Fsl
        } else {
            Axes::File
        };
        Ok((options, axes))
    }
}

/// The output files.
#[wasm_bindgen]
pub struct PepolarResult {
    files: Files,
}

#[wasm_bindgen]
impl PepolarResult {
    /// The field in Hz (3D NIfTI-1).
    #[wasm_bindgen(getter)]
    pub fn field(&self) -> Vec<u8> {
        self.files.field.clone()
    }

    /// The field's B-spline coefficients (NIfTI-1, intent code 2016, read by dwi-pe-field and shoreline).
    #[wasm_bindgen(getter)]
    pub fn fieldcoef(&self) -> Vec<u8> {
        self.files.fieldcoef.clone()
    }

    /// The undistorted volumes (4D NIfTI-1).
    #[wasm_bindgen(getter)]
    pub fn corrected(&self) -> Vec<u8> {
        self.files.corrected.clone()
    }

    /// Their mean (3D NIfTI-1).
    #[wasm_bindgen(getter, js_name = correctedMean)]
    pub fn corrected_mean(&self) -> Vec<u8> {
        self.files.corrected_mean.clone()
    }

    /// One line "tx ty tz rx ry rz" per volume, mm and radians.
    #[wasm_bindgen(getter)]
    pub fn movpar(&self) -> String {
        self.files.movpar.clone()
    }
}

/// Estimates the field of `image`, a 4D NIfTI file (gzipped or not) with one `acqparams` line
/// per volume: "px py pz readout_time" or "j- readout_time". `onLog` receives each progress
/// line; "level i/n: ..." starts a resolution. The output images are gzipped when `gzip`.
#[wasm_bindgen(js_name = runPepolar)]
pub fn run_pepolar(
    image: Vec<u8>,
    acqparams: &str,
    options_json: &str,
    gzip: bool,
    on_log: &js_sys::Function,
) -> Result<PepolarResult, JsValue> {
    single_thread_pool();
    let run = || -> Result<PepolarResult, String> {
        let (options, axes) = RunOptions::parse(options_json)?;
        let files = series::run(
            vec![("The image".to_string(), image)],
            parse_acqparams(acqparams)?,
            axes,
            &options,
            gzip,
            &mut |line| {
                let _ = on_log.call1(&JsValue::NULL, &JsValue::from_str(line));
            },
        )?;
        Ok(PepolarResult { files })
    };
    run().map_err(|e| JsValue::from_str(&e))
}

/// Without threads, rayon's pool is the calling thread: WebAssembly cannot spawn one.
fn single_thread_pool() {
    #[cfg(all(target_arch = "wasm32", not(feature = "threads")))]
    {
        static POOL: std::sync::Once = std::sync::Once::new();
        POOL.call_once(|| {
            let _ = rayon::ThreadPoolBuilder::new()
                .num_threads(1)
                .use_current_thread()
                .build_global();
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn options_default_when_absent_and_refuse_unknown_names() {
        for json in ["", "{}"] {
            let (options, axes) = RunOptions::parse(json).unwrap();
            assert!(options.motion);
            assert_eq!(axes, Axes::File);
        }
        let (options, axes) = RunOptions::parse(
            r#"{"knotSpacing": 6, "lambda": 3, "motion": false, "fslAcqparams": true}"#,
        )
        .unwrap();
        assert_eq!(options.schedule.last().unwrap().knots, 6.0);
        assert_eq!(options.lambda, 3.0);
        assert!(!options.motion);
        assert_eq!(axes, Axes::Fsl);
        assert!(RunOptions::parse(r#"{"lamda": 3}"#).is_err());
        assert!(RunOptions::parse(r#"{"lambda": -1}"#).is_err());
        assert!(RunOptions::parse(r#"{"knotSpacing": 0}"#).is_err());
    }

    #[test]
    fn a_named_or_listed_schedule_is_read() {
        let (options, _) = RunOptions::parse(r#"{"schedule": "synb0"}"#).unwrap();
        assert_eq!(options.schedule, dwi_pepolar::synb0_schedule());
        let (options, _) =
            RunOptions::parse(r#"{"schedule": "20:8:2v:4:1,6:0:2:1:0", "knotSpacing": 5}"#)
                .unwrap();
        assert_eq!(options.schedule.len(), 2);
        assert_eq!(options.schedule[1].knots, 5.0);
        assert!(!options.schedule[1].motion);
        assert!(RunOptions::parse(r#"{"schedule": "20:8:2v:4"}"#).is_err());
    }
}
