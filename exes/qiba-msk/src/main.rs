//! Cross-platform QIBA MSK CLI (`qiba-msk`) taking NIfTI-1 volumes + timings JSON
//! and emitting cartilage labels, T1rho/T2 relaxation maps, de-identified metrics JSON,
//! and a schemaVersion 1 `--report <file>` manifest.

use std::fs;
use std::path::PathBuf;

use anyhow::{bail, Context, Result};
use clap::{Args, Parser, Subcommand};
use ndarray::{Array3, Axis};
use serde::Deserialize;

use neurodesk_qiba_msk::align::{
    estimate_rigid_dess_to_mapss, project_labels_for_identity, project_labels_with_transform,
    AlignmentMode, RigidRegistrationConfig,
};
use neurodesk_qiba_msk::compartments::{compute_compartment_stats, LabelSchema};
use neurodesk_qiba_msk::fit::{fit_relaxation_volume, RelaxationFitConfig};
use neurodesk_qiba_msk::geometry::{
    encode_nifti_f32, encode_nifti_u16, load_nifti_3d, load_nifti_4d,
};
use neurodesk_qiba_msk::onnx::{segment_dess_onnx, validate_onnx_model};
use neurodesk_qiba_msk::report::QibaMetricsReport;

#[derive(Debug, Parser)]
#[command(
    name = "qiba-msk",
    version = env!("CARGO_PKG_VERSION"),
    about = "Pure-Rust QIBA MSK knee cartilage segmentation and MAPSS T1rho/T2 relaxometry CLI"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Args)]
struct RunArgs {
    /// 3D DESS (1-echo or 2-echo RSS) NIfTI volume (.nii / .nii.gz).
    #[arg(long)]
    dess: PathBuf,
    /// 4D MAPSS T1rho multi-contrast NIfTI volume (.nii / .nii.gz).
    #[arg(long)]
    mapss_t1rho: PathBuf,
    /// Optional 4D MAPSS T2 multi-contrast NIfTI volume (.nii / .nii.gz).
    #[arg(long)]
    mapss_t2: Option<PathBuf>,
    /// JSON file declaring `t1rho_times_ms` (and optional `t2_times_ms`, `dess_for_uid`, `t1rho_for_uid`, `t2_for_uid`, `dess_echo_count`).
    #[arg(long)]
    timings: PathBuf,
    /// Path to DOSMA goyal_sagittal.onnx model file.
    #[arg(long)]
    model: PathBuf,
    /// Alignment mode (`for-identity` or `rigid`).
    #[arg(long, default_value = "for-identity")]
    registration: String,
    /// Minimum R^2 fit gate (default 0.70).
    #[arg(long, default_value_t = 0.70)]
    min_r2: f64,
    /// Output directory for NIfTI maps and qiba-msk-metrics.json.
    #[arg(long, short = 'o')]
    output_dir: PathBuf,
    /// Optional path to write schemaVersion 1 structured artifact report JSON.
    #[arg(long)]
    report: Option<PathBuf>,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Verify runtime health and optionally validate an ONNX segmentation model.
    SelfCheck {
        /// Optional path to DOSMA goyal_sagittal.onnx to preflight with tract-onnx.
        #[arg(long)]
        model: Option<PathBuf>,
    },
    /// Run QIBA MSK segmentation, alignment, and mono-exponential T1rho (and optional T2) fitting.
    Run(Box<RunArgs>),
}

#[derive(Debug, Deserialize)]
struct TimingsInput {
    t1rho_times_ms: Vec<f64>,
    #[serde(default)]
    t2_times_ms: Option<Vec<f64>>,
    #[serde(default)]
    dess_for_uid: Option<String>,
    #[serde(default)]
    t1rho_for_uid: Option<String>,
    #[serde(default)]
    t2_for_uid: Option<String>,
    #[serde(default = "default_echo_count")]
    dess_echo_count: usize,
}

fn require_for_uid(opt: &Option<String>, role: &str, mode: AlignmentMode) -> Result<String> {
    match opt.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(uid) => Ok(uid.to_string()),
        None if mode == AlignmentMode::ForIdentity => {
            bail!(
                "missing FrameOfReferenceUID for {role} (required for --registration for-identity)"
            )
        }
        None => Ok(format!("unknown-{role}")),
    }
}

fn abs_path_string(path: &PathBuf) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.clone())
    });
    let s = resolved.to_string_lossy();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

const fn default_echo_count() -> usize {
    2
}

