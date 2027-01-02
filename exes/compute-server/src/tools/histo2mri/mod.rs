//! The `histo2mri` tool: one histology section registered to its MRI by
//! `histo2mri register`, or one raw T1w prepared by `histo2mri preprocess-mri`,
//! as specified in
//! `docs/architecture/remote-compute-protocol.md`. Mirrors
//! `apps/histo2mri/src/remote-spec.js`.

pub mod grid;

use serde_json::{Map, Value};

use super::{
    nifti, split_python_log, tiff, JobInputs, LogLevel, LogUpdate, OutputSpec, PartFormat,
    ReceivedPart, SpecError, Tool, ToolPaths, ValidatedJob,
};

/// Embedded shared spec (`apps/histo2mri/src/remote-spec.json`).
pub const SPEC_JSON: &str = include_str!("../../../../../apps/histo2mri/src/remote-spec.json");

include!(concat!(env!("OUT_DIR"), "/histo2mri_spec.rs"));

/// The stored input files of a validated job.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Inputs {
    /// `mri.nii[.gz]`: the registration MRI, or the raw T1w with `preprocessMri`
    /// and `preprocess-mri`.
    pub mri: String,
    /// `mri_mask.nii[.gz]`, absent with `preprocessMri` and `preprocess-mri`.
    #[serde(default)]
    pub mri_mask: Option<String>,
    /// `histo.tif`, absent with `preprocess-mri`.
    #[serde(default)]
    pub histo: Option<String>,
    /// `histo_mask.tif`, absent with cleanslide and `preprocess-mri`.
    #[serde(default)]
    pub histo_mask: Option<String>,
}

/// What a validated job runs, for progress parsing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Flow {
    /// `histo2mri register`, optionally cleaning the slide and preparing the MRI first.
    Register {
        /// `--cleanslide`.
        cleanslide: bool,
        /// `--preprocess-mri`.
        preprocess_mri: bool,
    },
    /// `histo2mri preprocess-mri`.
    PreprocessMri,
}

impl Flow {
    /// The flow of a validated job.
    pub fn of(job: &ValidatedJob) -> Flow {
        if job.command == "preprocess-mri" {
            Flow::PreprocessMri
        } else {
            Flow::Register {
                cleanslide: cleanslide(job),
                preprocess_mri: preprocess_mri(job),
            }
        }
    }
}

/// The histo2mri tool definition.
#[derive(Debug, Default, Clone, Copy)]
pub struct Histo2mri;

