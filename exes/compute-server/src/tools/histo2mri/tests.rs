use super::*;
use crate::tools::{FileTool, LogLevel};
use serde_json::json;
use std::path::PathBuf;

fn nifti_part(name: &str) -> ReceivedPart {
    let mut header = vec![0u8; nifti::HEADER_LEN];
    header[0..4].copy_from_slice(&348i32.to_le_bytes());
    header[344..348].copy_from_slice(b"n+1\0");
    ReceivedPart {
        name: name.into(),
        path: PathBuf::new(),
        file_name: format!("{name}.nii.gz"),
        gzipped: true,
        header,
        bytes: 1000,
    }
}

fn tiff_part(name: &str, magic: &[u8; 4]) -> ReceivedPart {
    ReceivedPart {
        name: name.into(),
        path: PathBuf::new(),
        file_name: format!("{name}.tif"),
        gzipped: false,
        header: magic.to_vec(),
        bytes: 1000,
    }
}

fn parts(with_mask: bool) -> Vec<ReceivedPart> {
    let mut parts = vec![
        nifti_part("mri"),
        nifti_part("mri_mask"),
        tiff_part("histo", b"II*\0"),
    ];
    if with_mask {
        parts.push(tiff_part("histo_mask", b"MM\0+"));
    }
    parts
}

fn spec(options: Value) -> Value {
    json!({ "tool": "histo2mri", "command": "register", "options": options })
}

fn base() -> Value {
    json!({ "orientation": "coronal", "pixelSizeUm": 4, "rotation": 90, "flip": "none" })
}

fn with(changes: Value) -> Value {
    let mut options = base();
    for (key, value) in changes.as_object().unwrap() {
        if value.is_null() {
            options.as_object_mut().unwrap().remove(key);
        } else {
            options[key] = value.clone();
        }
    }
    spec(options)
}

fn argv(job: &ValidatedJob) -> String {
    Histo2mri.argv(job, &ToolPaths::container()).join(" ")
}

#[test]
fn maps_a_cleaned_section_to_the_documented_command_line() {
    let job = Histo2mri
        .validate(
            &with(json!({ "profile": "he-cblock", "ransacSampleSize": 3, "flip": "xy", "rotation": -90.5 })),
            &parts(true),
        )
        .unwrap();
    assert_eq!(
        argv(&job),
        "histo2mri register --histo /job/in/histo.tif --histo-mask /job/in/histo_mask.tif \
         --mri /job/in/mri.nii.gz --mri-mask /job/in/mri_mask.nii.gz -o /job/out/section \
         --orientation coronal --histo-pixel-size 4 --rotation -90.5 --flip xy \
         --profile he-cblock --ransac-sample-size 3 --save-roi-qc --verbose"
    );
    assert_eq!(Histo2mri.outputs(&job), OUTPUTS);
    assert_eq!(Histo2mri.outputs(&job)[0].name, "transform_grid.npz");
    assert!(Histo2mri
        .renamed_outputs()
        .contains(&("section_transform_grid.npz", "transform_grid.npz")));
}

#[test]
fn cleanslide_takes_the_raw_slide_and_refuses_a_mask() {
    let options = json!({ "cleanslide": true, "backgroundThreshold": "auto", "pixelSizeUm": [0.5, 0.5], "rotation": 0 });
    let job = Histo2mri
        .validate(&with(options.clone()), &parts(false))
        .unwrap();
    let line = argv(&job);
    assert!(line.contains("--histo-pixel-size 0.5 0.5 --rotation 0 --cleanslide --cleanslide-background-threshold auto --save-roi-qc --verbose"));
    assert!(!line.contains("--histo-mask"));
    assert!(!line.contains("--flip"));
    assert_eq!(Histo2mri.outputs(&job), CLEANSLIDE_OUTPUTS);
    assert!(Histo2mri
        .validate(&with(options), &parts(true))
        .unwrap_err()
        .message
        .contains("histo_mask"));
    let level = Histo2mri
        .validate(
            &with(json!({ "cleanslide": true, "backgroundThreshold": 200 })),
            &parts(false),
        )
        .unwrap();
    assert!(argv(&level).contains("--cleanslide-background-threshold 200"));
}

#[test]
fn pngs_are_optional_and_have_a_stage_or_panel_source() {
    for output in CLEANSLIDE_OUTPUTS
        .iter()
        .filter(|o| o.content_type == "image/png")
    {
        assert!(!output.required);
        let written = format!("section_{}", output.name);
        let first = RENAMED
            .iter()
            .find(|(_, name)| *name == output.name)
            .unwrap();
        assert_eq!(first.0, written);
    }
}

