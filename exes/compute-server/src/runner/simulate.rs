//! The simulated tool: averages the input stacks that share the first
//! stack's dimensions and writes a float32 NIfTI-1 volume, `result.json`
//! and the stage log lines of the nesvor progress table.

use std::fs::File;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use super::{shell_join, RunContext, RunFuture, RunOutcome, RunRequest, Runner, RunnerEvent};
use crate::config::RunnerKind;
use crate::tools::nesvor::DEFAULT_ITERATIONS;
use crate::tools::nifti::{self, Header, HEADER_LEN};
use crate::tools::ToolPaths;

/// Pause between simulated stages so that cancellation can be exercised.
pub const STAGE_DELAY: Duration = Duration::from_millis(50);

/// The placeholder runner. Project tools simulate themselves and see the
/// data roots.
#[derive(Debug, Clone, Default)]
pub struct SimulateRunner {
    /// The server's data roots.
    pub data_roots: Vec<crate::roots::DataRoot>,
}

impl Runner for SimulateRunner {
    fn kind(&self) -> RunnerKind {
        RunnerKind::Simulate
    }

    fn paths(&self, _job_dir: &Path) -> ToolPaths {
        ToolPaths::container()
    }

    fn run(&self, request: RunRequest, context: RunContext) -> RunFuture {
        let data_roots = self.data_roots.clone();
        Box::pin(async move {
            if let Err(error) = context.status.report(RunnerEvent::Running { state: None }) {
                tracing::error!(%error, "could not persist the running state");
            }
            if request.project.is_some() {
                return simulate_project(request, context, data_roots).await;
            }
            simulate(request, context.lines, context.cancel).await
        })
    }
}

/// The simulated `histo2mri register` and `histo2mri preprocess-mri`:
/// histo2mri's console lines, one per stage delay, then a synthetic transform
/// grid that matches the registration MRI and, when the MRI is prepared, a
/// placeholder prepared T1w (the raw MRI), brain mask (its nonzero voxels),
/// sidecar and QC figure (protocol: "The simulated `histo2mri` tool").
async fn simulate_histo2mri(
    request: RunRequest,
    sink: &super::LineSink,
    cancel: CancellationToken,
) -> io::Result<RunOutcome> {
    use crate::tools::histo2mri::{self, grid, Flow, PREFIX, PREPROCESS_STAGES, STEPS};
    let log = |level: &str, message: String| {
        let _ = sink.send(log_line(level, &message));
    };
    let flow = Flow::of(&request.job);
    let warning = if flow == Flow::PreprocessMri {
        "SIMULATED histo2mri: no MRI preprocessing was performed; the prepared T1w is the raw MRI and the brain mask its nonzero voxels"
    } else {
        "SIMULATED histo2mri: no registration was performed; the transform grid is a synthetic placeholder"
    };
    log("WARNING", warning.into());
    let mut lines = vec![format!("{PREFIX} ... RUNNING")];
    match flow {
        Flow::PreprocessMri => lines.extend(
            PREPROCESS_STAGES
                .iter()
                .map(|(stage, _)| format!("    {PREFIX}: {stage}")),
        ),
        Flow::Register {
            cleanslide,
            preprocess_mri,
        } => {
            if cleanslide {
                lines.push(format!("{PREFIX} ... cleaned with cleanslide (simulated)"));
            }
            if preprocess_mri {
                lines.push(format!(
                    "{PREFIX} ... prepared the MRI (QC: /job/out/{PREFIX}_qc_00_mri_preproc.png)"
                ));
            }
            lines.extend(
                STEPS
                    .iter()
                    .enumerate()
                    .map(|(index, step)| format!("[{}/{}] {step}", index + 1, STEPS.len())),
            );
        }
    }
    for line in lines {
        if cancel.is_cancelled() {
            return Ok(RunOutcome::Cancelled);
        }
        log("INFO", line);
        tokio::select! {
            _ = tokio::time::sleep(STAGE_DELAY) => {},
            _ = cancel.cancelled() => return Ok(RunOutcome::Cancelled),
        }
    }
    let job_dir = request.job_dir.clone();
    let job = request.job.clone();
    let written = tokio::task::spawn_blocking(move || {
        use crate::tools::FileTool;
        // One grey pixel, matching the reference server's placeholder.
        const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\0\0\0\0:~\x9bU\
            \0\0\0\nIDATx\x9cc\xa8\x07\0\0\x81\0\x80\xd3\x94SJ\0\0\0\0IEND\xaeB\x60\x82";
        let out = job_dir.join("out");
        if flow == Flow::PreprocessMri || histo2mri::preprocess_mri(&job) {
            let crate::tools::JobInputs::Histo2mri { histo2mri: inputs } = &job.inputs else {
                return Err(io::Error::other("not a histo2mri job"));
            };
            write_prepared_mri(&job_dir.join("in").join(&inputs.mri), &out, PREFIX)
                .map_err(io::Error::other)?;
        }
        if flow != Flow::PreprocessMri {
            grid::write_synthetic(&job_dir, &job)?;
        }
        for output in histo2mri::Histo2mri.outputs(&job) {
            if output.content_type == "image/png" {
                std::fs::write(out.join(format!("{PREFIX}_{}", output.name)), PNG)?;
            }
        }
        Ok::<_, io::Error>(())
    })
    .await
    .map_err(|error| io::Error::other(error.to_string()))?;
    if let Err(error) = written {
        log("ERROR", format!("{PREFIX} ... FAILED (simulated: {error})"));
        return Ok(RunOutcome::Exited(1));
    }
    log("INFO", format!("{PREFIX} ... DONE (simulated)"));
    Ok(RunOutcome::Exited(0))
}