impl Tool for Histo2mri {
    fn id(&self) -> &'static str {
        "histo2mri"
    }

    fn label(&self) -> &'static str {
        LABEL
    }
    fn version(&self) -> &'static str {
        VERSION
    }
    fn pinned_image(&self) -> Option<&'static str> {
        Some(IMAGE)
    }
    /// PyTorch in the image is built for CUDA 12.9 (`torch 2.13.0+cu129`) with kernels
    /// from compute capability 7.5 (Turing, 2018) onward. A CUDA 12 program needs
    /// NVIDIA driver 525.60.13 or newer (tested with 535; Blackwell cards such as the
    /// RTX 50 series need 570.26 or newer):
    /// https://docs.nvidia.com/deploy/cuda-compatibility/
    fn min_cuda(&self) -> Option<&'static str> {
        Some(MIN_CUDA)
    }
    fn uses_gpu(&self) -> bool {
        false
    }
    fn gpu_optional(&self) -> bool {
        true
    }
    fn commands(&self) -> &'static [&'static str] {
        COMMANDS
    }

    fn validate(&self, spec: &Value, parts: &[ReceivedPart]) -> Result<ValidatedJob, SpecError> {
        let object = spec
            .as_object()
            .ok_or_else(|| SpecError::new("spec must be a JSON object"))?;
        for key in object.keys() {
            if !["tool", "command", "options"].contains(&key.as_str()) {
                return Err(SpecError::new(format!("unknown field '{key}'")));
            }
        }
        if spec["tool"] != "histo2mri" {
            return Err(SpecError::new("tool must be histo2mri"));
        }
        let command = spec["command"]
            .as_str()
            .filter(|command| COMMANDS.contains(command))
            .ok_or_else(|| SpecError::new("command must be register or preprocess-mri"))?;
        let preprocess_only = command == "preprocess-mri";
        let options = match object.get("options") {
            Some(Value::Object(options)) if preprocess_only => {
                if let Some(key) = options.keys().next() {
                    return Err(SpecError::new(format!(
                        "preprocess-mri takes no options; unknown option '{key}'"
                    )));
                }
                Map::new()
            }
            Some(Value::Object(options)) => validate_options(options)?,
            _ => return Err(SpecError::new("options must be an object")),
        };
        let cleanslide = options.get("cleanslide") == Some(&Value::Bool(true));
        let preprocess_mri = options.get("preprocessMri") == Some(&Value::Bool(true));

        let find = |name: &str| parts.iter().find(|part| part.name == name);
        let accepted: &[&str] = if preprocess_only {
            &["mri"]
        } else {
            &["mri", "mri_mask", "histo", "histo_mask"]
        };
        for part in parts {
            if !accepted.contains(&part.name.as_str()) {
                return Err(SpecError::new(format!("unexpected part '{}'", part.name)));
            }
        }
        let nifti_part = |name: &str| -> Result<String, SpecError> {
            let part =
                find(name).ok_or_else(|| SpecError::new(format!("part '{name}' is required")))?;
            if !nifti::has_nifti1_magic(&part.header) {
                return Err(SpecError::new(format!(
                    "part '{name}' is not a NIfTI-1 file"
                )));
            }
            Ok(part.file_name.clone())
        };
        let tiff_part = |name: &str| -> Result<String, SpecError> {
            let part =
                find(name).ok_or_else(|| SpecError::new(format!("part '{name}' is required")))?;
            if !tiff::has_tiff_magic(&part.header) {
                return Err(SpecError::new(format!(
                    "part '{name}' is not a TIFF or BigTIFF file"
                )));
            }
            Ok(part.file_name.clone())
        };
        if preprocess_only {
            let inputs = Inputs {
                mri: nifti_part("mri")?,
                mri_mask: None,
                histo: None,
                histo_mask: None,
            };
            return Ok(ValidatedJob {
                tool: "histo2mri".into(),
                command: command.into(),
                inputs: JobInputs::Histo2mri { histo2mri: inputs },
                options,
                warnings: vec![],
            });
        }
        let mri_mask = if preprocess_mri {
            if find("mri_mask").is_some() {
                return Err(SpecError::new(
                    "MRI preprocessing makes the brain mask; do not send 'mri_mask'",
                ));
            }
            None
        } else {
            Some(nifti_part("mri_mask").map_err(|error| {
                SpecError::new(format!("{error} (required unless options.preprocessMri)"))
            })?)
        };
        let histo_mask = if cleanslide {
            if find("histo_mask").is_some() {
                return Err(SpecError::new(
                    "cleanslide makes the tissue mask; do not send 'histo_mask'",
                ));
            }
            None
        } else {
            Some(tiff_part("histo_mask").map_err(|error| {
                SpecError::new(format!("{error} (required unless options.cleanslide)"))
            })?)
        };
        let inputs = Inputs {
            mri: nifti_part("mri")?,
            mri_mask,
            histo: Some(tiff_part("histo")?),
            histo_mask,
        };
        Ok(ValidatedJob {
            tool: "histo2mri".into(),
            command: command.into(),
            inputs: JobInputs::Histo2mri { histo2mri: inputs },
            options,
            warnings: vec![],
        })
    }

    fn parse_log_line(&self, job: &ValidatedJob, line: &str) -> LogUpdate {
        parse_log_line(Flow::of(job), line)
    }

    fn layout(&self) -> super::Layout<'_> {
        super::Layout::Files(self)
    }
}

impl super::FileTool for Histo2mri {
    fn part_format(&self, name: &str) -> PartFormat {
        if name == "histo" || name == "histo_mask" {
            PartFormat::Tiff
        } else {
            PartFormat::Nifti
        }
    }