fn split_4d_volumes(arr: &ndarray::Array4<f32>) -> Vec<Array3<f32>> {
    let nt = arr.shape()[3];
    (0..nt)
        .map(|t| arr.index_axis(Axis(3), t).to_owned())
        .collect()
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    match cli.command {
        Command::SelfCheck { model } => {
            if let Some(model_path) = model {
                let bytes = fs::read(&model_path)
                    .with_context(|| format!("reading ONNX model {}", model_path.display()))?;
                validate_onnx_model(&bytes)
                    .with_context(|| format!("validating ONNX model {}", model_path.display()))?;
            }
            println!(
                "{}",
                serde_json::json!({
                    "ok": true,
                    "app": "qiba-msk",
                    "version": env!("CARGO_PKG_VERSION"),
                    "engine": "tract-onnx"
                })
            );
        }
        Command::Run(args) => {
            let RunArgs {
                dess,
                mapss_t1rho,
                mapss_t2,
                timings,
                model,
                registration,
                min_r2,
                output_dir,
                report,
            } = *args;
            let align_mode = match registration.as_str() {
                "for-identity" => AlignmentMode::ForIdentity,
                "rigid" => AlignmentMode::Rigid,
                other => {
                    bail!("unsupported --registration '{other}' (expected for-identity or rigid)")
                }
            };
            let timings_raw = fs::read_to_string(&timings)
                .with_context(|| format!("reading timings JSON {}", timings.display()))?;
            let timings_cfg: TimingsInput = serde_json::from_str(&timings_raw)
                .with_context(|| format!("parsing timings JSON {}", timings.display()))?;
            let model_bytes = fs::read(&model)
                .with_context(|| format!("reading ONNX model {}", model.display()))?;
            validate_onnx_model(&model_bytes)?;

            let dess_uid = require_for_uid(&timings_cfg.dess_for_uid, "dess", align_mode)?;
            let t1rho_uid = require_for_uid(&timings_cfg.t1rho_for_uid, "mapss_t1rho", align_mode)?;
            let dess_vol = load_nifti_3d(&dess, dess_uid)
                .with_context(|| format!("loading DESS volume {}", dess.display()))?;
            let t1rho_4d = load_nifti_4d(&mapss_t1rho, t1rho_uid)
                .with_context(|| format!("loading MAPSS T1rho volume {}", mapss_t1rho.display()))?;
            let t1rho_vols = split_4d_volumes(&t1rho_4d.data);
            if t1rho_vols.is_empty() {
                bail!("MAPSS T1rho 4D volume has 0 contrasts");
            }

            let dess_labels = segment_dess_onnx(&dess_vol, &model_bytes)
                .context("segmenting knee cartilage from DESS volume")?;

            let (t1rho_proj, rigid_report) = match align_mode {
                AlignmentMode::ForIdentity => (
                    project_labels_for_identity(
                        &dess_labels,
                        &dess_vol.geometry,
                        &t1rho_4d.geometry,
                    )?,
                    None,
                ),
                AlignmentMode::Rigid => {
                    let reg = estimate_rigid_dess_to_mapss(
                        &dess_vol,
                        &t1rho_vols[0],
                        &t1rho_4d.geometry,
                        &RigidRegistrationConfig::default(),
                    )?;
                    let proj = project_labels_with_transform(
                        &dess_labels,
                        &dess_vol.geometry,
                        &t1rho_4d.geometry,
                        Some(&reg.transform),
                    )?;
                    (proj, Some(reg))
                }
            };

            let mut t1rho_fit_cfg = RelaxationFitConfig::t1rho_default();
            t1rho_fit_cfg.min_r2 = min_r2;
            let t1rho_fit = fit_relaxation_volume(
                &timings_cfg.t1rho_times_ms,
                &t1rho_vols,
                &t1rho_proj.labels,
                &t1rho_fit_cfg,
            )?;

            let schema = LabelSchema::dosma_knee();
            let t1rho_compartments = compute_compartment_stats(
                &t1rho_proj.labels,
                &t1rho_fit.t_map_ms,
                &t1rho_fit.r2_map,
                t1rho_4d.geometry.voxel_volume_mm3(),
                &schema,
            )?;

            fs::create_dir_all(&output_dir)
                .with_context(|| format!("creating output dir {}", output_dir.display()))?;
            let labels_path = output_dir.join("cartilage_labels.nii.gz");
            let t1rho_path = output_dir.join("t1rho_map.nii.gz");
            let mut staged: Vec<(PathBuf, Vec<u8>)> = vec![
                (
                    labels_path.clone(),
                    encode_nifti_u16(&t1rho_proj.labels, &t1rho_4d.geometry, true)?,
                ),
                (
                    t1rho_path.clone(),
                    encode_nifti_f32(&t1rho_fit.t_map_ms, &t1rho_4d.geometry, true)?,
                ),
            ];

            let mut artifacts = vec![
                serde_json::json!({ "role": "cartilage_labels", "path": abs_path_string(&labels_path) }),
                serde_json::json!({ "role": "t1rho_map", "path": abs_path_string(&t1rho_path) }),
            ];

            let mut t2_times_out = None;
            let mut t2_cfg_out = None;
            let mut t2_comp_out = None;
            let mut t2_reg_out = None;
            if let Some(ref t2_input) = mapss_t2 {
                let t2_times = timings_cfg.t2_times_ms.as_ref().ok_or_else(|| {
                    anyhow::anyhow!("--mapss-t2 requires `t2_times_ms` in timings JSON")
                })?;
                let t2_uid = require_for_uid(&timings_cfg.t2_for_uid, "mapss_t2", align_mode)?;
                let t2_4d = load_nifti_4d(t2_input, t2_uid)
                    .with_context(|| format!("loading MAPSS T2 volume {}", t2_input.display()))?;
                let t2_vols = split_4d_volumes(&t2_4d.data);
                if t2_vols.is_empty() {
                    bail!("MAPSS T2 4D volume has 0 contrasts");
                }
                let (t2_proj, t2_reg) = match align_mode {
                    AlignmentMode::ForIdentity => (
                        project_labels_for_identity(
                            &dess_labels,
                            &dess_vol.geometry,
                            &t2_4d.geometry,
                        )?,
                        None,
                    ),
                    AlignmentMode::Rigid => {
                        let reg = estimate_rigid_dess_to_mapss(
                            &dess_vol,
                            &t2_vols[0],
                            &t2_4d.geometry,
                            &RigidRegistrationConfig::default(),
                        )?;
                        let proj = project_labels_with_transform(
                            &dess_labels,
                            &dess_vol.geometry,
                            &t2_4d.geometry,
                            Some(&reg.transform),
                        )?;
                        (proj, Some(reg))
                    }
                };
                let mut t2_fit_cfg = RelaxationFitConfig::t2_default();
                t2_fit_cfg.min_r2 = min_r2;
                let t2_fit =
                    fit_relaxation_volume(t2_times, &t2_vols, &t2_proj.labels, &t2_fit_cfg)?;
                let t2_comp = compute_compartment_stats(
                    &t2_proj.labels,
                    &t2_fit.t_map_ms,
                    &t2_fit.r2_map,
                    t2_4d.geometry.voxel_volume_mm3(),
                    &schema,
                )?;
                let t2_path = output_dir.join("t2_map.nii.gz");
                staged.push((
                    t2_path.clone(),
                    encode_nifti_f32(&t2_fit.t_map_ms, &t2_4d.geometry, true)?,
                ));
                artifacts.push(
                    serde_json::json!({ "role": "t2_map", "path": abs_path_string(&t2_path) }),
                );
                t2_times_out = Some(t2_times.clone());
                t2_cfg_out = Some(t2_fit_cfg);
                t2_comp_out = Some(t2_comp);
                t2_reg_out = t2_reg;
            }

            let metrics = QibaMetricsReport {
                app_version: env!("CARGO_PKG_VERSION").to_string(),
                seg_model: "dosma-goyal-sagittal".to_string(),
                registration: registration.clone(),
                dess_echo_count: timings_cfg.dess_echo_count,
                supersample_factors: t1rho_proj.supersample_factors,
                t1rho_times_ms: timings_cfg.t1rho_times_ms,
                t1rho_fit_config: t1rho_fit_cfg,
                t1rho_compartments,
                t2_times_ms: t2_times_out,
                t2_fit_config: t2_cfg_out,
                t2_compartments: t2_comp_out,
                rigid_registration: rigid_report,
                t2_rigid_registration: t2_reg_out,
            };
            let metrics_path = output_dir.join("qiba-msk-metrics.json");
            staged.push((
                metrics_path.clone(),
                format!("{}\n", serde_json::to_string_pretty(&metrics)?).into_bytes(),
            ));
            artifacts.push(
                serde_json::json!({ "role": "metrics", "path": abs_path_string(&metrics_path) }),
            );

            if let Some(report_path) = report {
                let report_doc = serde_json::json!({
                    "schemaVersion": 1,
                    "app": "qiba-msk",
                    "operation": "analyze",
                    "artifacts": artifacts
                });
                staged.push((
                    report_path,
                    format!("{}\n", serde_json::to_string_pretty(&report_doc)?).into_bytes(),
                ));
            }
            let paths: Vec<PathBuf> = staged.iter().map(|(p, _)| p.clone()).collect();
            let publish_refs: Vec<(&std::path::Path, Vec<u8>)> = paths
                .iter()
                .zip(staged.into_iter().map(|(_, b)| b))
                .map(|(p, b)| (p.as_path(), b))
                .collect();
            neurodesk_native_publish::publish(&publish_refs, true)
                .map_err(|e| anyhow::anyhow!("{e}"))?;
            println!("{}", output_dir.display());
        }
    }
    Ok(())
}