/// Writes the placeholder `PREFIX_T1w.nii.gz` (the raw MRI, gzipped),
/// `PREFIX_desc-brain_mask.nii.gz` (uint8, 1 where the raw MRI is nonzero, same
/// geometry) and `PREFIX_T1w.json` (the sidecar fields of `histo2mri preprocess-mri`).
pub fn write_prepared_mri(raw: &Path, out: &Path, prefix: &str) -> Result<(), String> {
    let volume = load_volume(raw)?;
    let mut bytes = Vec::new();
    File::open(raw)
        .and_then(|mut file| file.read_to_end(&mut bytes))
        .map_err(|error| error.to_string())?;
    let t1w = out.join(format!("{prefix}_T1w.nii.gz"));
    if nifti::is_gzip(&bytes) {
        std::fs::write(&t1w, &bytes).map_err(|error| error.to_string())?;
    } else {
        let mut encoder = GzEncoder::new(
            File::create(&t1w).map_err(|error| error.to_string())?,
            Compression::fast(),
        );
        encoder
            .write_all(&bytes)
            .and_then(|_| encoder.finish().map(|_| ()))
            .map_err(|error| error.to_string())?;
    }

    let little_endian = volume.header.little_endian;
    let mut header = volume.header_bytes.clone();
    header.resize(HEADER_LEN, 0);
    let i16_bytes = |value: i16| {
        if little_endian {
            value.to_le_bytes()
        } else {
            value.to_be_bytes()
        }
    };
    let f32_bytes = |value: f32| {
        if little_endian {
            value.to_le_bytes()
        } else {
            value.to_be_bytes()
        }
    };
    header[70..72].copy_from_slice(&i16_bytes(2));
    header[72..74].copy_from_slice(&i16_bytes(8));
    header[108..112].copy_from_slice(&f32_bytes(HEADER_LEN as f32));
    header[112..116].copy_from_slice(&f32_bytes(1.0));
    header[116..120].copy_from_slice(&f32_bytes(0.0));
    for byte in &mut header[348..HEADER_LEN] {
        *byte = 0;
    }
    let mask: Vec<u8> = volume
        .voxels
        .iter()
        .map(|voxel| u8::from(*voxel != 0.0 && voxel.is_finite()))
        .collect();
    let mut encoder = GzEncoder::new(
        File::create(out.join(format!("{prefix}_desc-brain_mask.nii.gz")))
            .map_err(|error| error.to_string())?,
        Compression::fast(),
    );
    encoder
        .write_all(&header)
        .and_then(|_| encoder.write_all(&mask))
        .and_then(|_| encoder.finish().map(|_| ()))
        .map_err(|error| error.to_string())?;

    let pixdim = |index: usize| {
        let offset = 76 + index * 4;
        let raw = [
            header[offset],
            header[offset + 1],
            header[offset + 2],
            header[offset + 3],
        ];
        let value = if little_endian {
            f32::from_le_bytes(raw)
        } else {
            f32::from_be_bytes(raw)
        };
        f64::from(value.abs())
    };
    let size: Vec<i64> = (1..=3)
        .map(|axis| i64::from(volume.header.dim[axis].max(1)))
        .collect();
    let spacing: Vec<f64> = (1..=3).map(pixdim).collect();
    let voxel_mm3: f64 = spacing.iter().product();
    let count = mask.iter().filter(|value| **value != 0).count() as f64;
    let cm3 = (count * voxel_mm3 / 1000.0 * 1000.0).round() / 1000.0;
    let sidecar = json!({
        "SkullStripped": true,
        "Sources": [format!("/job/in/{}", raw.file_name().and_then(|name| name.to_str()).unwrap_or("mri.nii.gz"))],
        "GeneratedBy": [{
            "Name": "histo2mri",
            "Version": crate::tools::histo2mri::VERSION,
            "Description": "histo2mri preprocess-mri (SIMULATED placeholder)"
        }],
        "Simulated": true,
        "Measurements": {
            "raw_size": size,
            "raw_spacing_mm": spacing,
            "crop_index_xyz": [0, 0, 0],
            "crop_size_xyz": size,
            "resampled_isotropic": false,
            "final_size": size,
            "final_spacing_mm": spacing,
            "brain_mask_cm3": cm3,
            "n4_sec": 0.0,
            "synthseg_sec": 0.0,
            "total_sec": 0.0
        }
    });
    std::fs::write(
        out.join(format!("{prefix}_T1w.json")),
        serde_json::to_vec_pretty(&sidecar).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())
}