    fn argv(&self, job: &ValidatedJob, paths: &ToolPaths) -> Vec<String> {
        let JobInputs::Histo2mri { histo2mri: inputs } = &job.inputs else {
            unreachable!("validated histo2mri inputs")
        };
        let input = |name: &str| ToolPaths::join(&paths.input_dir, name);
        let output = ToolPaths::join(&paths.output_dir, PREFIX);
        if job.command == "preprocess-mri" {
            return vec![
                "histo2mri".into(),
                "preprocess-mri".into(),
                "--mri".into(),
                input(&inputs.mri),
                "-o".into(),
                output,
                "--verbose".into(),
            ];
        }
        let options = &job.options;
        let mut argv: Vec<String> = vec![
            "histo2mri".into(),
            "register".into(),
            "--histo".into(),
            input(inputs.histo.as_deref().unwrap_or_default()),
        ];
        if let Some(mask) = &inputs.histo_mask {
            argv.extend(["--histo-mask".into(), input(mask)]);
        }
        argv.extend(["--mri".into(), input(&inputs.mri)]);
        if let Some(mask) = &inputs.mri_mask {
            argv.extend(["--mri-mask".into(), input(mask)]);
        }
        argv.extend([
            "-o".into(),
            output,
            "--orientation".into(),
            options["orientation"].as_str().unwrap_or_default().into(),
            "--histo-pixel-size".into(),
        ]);
        match &options["pixelSizeUm"] {
            Value::Array(values) => argv.extend(values.iter().map(number_text)),
            value => argv.push(number_text(value)),
        }
        argv.extend(["--rotation".into(), number_text(&options["rotation"])]);
        let flip = options["flip"].as_str().unwrap_or("none");
        if flip != "none" {
            argv.extend(["--flip".into(), flip.into()]);
        }
        if cleanslide(job) {
            argv.push("--cleanslide".into());
            if let Some(threshold) = options.get("backgroundThreshold") {
                let text = match threshold {
                    Value::String(text) => text.clone(),
                    value => number_text(value),
                };
                argv.extend(["--cleanslide-background-threshold".into(), text]);
            }
        }
        if preprocess_mri(job) {
            argv.push("--preprocess-mri".into());
        }
        if let Some(profile) = options.get("profile").and_then(Value::as_str) {
            argv.extend(["--profile".into(), profile.into()]);
        }
        if let Some(size) = options.get("ransacSampleSize") {
            argv.extend(["--ransac-sample-size".into(), number_text(size)]);
        }
        argv.extend(["--save-roi-qc".into(), "--verbose".into()]);
        argv
    }

    fn outputs(&self, job: &ValidatedJob) -> &'static [OutputSpec] {
        match Flow::of(job) {
            Flow::PreprocessMri => PREPROCESS_MRI_OUTPUTS,
            Flow::Register {
                cleanslide: false,
                preprocess_mri: false,
            } => OUTPUTS,
            Flow::Register {
                cleanslide: true,
                preprocess_mri: false,
            } => CLEANSLIDE_OUTPUTS,
            Flow::Register {
                cleanslide: false,
                preprocess_mri: true,
            } => PREPROCESS_OUTPUTS,
            Flow::Register {
                cleanslide: true,
                preprocess_mri: true,
            } => CLEANSLIDE_PREPROCESS_OUTPUTS,
        }
    }

    fn renamed_outputs(&self) -> &'static [(&'static str, &'static str)] {
        RENAMED
    }
}

/// Whether the validated job cleans the slide first.
pub fn cleanslide(job: &ValidatedJob) -> bool {
    job.options.get("cleanslide") == Some(&Value::Bool(true))
}

/// Whether the validated `register` job prepares the raw MRI first.
pub fn preprocess_mri(job: &ValidatedJob) -> bool {
    job.command == "register" && job.options.get("preprocessMri") == Some(&Value::Bool(true))
}

/// A validated number in its shortest round-trip form (`4`, `0.5`, `-90`).
fn number_text(value: &Value) -> String {
    if let Some(integer) = value.as_i64() {
        return integer.to_string();
    }
    let number = value.as_f64().unwrap_or(0.0);
    if number == 0.0 {
        "0".into()
    } else {
        format!("{number}")
    }
}

