// Shared CLI shell helpers for native SynthSeg and SynthSR executables.
use crate::nifti::gzip;
use sha2::Digest;
use std::{
    fs,
    path::{Path, PathBuf},
    process::exit,
    time::Instant,
};

/// Lowercase hex SHA-256 digest of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", sha2::Sha256::digest(bytes))
}

/// Verifies an embedded model file listed as `assets[0]` in `manifest_rel` (relative to
/// `CARGO_MANIFEST_DIR`) against its pinned byte length and SHA-256, then emits
/// `cargo:rerun-if-changed` and `cargo:rustc-env={env_prefix}_MODEL_PATH` /
/// `{env_prefix}_MODEL_SHA256`. Shared by `exes/synthseg/build.rs` and `exes/synthsr/build.rs`.
pub fn verify_embedded_model(manifest_rel: &str, env_prefix: &str) {
    let dir = std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR");
    let manifest_path = Path::new(&dir).join(manifest_rel);
    let manifest: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(&manifest_path)
            .unwrap_or_else(|e| panic!("cannot read {}: {e}", manifest_path.display())),
    )
    .expect("valid model manifest JSON");
    let asset = &manifest["assets"][0];
    let path = Path::new(&dir)
        .join("models")
        .join(asset["filename"].as_str().expect("asset filename"));
    println!("cargo:rerun-if-changed={}", path.display());
    println!("cargo:rerun-if-changed={manifest_rel}");
    let bytes = fs::read(&path)
        .unwrap_or_else(|_| panic!("missing {}; run `make check-model`", path.display()));
    let hash = sha256_hex(&bytes);
    assert_eq!(
        bytes.len() as u64,
        asset["bytes"].as_u64().expect("asset bytes"),
        "model size mismatch"
    );
    assert_eq!(
        hash,
        asset["sha256"].as_str().expect("asset sha256"),
        "model sha256 mismatch"
    );
    println!("cargo:rustc-env={env_prefix}_MODEL_PATH={}", path.display());
    println!("cargo:rustc-env={env_prefix}_MODEL_SHA256={hash}");
}

/// Parses `--threads N`, requiring a positive integer.
pub fn parse_positive_threads(value: Option<String>) -> Result<usize, String> {
    value
        .and_then(|s| s.parse().ok())
        .filter(|&n| n > 0)
        .ok_or_else(|| "Threads must be a positive integer.".into())
}

/// Parses `--device DEV`, validating membership in `devices`.
pub fn parse_device(value: Option<&str>, devices: &[&str]) -> Result<String, String> {
    match value {
        Some(d) if devices.contains(&d) => Ok(d.into()),
        _ => Err(format!("Device must be one of {}.", devices.join(", "))),
    }
}

/// Strips a Windows extended-length verbatim prefix (`\\?\`) from a canonicalized path.
pub fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    let s = path.to_string_lossy();
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        path
    }
}

/// Prints the standard `--self-check` build/model/runtime header line block.
pub fn print_self_check_header(
    app: &str,
    version: &str,
    model_file: &str,
    model_sha256: &str,
    model_bytes: usize,
    ort_version: &str,
    default_device: &str,
) {
    println!(
        "{app} {version}\ntarget: {}-{}\nmodel: {model_file} sha256 {model_sha256} ({model_bytes} bytes)\nonnxruntime: {ort_version}\ndefault device: {default_device}",
        std::env::consts::ARCH,
        std::env::consts::OS,
    );
}

/// Default CPU thread count: `SLURM_CPUS_PER_TASK` when positive, else all available cores.
pub fn default_threads() -> usize {
    std::env::var("SLURM_CPUS_PER_TASK")
        .ok()
        .and_then(|s| s.parse().ok())
        .filter(|&n| n > 0)
        .unwrap_or_else(|| std::thread::available_parallelism().map_or(1, |n| n.get()))
}

/// Strips a trailing `.nii.gz` or `.nii` extension (ASCII case-insensitive), returning the stem.
pub fn strip_nii(p: &Path) -> Option<String> {
    let s = p.to_str()?;
    let lower = s.to_ascii_lowercase();
    [".nii.gz", ".nii"]
        .iter()
        .find(|e| lower.ends_with(*e))
        .map(|e| s[..s.len() - e.len()].to_string())
}

/// Default output path derived from `input` and a suffix such as `_synthseg.nii.gz`.
pub fn default_output(input: &Path, suffix: &str) -> PathBuf {
    PathBuf::from(strip_nii(input).unwrap_or_else(|| input.to_string_lossy().into_owned()) + suffix)
}

pub fn same_file(a: &Path, canonical: &Path) -> bool {
    fs::canonicalize(a).ok().as_deref() == Some(canonical)
}

/// Rejects any destination that aliases the input file or already exists without `--force`.
pub fn check_output_paths<'a>(
    paths: impl IntoIterator<Item = &'a Path>,
    input: &Path,
    force: bool,
) -> Result<(), String> {
    for path in paths {
        if same_file(path, input) {
            return Err("Output must not overwrite the input image.".into());
        }
        if path.exists() && !force {
            return Err(format!(
                "Output already exists: {}. Use --force to replace results.",
                path.display()
            ));
        }
    }
    Ok(())
}

