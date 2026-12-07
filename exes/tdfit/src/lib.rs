//! `tdfit`: Time-domain MRS basis-set quantification (jMRUI QUEST / Subtract-QUEST
//! with AQSES-style frequency selection, HLSVD water removal, Klose ECC, Fisher CRLB,
//! and LCModel-compatible water scaling).

pub mod background;
pub mod io;
pub mod linalg;
pub mod solver;

use serde_json::{json, Value};
pub use solver::{run_quest, BackgroundMode, QuestOptions};

/// JSON entry point shared by native tests and `packages/lcmodel/wasm` (`tdfit_run`).
pub fn run_quest_json(req: &Value) -> Value {
    let raw = match req["raw"].as_str() {
        Some(s) if !s.trim().is_empty() => s.to_string(),
        _ => return json!({ "error": "QUEST request is missing the .RAW spectrum." }),
    };
    let basis = match req["basis"].as_str() {
        Some(s) if !s.trim().is_empty() => s.to_string(),
        _ => return json!({ "error": "QUEST request is missing the .BASIS file." }),
    };
    let h2o = req["h2o"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.to_string());

    let background = match req["background"].as_str().unwrap_or("subtract") {
        "none" => BackgroundMode::None,
        "subtract" => BackgroundMode::Subtract,
        other => {
            return json!({ "error": format!("Unsupported QUEST background mode '{other}'; expected 'subtract' or 'none'.") });
        }
    };

    let opts = QuestOptions {
        raw,
        h2o,
        basis,
        hzpppm: req["hzpppm"].as_f64().filter(|v| v.is_finite() && *v > 0.0),
        deltat: req["deltat"].as_f64().filter(|v| v.is_finite() && *v > 0.0),
        ppm_start: req["ppmStart"].as_f64().filter(|v| v.is_finite()).unwrap_or(4.0),
        ppm_end: req["ppmEnd"].as_f64().filter(|v| v.is_finite()).unwrap_or(0.2),
        scale_water: req["scaleWater"].as_bool().unwrap_or(true),
        ecc: req["ecc"].as_bool().unwrap_or(true),
        background,
        truncation_ms: req["truncationMs"].as_f64().filter(|v| v.is_finite() && *v >= 0.0).unwrap_or(25.0),
        remove_water: req["removeWater"].as_bool().unwrap_or(true),
        max_shift_ppm: req["maxShiftPpm"].as_f64().filter(|v| v.is_finite() && *v >= 0.0).unwrap_or(0.05),
        max_damp_hz: req["maxDampHz"].as_f64().filter(|v| v.is_finite() && *v >= 0.0).unwrap_or(5.0),
    };

    match run_quest(&opts) {
        Ok(result) => result,
        Err(error) => json!({ "error": error }),
    }
}