fn finite(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

/// Accepts JSON integers and integral floats.
fn integer(value: &Value) -> Option<i64> {
    if let Some(integer) = value.as_i64() {
        return Some(integer);
    }
    let number = finite(value)?;
    (number.fract() == 0.0 && number.abs() < 1e15).then_some(number as i64)
}

fn choice(
    options: &Map<String, Value>,
    key: &str,
    choices: &[&str],
) -> Result<Option<Value>, SpecError> {
    match options.get(key) {
        None => Ok(None),
        Some(Value::String(text)) if choices.contains(&text.as_str()) => {
            Ok(Some(Value::from(text.as_str())))
        }
        Some(_) => Err(SpecError::new(format!(
            "options.{key} must be one of {}",
            choices.join(", ")
        ))),
    }
}

fn pixel_size(value: &Value) -> Option<f64> {
    finite(value).filter(|size| *size > 0.0 && *size <= MAX_PIXEL_SIZE_UM)
}

/// Validates and normalizes the options; see the protocol document.
fn validate_options(options: &Map<String, Value>) -> Result<Map<String, Value>, SpecError> {
    for key in options.keys() {
        if !OPTION_KEYS.contains(&key.as_str()) {
            return Err(SpecError::new(format!("unknown option '{key}'")));
        }
    }
    let mut normalized = Map::new();
    let required = |key: &str| {
        options
            .get(key)
            .ok_or_else(|| SpecError::new(format!("options.{key} is required")))
    };
    required("orientation")?;
    normalized.insert(
        "orientation".into(),
        choice(options, "orientation", ORIENTATIONS)?.unwrap_or_default(),
    );

    let size_error = || {
        SpecError::new(format!(
            "options.pixelSizeUm must be a number or [x, y] of numbers in (0, {MAX_PIXEL_SIZE_UM}] µm"
        ))
    };
    let sizes: Vec<f64> = match required("pixelSizeUm")? {
        Value::Array(values) if values.len() == 2 => values
            .iter()
            .map(pixel_size)
            .collect::<Option<Vec<_>>>()
            .ok_or_else(size_error)?,
        value => vec![pixel_size(value).ok_or_else(size_error)?],
    };

    let rotation = finite(required("rotation")?)
        .filter(|rotation| (-360.0..=360.0).contains(rotation))
        .ok_or_else(|| {
            SpecError::new("options.rotation must be a number of degrees in [-360, 360]")
        })?;
    required("flip")?;
    let flip = choice(options, "flip", FLIPS)?.unwrap_or_default();

    let cleanslide = match options.get("cleanslide") {
        None => false,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => return Err(SpecError::new("options.cleanslide must be a boolean")),
    };
    if cleanslide && sizes.len() == 2 && sizes[0] != sizes[1] {
        return Err(SpecError::new(
            "cleanslide needs square pixels: options.pixelSizeUm must be one value",
        ));
    }
    let threshold = match options.get("backgroundThreshold") {
        None => None,
        Some(_) if !cleanslide => {
            return Err(SpecError::new(
                "options.backgroundThreshold only applies with options.cleanslide",
            ))
        }
        Some(Value::String(text)) if text == "auto" => Some(Value::from("auto")),
        Some(value) => Some(
            integer(value)
                .filter(|level| (0..=255).contains(level))
                .map(Value::from)
                .ok_or_else(|| {
                    SpecError::new(
                        "options.backgroundThreshold must be \"auto\" or an integer in [0, 255]",
                    )
                })?,
        ),
    };
    let preprocess_mri = match options.get("preprocessMri") {
        None => None,
        Some(Value::Bool(flag)) => Some(*flag),
        Some(_) => return Err(SpecError::new("options.preprocessMri must be a boolean")),
    };
    let profile = choice(options, "profile", PROFILES)?;
    let ransac = match options.get("ransacSampleSize") {
        None => None,
        Some(value) => {
            let (min, max) = RANSAC_SAMPLE_SIZE;
            Some(
                integer(value)
                    .filter(|size| (min..=max).contains(size))
                    .map(Value::from)
                    .ok_or_else(|| {
                        SpecError::new(format!(
                            "options.ransacSampleSize must be an integer in [{min}, {max}]"
                        ))
                    })?,
            )
        }
    };

    normalized.insert(
        "pixelSizeUm".into(),
        match sizes.as_slice() {
            [size] => Value::from(*size),
            _ => Value::from(sizes.clone()),
        },
    );
    normalized.insert("rotation".into(), Value::from(rotation));
    normalized.insert("flip".into(), flip);
    if options.contains_key("cleanslide") {
        normalized.insert("cleanslide".into(), Value::from(cleanslide));
    }
    if let Some(threshold) = threshold {
        normalized.insert("backgroundThreshold".into(), threshold);
    }
    if let Some(preprocess_mri) = preprocess_mri {
        normalized.insert("preprocessMri".into(), Value::from(preprocess_mri));
    }
    if let Some(profile) = profile {
        normalized.insert("profile".into(), profile);
    }
    if let Some(ransac) = ransac {
        normalized.insert("ransacSampleSize".into(), ransac);
    }
    Ok(normalized)
}

fn rank(level: LogLevel) -> u8 {
    match level {
        LogLevel::Info => 0,
        LogLevel::Warning => 1,
        LogLevel::Error => 2,
    }
}

/// The level and progress of one line; see "Progress mapping for
/// `histo2mri`" in the protocol document.
pub fn parse_log_line(flow: Flow, line: &str) -> LogUpdate {
    let (python_level, message) = split_python_log(line);
    let timestamped = message.len() != line.trim_end().len();
    let text = message.trim_start();
    let own = if text.starts_with("ERROR ")
        || text.starts_with("CRITICAL ")
        || text.starts_with("Traceback")
        || text.contains(" ... FAILED (")
        || (!timestamped
            && !message.starts_with(char::is_whitespace)
            && is_python_exception(message))
    {
        LogLevel::Error
    } else if text.starts_with("WARNING ") {
        LogLevel::Warning
    } else {
        LogLevel::Info
    };
    let level = if timestamped && rank(python_level) > rank(own) {
        python_level
    } else {
        own
    };
    let trimmed = text.trim_end();
    let stage = PREPROCESS_STAGES.iter().find(|(name, _)| {
        trimmed
            .strip_suffix(name)
            .is_some_and(|head| head.len() > 2 && head.ends_with(": "))
    });
    let progress = match flow {
        Flow::PreprocessMri => {
            if trimmed.ends_with(" ... RUNNING") {
                Some((0.01, "Preparing the MRI".to_string()))
            } else if text.contains(" ... DONE (") {
                Some((1.0, "Finished".to_string()))
            } else {
                stage.map(|(name, fraction)| (*fraction, capitalized(name)))
            }
        }
        Flow::Register {
            cleanslide,
            preprocess_mri,
        } => {
            let cleaned = if cleanslide { CLEANED_PROGRESS } else { 0.01 };
            let prepared = match (cleanslide, preprocess_mri) {
                (true, true) => CLEANED_PREPARED_PROGRESS,
                (false, true) => PREPARED_PROGRESS,
                _ => cleaned,
            };
            let base = if cleanslide || preprocess_mri {
                prepared
            } else {
                0.02
            };
            if trimmed.ends_with(" ... RUNNING") {
                let stage = if cleanslide {
                    "Cleaning with cleanslide"
                } else if preprocess_mri {
                    "Preparing the MRI"
                } else {
                    "Starting"
                };
                Some((0.01, stage.to_string()))
            } else if text.contains(" ... cleaned with cleanslide") {
                let next = if preprocess_mri {
                    "Preparing the MRI"
                } else {
                    "Cleaned with cleanslide"
                };
                Some((CLEANED_PROGRESS, next.to_string()))
            } else if text.contains(" ... prepared the MRI") {
                Some((prepared, "Prepared the MRI".to_string()))
            } else if text.contains(" ... DONE (") {
                Some((1.0, "Finished".to_string()))
            } else if let Some((name, fraction)) = stage.filter(|_| preprocess_mri) {
                Some((cleaned + (prepared - cleaned) * fraction, capitalized(name)))
            } else {
                step(text).map(|(k, n, name)| {
                    let fraction = base + (0.97 - base) * (k - 1) as f64 / n as f64;
                    (fraction, name.to_string())
                })
            }
        }
    };
    LogUpdate { level, progress }
}

fn capitalized(text: &str) -> String {
    let mut chars = text.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

/// `[k/N] name` with `1 <= k <= N`.
fn step(text: &str) -> Option<(u64, u64, &str)> {
    let rest = text.strip_prefix('[')?;
    let (counts, name) = rest.split_once("] ")?;
    let (k, n) = counts.split_once('/')?;
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(k) || !digits(n) {
        return None;
    }
    let (k, n): (u64, u64) = (k.parse().ok()?, n.parse().ok()?);
    let name = name.trim();
    (k >= 1 && k <= n && !name.is_empty()).then_some((k, n, name))
}

fn is_python_exception(line: &str) -> bool {
    let name = line.split_once(':').map_or(line, |(head, _)| head);
    let valid = |s: &str| {
        let mut chars = s.chars();
        chars
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
            && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
    };
    let mut parts = name.split('.');
    let Some(first) = parts.next() else {
        return false;
    };
    if !valid(first) {
        return false;
    }
    let mut last = None;
    for part in parts {
        if !valid(part) {
            return false;
        }
        last = Some(part);
    }
    match last {
        Some(tail) => tail.starts_with(|c: char| c.is_ascii_uppercase()),
        None => {
            first == "Exception"
                || ["Error", "Exception", "Interrupt", "Exit"]
                    .iter()
                    .any(|suffix| first.len() > suffix.len() && first.ends_with(suffix))
        }
    }
}

#[cfg(test)]
mod tests;