#[test]
fn refuses_every_invalid_spec() {
    let invalid = [
        with(json!({ "orientation": "oblique" })),
        with(json!({ "orientation": null })),
        with(json!({ "flip": "" })),
        with(json!({ "flip": null })),
        with(json!({ "flip": "yx" })),
        with(json!({ "rotation": null })),
        with(json!({ "rotation": 400 })),
        with(json!({ "rotation": "90" })),
        with(json!({ "pixelSizeUm": null })),
        with(json!({ "pixelSizeUm": 0 })),
        with(json!({ "pixelSizeUm": -4 })),
        with(json!({ "pixelSizeUm": 20000 })),
        with(json!({ "pixelSizeUm": [4] })),
        with(json!({ "pixelSizeUm": [4, 5, 6] })),
        with(json!({ "pixelSizeUm": "4" })),
        with(json!({ "cleanslide": "yes" })),
        with(json!({ "backgroundThreshold": "auto" })),
        with(json!({ "profile": "fast" })),
        with(json!({ "ransacSampleSize": 2 })),
        with(json!({ "ransacSampleSize": 3.5 })),
        with(json!({ "ransacSampleSize": 101 })),
        with(json!({ "device": "cuda:0" })),
        with(json!({ "argv": ["--pclip", "0", "100"] })),
        json!({ "tool": "histo2mri", "command": "bids", "options": base() }),
        json!({ "tool": "histo2mri", "command": "register" }),
        json!({ "tool": "histo2mri", "command": "register", "options": base(), "mri": "mri" }),
    ];
    for spec in invalid {
        assert!(
            Histo2mri.validate(&spec, &parts(true)).is_err(),
            "accepted {spec}"
        );
    }
    let cleanslide = [
        with(json!({ "cleanslide": true, "pixelSizeUm": [4, 5] })),
        with(json!({ "cleanslide": true, "backgroundThreshold": 256 })),
        with(json!({ "cleanslide": true, "backgroundThreshold": "240" })),
    ];
    for spec in cleanslide {
        assert!(
            Histo2mri.validate(&spec, &parts(false)).is_err(),
            "accepted {spec}"
        );
    }
}

#[test]
fn refuses_wrong_or_missing_files() {
    let ok = with(json!({}));
    assert!(Histo2mri.validate(&ok, &parts(true)).is_ok());
    assert!(Histo2mri
        .validate(&ok, &parts(false))
        .unwrap_err()
        .message
        .contains("histo_mask"));
    let mut png = parts(true);
    png[2] = tiff_part("histo", b"\x89PNG");
    assert!(Histo2mri
        .validate(&ok, &png)
        .unwrap_err()
        .message
        .contains("TIFF"));
    let mut text = parts(true);
    text[0].header = b"not a nifti".to_vec();
    assert!(Histo2mri.validate(&ok, &text).is_err());
    let mut extra = parts(true);
    extra.push(nifti_part("stack-0"));
    assert!(Histo2mri.validate(&ok, &extra).is_err());
    let missing: Vec<_> = parts(true).into_iter().skip(1).collect();
    assert!(Histo2mri.validate(&ok, &missing).is_err());
}

#[test]
fn tiff_parts_are_stored_as_tif_and_the_rest_as_nifti() {
    assert_eq!(Histo2mri.part_format("histo"), PartFormat::Tiff);
    assert_eq!(Histo2mri.part_format("histo_mask"), PartFormat::Tiff);
    assert_eq!(Histo2mri.part_format("mri"), PartFormat::Nifti);
    assert_eq!(Histo2mri.part_format("mri_mask"), PartFormat::Nifti);
}

#[test]
fn progress_follows_histo2mri_console_lines() {
    let update = |cleanslide, line: &str| parse_log_line(cleanslide, line);
    assert_eq!(
        update(false, "section ... RUNNING").progress,
        Some((0.01, "Starting".into()))
    );
    assert_eq!(
        update(true, "section ... RUNNING").progress,
        Some((0.01, "Cleaning with cleanslide".into()))
    );
    assert_eq!(
        update(true, "section ... cleaned with cleanslide (QC: x.png)").progress,
        Some((0.10, "Cleaned with cleanslide".into()))
    );
    let first = update(false, "[1/19] Load the section and its MRI")
        .progress
        .unwrap();
    assert_eq!(first, (0.02, "Load the section and its MRI".into()));
    let last = update(
        false,
        "2026-12-14 10:00:00 [INFO] [19/19] Save the transform",
    )
    .progress
    .unwrap();
    assert!((last.0 - (0.02 + 0.95 * 18.0 / 19.0)).abs() < 1e-12);
    assert_eq!(last.1, "Save the transform");
    let done = update(
        false,
        "section ... DONE (profile=default, n_matches=120, best_scale=1.050, elapsed=31.0s)",
    );
    assert_eq!(done.progress, Some((1.0, "Finished".into())));
    for line in [
        "[0/19] x",
        "[20/19] x",
        "[a/19] x",
        "[3/19]",
        "    DEBUG histo2mri.refine: [refine] it=0100/0600 loss=1",
    ] {
        assert_eq!(update(false, line).progress, None, "{line}");
    }
}