/// Formats a Python-logging style line.
pub fn log_line(level: &str, message: &str) -> String {
    let stamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
    format!("{stamp} [{level}] {message}")
}

/// A decoded input volume.
struct Volume {
    header_bytes: Vec<u8>,
    header: Header,
    voxels: Vec<f32>,
}

/// Runs a project tool's own placeholder after a cancellable pause.
async fn simulate_project(
    request: RunRequest,
    context: RunContext,
    data_roots: Vec<crate::roots::DataRoot>,
) -> io::Result<RunOutcome> {
    let Some(project) = request.project else {
        return Err(io::Error::other("not a project job"));
    };
    let Some(inputs) = request.job.project().cloned() else {
        return Err(io::Error::other("not a project job"));
    };
    let crate::tools::Layout::Project(_) = project.tool.layout() else {
        return Err(io::Error::other("not a project tool"));
    };
    tokio::select! {
        _ = tokio::time::sleep(STAGE_DELAY * 2) => {},
        _ = context.cancel.cancelled() => return Ok(RunOutcome::Cancelled),
    }
    let sink = context.lines.clone();
    let cancel = context.cancel.clone();
    let Some(launch) = project.launch.clone() else {
        return Err(io::Error::other("a project job without a launch plan"));
    };
    let command = crate::tools::project::ProjectCommand {
        main: request.argv.clone(),
        follow_up: launch.follow_up,
    };
    let end = tokio::task::spawn_blocking(move || {
        let crate::tools::Layout::Project(tool) = project.tool.layout() else {
            unreachable!("checked above")
        };
        let log = move |line: String| {
            let _ = sink.send(line);
        };
        let cancelled = || cancel.is_cancelled();
        let pause = || std::thread::sleep(STAGE_DELAY);
        tool.simulate(
            &inputs,
            &crate::tools::project::SimulatedRun {
                project_dir: &project.project_dir,
                directory: &project.directory,
                command: &command,
                launch: launch.plan,
                data_roots: &data_roots,
                log: &log,
                pause: &pause,
                cancelled: &cancelled,
            },
        )
    })
    .await
    .map_err(|error| io::Error::other(error.to_string()))??;
    if context.cancel.is_cancelled() {
        return Ok(RunOutcome::Cancelled);
    }
    Ok(match end {
        crate::tools::project::SimulatedEnd::Exited(status) => RunOutcome::Exited(status),
        crate::tools::project::SimulatedEnd::Failed(message) => RunOutcome::Failed {
            code: "tool-failed",
            message,
        },
        crate::tools::project::SimulatedEnd::Cancelled => RunOutcome::Cancelled,
    })
}

