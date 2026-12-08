//! `tdfit`: Time-domain MRS basis-set quantification (jMRUI QUEST / Subtract-QUEST
//! with AQSES-style frequency selection, HLSVD water removal, Klose ECC, Fisher CRLB,
//! and LCModel-compatible water scaling).

pub mod background;
pub mod io;
pub mod linalg;
pub mod solver;

use serde_json::{json, Value};
pub use solver::{prepare_basis, run_quest, run_quest_with_prepared, BackgroundMode, PreparedBasis, QuestOptions};

fn parse_background(req: &Value) -> Result<BackgroundMode, String> {
    match req["background"].as_str().unwrap_or("subtract") {
        "none" => Ok(BackgroundMode::None),
        "subtract" => Ok(BackgroundMode::Subtract),
        other => Err(format!("Unsupported QUEST background mode '{other}'; expected 'subtract' or 'none'.")),
    }
}

fn quest_options_from_json(req: &Value, need_basis: bool) -> Result<QuestOptions, String> {
    let raw = match req["raw"].as_str() {
        Some(s) if !s.trim().is_empty() => s.to_string(),
        _ => return Err("QUEST request is missing the .RAW spectrum.".into()),
    };
    let basis = if need_basis {
        match req["basis"].as_str() {
            Some(s) if !s.trim().is_empty() => s.to_string(),
            _ => return Err("QUEST request is missing the .BASIS file.".into()),
        }
    } else {
        String::new()
    };
    let h2o = req["h2o"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.to_string());
    Ok(QuestOptions {
        raw,
        h2o,
        basis,
        hzpppm: req["hzpppm"].as_f64().filter(|v| v.is_finite() && *v > 0.0),
        deltat: req["deltat"].as_f64().filter(|v| v.is_finite() && *v > 0.0),
        ppm_start: req["ppmStart"].as_f64().filter(|v| v.is_finite()).unwrap_or(4.0),
        ppm_end: req["ppmEnd"].as_f64().filter(|v| v.is_finite()).unwrap_or(0.2),
        scale_water: req["scaleWater"].as_bool().unwrap_or(true),
        ecc: req["ecc"].as_bool().unwrap_or(true),
        background: parse_background(req)?,
        truncation_ms: req["truncationMs"].as_f64().filter(|v| v.is_finite() && *v >= 0.0).unwrap_or(25.0),
        remove_water: req["removeWater"].as_bool().unwrap_or(true),
        max_shift_ppm: req["maxShiftPpm"].as_f64().filter(|v| v.is_finite() && *v >= 0.0).unwrap_or(0.05),
        max_damp_hz: req["maxDampHz"].as_f64().filter(|v| v.is_finite() && *v >= 0.0).unwrap_or(5.0),
    })
}

/// JSON entry point shared by native tests and `packages/lcmodel/wasm` (`tdfit_run`).
pub fn run_quest_json(req: &Value) -> Value {
    let opts = match quest_options_from_json(req, true) {
        Ok(o) => o,
        Err(error) => return json!({ "error": error }),
    };
    match run_quest(&opts) {
        Ok(result) => result,
        Err(error) => json!({ "error": error }),
    }
}

/// Prepare a cached basis from a JSON request (`tdfit_init_basis`).
pub fn prepare_basis_json(req: &Value) -> Result<PreparedBasis, String> {
    let basis = req["basis"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("QUEST basis initialization requires `basis` text.")?;
    let n = req["nunfil"].as_u64().ok_or("QUEST basis initialization requires `nunfil`.")? as usize;
    let dt = req["deltat"].as_f64().filter(|v| v.is_finite() && *v > 0.0).ok_or("QUEST basis initialization requires positive `deltat`.")?;
    let hzpppm = req["hzpppm"].as_f64().filter(|v| v.is_finite() && *v > 0.0).ok_or("QUEST basis initialization requires positive `hzpppm`.")?;
    let ppm_start = req["ppmStart"].as_f64().filter(|v| v.is_finite()).unwrap_or(4.0);
    let ppm_end = req["ppmEnd"].as_f64().filter(|v| v.is_finite()).unwrap_or(0.2);
    let background = parse_background(req)?;
    let truncation_ms = req["truncationMs"].as_f64().filter(|v| v.is_finite() && *v >= 0.0).unwrap_or(25.0);
    prepare_basis(basis, n, dt, hzpppm, ppm_start, ppm_end, background, truncation_ms)
}

/// Fit one voxel JSON request against a previously prepared basis (`tdfit_fit_prepared`).
pub fn run_quest_prepared_json(prepared: &PreparedBasis, req: &Value) -> Value {
    let opts = match quest_options_from_json(req, false) {
        Ok(o) => o,
        Err(error) => return json!({ "error": error }),
    };
    match run_quest_with_prepared(prepared, &opts) {
        Ok(result) => result,
        Err(error) => json!({ "error": error }),
    }
}
