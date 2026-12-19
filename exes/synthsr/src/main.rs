// synthsr: SynthSR v2 with ONNX Runtime, embedded model, no run-time dependencies.
#[cfg(target_os = "macos")]
mod metal;
mod nifti;
mod volume;

use neurodesk_native_publish::publish;
use neurodesk_synth_common::cli::{
    check_output_paths, default_output, default_threads, encode_nifti, probe_device,
    self_check_devices, strip_nii, Timings,
};
use ort::session::{builder::GraphOptimizationLevel, Session};
use ort::value::Tensor;
use sha2::Digest;
use std::{fs, path::PathBuf, process::exit};

const MODEL: &[u8] = include_bytes!(env!("SYNTHSR_MODEL_PATH"));
const MODEL_SHA256: &str = env!("SYNTHSR_MODEL_SHA256");
const MODEL_NAME: &str = "synthsr_v20_230130";
const VERSION: &str = env!("CARGO_PKG_VERSION");
const HELP: &str = "synthsr VERSION — SynthSR v2 brain image synthesis (ONNX Runtime, CPU)

Model: MODEL_NAME (general model, January 2023, version 2)
Cite: Iglesias et al. (2023). SynthSR: A public AI tool to turn heterogeneous clinical brain scans into high-resolution T1-weighted images for 3D morphometry. Science Advances 9(5):eadd3607. PMID: 36724222.

Usage:
  synthsr INPUT.nii[.gz] [OUTPUT.nii[.gz]] [options]

Options:
  --threads N     CPU threads (default: SLURM_CPUS_PER_TASK, or all cores)
  --device DEV    cpu, webgpu (ORT WebGPU EP) or metal (native, macOS); default DEFAULT
  --ct            Input is CT in Hounsfield units
  --no-flip       Disable left–right averaging (default: enabled)
  --no-sharpen    Disable sharpening (default: enabled)
  --force         Replace existing output and JSON sidecar
  --quiet         Suppress progress messages
  --self-check    Report build, model checksum and runtime, then exit
  --help, -h      Show this help
  --version, -v   Print the version

Output defaults to INPUT_synthsr.nii.gz. A JSON sidecar records settings,
model checksum, geometry and timings. Synthetic images can alter lesions;
no skull stripping or spatial normalization is performed.
";

struct Args {
    input: PathBuf,
    output: Option<PathBuf>,
    report_path: Option<PathBuf>,
    threads: usize,
    ct: bool,
    flip: bool,
    sharpen: bool,
    force: bool,
    quiet: bool,
    device: String,
}

// Native Metal runs the webapp's blocked FP32 kernels: 2.6x faster than CPU on an M4 Pro.
// ORT's WebGPU EP is 4-5x slower than CPU with ORT 1.28's Conv3D kernel, so it stays opt-in.
const DEFAULT_DEVICE: &str = if cfg!(target_os = "macos") {
    "metal"
} else {
    "cpu"
};

fn parse_args() -> Result<Args, String> {
    let mut a = Args {
        input: PathBuf::new(),
        output: None,
        report_path: None,
        threads: default_threads(),
        ct: false,
        flip: true,
        sharpen: true,
        force: false,
        quiet: false,
        device: DEFAULT_DEVICE.into(),
    };
    let mut positional = Vec::new();
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--help" | "-h" => {
                print!(
                    "{}",
                    HELP.replace("VERSION", VERSION)
                        .replace("MODEL_NAME", MODEL_NAME)
                        .replace("DEFAULT", DEFAULT_DEVICE)
                );
                exit(0);
            }
            "--version" | "-v" => {
                println!("{VERSION}");
                exit(0);
            }
            "--self-check" => self_check(),
            "--probe" => probe(&it.next().unwrap_or_default()),
            "--ct" => a.ct = true,
            "--no-flip" => a.flip = false,
            "--no-sharpen" => a.sharpen = false,
            "--force" => a.force = true,
            "--quiet" => a.quiet = true,
            "--threads" => {
                a.threads = it
                    .next()
                    .and_then(|s| s.parse().ok())
                    .filter(|&n| n > 0)
                    .ok_or("Threads must be a positive integer.")?
            }
            "--device" => {
                a.device = match it.next().as_deref() {
                    Some(d) if DEVICES.contains(&d) => d.into(),
                    _ => return Err(format!("Device must be one of {}.", DEVICES.join(", "))),
                }
            }
            "--report" => {
                a.report_path = Some(PathBuf::from(
                    it.next().ok_or("--report requires a file path.")?,
                ));
            }
            s if s.starts_with('-') => return Err(format!("Unknown option {s}. See --help.")),
            _ => positional.push(PathBuf::from(arg)),
        }
    }
    match positional.len() {
        0 => return Err("An input NIfTI path is required. See --help.".into()),
        1 | 2 => {}
        _ => return Err("Too many arguments. See --help.".into()),
    }
    a.input = positional.remove(0);
    a.output = positional.pop();
    Ok(a)
}