async fn simulate(
    request: RunRequest,
    sink: super::LineSink,
    cancel: CancellationToken,
) -> io::Result<RunOutcome> {
    let log = |level: &str, message: String| {
        let _ = sink.send(log_line(level, &message));
    };
    log(
        "INFO",
        format!("simulated run of: {}", shell_join(&request.argv)),
    );

    if let crate::tools::JobInputs::Sct { analysis } = &request.job.inputs {
        tokio::select! {
            _ = tokio::time::sleep(STAGE_DELAY * 8) => {},
            _ = cancel.cancelled() => return Ok(RunOutcome::Cancelled),
        }
        log(
            "WARNING",
            "SIMULATED SCT artifacts; no scientific analysis was performed".into(),
        );
        let out = request.job_dir.join("out");
        match analysis {
            crate::tools::sct::AnalysisInputs::ProcessSegmentation { .. } => {
                std::fs::write(
                    out.join("morphometry.csv"),
                    "Simulated,MEAN(area)\ntrue,0\n",
                )?;
            }
            crate::tools::sct::AnalysisInputs::AnalyzeLesion { lesion, .. } => {
                std::fs::write(
                    out.join("lesion_analysis.xlsx"),
                    "SIMULATED SCT spreadsheet placeholder\n",
                )?;
                std::fs::write(
                    out.join("lesion_analysis.pkl"),
                    "SIMULATED SCT pickle placeholder\n",
                )?;
                let name = if lesion.ends_with(".gz") {
                    "lesion_label.nii.gz"
                } else {
                    "lesion_label.nii"
                };
                std::fs::copy(request.job_dir.join("in").join(lesion), out.join(name))?;
            }
        }
        return Ok(RunOutcome::Exited(0));
    }

    if let crate::tools::JobInputs::Histo2mri { .. } = &request.job.inputs {
        return simulate_histo2mri(request, &sink, cancel).await;
    }

    let iterations = request
        .job
        .options
        .get("iterations")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(DEFAULT_ITERATIONS);

    let stage = |message: &'static str| {
        let sink = sink.clone();
        let cancel = cancel.clone();
        async move {
            let _ = sink.send(log_line("INFO", message));
            tokio::select! {
                _ = tokio::time::sleep(STAGE_DELAY) => false,
                _ = cancel.cancelled() => true,
            }
        }
    };

    if stage("Data loading starts ...").await {
        return Ok(RunOutcome::Cancelled);
    }
    let in_dir = request.job_dir.join("in");
    let stack_paths: Vec<PathBuf> = request
        .job
        .stacks()
        .iter()
        .map(|stack| in_dir.join(&stack.file_name))
        .collect();
    let loaded = tokio::task::spawn_blocking(move || load_volumes(&stack_paths))
        .await
        .map_err(|error| io::Error::other(error.to_string()))?;
    let volumes = match loaded {
        Ok(volumes) => volumes,
        Err(message) => {
            log("ERROR", message);
            return Ok(RunOutcome::Exited(1));
        }
    };
    log(
        "INFO",
        format!(
            "{} stacks loaded, first stack dim {:?}",
            volumes.len(),
            &volumes[0].header.dim[1..=volumes[0].header.dim[0].clamp(1, 7) as usize]
        ),
    );

    let flag = |key: &str| {
        request
            .job
            .options
            .get(key)
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false)
    };
    if flag("segmentation") && stage("Segmentation starts ...").await {
        return Ok(RunOutcome::Cancelled);
    }
    if flag("biasFieldCorrection") && stage("Bias Field Correction starts ...").await {
        return Ok(RunOutcome::Cancelled);
    }
    if stage("Assessment starts ...").await {
        return Ok(RunOutcome::Cancelled);
    }
    if stage("Registration starts ...").await {
        return Ok(RunOutcome::Cancelled);
    }
    if stage("Reconsturction starts ...").await {
        return Ok(RunOutcome::Cancelled);
    }
    if stage("NeSVoR training starts.").await {
        return Ok(RunOutcome::Cancelled);
    }
    let _ = sink.send(log_line(
        "INFO",
        "        time        epoch         iter         loss",
    ));
    let rows = (iterations / 1000).clamp(3, 20);
    for row in 1..=rows {
        let iteration = iterations * row / rows;
        let seconds = row * 7;
        let line = format!(
            "     {}:{:02}:{:02} {:>12} {:>12}    {:.3e}",
            seconds / 3600,
            (seconds / 60) % 60,
            seconds % 60,
            row,
            iteration,
            1.0 / (row as f64 + 1.0)
        );
        let _ = sink.send(log_line("INFO", &line));
        let cancelled = tokio::select! {
            _ = tokio::time::sleep(STAGE_DELAY) => false,
            _ = cancel.cancelled() => true,
        };
        if cancelled {
            return Ok(RunOutcome::Cancelled);
        }
    }

    if stage("Results saving starts ...").await {
        return Ok(RunOutcome::Cancelled);
    }
    let matching = volumes
        .iter()
        .filter(|volume| volume.header.dim == volumes[0].header.dim)
        .count();
    if matching < volumes.len() {
        log(
            "WARNING",
            format!(
                "{} of {} stacks have different dimensions and are ignored",
                volumes.len() - matching,
                volumes.len()
            ),
        );
    }
    let out_dir = request.job_dir.join("out");
    let result = json!({
        "simulated": true,
        "stacks": request.job.stacks().len(),
        "options": request.job.options,
    });
    // Like the real tool, write the record only when the command line asks for it.
    let record = request.argv.iter().any(|flag| flag == "--output-json");
    let written = tokio::task::spawn_blocking(move || {
        write_mean_volume(&out_dir.join("volume.nii.gz"), &volumes)?;
        if !record {
            return Ok(());
        }
        let result_text = serde_json::to_string_pretty(&result)
            .map_err(|error| io::Error::other(error.to_string()))?;
        std::fs::write(out_dir.join("result.json"), result_text)
    })
    .await
    .map_err(|error| io::Error::other(error.to_string()))?;
    if let Err(error) = written {
        log("ERROR", format!("could not write outputs: {error}"));
        return Ok(RunOutcome::Exited(1));
    }
    log(
        "INFO",
        format!(
            "Reconstruction finished, overall time: 0:00:{:02}",
            (rows + 8) * STAGE_DELAY.as_millis() as u64 / 1000
        ),
    );
    Ok(RunOutcome::Exited(0))
}