#[test]
fn levels_follow_histo2mri_console_format() {
    let level = |line: &str| parse_log_line(false, line).level;
    assert_eq!(
        level("    WARNING histo2mri.pipeline: plane tilts 50 degrees"),
        LogLevel::Warning
    );
    assert_eq!(
        level("    ERROR histo2mri.pipeline: no matches"),
        LogLevel::Error
    );
    assert_eq!(level("Traceback (most recent call last):"), LogLevel::Error);
    assert_eq!(
        level("section ... FAILED (ValueError: empty, elapsed=1.0s)"),
        LogLevel::Error
    );
    assert_eq!(
        level("    DEBUG histo2mri.matching: median reprojection error 2.1"),
        LogLevel::Info
    );
    assert_eq!(
        level("2026-12-14 10:00:00 [WARNING] SIMULATED histo2mri"),
        LogLevel::Warning
    );
    assert_eq!(level("[7/19] Fine patch matching"), LogLevel::Info);
}

#[test]
fn gpu_is_passed_only_when_detected_and_never_required() {
    let job = Histo2mri.validate(&with(json!({})), &parts(true)).unwrap();
    let request = |cpu, gpu_available| {
        crate::runner::RunRequest::files(
            &Histo2mri,
            &Histo2mri,
            "h".into(),
            PathBuf::from("/job-h"),
            job.clone(),
            &ToolPaths::container(),
            cpu,
            gpu_available,
        )
    };
    assert!(request(false, true).gpu);
    assert!(!request(false, false).gpu);
    assert!(!request(true, true).gpu);
    for (cpu, gpu) in [(false, false), (true, true)] {
        assert!(!request(cpu, gpu).argv.iter().any(|arg| arg == "--device"));
    }
    let docker = crate::runner::docker::docker_args("custom-nesvor-image", &request(false, true));
    assert!(docker.windows(2).any(|pair| pair == ["--gpus", "all"]));
    assert!(docker
        .windows(2)
        .any(|pair| pair[0] == "--pull=never" && pair[1] == IMAGE));
    let cpu_only =
        crate::runner::docker::docker_args("custom-nesvor-image", &request(false, false));
    assert!(!cpu_only.contains(&"--gpus".to_string()));
    assert!(!cpu_only.contains(&"custom-nesvor-image".to_string()));
    let apptainer = crate::runner::apptainer::apptainer_args(
        std::path::Path::new("/i.sif"),
        &request(false, true),
    );
    assert!(apptainer.contains(&"--nv".to_string()));
}

#[test]
fn persisted_jobs_round_trip_through_the_untagged_inputs() {
    let job = Histo2mri.validate(&with(json!({})), &parts(true)).unwrap();
    let text = serde_json::to_string(&job).unwrap();
    let back: ValidatedJob = serde_json::from_str(&text).unwrap();
    assert_eq!(back, job);
}

#[test]
fn advertised_only_where_the_pinned_image_runs() {
    use crate::config::{RunnerKind, ServeConfig};
    for (runner, pinned) in [
        (RunnerKind::Docker, true),
        (RunnerKind::Simulate, true),
        (RunnerKind::Native, false),
        (RunnerKind::Apptainer, false),
        (RunnerKind::Slurm, false),
    ] {
        let mut config = ServeConfig::simulated(PathBuf::from("/nonexistent"), "t");
        config.runner = runner;
        let tools = crate::tools::available(&config, crate::tools::registry());
        let ids: Vec<&str> = tools.iter().map(|tool| tool.id()).collect();
        assert_eq!(ids.contains(&"histo2mri"), pinned, "{runner:?}");
        assert_eq!(ids.contains(&"sct"), pinned, "{runner:?}");
        assert_eq!(
            ids.contains(&"nesvor"),
            runner != RunnerKind::Slurm,
            "{runner:?}"
        );
    }
}