fn ort_version() -> String {
    // ort::info() looks like "ORT Build Info: git-branch=rel-1.28.0, git-commit-id=..."
    ort::info()
        .split("git-branch=rel-")
        .nth(1)
        .and_then(|s| s.split(',').next())
        .map(String::from)
        .unwrap_or_else(|| format!("1.{}", ort::MINOR_VERSION))
}

const DEVICES: &[&str] = if cfg!(target_os = "macos") {
    &["cpu", "webgpu", "metal"]
} else {
    &["cpu", "webgpu"]
};

// One backend per device. Adding a device means adding a variant here and in DEVICES.
enum Net {
    Ort(Session),
    #[cfg(target_os = "macos")]
    Metal(metal::Session),
}

impl Net {
    fn run(&mut self, input: &[f32], dims: &[usize; 3]) -> Result<Vec<f32>, String> {
        let mut data = match self {
            Net::Ort(session) => ort_run(session, input, dims)?,
            #[cfg(target_os = "macos")]
            Net::Metal(session) => session.run(input)?,
        };
        for v in &mut data {
            if !v.is_finite() {
                return Err("Inference produced non-finite output.".into());
            }
            *v = (255.0 * *v as f64).clamp(0.0, 128.0) as f32;
        }
        Ok(data)
    }
}

fn create_session(threads: usize, device: &str, dims: [usize; 3]) -> Result<Net, String> {
    #[cfg(target_os = "macos")]
    if device == "metal" {
        return metal::Session::new(MODEL, dims).map(Net::Metal);
    }
    let _ = dims;
    ort_session(threads, device).map(Net::Ort)
}

// A requested provider must register (error_on_failure) and hold the whole graph
// (no CPU fallback), so a run never silently degrades to a different device.
fn ort_session(threads: usize, device: &str) -> Result<Session, String> {
    (|| {
        let mut b = Session::builder()?
            .with_optimization_level(GraphOptimizationLevel::Level3)?
            .with_intra_threads(threads)?
            .with_inter_threads(1)?;
        if device == "webgpu" {
            b = b
                .with_execution_providers([ort::ep::WebGPU::default().build().error_on_failure()])?
                .with_disable_cpu_fallback()?;
        }
        b.commit_from_memory(MODEL)
    })()
    .map_err(|e: ort::Error| format!("Cannot initialize ONNX Runtime ({device}): {e}"))
}

// Each device is probed in a child process: a provider that aborts (an uncaught
// C++ exception in ORT, a missing GPU) must not take the report down with it.
// Exit status follows the CPU baseline only; accelerators are reported, not required.
fn self_check() -> ! {
    println!(
        "synthsr {VERSION}\ntarget: {}-{}\nmodel: synthsr-v2.onnx sha256 {MODEL_SHA256} ({} bytes)\nonnxruntime: {}\ndefault device: {DEFAULT_DEVICE}",
        std::env::consts::ARCH,
        std::env::consts::OS,
        MODEL.len(),
        ort_version()
    );
    exit(self_check_devices(DEVICES))
}

fn probe(device: &str) -> ! {
    probe_device(device, DEVICES, |d| {
        create_session(1, d, [32, 32, 32]).map(|_| ())
    })
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", sha2::Sha256::digest(bytes))
}

fn ort_run(session: &mut Session, input: &[f32], dims: &[usize; 3]) -> Result<Vec<f32>, String> {
    let shape = [1, 1, dims[0], dims[1], dims[2]];
    let name = session.inputs()[0].name().to_string();
    let tensor = Tensor::from_array((shape, input.to_vec())).map_err(|e| e.to_string())?;
    let outputs = session
        .run(ort::inputs![name.as_str() => tensor])
        .map_err(|e| format!("Inference failed: {e}"))?;
    let (out_shape, data) = outputs[0]
        .try_extract_tensor::<f32>()
        .map_err(|e| e.to_string())?;
    if out_shape.iter().map(|&d| d as usize).collect::<Vec<_>>() != shape {
        return Err("Model output shape does not match the SynthSR contract.".into());
    }
    Ok(data.to_vec())
}