fn load_volumes(paths: &[PathBuf]) -> Result<Vec<Volume>, String> {
    let mut volumes = Vec::with_capacity(paths.len());
    for path in paths {
        let volume = load_volume(path)
            .map_err(|error| format!("could not read {}: {error}", path.display()))?;
        volumes.push(volume);
    }
    if volumes.is_empty() {
        return Err("no input stacks".to_string());
    }
    Ok(volumes)
}

const MAX_SIMULATE_NIFTI_BYTES: u64 = 512 * 1024 * 1024;

fn load_volume(path: &Path) -> Result<Volume, String> {
    let mut file = File::open(path).map_err(|error| error.to_string())?;
    let mut magic = [0u8; 2];
    let read = file.read(&mut magic).map_err(|error| error.to_string())?;
    let gzipped = read == 2 && nifti::is_gzip(&magic);
    let file = File::open(path).map_err(|error| error.to_string())?;
    let mut bytes = Vec::new();
    if gzipped {
        GzDecoder::new(file)
            .take(MAX_SIMULATE_NIFTI_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| error.to_string())?;
    } else {
        file.take(MAX_SIMULATE_NIFTI_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| error.to_string())?;
    }
    if (bytes.len() as u64) > MAX_SIMULATE_NIFTI_BYTES {
        return Err("NIfTI volume exceeds simulated runner size limit".to_string());
    }
    if bytes.len() < HEADER_LEN {
        return Err("file shorter than a NIfTI-1 header".to_string());
    }
    let header = Header::parse(&bytes)?;
    if !header.vox_offset.is_finite() || header.vox_offset < 0.0 {
        return Err("invalid NIfTI vox_offset".to_string());
    }
    let count = usize::try_from(header.voxel_count())
        .map_err(|_| "voxel count overflows addressable memory".to_string())?;
    let offset = (header.vox_offset.max(HEADER_LEN as f32)) as usize;
    let bytes_per_voxel = (header.bitpix.max(0) as usize) / 8;
    let payload_len = count
        .checked_mul(bytes_per_voxel)
        .ok_or_else(|| "voxel byte size overflows".to_string())?;
    let end = offset
        .checked_add(payload_len)
        .ok_or_else(|| "voxel offset overflows".to_string())?;
    let data = bytes
        .get(offset..end)
        .ok_or_else(|| "voxel data is truncated".to_string())?;
    let mut voxels = decode_voxels(data, header.datatype, header.little_endian)?;
    if header.scl_slope != 0.0 && (header.scl_slope != 1.0 || header.scl_inter != 0.0) {
        for voxel in &mut voxels {
            *voxel = *voxel * header.scl_slope + header.scl_inter;
        }
    }
    Ok(Volume {
        header_bytes: bytes[..HEADER_LEN].to_vec(),
        header,
        voxels,
    })
}