/// Returns `true` when `path` ends with `.gz` (ASCII case-insensitive).
pub fn is_gzip_path(path: &Path) -> bool {
    path.to_string_lossy().to_ascii_lowercase().ends_with(".gz")
}

/// Gzip-compresses a NIfTI buffer when `output` ends with `.gz`.
pub fn encode_nifti(output: &Path, image: Vec<u8>) -> Result<Vec<u8>, String> {
    if is_gzip_path(output) {
        gzip(&image)
    } else {
        Ok(image)
    }
}

/// Probes each device in a child process (`--probe <device>`) so an aborting provider cannot take
/// the report down. Prints `<device>: ok|FAILED ...` and returns exit status `0` iff `cpu` passes.
pub fn self_check_devices(devices: &[&str]) -> i32 {
    let exe = std::env::current_exe().expect("current executable");
    let mut cpu_ok = false;
    for device in devices {
        let out = std::process::Command::new(&exe)
            .args(["--probe", device])
            .output();
        let status = match out {
            Ok(o) if o.status.success() => "ok".to_string(),
            Ok(o) => format!(
                "FAILED {}",
                String::from_utf8_lossy(&o.stderr)
                    .trim()
                    .lines()
                    .last()
                    .unwrap_or("aborted")
            ),
            Err(e) => format!("FAILED {e}"),
        };
        cpu_ok |= *device == "cpu" && status == "ok";
        println!("{device}: {status}");
    }
    if cpu_ok {
        0
    } else {
        1
    }
}

/// Handles `--probe <device>` inside the child process spawned by `self_check_devices`.
pub fn probe_device(
    device: &str,
    devices: &[&str],
    init: impl FnOnce(&str) -> Result<(), String>,
) -> ! {
    if !devices.contains(&device) {
        eprintln!("unknown device {device}");
        exit(2)
    }
    match init(device) {
        Ok(()) => exit(0),
        Err(e) => {
            eprintln!("{e}");
            exit(1)
        }
    }
}

/// Stage-by-stage wall-clock timer for JSON provenance sidecars.
pub struct Timings {
    started: Instant,
    previous: Instant,
    map: serde_json::Map<String, serde_json::Value>,
}

impl Timings {
    pub fn new() -> Self {
        let now = Instant::now();
        Self {
            started: now,
            previous: now,
            map: serde_json::Map::new(),
        }
    }

    pub fn mark(&mut self, name: &str) {
        let now = Instant::now();
        self.map.insert(
            name.into(),
            now.duration_since(self.previous).as_secs_f64().into(),
        );
        self.previous = now;
    }

    pub fn elapsed_secs(&self) -> f64 {
        self.started.elapsed().as_secs_f64()
    }

    pub fn into_map(self) -> serde_json::Map<String, serde_json::Value> {
        self.map
    }
}

impl Default for Timings {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nifti::decompress;

    #[test]
    fn strip_nii_and_default_output_handle_case_and_plain_names() {
        assert_eq!(
            strip_nii(Path::new("/a/b/sub.nii.gz")).as_deref(),
            Some("/a/b/sub")
        );
        assert_eq!(strip_nii(Path::new("SCAN.NII.GZ")).as_deref(), Some("SCAN"));
        assert_eq!(strip_nii(Path::new("scan.nii")).as_deref(), Some("scan"));
        assert_eq!(strip_nii(Path::new("scan.mgz")), None);
        assert_eq!(
            default_output(Path::new("/tmp/t1.nii.gz"), "_synthseg.nii.gz"),
            PathBuf::from("/tmp/t1_synthseg.nii.gz")
        );
    }

    #[test]
    fn encode_nifti_compresses_only_gz_paths() {
        let raw = b"hello nifti".to_vec();
        assert_eq!(
            encode_nifti(Path::new("out.nii"), raw.clone()).unwrap(),
            raw
        );
        let gz = encode_nifti(Path::new("OUT.NII.GZ"), raw.clone()).unwrap();
        assert!(gz.starts_with(&[0x1f, 0x8b]));
        assert_eq!(decompress(&gz, None, "").unwrap().as_ref(), raw.as_slice());
    }

    #[test]
    fn check_output_paths_blocks_overwrite_and_input_aliasing() {
        let dir = std::env::temp_dir().join(format!("synth-common-cli-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let input = dir.join("in.nii.gz");
        let existing = dir.join("existing.nii.gz");
        let fresh = dir.join("fresh.nii.gz");
        fs::write(&input, b"a").unwrap();
        fs::write(&existing, b"b").unwrap();
        let canonical = fs::canonicalize(&input).unwrap();

        assert!(check_output_paths([input.as_path()], &canonical, true)
            .err()
            .unwrap()
            .contains("overwrite the input"));
        assert!(check_output_paths([existing.as_path()], &canonical, false)
            .err()
            .unwrap()
            .contains("--force"));
        assert!(check_output_paths([existing.as_path()], &canonical, true).is_ok());
        assert!(check_output_paths([fresh.as_path()], &canonical, false).is_ok());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn timings_records_marked_stages() {
        let mut t = Timings::new();
        t.mark("read");
        t.mark("preprocess");
        assert!(t.elapsed_secs() >= 0.0);
        let map = t.into_map();
        assert!(map.contains_key("read"));
        assert!(map.contains_key("preprocess"));
    }
}