fn run(a: &Args) -> Result<(), String> {
    let input = fs::canonicalize(&a.input)
        .map_err(|e| format!("Cannot read {}: {e}", a.input.display()))?;
    let output = match &a.output {
        Some(o) => o.clone(),
        None => default_output(&input, "_synthsr.nii.gz"),
    };
    let stem = strip_nii(&output).ok_or("Output must end with .nii or .nii.gz.")?;
    let report = PathBuf::from(stem + ".json");
    let mut check_targets = vec![output.as_path(), report.as_path()];
    if let Some(ref scanner_report) = a.report_path {
        if scanner_report == &report || scanner_report == &output {
            return Err(format!(
                "--report path {} must not collide with output or provenance sidecar",
                scanner_report.display()
            ));
        }
        check_targets.push(scanner_report.as_path());
    }
    check_output_paths(check_targets, &input, a.force)?;
    let progress = |m: &str| {
        if !a.quiet {
            eprintln!("{m}")
        }
    };
    let mut timings = Timings::new();

    progress("Reading NIfTI…");
    let bytes = fs::read(&input).map_err(|e| e.to_string())?;
    let vol = nifti::read(&bytes)?;
    timings.mark("read");
    progress("Resampling to 1 mm and preparing intensities…");
    let prep = volume::prepare(&vol, a.ct)?;
    timings.mark("preprocess");
    progress(&format!(
        "Prepared {} × {} × {} voxels",
        prep.padded[0], prep.padded[1], prep.padded[2]
    ));
    timings.mark("model");
    progress("Initializing inference…");
    let mut session = create_session(a.threads, &a.device, prep.padded)?;
    timings.mark("initialize");
    progress("Synthesizing volume… this can take several minutes");
    let mut result = session.run(&prep.input, &prep.padded)?;
    if a.flip {
        progress("Synthesizing flipped image…");
        let flipped = session.run(&volume::flip_input(&prep.input, &prep.padded), &prep.padded)?;
        let (d0, slab) = (prep.padded[0], prep.padded[1] * prep.padded[2]);
        for x in 0..d0 {
            for i in 0..slab {
                result[x * slab + i] = (0.5
                    * (result[x * slab + i] as f64 + flipped[(d0 - 1 - x) * slab + i] as f64))
                    as f32;
            }
        }
    }
    timings.mark("inference");
    drop(session);
    timings.mark("release");
    progress("Restoring orientation and saving synthetic T1…");
    let out = volume::finish(&result, &prep, a.sharpen);
    let image = encode_nifti(&output, nifti::write(&out))?;
    timings.mark("postprocess");

    let exe_hash = std::env::current_exe()
        .and_then(fs::read)
        .map(|b| sha256_hex(&b))
        .unwrap_or_default();
    let provenance = serde_json::json!({
        "package": "synthsr", "version": VERSION, "model": MODEL_NAME, "modelSha256": MODEL_SHA256,
        "app": format!("synthsr {VERSION}"), "executableSha256": exe_hash, "onnxRuntime": ort_version(),
        "executionProvider": a.device, "target": format!("{}-{}", std::env::consts::ARCH, std::env::consts::OS),
        "threads": a.threads, "ct": a.ct, "tiled": false, "flip": a.flip, "sharpen": a.sharpen, "backend": a.device,
        "inputShape": vol.dims, "outputShape": out.dims, "outputAffine": out.affine, "spacingMm": [1, 1, 1],
        "seconds": timings.elapsed_secs(), "timings": timings.into_map(), "synthetic": true,
        "input": input, "output": output,
    });
    publish(
        &[
            (&output, image),
            (
                &report,
                (serde_json::to_string_pretty(&provenance).unwrap() + "\n").into_bytes(),
            ),
        ],
        a.force,
    )?;
    if let Some(ref scanner_report) = a.report_path {
        let abs_output = fs::canonicalize(&output)
            .map(|p| {
                let s = p.to_string_lossy();
                if let Some(stripped) = s.strip_prefix(r"\\?\") {
                    PathBuf::from(stripped)
                } else {
                    p
                }
            })
            .unwrap_or_else(|_| output.clone());
        let payload = serde_json::json!({
            "schemaVersion": 1,
            "app": "synthsr",
            "operation": "synthesize",
            "artifacts": [
                { "role": "synthetic", "path": abs_output }
            ],
            "metrics": provenance,
        });
        fs::write(
            scanner_report,
            serde_json::to_string_pretty(&payload).unwrap() + "\n",
        )
        .map_err(|e| format!("failed to write --report {}: {e}", scanner_report.display()))?;
    }
    progress(&format!("Wrote {}", output.display()));
    Ok(())
}

fn main() {
    let a = parse_args().unwrap_or_else(|e| {
        eprintln!("synthsr: {e}");
        exit(2)
    });
    if let Err(e) = run(&a) {
        eprintln!("synthsr: {e}");
        exit(1);
    }
}