fn decode_voxels(data: &[u8], datatype: i16, little_endian: bool) -> Result<Vec<f32>, String> {
    macro_rules! decode {
        ($ty:ty, $size:expr) => {
            data.chunks_exact($size)
                .map(|chunk| {
                    let mut raw = [0u8; $size];
                    raw.copy_from_slice(chunk);
                    if little_endian {
                        <$ty>::from_le_bytes(raw) as f32
                    } else {
                        <$ty>::from_be_bytes(raw) as f32
                    }
                })
                .collect()
        };
    }
    let voxels: Vec<f32> = match datatype {
        2 => data.iter().map(|byte| *byte as f32).collect(),
        256 => data.iter().map(|byte| *byte as i8 as f32).collect(),
        4 => decode!(i16, 2),
        512 => decode!(u16, 2),
        8 => decode!(i32, 4),
        768 => decode!(u32, 4),
        16 => decode!(f32, 4),
        64 => decode!(f64, 8),
        other => return Err(format!("unsupported NIfTI datatype {other}")),
    };
    Ok(voxels)
}

/// Writes the mean of all volumes with the first volume's dimensions as a
/// gzipped float32 NIfTI-1 file that reuses the first volume's header.
fn write_mean_volume(path: &Path, volumes: &[Volume]) -> io::Result<()> {
    let first = &volumes[0];
    let count = first.voxels.len();
    let mut sum = vec![0f64; count];
    let mut n = 0usize;
    for volume in volumes {
        if volume.header.dim != first.header.dim || volume.voxels.len() != count {
            continue;
        }
        for (accumulator, voxel) in sum.iter_mut().zip(&volume.voxels) {
            *accumulator += *voxel as f64;
        }
        n += 1;
    }
    let divisor = n.max(1) as f64;

    let mut header = first.header_bytes.clone();
    header.resize(HEADER_LEN, 0);
    let little_endian = first.header.little_endian;
    let put_i16 = |header: &mut Vec<u8>, offset: usize, value: i16| {
        let bytes = if little_endian {
            value.to_le_bytes()
        } else {
            value.to_be_bytes()
        };
        header[offset..offset + 2].copy_from_slice(&bytes);
    };
    let put_f32 = |header: &mut Vec<u8>, offset: usize, value: f32| {
        let bytes = if little_endian {
            value.to_le_bytes()
        } else {
            value.to_be_bytes()
        };
        header[offset..offset + 4].copy_from_slice(&bytes);
    };
    put_i16(&mut header, 70, 16);
    put_i16(&mut header, 72, 32);
    put_f32(&mut header, 108, HEADER_LEN as f32);
    put_f32(&mut header, 112, 1.0);
    put_f32(&mut header, 116, 0.0);
    // The four extension bytes after the 348-byte header stay zero.
    for byte in &mut header[348..HEADER_LEN] {
        *byte = 0;
    }

    let mut encoder = GzEncoder::new(File::create(path)?, Compression::fast());
    encoder.write_all(&header)?;
    let mut buffer = Vec::with_capacity(count * 4);
    for value in sum {
        let mean = (value / divisor) as f32;
        if little_endian {
            buffer.extend_from_slice(&mean.to_le_bytes());
        } else {
            buffer.extend_from_slice(&mean.to_be_bytes());
        }
    }
    encoder.write_all(&buffer)?;
    encoder.finish()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn volume_bytes(values: &[f32], datatype: i16) -> Vec<u8> {
        let mut bytes = vec![0u8; HEADER_LEN];
        bytes[0..4].copy_from_slice(&348i32.to_le_bytes());
        bytes[40..42].copy_from_slice(&3i16.to_le_bytes());
        bytes[42..44].copy_from_slice(&(values.len() as i16).to_le_bytes());
        bytes[44..46].copy_from_slice(&1i16.to_le_bytes());
        bytes[46..48].copy_from_slice(&1i16.to_le_bytes());
        bytes[70..72].copy_from_slice(&datatype.to_le_bytes());
        let bitpix: i16 = if datatype == 16 { 32 } else { 16 };
        bytes[72..74].copy_from_slice(&bitpix.to_le_bytes());
        bytes[108..112].copy_from_slice(&352f32.to_le_bytes());
        bytes[344..348].copy_from_slice(b"n+1\0");
        for value in values {
            if datatype == 16 {
                bytes.extend_from_slice(&value.to_le_bytes());
            } else {
                bytes.extend_from_slice(&(*value as i16).to_le_bytes());
            }
        }
        bytes
    }

    #[test]
    fn averages_matching_volumes() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a.nii");
        let b = dir.path().join("b.nii.gz");
        let c = dir.path().join("c.nii");
        std::fs::write(&a, volume_bytes(&[1.0, 2.0, 3.0], 16)).unwrap();
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder
            .write_all(&volume_bytes(&[3.0, 4.0, 5.0], 4))
            .unwrap();
        std::fs::write(&b, encoder.finish().unwrap()).unwrap();
        std::fs::write(&c, volume_bytes(&[100.0, 100.0], 16)).unwrap();

        let volumes = load_volumes(&[a, b, c]).unwrap();
        let out = dir.path().join("volume.nii.gz");
        write_mean_volume(&out, &volumes).unwrap();

        let mut decoded = Vec::new();
        GzDecoder::new(File::open(&out).unwrap())
            .read_to_end(&mut decoded)
            .unwrap();
        let header = Header::parse(&decoded).unwrap();
        assert_eq!(header.datatype, 16);
        assert_eq!(header.bitpix, 32);
        assert_eq!(header.vox_offset, 352.0);
        assert_eq!(header.scl_slope, 1.0);
        assert_eq!(header.scl_inter, 0.0);
        let voxels = decode_voxels(&decoded[352..], 16, true).unwrap();
        assert_eq!(voxels, vec![2.0, 3.0, 4.0]);
    }

    #[test]
    fn writes_a_placeholder_prepared_mri_with_the_raw_geometry() {
        let dir = tempfile::tempdir().unwrap();
        let raw = dir.path().join("mri.nii");
        let mut bytes = volume_bytes(&[0.0, 5.0, 7.0, 0.0], 16);
        for (axis, spacing) in [2f32, 1.0, 1.0].iter().enumerate() {
            let offset = 80 + axis * 4;
            bytes[offset..offset + 4].copy_from_slice(&spacing.to_le_bytes());
        }
        std::fs::write(&raw, &bytes).unwrap();
        write_prepared_mri(&raw, dir.path(), "section").unwrap();

        let read_gz = |name: &str| {
            let mut decoded = Vec::new();
            GzDecoder::new(File::open(dir.path().join(name)).unwrap())
                .read_to_end(&mut decoded)
                .unwrap();
            decoded
        };
        assert_eq!(read_gz("section_T1w.nii.gz"), bytes);
        let mask = read_gz("section_desc-brain_mask.nii.gz");
        let header = Header::parse(&mask).unwrap();
        assert_eq!((header.datatype, header.bitpix), (2, 8));
        assert_eq!(header.dim, Header::parse(&bytes).unwrap().dim);
        assert_eq!(&mask[352..], &[0, 1, 1, 0]);
        let sidecar: serde_json::Value =
            serde_json::from_slice(&std::fs::read(dir.path().join("section_T1w.json")).unwrap())
                .unwrap();
        assert_eq!(sidecar["Measurements"]["final_size"], json!([4, 1, 1]));
        assert_eq!(
            sidecar["Measurements"]["final_spacing_mm"],
            json!([2.0, 1.0, 1.0])
        );
        assert_eq!(sidecar["Measurements"]["brain_mask_cm3"], json!(0.004));
        assert_eq!(sidecar["Simulated"], json!(true));
    }

    #[test]
    fn rejects_unknown_datatype() {
        assert!(decode_voxels(&[0u8; 4], 1536, true).is_err());
    }
}
